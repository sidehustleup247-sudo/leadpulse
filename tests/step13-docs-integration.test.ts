import 'dotenv/config';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { closeDb, getSystemDb, withTenantDb } from '../server/src/db/index.js';
import {
  agencies,
  contacts,
  docTemplates,
  documentEvents,
  documentFields,
  documents,
  documentSigners,
  invoiceItems,
  invoices,
  payments,
  users,
  workspaceMemberships,
  workspaces,
} from '../server/src/db/schema.js';
import { hashPassword } from '../server/src/crypto.js';
import { createApp } from '../server/src/app.js';
import { setDocumensoAdapterForTests } from '../server/src/docs/documenso.js';
import { buildProposalPdfBytes, calculateProposalPricing } from '../server/src/docs/pdf-service.js';
import { clearDevSinkEmails, getDevSinkEmails } from '../server/src/email/providers.js';
import { closeRedis } from '../server/src/redis.js';
import { closeQueue } from '../server/src/queue.js';

const HAS_DB = Boolean(process.env.DATABASE_URL && process.env.REDIS_URL);

test(
  'Step 13 Docs & Invoices: RLS (8 tables), append-only events, 2-signer sequential signing + OTP, SHA-256 integrity, Documenso webhook & invoice handoff',
  { skip: !HAS_DB ? 'DATABASE_URL or REDIS_URL not configured' : false },
  async () => {
    const sysDb = getSystemDb();
    const runTag = crypto.randomBytes(4).toString('hex');
    const prevWebhookSecret = process.env.DOCUMENSO_WEBHOOK_SECRET;
    process.env.DOCUMENSO_WEBHOOK_SECRET = `doc_wh_sec_${runTag}`;

    let agencyAId = '';
    let agencyBId = '';
    let userAId = '';
    let userBId = '';
    let server: ReturnType<ReturnType<typeof createApp>['listen']> | null = null;
    const mockCalls: string[] = [];

    const mockSourcePdf = await buildProposalPdfBytes({
      title: `Mock Documenso Envelope ${runTag}`,
      sections: [{ heading: 'Terms', body: 'Signed via embedded self-hosted Documenso.' }],
      pricing: calculateProposalPricing({
        items: [{ description: 'Retainer', quantity: 1, unitPriceCents: 100000 }],
      }),
    });

    setDocumensoAdapterForTests({
      createAndSendEnvelope: async (params) => {
        mockCalls.push(`send:${params.externalId}`);
        return {
          documensoDocumentId: `docu_${runTag}_${params.externalId.slice(0, 6)}`,
          embedUrl: `https://documenso.test/embed/${params.externalId}`,
          recipients: params.recipients.map((r, i) => ({
            email: r.email,
            recipientId: `rec_${i + 1}`,
            signingUrl: `https://documenso.test/sign/${runTag}_${i + 1}`,
          })),
        };
      },
      remindEnvelope: async (id) => {
        mockCalls.push(`remind:${id}`);
        return { ok: true };
      },
      voidEnvelope: async (id) => {
        mockCalls.push(`void:${id}`);
        return { ok: true };
      },
      downloadSignedPdf: async (id) => {
        mockCalls.push(`download:${id}`);
        return mockSourcePdf.bytes;
      },
    });

    clearDevSinkEmails();

    try {
      const [agA] = await sysDb.insert(agencies).values({ name: `S13 Ag A ${runTag}`, slug: `s13-ag-a-${runTag}` }).returning();
      const [agB] = await sysDb.insert(agencies).values({ name: `S13 Ag B ${runTag}`, slug: `s13-ag-b-${runTag}` }).returning();
      agencyAId = agA.id;
      agencyBId = agB.id;
      const [wsA] = await sysDb.insert(workspaces).values({ agencyId: agA.id, name: 'S13 WS A', slug: `s13-ws-a-${runTag}` }).returning();
      const [wsB] = await sysDb.insert(workspaces).values({ agencyId: agB.id, name: 'S13 WS B', slug: `s13-ws-b-${runTag}` }).returning();
      const pw = `Step13Test_${runTag}!`;
      const [uA] = await sysDb.insert(users).values({ email: `s13-a-${runTag}@example.test`, passwordHash: hashPassword(pw), fullName: 'S13 A' }).returning();
      const [uB] = await sysDb.insert(users).values({ email: `s13-b-${runTag}@example.test`, passwordHash: hashPassword(pw), fullName: 'S13 B' }).returning();
      userAId = uA.id;
      userBId = uB.id;
      await sysDb.insert(workspaceMemberships).values([
        { workspaceId: wsA.id, userId: uA.id, role: 'owner' },
        { workspaceId: wsB.id, userId: uB.id, role: 'owner' },
      ]);

      const [contactA] = await withTenantDb({ userId: uA.id, workspaceId: wsA.id }, (tx) =>
        tx
          .insert(contacts)
          .values({
            workspaceId: wsA.id,
            fullName: 'Alice Dental',
            email: `alice-${runTag}@example.test`,
            emailNormalized: `alice-${runTag}@example.test`,
            source: 'Inbound Funnel',
          })
          .returning()
      );

      const app = createApp();
      server = app.listen(0, '127.0.0.1');
      await new Promise<void>((r) => server!.once('listening', r));
      const { port } = server.address() as { port: number };
      const base = `http://127.0.0.1:${port}`;

      const loginA = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: uA.email, password: pw }),
      });
      const cookieA = loginA.headers.get('set-cookie')!.split(';')[0];

      const loginB = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: uB.email, password: pw }),
      });
      const cookieB = loginB.headers.get('set-cookie')!.split(';')[0];

      // 1. Template creation
      const tplRes = await fetch(`${base}/api/docs/templates`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ name: `MSA Template ${runTag}`, category: 'Contract', mode: 'composer' }),
      });
      assert.equal(tplRes.status, 201);

      // 2. Create 2-signer sequential proposal w/ CRM merge fields, pricing & email OTP on Signer 1
      const createRes = await fetch(`${base}/api/docs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({
          title: `MSA for {{contact.full_name}} (${runTag})`,
          mode: 'composer',
          signingOrder: 'sequential',
          contactId: contactA.id,
          sections: [{ heading: 'Scope', body: 'Prepared for {{contact.full_name}} <{{contact.email}}>.' }],
          items: [
            { description: 'Core Retainer', quantity: 1, unitPriceCents: 100000, taxRatePercent: 10 },
            { description: 'Optional Add-on', quantity: 1, unitPriceCents: 50000, isOptionalAddon: true, selected: false },
          ],
          discountCents: 10000,
          signers: [
            {
              roleName: 'Client',
              fullName: 'Alice Dental',
              email: `alice-${runTag}@example.test`,
              signingOrder: 1,
              requireOtpChannel: 'email',
            },
            {
              roleName: 'Agency Rep',
              fullName: 'Bob Agency',
              email: `bob-${runTag}@example.test`,
              signingOrder: 2,
              requireOtpChannel: 'none',
            },
          ],
          fields: [
            { signerIndex: 0, fieldType: 'signature', label: 'Client Signature', pageNumber: 1, x: 48, y: 500 },
            { signerIndex: 1, fieldType: 'signature', label: 'Agency Signature', pageNumber: 1, x: 300, y: 500 },
          ],
        }),
      });
      assert.equal(createRes.status, 201);
      const created = (await createRes.json()) as {
        document: { id: string; originalPdfSha256: string };
        signingLinks: Array<{ signingToken: string; signingOrder: number }>;
      };
      const docId = created.document.id;
      const tok1 = created.signingLinks.find((l) => l.signingOrder === 1)!.signingToken;
      const tok2 = created.signingLinks.find((l) => l.signingOrder === 2)!.signingToken;
      assert.ok(tok1.length >= 43, 'Expected >= 256-bit base64url token');

      // 3. Send via embedded self-hosted Documenso mock + test remind
      const sendRes = await fetch(`${base}/api/docs/${docId}/send`, {
        method: 'POST',
        headers: { Cookie: cookieA },
      });
      assert.equal(sendRes.status, 200);
      const sendJson = (await sendRes.json()) as { documensoDocumentId: string };
      assert.ok(sendJson.documensoDocumentId.startsWith(`docu_${runTag}_`));

      const remindDocRes = await fetch(`${base}/api/docs/${docId}/remind`, {
        method: 'POST',
        headers: { Cookie: cookieA },
      });
      assert.equal(remindDocRes.status, 200);
      assert.ok(mockCalls.some((c) => c.startsWith('remind:')));

      // 4. Sequential enforcement: Signer 2 CANNOT view or sign before Signer 1!
      const s2EarlyView = await fetch(`${base}/api/public/sign/${tok2}`);
      assert.equal(s2EarlyView.status, 403);
      const s2EarlySign = await fetch(`${base}/api/public/sign/${tok2}/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ consentAccepted: true, signatureType: 'type', signatureData: 'Bob Agency' }),
      });
      assert.equal(s2EarlySign.status, 403);

      // 5. Signer 1 views -> sends OTP -> verifies OTP -> consent required -> signs!
      const s1View = await fetch(`${base}/api/public/sign/${tok1}`);
      assert.equal(s1View.status, 200);

      // Cannot sign before OTP
      const s1NoOtp = await fetch(`${base}/api/public/sign/${tok1}/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ consentAccepted: true, signatureType: 'type', signatureData: 'Alice Dental' }),
      });
      assert.equal(s1NoOtp.status, 403);

      const otpSendRes = await fetch(`${base}/api/public/sign/${tok1}/send-otp`, { method: 'POST' });
      assert.equal(otpSendRes.status, 200);
      const otpMail = getDevSinkEmails().find((m) => m.to === `alice-${runTag}@example.test` && m.subject.includes('verification code'));
      assert.ok(otpMail, 'Expected OTP email in dev sink');
      const codeMatch = otpMail!.text.match(/(\d{6})/);
      assert.ok(codeMatch);

      const otpVerifyRes = await fetch(`${base}/api/public/sign/${tok1}/verify-otp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: codeMatch![1] }),
      });
      assert.equal(otpVerifyRes.status, 200);

      // Consent checkbox mandatory
      const s1NoConsent = await fetch(`${base}/api/public/sign/${tok1}/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ consentAccepted: false, signatureType: 'type', signatureData: 'Alice Dental' }),
      });
      assert.equal(s1NoConsent.status, 400);

      const s1Sign = await fetch(`${base}/api/public/sign/${tok1}/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ consentAccepted: true, signatureType: 'type', signatureData: 'Alice Dental' }),
      });
      assert.equal(s1Sign.status, 200);
      const s1Json = (await s1Sign.json()) as { status: string; isWormLocked: boolean };
      assert.equal(s1Json.status, 'partially_signed');
      assert.equal(s1Json.isWormLocked, false);

      // 6. Signer 2 now opens & completes -> seals PDF + Certificate of Completion + WORM lock!
      const s2View = await fetch(`${base}/api/public/sign/${tok2}`);
      assert.equal(s2View.status, 200);
      const s2Sign = await fetch(`${base}/api/public/sign/${tok2}/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ consentAccepted: true, signatureType: 'documenso', signatureData: 'Bob Agency' }),
      });
      assert.equal(s2Sign.status, 200);
      const s2Json = (await s2Sign.json()) as { status: string; finalSha256: string; isWormLocked: boolean };
      assert.equal(s2Json.status, 'completed');
      assert.equal(s2Json.isWormLocked, true);
      assert.ok(s2Json.finalSha256 && s2Json.finalSha256.length === 64);

      // 7. Verify SHA-256 integrity & cross-tenant PDF certificate protection
      const intRes = await fetch(`${base}/api/docs/${docId}/verify-integrity`, { headers: { Cookie: cookieA } });
      assert.equal(intRes.status, 200);
      const intJson = (await intRes.json()) as { sha256Match: boolean; isWormLocked: boolean; eventCount: number };
      assert.equal(intJson.sha256Match, true);
      assert.equal(intJson.isWormLocked, true);
      assert.ok(intJson.eventCount >= 6);

      const certA = await fetch(`${base}/api/docs/${docId}/certificate`, { headers: { Cookie: cookieA } });
      assert.equal(certA.status, 200);
      assert.match(certA.headers.get('content-type') || '', /application\/pdf/);
      const certB = await fetch(`${base}/api/docs/${docId}/certificate`, { headers: { Cookie: cookieB } });
      assert.equal(certB.status, 404, 'Workspace B must NOT access Workspace A certificate PDF');

      // 8. Documenso webhook secret enforcement
      const whBad = await fetch(`${base}/api/webhooks/documenso`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-documenso-secret': 'wrong' },
        body: JSON.stringify({ event: 'DOCUMENT_COMPLETED', payload: { id: sendJson.documensoDocumentId } }),
      });
      assert.equal(whBad.status, 403);
      const whOk = await fetch(`${base}/api/webhooks/documenso`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-documenso-secret': process.env.DOCUMENSO_WEBHOOK_SECRET! },
        body: JSON.stringify({ event: 'DOCUMENT_COMPLETED', payload: { id: sendJson.documensoDocumentId } }),
      });
      assert.equal(whOk.status, 200);

      // 9. Invoice handoff -> partial deposit -> paid -> receipt PDF + tenant check + overdue remind check
      const invCreateRes = await fetch(`${base}/api/docs/${docId}/convert-to-invoice`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ depositCents: 40000, isRecurring: true, billingInterval: 'month' }),
      });
      assert.equal(invCreateRes.status, 201);
      const { invoice: inv } = (await invCreateRes.json()) as { invoice: { id: string; totalCents: number } };
      // Core 100000 - discount 10000 + tax 10000 = 100000 (optional add-on excluded!)
      assert.equal(inv.totalCents, 100000);

      const pay1 = await fetch(`${base}/api/invoices/${inv.id}/record-payment`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ amountCents: 40000, paymentType: 'deposit', method: 'stripe' }),
      });
      assert.equal(pay1.status, 201);
      assert.equal(((await pay1.json()) as any).invoice.status, 'partial');

      const invRemind = await fetch(`${base}/api/invoices/${inv.id}/remind`, {
        method: 'POST',
        headers: { Cookie: cookieA },
      });
      assert.equal(invRemind.status, 200);

      const pay2 = await fetch(`${base}/api/invoices/${inv.id}/record-payment`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ amountCents: 60000, paymentType: 'full', method: 'stripe' }),
      });
      assert.equal(pay2.status, 201);
      const pay2Json = (await pay2.json()) as { invoice: { status: string; receiptPdfSha256: string } };
      assert.equal(pay2Json.invoice.status, 'paid');
      assert.ok(pay2Json.invoice.receiptPdfSha256.length === 64);

      const invRemindPaid = await fetch(`${base}/api/invoices/${inv.id}/remind`, {
        method: 'POST',
        headers: { Cookie: cookieA },
      });
      assert.equal(invRemindPaid.status, 409);

      const rcptA = await fetch(`${base}/api/invoices/${inv.id}/receipt`, { headers: { Cookie: cookieA } });
      assert.equal(rcptA.status, 200);
      assert.match(rcptA.headers.get('content-type') || '', /application\/pdf/);
      const rcptB = await fetch(`${base}/api/invoices/${inv.id}/receipt`, { headers: { Cookie: cookieB } });
      assert.equal(rcptB.status, 404, 'Workspace B must NOT access Workspace A receipt PDF');

      // 10. Append-only trigger on document_events strictly blocks UPDATE and DELETE
      await assert.rejects(
        () => sysDb.update(documentEvents).set({ eventType: 'tampered' }).where(eq(documentEvents.documentId, docId)),
        (err: unknown) => {
          const e = err as { message?: string; cause?: { message?: string } };
          return /append-only/i.test(`${e?.message || ''} ${e?.cause?.message || ''}`);
        }
      );
      await assert.rejects(
        () => sysDb.delete(documentEvents).where(eq(documentEvents.documentId, docId)),
        (err: unknown) => {
          const e = err as { message?: string; cause?: { message?: string } };
          return /append-only/i.test(`${e?.message || ''} ${e?.cause?.message || ''}`);
        }
      );

      // 11. Strict RLS isolation across ALL 8 Step 13 tables!
      const bRows = await withTenantDb({ userId: uB.id, workspaceId: wsB.id }, async (tx) => {
        const t = await tx.select().from(docTemplates);
        const d = await tx.select().from(documents);
        const s = await tx.select().from(documentSigners);
        const f = await tx.select().from(documentFields);
        const e = await tx.select().from(documentEvents);
        const i = await tx.select().from(invoices);
        const ii = await tx.select().from(invoiceItems);
        const p = await tx.select().from(payments);
        return { t: t.length, d: d.length, s: s.length, f: f.length, e: e.length, i: i.length, ii: ii.length, p: p.length };
      });
      assert.deepEqual(bRows, { t: 0, d: 0, s: 0, f: 0, e: 0, i: 0, ii: 0, p: 0 });

      // 12. Void flow on a separate draft doc calls Documenso voidEnvelope
      const draftRes = await fetch(`${base}/api/docs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({
          title: `Voidable Doc ${runTag}`,
          signers: [{ roleName: 'Client', fullName: 'Void Me', email: `void-${runTag}@example.test`, signingOrder: 1 }],
        }),
      });
      const draftDocId = ((await draftRes.json()) as any).document.id;
      await fetch(`${base}/api/docs/${draftDocId}/send`, { method: 'POST', headers: { Cookie: cookieA } });
      const voidRes = await fetch(`${base}/api/docs/${draftDocId}/void`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ reason: 'Test void' }),
      });
      assert.equal(voidRes.status, 200);
      assert.ok(mockCalls.some((c) => c.startsWith('void:')));
    } finally {
      setDocumensoAdapterForTests(null);
      if (prevWebhookSecret === undefined) delete process.env.DOCUMENSO_WEBHOOK_SECRET;
      else process.env.DOCUMENSO_WEBHOOK_SECRET = prevWebhookSecret;
      if (server) await new Promise<void>((r) => server!.close(() => r()));
      await sysDb.transaction(async (tx) => {
        await tx.execute(sql`ALTER TABLE lp_v2.document_events DISABLE TRIGGER document_events_immutable_trg`);
        await tx.execute(sql`ALTER TABLE lp_v2.activities DISABLE TRIGGER activities_immutable_trg`);
        try {
          if (agencyAId) await tx.delete(agencies).where(eq(agencies.id, agencyAId));
          if (agencyBId) await tx.delete(agencies).where(eq(agencies.id, agencyBId));
          if (userAId) await tx.delete(users).where(eq(users.id, userAId));
          if (userBId) await tx.delete(users).where(eq(users.id, userBId));
        } finally {
          await tx.execute(sql`ALTER TABLE lp_v2.activities ENABLE TRIGGER activities_immutable_trg`);
          await tx.execute(sql`ALTER TABLE lp_v2.document_events ENABLE TRIGGER document_events_immutable_trg`);
        }
      });
      await closeQueue().catch(() => undefined);
      await closeRedis().catch(() => undefined);
      await closeDb().catch(() => undefined);
    }
  }
);
