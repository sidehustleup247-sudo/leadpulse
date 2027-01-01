import crypto from 'node:crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { encryptSecret, hashPassword, verifyPassword } from '../crypto.js';
import { getSystemDb, withTenantDb } from '../db/index.js';
import {
  affiliateClicks,
  affiliateCommissions,
  affiliatePayouts,
  affiliatePrograms,
  affiliates,
  workspaceMemberships,
} from '../db/schema.js';
import { getEnv } from '../env.js';
import { domainEvents } from '../events.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { slugify } from '../validation.js';
import {
  formatMassPayoutCsv,
  generateReferralCode,
  hashVisitorMeta,
} from '../affiliates/service.js';

const uuidParam = z.string().uuid();
const parseUuid = (v: unknown) => {
  const r = uuidParam.safeParse(v);
  return r.success ? r.data : null;
};

function escHtml(s: string): string {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function signPartnerToken(affiliateId: string, secret: string): string {
  const exp = Math.floor(Date.now() / 1000) + 86_400 * 7;
  const payload = Buffer.from(JSON.stringify({ a: affiliateId, exp })).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyPartnerToken(token: string, secret: string): string | null {
  const dot = String(token || '').lastIndexOf('.');
  if (dot <= 0) return null;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expSig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  if (sig.length !== expSig.length) return null;
  try {
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expSig))) return null;
    const d = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { a?: string; exp?: number };
    if (!d.a || !d.exp || d.exp < Math.floor(Date.now() / 1000)) return null;
    return d.a;
  } catch {
    return null;
  }
}

const programSchema = z.object({
  name: z.string().trim().min(1).max(120),
  cookieWindowDays: z.coerce.number().int().min(1).max(365).default(30),
  attributionModel: z.enum(['first_touch', 'last_touch']).default('last_touch'),
  commissionType: z.enum(['percent', 'fixed']).default('percent'),
  commissionValue: z.coerce.number().int().min(0).max(10_000_000).default(2000),
  recurringEnabled: z.boolean().default(true),
  tier1Bps: z.coerce.number().int().min(0).max(10_000).default(2000),
  tier2Bps: z.coerce.number().int().min(0).max(5_000).default(500),
  minMaturityDays: z.coerce.number().int().min(0).max(180).default(14),
  payoutThresholdCents: z.coerce.number().int().min(0).default(5000),
  autoApprove: z.boolean().default(false),
  swipeAssets: z.array(z.object({ title: z.string().min(1), body: z.string().min(1), url: z.string().optional() })).default([]),
});

/**
 * Public Click Tracker & Branded Partner Portal (/affiliates).
 */
