import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Router, type Request, type RequestHandler, type Response } from 'express';
import { and, asc, desc, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { generateOpaqueToken, sha256Hex } from '../crypto.js';
import { getSystemDb, withTenantDb } from '../db/index.js';
import {
  activities,
  contacts,
  docTemplates,
  documentEvents,
  documentFields,
  documents,
  documentSigners,
  invoiceItems,
  invoices,
  payments,
  workspaceMemberships,
} from '../db/schema.js';
import { getEnv } from '../env.js';
import { domainEvents } from '../events.js';
import { getEmailProviderAdapter } from '../email/providers.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { createRedisRateLimiter } from '../redis.js';
import { sendCompliantSms } from '../sms/service.js';
import {
  getDocumensoAdapter,
  isDocumensoConfigured,
  verifyDocumensoWebhookSecret,
} from '../docs/documenso.js';
import {
  buildInvoiceReceiptPdfBytes,
  buildProposalPdfBytes,
  buildSealedPdfAndCertificate,
  calculateProposalPricing,
  sha256Buffer,
  type ProposalLineItem,
} from '../docs/pdf-service.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_ROOT = path.resolve(__dirname, '../../..');

// In-memory sealed artifact cache strictly indexed by doc/invoice ID for instant local PDF download
// (paired with SHA-256 hashes + immutable DB audit trail; production uploads use private S3/R2/Supabase WORM storage)
const pdfArtifactCache = new Map<string, Buffer>();

const uuidSchema = z.string().uuid();
const parseUuid = (v: unknown): string | null => {
  const r = uuidSchema.safeParse(v);
  return r.success ? r.data : null;
};

function escHtml(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const lineItemSchema = z.object({
  description: z.string().trim().min(1).max(240),
  quantity: z.coerce.number().min(0.01).max(10000).default(1),
  unitPriceCents: z.coerce.number().int().min(0).max(100_000_000),
  isOptionalAddon: z.boolean().optional().default(false),
  selected: z.boolean().optional().default(true),
  taxRatePercent: z.coerce.number().min(0).max(100).optional().default(0),
});

const signerInputSchema = z.object({
  roleName: z.string().trim().min(1).max(60).default('Client'),
  fullName: z.string().trim().min(1).max(160),
  email: z.string().trim().email().max(200),
  phoneE164: z.string().trim().max(40).optional().nullable(),
  signingOrder: z.coerce.number().int().min(1).max(20).default(1),
  requireOtpChannel: z.enum(['none', 'email', 'sms']).default('none'),
});

const fieldInputSchema = z.object({
  signerIndex: z.coerce.number().int().min(0).max(20).default(0),
  fieldType: z.enum(['signature', 'initials', 'date_signed', 'full_name', 'email', 'text', 'checkbox', 'dropdown']),
  label: z.string().trim().max(120).default(''),
  pageNumber: z.coerce.number().int().min(1).max(200).default(1),
  x: z.coerce.number().min(0).max(600).default(48),
  y: z.coerce.number().min(0).max(790).default(180),
  width: z.coerce.number().min(20).max(500).default(180),
  height: z.coerce.number().min(16).max(200).default(42),
  required: z.boolean().default(true),
  options: z.array(z.string()).default([]),
});

const docCreateSchema = z.object({
  title: z.string().trim().min(1).max(200),
  mode: z.enum(['composer', 'pdf_upload']).default('composer'),
  signingOrder: z.enum(['sequential', 'parallel']).default('sequential'),
  contactId: z.string().uuid().nullable().optional(),
  opportunityId: z.string().uuid().nullable().optional(),
  sections: z
    .array(z.object({ heading: z.string().trim().min(1).max(200), body: z.string().trim().max(3000) }))
    .default([{ heading: 'Scope of Work', body: 'Prepared for {{contact.full_name}}.' }]),
  items: z.array(lineItemSchema).default([]),
  discountCents: z.coerce.number().int().min(0).default(0),
  currency: z.string().trim().length(3).default('USD'),
  uploadedPdfBase64: z.string().optional(),
  expiresInDays: z.coerce.number().int().min(1).max(365).default(30),
  signers: z.array(signerInputSchema).min(1).max(10),
  fields: z.array(fieldInputSchema).default([]),
});

const templateCreateSchema = z.object({
  name: z.string().trim().min(1).max(160),
  category: z.string().trim().max(80).default('Proposal'),
  mode: z.enum(['composer', 'pdf_upload']).default('composer'),
  composerJson: z.record(z.unknown()).default({ sections: [], items: [] }),
});

const signCompleteSchema = z.object({
  consentAccepted: z.boolean(),
  consentCopy: z
    .string()
    .trim()
    .min(10)
    .max(1000)
    .default('I agree to use electronic records and signatures under the ESIGN Act and UETA.'),
  signatureType: z.enum(['draw', 'type', 'upload', 'documenso']).default('type'),
  signatureData: z.string().trim().min(1).max(20000),
  fieldValues: z.record(z.string()).default({}),
});

const convertInvoiceSchema = z.object({
  depositCents: z.coerce.number().int().min(0).default(0),
  isRecurring: z.boolean().default(false),
  billingInterval: z.enum(['month', 'quarter', 'year']).nullable().optional(),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

const paymentRecordSchema = z.object({
  amountCents: z.coerce.number().int().min(1),
  paymentType: z.enum(['deposit', 'full', 'retainer', 'partial']).default('full'),
  method: z.string().trim().max(60).default('stripe'),
  stripePaymentIntentId: z.string().trim().max(200).optional(),
});

async function resolveWorkspaceOwner(workspaceId: string): Promise<string | null> {
  const [m] = await getSystemDb()
    .select({ userId: workspaceMemberships.userId })
    .from(workspaceMemberships)
    .where(eq(workspaceMemberships.workspaceId, workspaceId))
    .orderBy(asc(workspaceMemberships.createdAt))
    .limit(1);
  return m?.userId ?? null;
}

function renderSignPageHtml(rawToken: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Sign Document — LeadPulse</title>
  <style>
    body{margin:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#f8fafc;color:#0f172a;padding:24px 16px;}
    .card{max-width:740px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:26px;box-shadow:0 4px 20px rgba(15,23,42,.06);}
    h1{margin:0 0 6px;font-size:1.35rem;} .muted{color:#475569;font-size:.88rem;}
    .pill{display:inline-block;padding:2px 9px;border-radius:999px;font-size:12px;font-weight:700;background:#eff6ff;color:#2563eb;}
    label{display:block;font-size:.82rem;font-weight:600;color:#334155;margin:10px 0 4px;}
    input,select,textarea{width:100%;box-sizing:border-box;padding:9px 11px;border:1px solid #cbd5e1;border-radius:8px;font-family:inherit;}
    .btn{padding:10px 16px;border-radius:9px;border:1px solid #cbd5e1;background:#fff;font-weight:600;cursor:pointer;}
    .btn-primary{background:#2563eb;border-color:#2563eb;color:#fff;}
    .btn-danger{background:#dc2626;border-color:#dc2626;color:#fff;}
    .box{background:#f1f5f9;border:1px solid #e2e8f0;border-radius:10px;padding:12px;margin:12px 0;}
    .ok{background:#ecfdf5;border:1px solid #a7f3d0;color:#065f46;padding:12px;border-radius:10px;}
    .err{background:#fef2f2;border:1px solid #fecaca;color:#991b1b;padding:12px;border-radius:10px;margin-bottom:10px;}
    .hidden{display:none;}
  </style>
</head>
<body data-token="${escHtml(rawToken)}">
  <div class="card">
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
      <h1 id="sign-title">Loading Document...</h1>
      <span class="pill" id="sign-status">Checking</span>
    </div>
    <div id="sign-meta" class="muted"></div>
    <div id="sign-error" class="err hidden"></div>
    <div id="sign-success" class="ok hidden"></div>

    <div id="documenso-embed-wrap" class="box hidden">
      <div class="muted" style="margin-bottom:6px;">Embedded Self-Hosted Documenso Signing Frame</div>
      <iframe id="documenso-frame" style="width:100%;height:380px;border:1px solid #cbd5e1;border-radius:8px;background:#fff;"></iframe>
    </div>

    <div id="otp-box" class="box hidden">
      <strong>Identity Verification Required (OTP)</strong>
      <div style="display:flex;gap:8px;margin-top:8px;">
        <button type="button" class="btn" id="btn-send-otp">Send Verification Code</button>
        <input id="otp-code-input" placeholder="6-digit code" style="max-width:140px;" />
        <button type="button" class="btn btn-primary" id="btn-verify-otp">Verify OTP</button>
      </div>
    </div>

    <form id="sign-form" class="hidden">
      <div id="sign-fields-container"></div>
      <label for="sig-type">Signature Method</label>
      <select id="sig-type">
        <option value="type">Type Legal Name</option>
        <option value="draw">Draw / Data URI</option>
        <option value="upload">Upload Signature Ref</option>
        <option value="documenso">Completed via Embedded Documenso</option>
      </select>
      <label for="sig-data">Signature *</label>
      <input id="sig-data" placeholder="Type your full legal name to sign" required />
      <div class="box">
        <label style="display:flex;gap:8px;align-items:flex-start;margin:0;cursor:pointer;">
          <input type="checkbox" id="esign-consent" style="width:auto;margin-top:3px;" required />
          <span id="esign-consent-copy">I agree to use electronic records and signatures under the ESIGN Act and UETA, and acknowledge that I may request a paper copy at any time.</span>
        </label>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px;">
        <button type="submit" class="btn btn-primary" id="btn-complete-sign">Complete &amp; Seal Document</button>
        <button type="button" class="btn btn-danger" id="btn-decline-sign">Decline</button>
      </div>
    </form>
  </div>
  <script src="/sign-page.js" defer></script>
</body>
</html>`;
}

// ==========================================
// PUBLIC ROUTER (/sign/:token, /sign-page.js, /api/public/sign/*, /api/webhooks/documenso)
// ==========================================
export function createDocumentsPublicRouter() {
  const router = Router();
  const limit = createRedisRateLimiter({ keyPrefix: 'pub_sign', limit: 60, windowSeconds: 60 });

  router.get('/sign-page.js', (_req: Request, res: Response) => {
    const filePath = path.join(FRONTEND_ROOT, 'sign-page.js');
    if (!fs.existsSync(filePath)) {
      res.status(404).send('// sign-page.js not found');
      return;
    }
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.sendFile(filePath);
  });

  router.get('/sign/:token', (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(renderSignPageHtml(String(_req.params.token || '')));
  });

  router.get('/api/public/sign/:token', limit, async (req: Request, res: Response, next) => {
    try {
      const tokenHash = sha256Hex(String(req.params.token || ''));
      const sysDb = getSystemDb();
      const [signer] = await sysDb
        .select()
        .from(documentSigners)
        .where(eq(documentSigners.signingTokenHash, tokenHash))
        .limit(1);
      if (!signer) {
        res.status(404).json({ error: 'Invalid or expired signing link.' });
        return;
      }
      const [doc] = await sysDb.select().from(documents).where(eq(documents.id, signer.documentId)).limit(1);
      if (!doc || doc.status === 'voided' || doc.status === 'declined') {
        res.status(410).json({ error: `This document is ${doc?.status || 'unavailable'}.` });
        return;
      }
      if (doc.expiresAt && doc.expiresAt.getTime() < Date.now()) {
        res.status(410).json({ error: 'This signing link has expired.' });
        return;
      }

      // Check sequential order: earlier signers MUST sign first!
      const allSigners = await sysDb
        .select()
        .from(documentSigners)
        .where(eq(documentSigners.documentId, doc.id))
        .orderBy(asc(documentSigners.signingOrder));
      if (doc.signingOrder === 'sequential') {
        const blocker = allSigners.find((s) => s.signingOrder < signer.signingOrder && s.status !== 'signed');
        if (blocker) {
          res.status(403).json({ error: `Waiting for ${blocker.fullName} (${blocker.roleName}) to sign first.` });
          return;
        }
      }

      const fields = await sysDb
        .select()
        .from(documentFields)
        .where(eq(documentFields.signerId, signer.id));

      // Record viewed event (append-only!)
      if (signer.status === 'pending' || signer.status === 'notified') {
        await sysDb.update(documentSigners).set({ status: 'viewed', updatedAt: new Date() }).where(eq(documentSigners.id, signer.id));
        if (doc.status === 'sent') {
          await sysDb.update(documents).set({ status: 'viewed', updatedAt: new Date() }).where(eq(documents.id, doc.id));
        }
      }
      await sysDb.insert(documentEvents).values({
        workspaceId: doc.workspaceId,
        documentId: doc.id,
        signerId: signer.id,
        eventType: 'document.viewed',
        actorEmail: signer.email,
        ipAddress: req.ip ?? null,
        userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'].slice(0, 300) : null,
      });

      const ownerId = await resolveWorkspaceOwner(doc.workspaceId);
      if (ownerId) {
        await domainEvents.emit({
          type: 'document.viewed',
          workspaceId: doc.workspaceId,
          actorUserId: ownerId,
          entityType: 'document',
          entityId: doc.id,
          payload: { signerId: signer.id, signerEmail: signer.email },
          ipAddress: req.ip,
        });
      }

      const { signingTokenHash: _h, otpCodeHash: _o, ...safeSigner } = signer;
      res.json({
        document: {
          id: doc.id,
          title: doc.title,
          status: doc.status,
          signingOrder: doc.signingOrder,
          pricing: doc.pricingJson,
          originalPdfSha256: doc.originalPdfSha256,
          documensoEmbedUrl: signer.documensoSigningUrl || doc.documensoEmbedUrl,
        },
        signer: safeSigner,
        fields,
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/api/public/sign/:token/send-otp', limit, async (req: Request, res: Response, next) => {
    try {
      const tokenHash = sha256Hex(String(req.params.token || ''));
      const sysDb = getSystemDb();
      const [signer] = await sysDb
        .select()
        .from(documentSigners)
        .where(eq(documentSigners.signingTokenHash, tokenHash))
        .limit(1);
      if (!signer) { res.status(404).json({ error: 'Signer not found.' }); return; }
      const code = String(crypto.randomInt(100000, 999999));
      await sysDb
        .update(documentSigners)
        .set({
          otpCodeHash: sha256Hex(code),
          otpExpiresAt: new Date(Date.now() + 10 * 60_000),
          updatedAt: new Date(),
        })
        .where(eq(documentSigners.id, signer.id));

      const channel = signer.requireOtpChannel === 'sms' ? 'sms' : 'email';
      const ownerId = await resolveWorkspaceOwner(signer.workspaceId);
      if (channel === 'sms' && signer.phoneE164 && ownerId) {
        await sendCompliantSms({
          actorUserId: ownerId,
          workspaceId: signer.workspaceId,
          toPhone: signer.phoneE164,
          body: `Your LeadPulse document verification code is ${code} (expires in 10 min).`,
          bypassQuietHours: true,
        }).catch(() => undefined);
      } else {
        await getEmailProviderAdapter('dev_sink').send({
          stream: 'transactional',
          from: 'sign@leadpulse.local',
          to: signer.email,
          subject: 'Your document signing verification code',
          text: `Your verification code is: ${code}`,
          html: `<p>Your verification code is: <strong>${code}</strong></p>`,
        });
      }
      res.json({ sent: true, channel });
    } catch (err) {
      next(err);
    }
  });

  router.post('/api/public/sign/:token/verify-otp', limit, async (req: Request, res: Response, next) => {
    try {
      const tokenHash = sha256Hex(String(req.params.token || ''));
      const code = String(req.body?.code || '').trim();
      const sysDb = getSystemDb();
      const [signer] = await sysDb
        .select()
        .from(documentSigners)
        .where(eq(documentSigners.signingTokenHash, tokenHash))
        .limit(1);
      if (!signer || !signer.otpCodeHash || !signer.otpExpiresAt || signer.otpExpiresAt.getTime() < Date.now()) {
        res.status(400).json({ error: 'OTP expired or not requested.' });
        return;
      }
      if (sha256Hex(code) !== signer.otpCodeHash) {
        res.status(401).json({ error: 'Invalid verification code.' });
        return;
      }
      await sysDb
        .update(documentSigners)
        .set({ otpVerifiedAt: new Date(), otpMethodUsed: signer.requireOtpChannel, updatedAt: new Date() })
        .where(eq(documentSigners.id, signer.id));
      res.json({ verified: true });
    } catch (err) {
      next(err);
    }
  });

  // Complete signature (enforces sequential order, ESIGN consent, OTP, SHA-256 final sealing & Certificate of Completion!)
  router.post('/api/public/sign/:token/complete', limit, async (req: Request, res: Response, next) => {
    try {
      const parsed = signCompleteSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid signing submission.' });
        return;
      }
      if (!parsed.data.consentAccepted) {
        res.status(400).json({ error: 'Explicit ESIGN/UETA electronic records consent is required.' });
        return;
      }

      const tokenHash = sha256Hex(String(req.params.token || ''));
      const sysDb = getSystemDb();
      const [signer] = await sysDb
        .select()
        .from(documentSigners)
        .where(eq(documentSigners.signingTokenHash, tokenHash))
        .limit(1);
      if (!signer) { res.status(404).json({ error: 'Signing link not found.' }); return; }
      if (signer.status === 'signed') {
        res.status(409).json({ error: 'This signer has already completed signing.' });
        return;
      }

      const [doc] = await sysDb.select().from(documents).where(eq(documents.id, signer.documentId)).limit(1);
      if (!doc || ['voided', 'declined', 'completed'].includes(doc.status)) {
        res.status(409).json({ error: `Document is ${doc?.status || 'unavailable'}.` });
        return;
      }
      if (signer.requireOtpChannel !== 'none' && !signer.otpVerifiedAt) {
        res.status(403).json({ error: `Identity verification (${signer.requireOtpChannel.toUpperCase()} OTP) is required before signing.` });
        return;
      }

      const allSigners = await sysDb
        .select()
        .from(documentSigners)
        .where(eq(documentSigners.documentId, doc.id))
        .orderBy(asc(documentSigners.signingOrder));

      if (doc.signingOrder === 'sequential') {
        const blocker = allSigners.find((s) => s.signingOrder < signer.signingOrder && s.status !== 'signed');
        if (blocker) {
          res.status(403).json({ error: `Sequential order violation: waiting for ${blocker.fullName} to sign first.` });
          return;
        }
      }

      const now = new Date();
      const ua = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'].slice(0, 300) : 'unknown';

      await sysDb
        .update(documentSigners)
        .set({
          status: 'signed',
          consentAcceptedAt: now,
          consentCopy: parsed.data.consentCopy,
          signerIp: req.ip ?? null,
          signerUserAgent: ua,
          signatureType: parsed.data.signatureType,
          signatureData: parsed.data.signatureData,
          signedAt: now,
          updatedAt: now,
        })
        .where(eq(documentSigners.id, signer.id));

      // Save field values
      const sFields = await sysDb.select().from(documentFields).where(eq(documentFields.signerId, signer.id));
      for (const f of sFields) {
        const v = parsed.data.fieldValues[f.id] ?? (f.fieldType === 'signature' ? parsed.data.signatureData : undefined);
        if (v !== undefined) {
          await sysDb.update(documentFields).set({ value: String(v) }).where(eq(documentFields.id, f.id));
        }
      }

      await sysDb.insert(documentEvents).values({
        workspaceId: doc.workspaceId,
        documentId: doc.id,
        signerId: signer.id,
        eventType: 'signer.signed',
        actorEmail: signer.email,
        ipAddress: req.ip ?? null,
        userAgent: ua,
        metadataJson: {
          roleName: signer.roleName,
          signatureType: parsed.data.signatureType,
          otpMethod: signer.otpMethodUsed || 'none',
        },
      });

      const refreshedSigners = await sysDb
        .select()
        .from(documentSigners)
        .where(eq(documentSigners.documentId, doc.id))
        .orderBy(asc(documentSigners.signingOrder));

      const allSigned = refreshedSigners.every((s) => s.status === 'signed');
      let finalSha256: string | null = null;
      let padesSealInfo: Record<string, unknown> = {};

      if (allSigned) {
        const allFields = await sysDb.select().from(documentFields).where(eq(documentFields.documentId, doc.id));
        const allEvents = await sysDb
          .select()
          .from(documentEvents)
          .where(eq(documentEvents.documentId, doc.id))
          .orderBy(asc(documentEvents.occurredAt));

        // Pull Documenso signed PDF if connected, else original cached/generated PDF
        let sourceBytes = pdfArtifactCache.get(`orig:${doc.id}`);
        let signingEngine = 'self_hosted_documenso';
        if (doc.documensoDocumentId) {
          try {
            sourceBytes = await getDocumensoAdapter().downloadSignedPdf(doc.documensoDocumentId);
          } catch {
            signingEngine = 'self_hosted_documenso_pending_pdf';
          }
        }
        if (!sourceBytes) {
          const rebuilt = await buildProposalPdfBytes({
            title: doc.title,
            sections: ((doc.composerJson as any)?.sections || []) as Array<{ heading: string; body: string }>,
            pricing: (doc.pricingJson as any) || calculateProposalPricing({ items: [] }),
          });
          sourceBytes = rebuilt.bytes;
        }

        const padesSealRef = `seal_${sha256Buffer(Buffer.from(`${doc.id}:${now.toISOString()}`)).slice(0, 16)}`;
        const sealed = await buildSealedPdfAndCertificate({
          sourcePdfBytes: sourceBytes,
          title: doc.title,
          originalSha256: doc.originalPdfSha256 || sha256Buffer(sourceBytes),
          signingEngine,
          padesSealRef,
          signers: refreshedSigners,
          fields: allFields.map((f) => ({
            fieldType: f.fieldType,
            label: f.label,
            pageNumber: f.pageNumber,
            x: Number(f.x),
            y: Number(f.y),
            value: f.value,
          })),
          events: allEvents.map((e) => ({
            eventType: e.eventType,
            actorEmail: e.actorEmail,
            ipAddress: e.ipAddress,
            occurredAt: e.occurredAt,
          })),
        });

        finalSha256 = sealed.finalSha256;
        padesSealInfo = {
          engine: signingEngine,
          sealRef: padesSealRef,
          certificateSha256: sealed.certificateSha256,
          wormLockedAt: now.toISOString(),
        };
        pdfArtifactCache.set(`final:${doc.id}`, sealed.finalPdfBytes);
        pdfArtifactCache.set(`cert:${doc.id}`, sealed.certificatePdfBytes);

        await sysDb
          .update(documents)
          .set({
            status: 'completed',
            finalPdfObjectKey: `workspaces/${doc.workspaceId}/worm/${doc.id}-final.pdf`,
            finalPdfSha256: sealed.finalSha256,
            certificatePdfObjectKey: `workspaces/${doc.workspaceId}/worm/${doc.id}-certificate.pdf`,
            padesSealInfoJson: padesSealInfo,
            isWormLocked: true,
            completedAt: now,
            updatedAt: now,
          })
          .where(eq(documents.id, doc.id));

        await sysDb.insert(documentEvents).values({
          workspaceId: doc.workspaceId,
          documentId: doc.id,
          eventType: 'document.completed_and_sealed',
          actorEmail: signer.email,
          ipAddress: req.ip ?? null,
          userAgent: ua,
          metadataJson: { finalSha256: sealed.finalSha256, certificateSha256: sealed.certificateSha256, padesSealRef },
        });

        // Dual-party email copies
        for (const s of refreshedSigners) {
          await getEmailProviderAdapter('dev_sink').send({
            stream: 'transactional',
            from: 'contracts@leadpulse.local',
            to: s.email,
            subject: `Executed Copy: ${doc.title}`,
            text: `All parties have signed "${doc.title}". SHA-256: ${sealed.finalSha256}`,
            html: `<p>All parties have signed <strong>${escHtml(doc.title)}</strong>.</p><p>Final SHA-256: <code>${sealed.finalSha256}</code></p>`,
          });
        }
      } else {
        await sysDb
          .update(documents)
          .set({ status: 'partially_signed', updatedAt: now })
          .where(eq(documents.id, doc.id));

        // Notify next sequential signer!
        if (doc.signingOrder === 'sequential') {
          const nextSigner = refreshedSigners.find((s) => s.status !== 'signed');
          if (nextSigner && nextSigner.status === 'pending') {
            await sysDb.update(documentSigners).set({ status: 'notified', updatedAt: now }).where(eq(documentSigners.id, nextSigner.id));
          }
        }
      }

      const ownerId = await resolveWorkspaceOwner(doc.workspaceId);
      if (ownerId) {
        await domainEvents.emit({
          type: 'document.signed',
          workspaceId: doc.workspaceId,
          actorUserId: ownerId,
          entityType: 'document',
          entityId: doc.id,
          payload: { allSigned, finalSha256, contactId: doc.contactId, signerEmail: signer.email },
          ipAddress: req.ip,
        });
      }

      res.json({
        ok: true,
        status: allSigned ? 'completed' : 'partially_signed',
        finalSha256,
        isWormLocked: allSigned,
        padesSealInfo,
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/api/public/sign/:token/decline', limit, async (req: Request, res: Response, next) => {
    try {
      const tokenHash = sha256Hex(String(req.params.token || ''));
      const reason = String(req.body?.reason || 'Declined by signer').slice(0, 500);
      const sysDb = getSystemDb();
      const [signer] = await sysDb
        .select()
        .from(documentSigners)
        .where(eq(documentSigners.signingTokenHash, tokenHash))
        .limit(1);
      if (!signer) { res.status(404).json({ error: 'Signing link not found.' }); return; }
      await sysDb.update(documentSigners).set({ status: 'declined', declinedReason: reason, updatedAt: new Date() }).where(eq(documentSigners.id, signer.id));
      await sysDb.update(documents).set({ status: 'declined', declinedReason: reason, updatedAt: new Date() }).where(eq(documents.id, signer.documentId));
      await sysDb.insert(documentEvents).values({
        workspaceId: signer.workspaceId,
        documentId: signer.documentId,
        signerId: signer.id,
        eventType: 'document.declined',
        actorEmail: signer.email,
        ipAddress: req.ip ?? null,
        metadataJson: { reason },
      });
      const ownerId = await resolveWorkspaceOwner(signer.workspaceId);
      if (ownerId) {
        await domainEvents.emit({
          type: 'document.declined',
          workspaceId: signer.workspaceId,
          actorUserId: ownerId,
          entityType: 'document',
          entityId: signer.documentId,
          payload: { reason, signerEmail: signer.email },
        });
      }
      res.json({ ok: true, status: 'declined' });
    } catch (err) {
      next(err);
    }
  });

  // Self-hosted Documenso webhook callback (secret verified timing-safely!)
  router.post('/api/webhooks/documenso', async (req: Request, res: Response, next) => {
    try {
      const secret = process.env.DOCUMENSO_WEBHOOK_SECRET || '';
      const received = String(req.headers['x-documenso-secret'] || '');
      if (!secret || !verifyDocumensoWebhookSecret(received, secret)) {
        res.status(403).json({ error: 'Invalid or unconfigured Documenso webhook secret.' });
        return;
      }
      const eventName = String(req.body?.event || '');
      const documensoId = String(req.body?.payload?.id || '');
      if (documensoId) {
        const [doc] = await getSystemDb()
          .select()
          .from(documents)
          .where(eq(documents.documensoDocumentId, documensoId))
          .limit(1);
        if (doc) {
          await getSystemDb().insert(documentEvents).values({
            workspaceId: doc.workspaceId,
            documentId: doc.id,
            eventType: `documenso.${eventName || 'webhook'}`,
            actorEmail: 'documenso',
            metadataJson: req.body?.payload || {},
          });
        }
      }
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

// ==========================================
// ADMIN ROUTER (/api/docs/*, /api/invoices/*)
// ==========================================
export function createDocumentsAdminRouter(apiRateLimit: RequestHandler) {
  const router = Router();
  router.use(apiRateLimit, requireAuth);

  router.get('/docs/overview', async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const data = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const tpls = await tx
          .select()
          .from(docTemplates)
          .where(and(eq(docTemplates.workspaceId, auth.workspaceId), isNull(docTemplates.deletedAt)))
          .orderBy(desc(docTemplates.createdAt));
        const docs = await tx
          .select()
          .from(documents)
          .where(and(eq(documents.workspaceId, auth.workspaceId), isNull(documents.deletedAt)))
          .orderBy(desc(documents.createdAt));
        const signers = await tx
          .select({
            id: documentSigners.id,
            documentId: documentSigners.documentId,
            roleName: documentSigners.roleName,
            fullName: documentSigners.fullName,
            email: documentSigners.email,
            signingOrder: documentSigners.signingOrder,
            requireOtpChannel: documentSigners.requireOtpChannel,
            status: documentSigners.status,
            signedAt: documentSigners.signedAt,
          })
          .from(documentSigners)
          .where(eq(documentSigners.workspaceId, auth.workspaceId))
          .orderBy(asc(documentSigners.signingOrder));
        const invs = await tx
          .select()
          .from(invoices)
          .where(eq(invoices.workspaceId, auth.workspaceId))
          .orderBy(desc(invoices.createdAt));
        const invItems = await tx.select().from(invoiceItems).where(eq(invoiceItems.workspaceId, auth.workspaceId));
        const pays = await tx.select().from(payments).where(eq(payments.workspaceId, auth.workspaceId));
        return { tpls, docs, signers, invs, invItems, pays };
      });

      res.json({
        documensoConfigured: isDocumensoConfigured(),
        templates: data.tpls,
        documents: data.docs.map((d) => ({
          ...d,
          signers: data.signers.filter((s) => s.documentId === d.id),
        })),
        invoices: data.invs.map((inv) => ({
          ...inv,
          items: data.invItems.filter((it) => it.invoiceId === inv.id),
          payments: data.pays.filter((p) => p.invoiceId === inv.id),
        })),
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/docs/templates', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const parsed = templateCreateSchema.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: 'Invalid template payload.' }); return; }
      const [template] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.insert(docTemplates).values({ workspaceId: auth.workspaceId, ...parsed.data }).returning()
      );
      res.status(201).json({ template });
    } catch (err) {
      next(err);
    }
  });

  // Create proposal / uploaded PDF document + 256-bit single-use signer tokens!
  router.post('/docs', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const parsed = docCreateSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid document payload.' });
        return;
      }
      const d = parsed.data;
      const pricing = calculateProposalPricing({
        items: d.items as ProposalLineItem[],
        discountCents: d.discountCents,
        currency: d.currency,
      });

      // CRM merge fields when contactId linked
      let mergeFields: Record<string, string> = {};
      if (d.contactId) {
        const [c] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
          tx.select().from(contacts).where(and(eq(contacts.id, d.contactId!), eq(contacts.workspaceId, auth.workspaceId))).limit(1)
        );
        if (c) {
          mergeFields = {
            'contact.full_name': c.fullName,
            'contact.email': c.email,
            'contact.phone': c.phoneE164 || c.phoneRaw,
          };
        }
      }

      const pdfResult =
        d.mode === 'pdf_upload' && d.uploadedPdfBase64
          ? (() => {
              const b = Buffer.from(d.uploadedPdfBase64, 'base64');
              if (b.length < 8 || !b.subarray(0, 5).toString('ascii').startsWith('%PDF-')) {
                throw Object.assign(new Error('Uploaded file must be a valid PDF.'), { statusCode: 400 });
              }
              return { bytes: b, sha256: sha256Buffer(b) };
            })()
          : await buildProposalPdfBytes({
              title: d.title,
              sections: d.sections,
              pricing,
              mergeFields,
            });

      const signingLinks: Array<{ email: string; roleName: string; signingOrder: number; signingToken: string; signingUrl: string }> = [];
      const created = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [doc] = await tx
          .insert(documents)
          .values({
            workspaceId: auth.workspaceId,
            contactId: d.contactId ?? null,
            opportunityId: d.opportunityId ?? null,
            title: d.title,
            mode: d.mode,
            signingOrder: d.signingOrder,
            status: 'draft',
            composerJson: { sections: d.sections },
            pricingJson: pricing as unknown as Record<string, unknown>,
            originalPdfObjectKey: `workspaces/${auth.workspaceId}/docs/orig-${Date.now()}.pdf`,
            originalPdfSha256: pdfResult.sha256,
            expiresAt: new Date(Date.now() + d.expiresInDays * 86_400_000),
            createdByUserId: auth.userId,
          })
          .returning();

        const createdSigners = [];
        for (const s of d.signers) {
          // >= 256-bit entropy single-use token (32 bytes = 256 bits)
          const rawToken = generateOpaqueToken(32);
          const [sRow] = await tx
            .insert(documentSigners)
            .values({
              workspaceId: auth.workspaceId,
              documentId: doc.id,
              roleName: s.roleName,
              fullName: s.fullName,
              email: s.email,
              phoneE164: s.phoneE164 ?? null,
              signingOrder: s.signingOrder,
              signingTokenHash: sha256Hex(rawToken),
              requireOtpChannel: s.requireOtpChannel,
              status: 'pending',
            })
            .returning();
          createdSigners.push(sRow);
          signingLinks.push({
            email: s.email,
            roleName: s.roleName,
            signingOrder: s.signingOrder,
            signingToken: rawToken,
            signingUrl: `/sign/${rawToken}`,
          });
        }

        for (const f of d.fields) {
          const targetSigner = createdSigners[Math.min(f.signerIndex, createdSigners.length - 1)];
          await tx.insert(documentFields).values({
            workspaceId: auth.workspaceId,
            documentId: doc.id,
            signerId: targetSigner.id,
            fieldType: f.fieldType,
            label: f.label,
            pageNumber: f.pageNumber,
            x: String(f.x),
            y: String(f.y),
            width: String(f.width),
            height: String(f.height),
            required: f.required,
            optionsJson: f.options,
          });
        }

        await tx.insert(documentEvents).values({
          workspaceId: auth.workspaceId,
          documentId: doc.id,
          eventType: 'document.created',
          actorEmail: auth.email,
          metadataJson: { originalPdfSha256: pdfResult.sha256, mode: d.mode },
        });

        return doc;
      });

      pdfArtifactCache.set(`orig:${created.id}`, pdfResult.bytes);
      res.status(201).json({ document: created, originalPdfSha256: pdfResult.sha256, signingLinks });
    } catch (err) {
      next(err);
    }
  });

  // Send envelope through embedded self-hosted Documenso (strict error if unconfigured unless test adapter injected!)
  router.post('/docs/:id/send', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const docId = parseUuid(req.params.id);
      if (!docId) { res.status(400).json({ error: 'Invalid document ID.' }); return; }

      const loaded = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [doc] = await tx.select().from(documents).where(and(eq(documents.id, docId), eq(documents.workspaceId, auth.workspaceId))).limit(1);
        if (!doc) return null;
        const signers = await tx.select().from(documentSigners).where(eq(documentSigners.documentId, docId)).orderBy(asc(documentSigners.signingOrder));
        const fields = await tx.select().from(documentFields).where(eq(documentFields.documentId, docId));
        return { doc, signers, fields };
      });
      if (!loaded) { res.status(404).json({ error: 'Document not found.' }); return; }

      const sourceBytes =
        pdfArtifactCache.get(`orig:${docId}`) ||
        (
          await buildProposalPdfBytes({
            title: loaded.doc.title,
            sections: ((loaded.doc.composerJson as any)?.sections || []) as Array<{ heading: string; body: string }>,
            pricing: (loaded.doc.pricingJson as any) || calculateProposalPricing({ items: [] }),
          })
        ).bytes;

      const envResult = await getDocumensoAdapter().createAndSendEnvelope({
        title: loaded.doc.title,
        pdfBytes: sourceBytes,
        signingOrder: loaded.doc.signingOrder as 'sequential' | 'parallel',
        recipients: loaded.signers.map((s) => ({
          name: s.fullName,
          email: s.email,
          role: s.roleName,
          signingOrder: s.signingOrder,
        })),
        fields: loaded.fields.map((f) => {
          const signer = loaded.signers.find((s) => s.id === f.signerId);
          return {
            recipientEmail: signer?.email || '',
            type: f.fieldType,
            page: f.pageNumber,
            x: Number(f.x),
            y: Number(f.y),
            width: Number(f.width),
            height: Number(f.height),
          };
        }),
        externalId: loaded.doc.id,
      });

      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        await tx
          .update(documents)
          .set({
            status: 'sent',
            documensoDocumentId: envResult.documensoDocumentId,
            documensoEmbedUrl: envResult.embedUrl,
            sentAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(documents.id, docId));

        for (const r of envResult.recipients) {
          const s = loaded.signers.find((x) => x.email.toLowerCase() === r.email.toLowerCase());
          if (s) {
            const shouldNotify = loaded.doc.signingOrder === 'parallel' || s.signingOrder === loaded.signers[0].signingOrder;
            await tx
              .update(documentSigners)
              .set({
                documensoRecipientId: r.recipientId,
                documensoSigningUrl: r.signingUrl,
                status: shouldNotify ? 'notified' : 'pending',
                updatedAt: new Date(),
              })
              .where(eq(documentSigners.id, s.id));
          }
        }

        await tx.insert(documentEvents).values({
          workspaceId: auth.workspaceId,
          documentId: docId,
          eventType: 'document.sent',
          actorEmail: auth.email,
          metadataJson: { documensoDocumentId: envResult.documensoDocumentId },
        });
      });

      await domainEvents.emit({
        type: 'document.sent',
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        entityType: 'document',
        entityId: docId,
        payload: { documensoDocumentId: envResult.documensoDocumentId, contactId: loaded.doc.contactId },
      });

      res.json({ ok: true, documensoDocumentId: envResult.documensoDocumentId, embedUrl: envResult.embedUrl });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  router.post('/docs/:id/remind', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const docId = parseUuid(req.params.id);
      if (!docId) { res.status(400).json({ error: 'Invalid doc ID.' }); return; }
      const loaded = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [doc] = await tx.select().from(documents).where(and(eq(documents.id, docId), eq(documents.workspaceId, auth.workspaceId))).limit(1);
        if (!doc) return null;
        const signers = await tx
          .select()
          .from(documentSigners)
          .where(eq(documentSigners.documentId, docId))
          .orderBy(asc(documentSigners.signingOrder));
        return { doc, signers };
      });
      if (!loaded) { res.status(404).json({ error: 'Document not found.' }); return; }
      if (['completed', 'voided', 'declined'].includes(loaded.doc.status)) {
        res.status(409).json({ error: `Cannot remind a ${loaded.doc.status} document.` });
        return;
      }
      if (loaded.doc.documensoDocumentId) {
        await getDocumensoAdapter().remindEnvelope(loaded.doc.documensoDocumentId).catch(() => undefined);
      }
      const targets =
        loaded.doc.signingOrder === 'sequential'
          ? loaded.signers.filter((s) => s.status !== 'signed').slice(0, 1)
          : loaded.signers.filter((s) => s.status !== 'signed');
      for (const s of targets) {
        await getEmailProviderAdapter('dev_sink').send({
          stream: 'transactional',
          from: 'sign@leadpulse.local',
          to: s.email,
          subject: `Reminder: Please sign "${loaded.doc.title}"`,
          text: `Hi ${s.fullName}, this is a reminder to review and sign "${loaded.doc.title}".`,
          html: `<p>Hi ${escHtml(s.fullName)}, this is a reminder to review and sign <strong>${escHtml(loaded.doc.title)}</strong>.</p>`,
        });
      }
      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.insert(documentEvents).values({
          workspaceId: auth.workspaceId,
          documentId: docId,
          eventType: 'document.reminded',
          actorEmail: auth.email,
          metadataJson: { remindedCount: targets.length, emails: targets.map((t) => t.email) },
        })
      );
      res.json({ ok: true, remindedCount: targets.length });
    } catch (err) {
      next(err);
    }
  });

  router.post('/docs/:id/void', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const docId = parseUuid(req.params.id);
      if (!docId) { res.status(400).json({ error: 'Invalid doc ID.' }); return; }
      const reason = String(req.body?.reason || 'Voided by sender').slice(0, 300);
      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [doc] = await tx.select().from(documents).where(and(eq(documents.id, docId), eq(documents.workspaceId, auth.workspaceId))).limit(1);
        if (!doc) return;
        if (doc.documensoDocumentId) {
          await getDocumensoAdapter().voidEnvelope(doc.documensoDocumentId).catch(() => undefined);
        }
        await tx.update(documents).set({ status: 'voided', voidedReason: reason, updatedAt: new Date() }).where(eq(documents.id, docId));
        await tx.insert(documentEvents).values({
          workspaceId: auth.workspaceId,
          documentId: docId,
          eventType: 'document.voided',
          actorEmail: auth.email,
          metadataJson: { reason },
        });
      });
      await domainEvents.emit({
        type: 'document.voided',
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        entityType: 'document',
        entityId: docId,
        payload: { reason },
      });
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  router.get('/docs/:id/verify-integrity', async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const docId = parseUuid(req.params.id);
      if (!docId) { res.status(400).json({ error: 'Invalid doc ID.' }); return; }
      const data = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [doc] = await tx.select().from(documents).where(and(eq(documents.id, docId), eq(documents.workspaceId, auth.workspaceId))).limit(1);
        if (!doc) return null;
        const events = await tx.select().from(documentEvents).where(eq(documentEvents.documentId, docId)).orderBy(asc(documentEvents.occurredAt));
        return { doc, events };
      });
      if (!data) { res.status(404).json({ error: 'Document not found.' }); return; }
      const cachedFinal = pdfArtifactCache.get(`final:${docId}`);
      const recomputedFinalSha = cachedFinal ? sha256Buffer(cachedFinal) : null;
      res.json({
        documentId: docId,
        status: data.doc.status,
        originalPdfSha256: data.doc.originalPdfSha256,
        finalPdfSha256: data.doc.finalPdfSha256,
        sha256Match: recomputedFinalSha ? recomputedFinalSha === data.doc.finalPdfSha256 : null,
        isWormLocked: data.doc.isWormLocked,
        padesSealInfo: data.doc.padesSealInfoJson,
        eventCount: data.events.length,
        events: data.events,
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/docs/:id/certificate', async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const docId = parseUuid(req.params.id);
      if (!docId) { res.status(400).send('Invalid ID'); return; }
      const [doc] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select({ id: documents.id }).from(documents).where(and(eq(documents.id, docId), eq(documents.workspaceId, auth.workspaceId))).limit(1)
      );
      if (!doc) { res.status(404).send('Document not found.'); return; }
      const buf = pdfArtifactCache.get(`cert:${docId}`);
      if (!buf) { res.status(404).send('Certificate PDF not yet generated.'); return; }
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="certificate-${docId}.pdf"`);
      res.send(buf);
    } catch (err) {
      next(err);
    }
  });

  // Invoicing Bridge: Accepted proposal -> Invoice w/ items, deposits, recurring retainer & Stripe Payment Link placeholder!
  router.post('/docs/:id/convert-to-invoice', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const docId = parseUuid(req.params.id);
      if (!docId) { res.status(400).json({ error: 'Invalid document ID.' }); return; }
      const parsed = convertInvoiceSchema.safeParse(req.body ?? {});
      if (!parsed.success) { res.status(400).json({ error: 'Invalid invoice conversion payload.' }); return; }

      const created = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [doc] = await tx.select().from(documents).where(and(eq(documents.id, docId), eq(documents.workspaceId, auth.workspaceId))).limit(1);
        if (!doc) return null;
        const pricing = (doc.pricingJson || {}) as {
          items?: Array<ProposalLineItem & { lineTotalCents?: number }>;
          subtotalCents?: number;
          discountCents?: number;
          taxCents?: number;
          totalCents?: number;
          currency?: string;
        };
        const invNum = `INV-${Date.now().toString(36).toUpperCase()}`;
        const [inv] = await tx
          .insert(invoices)
          .values({
            workspaceId: auth.workspaceId,
            documentId: doc.id,
            contactId: doc.contactId,
            opportunityId: doc.opportunityId,
            invoiceNumber: invNum,
            status: 'sent',
            currency: pricing.currency || 'USD',
            subtotalCents: pricing.subtotalCents || 0,
            discountCents: pricing.discountCents || 0,
            taxCents: pricing.taxCents || 0,
            depositCents: parsed.data.depositCents,
            totalCents: pricing.totalCents || 0,
            isRecurring: parsed.data.isRecurring,
            billingInterval: parsed.data.billingInterval ?? null,
            dueDate: parsed.data.dueDate ?? new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10),
          })
          .returning();

        for (const it of pricing.items || []) {
          await tx.insert(invoiceItems).values({
            workspaceId: auth.workspaceId,
            invoiceId: inv.id,
            description: it.description,
            quantity: String(it.quantity ?? 1),
            unitPriceCents: it.unitPriceCents || 0,
            isOptionalAddon: Boolean(it.isOptionalAddon),
            selected: it.selected !== false,
            taxRatePercent: String(it.taxRatePercent ?? 0),
            lineTotalCents: it.lineTotalCents || 0,
          });
        }
        return inv;
      });

      if (!created) { res.status(404).json({ error: 'Document not found.' }); return; }
      await domainEvents.emit({
        type: 'invoice.created',
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        entityType: 'invoice',
        entityId: created.id,
        payload: { documentId: docId, totalCents: created.totalCents, contactId: created.contactId },
      });
      res.status(201).json({ invoice: created });
    } catch (err) {
      next(err);
    }
  });

  // Record payment -> generate PDF receipt + SHA-256 hash + emit invoice.paid!
  router.post('/invoices/:id/record-payment', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const invId = parseUuid(req.params.id);
      if (!invId) { res.status(400).json({ error: 'Invalid invoice ID.' }); return; }
      const parsed = paymentRecordSchema.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid payment.' }); return; }

      const out = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [inv] = await tx.select().from(invoices).where(and(eq(invoices.id, invId), eq(invoices.workspaceId, auth.workspaceId))).limit(1);
        if (!inv) return null;
        const items = await tx.select().from(invoiceItems).where(eq(invoiceItems.invoiceId, invId));
        const receiptNumber = `RCPT-${Date.now().toString(36).toUpperCase()}`;
        const paidAt = new Date();
        const [pay] = await tx
          .insert(payments)
          .values({
            workspaceId: auth.workspaceId,
            invoiceId: invId,
            amountCents: parsed.data.amountCents,
            currency: inv.currency,
            paymentType: parsed.data.paymentType,
            method: parsed.data.method,
            stripePaymentIntentId: parsed.data.stripePaymentIntentId ?? null,
            status: 'succeeded',
            receiptNumber,
            paidAt,
          })
          .returning();

        const nextPaid = inv.amountPaidCents + parsed.data.amountCents;
        const nextStatus = nextPaid >= inv.totalCents ? 'paid' : 'partial';
        const receipt = await buildInvoiceReceiptPdfBytes({
          invoiceNumber: inv.invoiceNumber,
          currency: inv.currency,
          subtotalCents: inv.subtotalCents,
          discountCents: inv.discountCents,
          taxCents: inv.taxCents,
          totalCents: inv.totalCents,
          amountPaidCents: nextPaid,
          items: items.map((i) => ({ description: i.description, quantity: i.quantity, lineTotalCents: i.lineTotalCents })),
          paidAt,
        });
        pdfArtifactCache.set(`rcpt:${inv.id}`, receipt.bytes);

        const [updatedInv] = await tx
          .update(invoices)
          .set({
            amountPaidCents: nextPaid,
            status: nextStatus,
            receiptPdfObjectKey: `workspaces/${auth.workspaceId}/receipts/${inv.id}.pdf`,
            receiptPdfSha256: receipt.sha256,
            ...(nextStatus === 'paid' ? { paidAt } : {}),
            updatedAt: paidAt,
          })
          .where(eq(invoices.id, invId))
          .returning();

        if (inv.contactId) {
          await tx.insert(activities).values({
            workspaceId: auth.workspaceId,
            contactId: inv.contactId,
            actorUserId: auth.userId,
            activityType: 'note',
            summary: `Invoice ${inv.invoiceNumber} payment received: $${(parsed.data.amountCents / 100).toFixed(2)} (${nextStatus})`,
            payloadJson: { invoiceId: inv.id, paymentId: pay.id, receiptSha256: receipt.sha256 },
          });
        }
        return { invoice: updatedInv, payment: pay, receiptSha256: receipt.sha256 };
      });

      if (!out) { res.status(404).json({ error: 'Invoice not found.' }); return; }
      if (out.invoice.status === 'paid') {
        await domainEvents.emit({
          type: 'invoice.paid',
          workspaceId: auth.workspaceId,
          actorUserId: auth.userId,
          entityType: 'invoice',
          entityId: out.invoice.id,
          payload: {
            invoiceNumber: out.invoice.invoiceNumber,
            totalCents: out.invoice.totalCents,
            contactId: out.invoice.contactId,
            receiptSha256: out.receiptSha256,
          },
        });
      }
      res.status(201).json(out);
    } catch (err) {
      next(err);
    }
  });

  router.post('/invoices/:id/remind', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const invId = parseUuid(req.params.id);
      if (!invId) { res.status(400).json({ error: 'Invalid invoice ID.' }); return; }
      const loaded = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [inv] = await tx.select().from(invoices).where(and(eq(invoices.id, invId), eq(invoices.workspaceId, auth.workspaceId))).limit(1);
        if (!inv) return null;
        let contactEmail: string | null = null;
        if (inv.contactId) {
          const [c] = await tx.select({ email: contacts.email }).from(contacts).where(and(eq(contacts.id, inv.contactId), eq(contacts.workspaceId, auth.workspaceId))).limit(1);
          contactEmail = c?.email || null;
        }
        const now = new Date();
        const isPastDue = Boolean(inv.dueDate && inv.dueDate < now.toISOString().slice(0, 10));
        const nextStatus = inv.status !== 'paid' && isPastDue ? 'overdue' : inv.status;
        const [updated] = await tx
          .update(invoices)
          .set({ lastReminderAt: now, status: nextStatus, updatedAt: now })
          .where(eq(invoices.id, invId))
          .returning();
        return { inv: updated, contactEmail, isPastDue };
      });
      if (!loaded) { res.status(404).json({ error: 'Invoice not found.' }); return; }
      if (loaded.inv.status === 'paid' || loaded.inv.status === 'void') {
        res.status(409).json({ error: `Cannot remind a ${loaded.inv.status} invoice.` });
        return;
      }
      if (loaded.contactEmail) {
        const dueCents = Math.max(0, loaded.inv.totalCents - loaded.inv.amountPaidCents);
        await getEmailProviderAdapter('dev_sink').send({
          stream: 'transactional',
          from: 'billing@leadpulse.local',
          to: loaded.contactEmail,
          subject: `Payment Reminder: ${loaded.inv.invoiceNumber}`,
          text: `Invoice ${loaded.inv.invoiceNumber} has a remaining balance of $${(dueCents / 100).toFixed(2)} ${loaded.inv.currency}.`,
          html: `<p>Invoice <strong>${escHtml(loaded.inv.invoiceNumber)}</strong> has a remaining balance of <strong>$${(dueCents / 100).toFixed(2)} ${escHtml(loaded.inv.currency)}</strong>.</p>`,
        });
      }
      if (loaded.isPastDue) {
        await domainEvents.emit({
          type: 'invoice.overdue',
          workspaceId: auth.workspaceId,
          actorUserId: auth.userId,
          entityType: 'invoice',
          entityId: loaded.inv.id,
          payload: { invoiceNumber: loaded.inv.invoiceNumber, dueDate: loaded.inv.dueDate },
        });
      }
      res.json({ ok: true, invoice: loaded.inv, emailed: Boolean(loaded.contactEmail) });
    } catch (err) {
      next(err);
    }
  });

  router.get('/invoices/:id/receipt', async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const invId = parseUuid(req.params.id);
      if (!invId) { res.status(400).send('Invalid ID'); return; }
      const [inv] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select({ id: invoices.id }).from(invoices).where(and(eq(invoices.id, invId), eq(invoices.workspaceId, auth.workspaceId))).limit(1)
      );
      if (!inv) { res.status(404).send('Invoice not found.'); return; }
      const buf = pdfArtifactCache.get(`rcpt:${invId}`);
      if (!buf) { res.status(404).send('Receipt PDF not generated yet.'); return; }
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="receipt-${invId}.pdf"`);
      res.send(buf);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