export function createAffiliatesPublicRouter() {
  const router = Router();

  router.post('/api/public/affiliates/click', async (req: Request, res: Response) => {
    try {
      const code = String(req.body?.referralCode || '').trim().toUpperCase();
      if (!code) return void res.status(200).json({ ok: true, recorded: false });
      const sysDb = getSystemDb();
      const [aff] = await sysDb.select().from(affiliates).where(and(eq(affiliates.referralCode, code), eq(affiliates.status, 'active'))).limit(1);
      if (!aff) return void res.status(200).json({ ok: true, recorded: false });

      const [owner] = await sysDb
        .select({ userId: workspaceMemberships.userId })
        .from(workspaceMemberships)
        .where(eq(workspaceMemberships.workspaceId, aff.workspaceId))
        .orderBy(asc(workspaceMemberships.createdAt))
        .limit(1);
      if (!owner) return void res.status(200).json({ ok: true, recorded: false });

      await withTenantDb({ userId: owner.userId, workspaceId: aff.workspaceId }, (tx) =>
        tx.insert(affiliateClicks).values({
          workspaceId: aff.workspaceId,
          programId: aff.programId,
          affiliateId: aff.id,
          visitorId: String(req.body?.visitorId || '').slice(0, 120),
          ipHash: hashVisitorMeta(req.ip),
          uaHash: hashVisitorMeta(req.header('user-agent')),
          referrer: String(req.body?.referrer || '').slice(0, 400),
          landingUrl: String(req.body?.landingUrl || '').slice(0, 500),
        })
      );
      res.status(200).json({ ok: true, recorded: true });
    } catch {
      res.status(200).json({ ok: true, recorded: false });
    }
  });

  // Branded Partner Portal (/affiliates & /affiliates/:slug)
  const renderPortal = async (req: Request, res: Response) => {
    const slug = String(req.params.slug || '').trim();
    const sysDb = getSystemDb();
    const [prog] = slug
      ? await sysDb.select().from(affiliatePrograms).where(and(eq(affiliatePrograms.slug, slug), eq(affiliatePrograms.isActive, true))).limit(1)
      : await sysDb.select().from(affiliatePrograms).where(eq(affiliatePrograms.isActive, true)).orderBy(desc(affiliatePrograms.createdAt)).limit(1);

    const progName = prog ? escHtml(prog.name) : 'LeadPulse Partner Program';
    const progSlug = prog ? escHtml(prog.slug) : '';
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self';");
    res.type('html').send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${progName} — Partner Portal</title>
<style>
  body{margin:0;background:#F4F3F0;color:#181512;font-family:Inter,system-ui,sans-serif;padding:32px 16px;}
  .wrap{max-width:720px;margin:0 auto;}
  .card{background:#fff;border:1px solid #E6E3DC;border-radius:14px;padding:24px;box-shadow:0 8px 24px rgba(24,21,18,.07);margin-bottom:16px;}
  h1{margin:0 0 6px;font-size:1.5rem;letter-spacing:-0.02em;}
  .muted{color:#57534E;font-size:0.88rem;}
  .row{display:grid;grid-template-columns:1fr 1fr;gap:10px;}
  input,select{width:100%;box-sizing:border-box;padding:9px 11px;border:1px solid #D6D2CB;border-radius:8px;margin-bottom:8px;font-size:0.9rem;}
  .btn{padding:10px 16px;border-radius:8px;border:1px solid #D6D2CB;background:#fff;font-weight:600;cursor:pointer;}
  .btn-primary{background:#181512;color:#fff;border-color:#181512;}
  .stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin:14px 0;}
  .stat{background:#FAF9F7;border:1px solid #E6E3DC;border-radius:10px;padding:10px;font-variant-numeric:tabular-nums;}
  .hidden{display:none;}
  @media(max-width:640px){.row,.stats{grid-template-columns:1fr 1fr;}}
</style></head>
<body data-program-slug="${progSlug}">
  <div class="wrap">
    <div class="card">
      <h1>${progName}</h1>
      <p class="muted">${prog ? `Earn ${prog.commissionType === 'percent' ? `${(prog.commissionValue / 100).toFixed(0)}%` : `$${(prog.commissionValue / 100).toFixed(2)}`} per referred sale · ${prog.cookieWindowDays}-day cookie window` : 'Sign up to get your referral link, swipe copy, and real-time payout tracking.'}</p>
      <div id="aff-msg" class="muted" style="margin-bottom:8px;"></div>
      <div id="aff-auth-grid" class="row">
        <form id="aff-signup-form">
          <h3 style="margin:0 0 8px;">Become a Partner</h3>
          <input name="name" required placeholder="Your full name" />
          <input name="email" type="email" required placeholder="you@company.com" />
          <input name="password" type="password" required minlength="6" placeholder="Create password (6+ chars)" />
          <select name="payoutMethod"><option value="paypal">PayPal</option><option value="bank">Bank Transfer</option><option value="wise">Wise</option></select>
          <input name="payoutDetails" placeholder="PayPal email or payout account" />
          <input name="parentRef" placeholder="Invited by code (optional Tier 2)" />
          <button type="submit" class="btn btn-primary">Join Partner Program</button>
        </form>
        <form id="aff-login-form">
          <h3 style="margin:0 0 8px;">Partner Sign In</h3>
          <input name="email" type="email" required placeholder="you@company.com" />
          <input name="password" type="password" required placeholder="Password" />
          <button type="submit" class="btn">Sign In</button>
        </form>
      </div>
      <div id="aff-dash" class="hidden"></div>
    </div>
  </div>
  <script src="/affiliates-portal.js" defer></script>
</body></html>`);
  };
  router.get('/affiliates', renderPortal);
  router.get('/affiliates/:slug', renderPortal);

  router.post('/api/public/affiliates/signup', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const name = String(req.body?.name || '').trim();
      const email = String(req.body?.email || '').trim().toLowerCase();
      const password = String(req.body?.password || '');
      const slug = String(req.body?.programSlug || '').trim();
      if (!name || !email || password.length < 6) return void res.status(400).json({ error: 'Name, valid email, and password (6+ chars) required.' });

      const sysDb = getSystemDb();
      const [prog] = slug
        ? await sysDb.select().from(affiliatePrograms).where(and(eq(affiliatePrograms.slug, slug), eq(affiliatePrograms.isActive, true))).limit(1)
        : await sysDb.select().from(affiliatePrograms).where(eq(affiliatePrograms.isActive, true)).orderBy(desc(affiliatePrograms.createdAt)).limit(1);
      if (!prog) return void res.status(404).json({ error: 'No active affiliate program found yet.' });

      let parentAffiliateId: string | null = null;
      const parentRef = String(req.body?.parentRef || '').trim().toUpperCase();
      if (parentRef) {
        const [p] = await sysDb.select({ id: affiliates.id }).from(affiliates).where(and(eq(affiliates.workspaceId, prog.workspaceId), eq(affiliates.referralCode, parentRef))).limit(1);
        parentAffiliateId = p?.id ?? null;
      }

      const [owner] = await sysDb.select({ userId: workspaceMemberships.userId }).from(workspaceMemberships).where(eq(workspaceMemberships.workspaceId, prog.workspaceId)).orderBy(asc(workspaceMemberships.createdAt)).limit(1);
      if (!owner) return void res.status(500).json({ error: 'Workspace owner missing.' });

      const encKey = getEnv().ENCRYPTION_MASTER_KEY;
      const payoutDetails = String(req.body?.payoutDetails || '').trim();
      const [created] = await withTenantDb({ userId: owner.userId, workspaceId: prog.workspaceId }, (tx) =>
        tx.insert(affiliates).values({
          workspaceId: prog.workspaceId,
          programId: prog.id,
          parentAffiliateId,
          name,
          email,
          passwordHash: hashPassword(password),
          referralCode: generateReferralCode(name),
          status: prog.autoApprove ? 'active' : 'pending',
          payoutMethod: ['paypal', 'bank', 'wise', 'manual'].includes(String(req.body?.payoutMethod)) ? String(req.body.payoutMethod) : 'paypal',
          payoutDetailsEncrypted: payoutDetails ? encryptSecret(payoutDetails, encKey) : null,
          signupIpHash: hashVisitorMeta(req.ip),
        }).returning()
      );

      await domainEvents.emit({ type: 'affiliate.signup', workspaceId: prog.workspaceId, actorUserId: owner.userId, entityType: 'affiliate', entityId: created.id, payload: { email, status: created.status } });
      const token = signPartnerToken(created.id, getEnv().SESSION_SECRET);
      res.status(201).json({ token, affiliate: { id: created.id, name: created.name, status: created.status, referralCode: created.referralCode } });
    } catch (err) {
      next(err);
    }
  });

  router.post('/api/public/affiliates/login', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const email = String(req.body?.email || '').trim().toLowerCase();
      const password = String(req.body?.password || '');
      const [aff] = await getSystemDb().select().from(affiliates).where(eq(affiliates.email, email)).limit(1);
      if (!aff || !aff.passwordHash || !verifyPassword(password, aff.passwordHash)) {
        return void res.status(401).json({ error: 'Invalid affiliate email or password.' });
      }
      res.json({ token: signPartnerToken(aff.id, getEnv().SESSION_SECRET), affiliate: { id: aff.id, name: aff.name, status: aff.status, referralCode: aff.referralCode } });
    } catch (err) {
      next(err);
    }
  });

  router.get('/api/public/affiliates/dashboard', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const rawAuth = String(req.header('authorization') || '').replace(/^Bearer\s+/i, '') || String(req.query.token || '');
      const affId = verifyPartnerToken(rawAuth, getEnv().SESSION_SECRET);
      if (!affId) return void res.status(401).json({ error: 'Invalid partner session.' });
      const sysDb = getSystemDb();
      const [aff] = await sysDb.select().from(affiliates).where(eq(affiliates.id, affId)).limit(1);
      if (!aff) return void res.status(404).json({ error: 'Affiliate not found.' });
      const [prog] = await sysDb.select().from(affiliatePrograms).where(eq(affiliatePrograms.id, aff.programId)).limit(1);
      const [clickRow] = await sysDb.select({ cnt: sql<number>`count(*)::int` }).from(affiliateClicks).where(eq(affiliateClicks.affiliateId, aff.id));
      const comms = await sysDb.select().from(affiliateCommissions).where(eq(affiliateCommissions.affiliateId, aff.id)).orderBy(desc(affiliateCommissions.createdAt)).limit(50);
      const payouts = await sysDb.select().from(affiliatePayouts).where(eq(affiliatePayouts.affiliateId, aff.id)).orderBy(desc(affiliatePayouts.createdAt)).limit(30);

      const sumBy = (st: string) => comms.filter((c) => c.status === st).reduce((s, c) => s + c.amountCents, 0);
      res.json({
        affiliate: { name: aff.name, email: aff.email, status: aff.status, referralCode: aff.referralCode, referralLink: `${getEnv().APP_ORIGIN}/?ref=${aff.referralCode}` },
        program: { name: prog?.name || 'Partner Program', swipeAssets: prog?.swipeAssetsJson || [] },
        stats: {
          clicks: Number(clickRow?.cnt || 0),
          conversions: comms.filter((c) => c.status !== 'clawed_back').length,
          pendingCents: sumBy('pending'),
          approvedCents: sumBy('approved'),
          paidCents: sumBy('paid'),
          clawedBackCents: sumBy('clawed_back'),
        },
        commissions: comms,
        payouts,
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

/**
 * Authenticated Admin Affiliate & Referral Manager Router.
 */
export function createAffiliatesAdminRouter(
  apiRateLimit: (req: Request, res: Response, next: NextFunction) => void | Promise<void>
) {
  const router = Router();
  router.use(apiRateLimit, requireAuth);

  router.get('/affiliates/overview', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const data = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [programs, affRows, commissions, payouts] = await Promise.all([
          tx.select().from(affiliatePrograms).where(eq(affiliatePrograms.workspaceId, auth.workspaceId)).orderBy(desc(affiliatePrograms.createdAt)),
          tx.select({
            id: affiliates.id, programId: affiliates.programId, name: affiliates.name, email: affiliates.email,
            referralCode: affiliates.referralCode, status: affiliates.status, payoutMethod: affiliates.payoutMethod,
            taxNote: affiliates.taxNote, createdAt: affiliates.createdAt,
          }).from(affiliates).where(eq(affiliates.workspaceId, auth.workspaceId)).orderBy(desc(affiliates.createdAt)),
          tx.select().from(affiliateCommissions).where(eq(affiliateCommissions.workspaceId, auth.workspaceId)).orderBy(desc(affiliateCommissions.createdAt)).limit(100),
          tx.select().from(affiliatePayouts).where(eq(affiliatePayouts.workspaceId, auth.workspaceId)).orderBy(desc(affiliatePayouts.createdAt)).limit(50),
        ]);
        return { programs, affiliates: affRows, commissions, payouts };
      });
      res.json(data);
    } catch (err) {
      next(err);
    }
  });

  router.post('/affiliates/programs', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = programSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid program.' });
      const d = parsed.data;
      const auth = req.auth!;
      const [program] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.insert(affiliatePrograms).values({
          workspaceId: auth.workspaceId,
          name: d.name,
          slug: `${slugify(d.name, 'partners')}-${crypto.randomBytes(2).toString('hex')}`,
          cookieWindowDays: d.cookieWindowDays,
          attributionModel: d.attributionModel,
          commissionType: d.commissionType,
          commissionValue: d.commissionValue,
          recurringEnabled: d.recurringEnabled,
          tierRulesJson: { tier1Bps: d.tier1Bps, tier2Bps: d.tier2Bps, minMaturityDays: d.minMaturityDays },
          payoutThresholdCents: d.payoutThresholdCents,
          autoApprove: d.autoApprove,
          swipeAssetsJson: d.swipeAssets,
        }).returning()
      );
      res.status(201).json({ program });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/affiliates/affiliates/:id', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = parseUuid(req.params.id);
      const status = String(req.body?.status || '');
      if (!id || !['pending', 'active', 'suspended'].includes(status)) return void res.status(400).json({ error: 'Valid affiliate ID and status required.' });
      const auth = req.auth!;
      const [updated] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.update(affiliates).set({ status, updatedAt: new Date() }).where(and(eq(affiliates.id, id), eq(affiliates.workspaceId, auth.workspaceId))).returning()
      );
      if (!updated) return void res.status(404).json({ error: 'Affiliate not found.' });
      res.json({ affiliate: { id: updated.id, status: updated.status } });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/affiliates/commissions/:id', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = parseUuid(req.params.id);
      const status = String(req.body?.status || '');
      if (!id || !['pending', 'approved', 'clawed_back'].includes(status)) return void res.status(400).json({ error: 'Valid commission ID and status required.' });
      const auth = req.auth!;
      const [updated] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.update(affiliateCommissions).set({
          status,
          ...(status === 'clawed_back' ? { clawbackReason: String(req.body?.reason || 'manual_clawback') } : {}),
          updatedAt: new Date(),
        }).where(and(eq(affiliateCommissions.id, id), eq(affiliateCommissions.workspaceId, auth.workspaceId))).returning()
      );
      if (!updated) return void res.status(404).json({ error: 'Commission not found.' });
      res.json({ commission: updated });
    } catch (err) {
      next(err);
    }
  });

  router.get('/affiliates/payouts/export-csv', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const comms = await tx.select().from(affiliateCommissions).where(and(eq(affiliateCommissions.workspaceId, auth.workspaceId), eq(affiliateCommissions.status, 'approved')));
        const affs = await tx.select().from(affiliates).where(eq(affiliates.workspaceId, auth.workspaceId));
        const aMap = new Map(affs.map((a) => [a.id, a]));
        const grouped = new Map<string, { recipientEmail: string; recipientName: string; amountCents: number; currency: string; payoutMethod: string; commissionIds: string[] }>();
        for (const c of comms) {
          const aff = aMap.get(c.affiliateId);
          if (!aff) continue;
          const key = `${aff.id}:${c.currency}`;
          const cur = grouped.get(key) || { recipientEmail: aff.email, recipientName: aff.name, amountCents: 0, currency: c.currency, payoutMethod: aff.payoutMethod, commissionIds: [] };
          cur.amountCents += c.amountCents;
          cur.commissionIds.push(c.id);
          grouped.set(key, cur);
        }
        return Array.from(grouped.values());
      });
      const csv = formatMassPayoutCsv(rows);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="leadpulse-affiliate-payouts.csv"');
      res.send(csv);
    } catch (err) {
      next(err);
    }
  });

  router.post('/affiliates/payouts/mark-paid', requireRole('owner', 'admin'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const ids = Array.isArray(req.body?.commissionIds) ? req.body.commissionIds.filter((v: unknown) => typeof v === 'string' && parseUuid(v)) : [];
      const reference = String(req.body?.reference || `batch_${Date.now()}`).slice(0, 120);
      if (!ids.length) return void res.status(400).json({ error: 'Select at least one approved commission ID.' });
      const auth = req.auth!;
      const createdPayouts = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const comms = await tx.select().from(affiliateCommissions).where(and(eq(affiliateCommissions.workspaceId, auth.workspaceId), eq(affiliateCommissions.status, 'approved'), inArray(affiliateCommissions.id, ids)));
        const byAff = new Map<string, typeof comms>();
        for (const c of comms) {
          const list = byAff.get(c.affiliateId) || [];
          list.push(c);
          byAff.set(c.affiliateId, list);
        }
        const out = [];
        for (const [affiliateId, list] of byAff.entries()) {
          const total = list.reduce((s, c) => s + c.amountCents, 0);
          const [p] = await tx.insert(affiliatePayouts).values({
            workspaceId: auth.workspaceId, affiliateId, amountCents: total, currency: list[0].currency, method: 'manual_batch', reference, status: 'paid', paidAt: new Date(),
          }).returning();
          await tx.update(affiliateCommissions).set({ status: 'paid', payoutId: p.id, updatedAt: new Date() }).where(inArray(affiliateCommissions.id, list.map((c) => c.id)));
          out.push(p);
        }
        return out;
      });
      await domainEvents.emit({ type: 'affiliate.payout_paid', workspaceId: auth.workspaceId, actorUserId: auth.userId, entityType: 'affiliate_payout', payload: { count: createdPayouts.length, reference } });
      res.json({ ok: true, payoutsCreated: createdPayouts.length, payouts: createdPayouts });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
