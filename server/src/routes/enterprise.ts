import { Router, type NextFunction, type Request, type Response } from 'express';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { decryptSecret, encryptSecret, generateOpaqueToken, hashPassword, sha256Hex } from '../crypto.js';
import { getSystemDb, withTenantDb } from '../db/index.js';
import {
  customDomains,
  integrationConnections,
  localListingsProfiles,
  seoAudits,
  ssoConnections,
  users,
  userSecurityFactors,
  workspaceLocaleSettings,
  workspaceMemberships,
} from '../db/schema.js';
import { getEnv } from '../env.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import {
  buildOtpAuthUri,
  consumeRecoveryCode,
  createWebAuthnChallenge,
  generateRecoveryCodes,
  generateTotpSecret,
  verifyScimBearerToken,
  verifyTotpCode,
} from '../enterprise/auth-security.js';
import {
  buildOpenApi31Spec,
  getLocaleMeta,
  I18N_DICTIONARIES,
  sendSlackAlert,
  syncInvoiceToAccountingAdapter,
} from '../enterprise/integrations-and-i18n.js';
import {
  assertSafePublicSeoUrl,
  auditHtmlDocument,
  syncLocalListingsAdapter,
} from '../enterprise/listings-and-seo.js';

/**
 * Public Enterprise endpoints:
 * - GET /api/openapi.json (OpenAPI 3.1 for Zapier / Make / n8n / MCP)
 * - GET /api/i18n/dictionaries
 * - POST /api/scim/v2/Users (bearer-token authenticated SCIM 2.0 provisioning)
 */
export function createEnterprisePublicRouter() {
  const router = Router();

  router.get('/api/openapi.json', (req: Request, res: Response) => {
    const origin = `${req.protocol}://${req.headers.host}`;
    res.json(buildOpenApi31Spec(origin));
  });

  router.get('/api/i18n/dictionaries', (_req: Request, res: Response) => {
    res.json({
      defaultLocale: 'en',
      supportedLocales: ['en', 'hi', 'es', 'ar'],
      dictionaries: I18N_DICTIONARIES,
    });
  });

  // SCIM 2.0 User Provisioning (validates workspace SCIM bearer token hash)
  router.post('/api/scim/v2/Users', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const authHeader = req.header('authorization');
      if (!authHeader) return void res.status(401).json({ schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'], detail: 'Bearer SCIM token required.', status: '401' });
      const sysDb = getSystemDb();
      const ssoRows = await sysDb.select().from(ssoConnections).where(eq(ssoConnections.enabled, true));
      const matched = ssoRows.find((r) => verifyScimBearerToken(authHeader, r.scimTokenHash));
      if (!matched) return void res.status(401).json({ detail: 'Invalid SCIM token.', status: '401' });

      const email = String(req.body?.userName || req.body?.emails?.[0]?.value || '').trim().toLowerCase();
      const displayName = String(req.body?.displayName || req.body?.name?.formatted || email.split('@')[0] || 'SCIM User').trim();
      if (!email || !email.includes('@')) return void res.status(400).json({ detail: 'Valid userName email required.', status: '400' });

      let [user] = await sysDb.select().from(users).where(eq(users.email, email)).limit(1);
      if (!user) {
        [user] = await sysDb.insert(users).values({
          email,
          fullName: displayName,
          passwordHash: hashPassword(generateOpaqueToken(24)),
          isActive: req.body?.active !== false,
        }).returning();
      }

      const [existingMem] = await sysDb
        .select()
        .from(workspaceMemberships)
        .where(and(eq(workspaceMemberships.workspaceId, matched.workspaceId), eq(workspaceMemberships.userId, user.id)))
        .limit(1);
      if (!existingMem) {
        await sysDb.insert(workspaceMemberships).values({
          workspaceId: matched.workspaceId,
          userId: user.id,
          role: 'agent',
        });
      }

      res.status(201).json({
        schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
        id: user.id,
        userName: user.email,
        displayName: user.fullName,
        active: user.isActive,
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

/**
 * Authenticated Admin API for Step 14:
 * Local Listings NAP, SSRF-safe Technical SEO Audits, TOTP 2FA + Passkeys + SAML SSO,
 * Slack / QuickBooks / Xero Integrations & Workspace i18n/RTL Locale.
 */
export function createEnterpriseAdminRouter(
  apiRateLimit: (req: Request, res: Response, next: NextFunction) => void | Promise<void>
) {
  const router = Router();
  router.use(apiRateLimit, requireAuth);

  // ---------- 1. LOCAL LISTINGS SYNC ----------
  router.get('/reviews/listings', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(localListingsProfiles).where(eq(localListingsProfiles.workspaceId, auth.workspaceId)).limit(1)
      );
      res.json({ profile: row ? { ...row, apiKeyEncrypted: undefined, hasApiKey: Boolean(row.apiKeyEncrypted) } : null });
    } catch (err) {
      next(err);
    }
  });

  router.post('/reviews/listings', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const auth = req.auth!;
      const provider: 'yext' | 'data_axle' | 'manual' = ['yext', 'data_axle', 'manual'].includes(req.body?.provider) ? req.body.provider : 'manual';
      const apiKeyRaw = String(req.body?.apiKey || '').trim();
      const enc = apiKeyRaw ? encryptSecret(apiKeyRaw, getEnv().ENCRYPTION_MASTER_KEY) : undefined;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [ex] = await tx.select().from(localListingsProfiles).where(eq(localListingsProfiles.workspaceId, auth.workspaceId)).limit(1);
        const vals = {
          businessName: String(req.body?.businessName || '').trim(),
          address: String(req.body?.address || '').trim(),
          phone: String(req.body?.phone || '').trim(),
          website: String(req.body?.website || '').trim(),
          provider,
          ...(enc !== undefined ? { apiKeyEncrypted: enc } : {}),
          updatedAt: new Date(),
        };
        if (ex) return tx.update(localListingsProfiles).set(vals).where(eq(localListingsProfiles.id, ex.id)).returning();
        return tx.insert(localListingsProfiles).values({ workspaceId: auth.workspaceId, ...vals }).returning();
      });
      res.json({ profile: { ...row, apiKeyEncrypted: undefined, hasApiKey: Boolean(row.apiKeyEncrypted) } });
    } catch (err) {
      next(err);
    }
  });

  router.post('/reviews/listings/sync', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const auth = req.auth!;
      const [prof] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(localListingsProfiles).where(eq(localListingsProfiles.workspaceId, auth.workspaceId)).limit(1)
      );
      if (!prof) return void res.status(400).json({ error: 'Save canonical NAP profile first.' });
      let apiKey: string | null = null;
      if (prof.apiKeyEncrypted) {
        try { apiKey = decryptSecret(prof.apiKeyEncrypted, getEnv().ENCRYPTION_MASTER_KEY); } catch {}
      }
      const outcome = await syncLocalListingsAdapter({
        provider: prof.provider as 'yext' | 'data_axle' | 'manual',
        canonical: { businessName: prof.businessName, address: prof.address, phone: prof.phone, website: prof.website },
        apiKey,
      });
      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.update(localListingsProfiles).set({ syncStatus: outcome.status, listingsJson: outcome.listings, lastSyncedAt: new Date(), updatedAt: new Date() }).where(eq(localListingsProfiles.id, prof.id))
      );
      res.json(outcome);
    } catch (err) {
      next(err);
    }
  });

  // ---------- 2. TECHNICAL SEO SITE AUDIT (SSRF-HARDENED!) ----------
  router.get('/sites/seo-audits', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(seoAudits).where(eq(seoAudits.workspaceId, auth.workspaceId)).orderBy(desc(seoAudits.createdAt)).limit(20)
      );
      res.json({ audits: rows });
    } catch (err) {
      next(err);
    }
  });

  router.post('/sites/seo-audits', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const auth = req.auth!;
      const rawUrl = String(req.body?.url || '').trim();
      const verifiedRows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select({ hostname: customDomains.hostname }).from(customDomains).where(and(eq(customDomains.workspaceId, auth.workspaceId), sql`${customDomains.verifiedAt} IS NOT NULL`, isNull(customDomains.deletedAt)))
      );
      const allowed = verifiedRows.map((d) => d.hostname);

      let safeUrl: URL;
      try {
        safeUrl = await assertSafePublicSeoUrl(rawUrl, allowed);
      } catch (err) {
        return void res.status(400).json({ error: err instanceof Error ? err.message : 'Blocked URL.' });
      }

      const t0 = Date.now();
      let statusCode = 0;
      let html = '';
      let robotsOk = false;
      let sitemapOk = false;
      try {
        const resPage = await fetch(safeUrl.toString(), { redirect: 'manual' });
        statusCode = resPage.status;
        html = (await resPage.text()).slice(0, 200_000);
        const [rob, map] = await Promise.all([
          fetch(`${safeUrl.origin}/robots.txt`).catch(() => null),
          fetch(`${safeUrl.origin}/sitemap.xml`).catch(() => null),
        ]);
        robotsOk = Boolean(rob && rob.ok);
        sitemapOk = Boolean(map && map.ok);
      } catch (err) {
        const [failed] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
          tx.insert(seoAudits).values({ workspaceId: auth.workspaceId, domain: safeUrl.hostname, status: 'failed', errorMessage: err instanceof Error ? err.message : 'fetch error', completedAt: new Date() }).returning()
        );
        return void res.status(201).json({ audit: failed });
      }

      const ttfbMs = Date.now() - t0;
      const issues = auditHtmlDocument({ url: safeUrl.toString(), html, statusCode, ttfbMs });
      if (!robotsOk) issues.push({ url: `${safeUrl.origin}/robots.txt`, severity: 'info', code: 'missing_robots', message: 'robots.txt not found.', fix: 'Publish a robots.txt file pointing to your sitemap.' });
      if (!sitemapOk) issues.push({ url: `${safeUrl.origin}/sitemap.xml`, severity: 'warning', code: 'missing_sitemap', message: 'sitemap.xml not found.', fix: 'Enable sitemap generation for better crawl coverage.' });

      const [audit] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.insert(seoAudits).values({
          workspaceId: auth.workspaceId,
          domain: safeUrl.hostname,
          status: 'completed',
          pagesCrawled: 1,
          issuesCount: issues.length,
          robotsOk,
          sitemapOk,
          issuesJson: issues,
          scoreHintsJson: { ttfbMs, statusCode },
          completedAt: new Date(),
        }).returning()
      );
      res.status(201).json({ audit });
    } catch (err) {
      next(err);
    }
  });

  // ---------- 3. ENTERPRISE AUTH SECURITY (TOTP 2FA, PASSKEYS, SAML SSO) ----------
  router.get('/auth/security', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const [factor, sso] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [f] = await tx.select().from(userSecurityFactors).where(and(eq(userSecurityFactors.workspaceId, auth.workspaceId), eq(userSecurityFactors.userId, auth.userId))).limit(1);
        const [s] = await tx.select().from(ssoConnections).where(eq(ssoConnections.workspaceId, auth.workspaceId)).limit(1);
        return [f, s] as const;
      });
      res.json({
        totpEnabled: Boolean(factor?.totpEnabled),
        recoveryCodesRemaining: (factor?.recoveryCodesHashesJson || []).length,
        passkeysCount: (factor?.passkeysJson || []).length,
        require2faWorkspace: Boolean(factor?.require2faWorkspace),
        sso: sso ? { provider: sso.provider, idpEntityId: sso.idpEntityId, idpSsoUrl: sso.idpSsoUrl, enforced: sso.enforced, enabled: sso.enabled, hasScimToken: Boolean(sso.scimTokenHash) } : null,
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/auth/totp/setup', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const secret = generateTotpSecret();
      const otpauthUri = buildOtpAuthUri(auth.email, secret, 'LeadPulse');
      const encSecret = encryptSecret(secret, getEnv().ENCRYPTION_MASTER_KEY);
      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [ex] = await tx.select().from(userSecurityFactors).where(and(eq(userSecurityFactors.workspaceId, auth.workspaceId), eq(userSecurityFactors.userId, auth.userId))).limit(1);
        if (ex) {
          await tx.update(userSecurityFactors).set({ totpSecretEncrypted: encSecret, updatedAt: new Date() }).where(eq(userSecurityFactors.id, ex.id));
        } else {
          await tx.insert(userSecurityFactors).values({ workspaceId: auth.workspaceId, userId: auth.userId, totpSecretEncrypted: encSecret });
        }
      });
      res.json({ secretBase32: secret, otpauthUri });
    } catch (err) {
      next(err);
    }
  });

  router.post('/auth/totp/verify-enable', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const code = String(req.body?.code || '').trim();
      const [factor] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(userSecurityFactors).where(and(eq(userSecurityFactors.workspaceId, auth.workspaceId), eq(userSecurityFactors.userId, auth.userId))).limit(1)
      );
      if (!factor?.totpSecretEncrypted) return void res.status(400).json({ error: 'Run TOTP setup first.' });
      const secret = decryptSecret(factor.totpSecretEncrypted, getEnv().ENCRYPTION_MASTER_KEY);
      if (!verifyTotpCode(secret, code)) return void res.status(400).json({ error: 'Invalid 6-digit authenticator code.' });
      const rec = generateRecoveryCodes(8);
      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.update(userSecurityFactors).set({ totpEnabled: true, recoveryCodesHashesJson: rec.hashes, updatedAt: new Date() }).where(eq(userSecurityFactors.id, factor.id))
      );
      res.json({ totpEnabled: true, recoveryCodes: rec.rawCodes });
    } catch (err) {
      next(err);
    }
  });

  router.post('/auth/totp/recover', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const code = String(req.body?.recoveryCode || '').trim();
      const [factor] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(userSecurityFactors).where(and(eq(userSecurityFactors.workspaceId, auth.workspaceId), eq(userSecurityFactors.userId, auth.userId))).limit(1)
      );
      if (!factor) return void res.status(400).json({ error: 'No 2FA configuration found.' });
      const resRec = consumeRecoveryCode(code, factor.recoveryCodesHashesJson || []);
      if (!resRec.matched) return void res.status(401).json({ error: 'Invalid or already-used recovery code.' });
      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.update(userSecurityFactors).set({ recoveryCodesHashesJson: resRec.remainingHashes, updatedAt: new Date() }).where(eq(userSecurityFactors.id, factor.id))
      );
      res.json({ ok: true, remaining: resRec.remainingHashes.length });
    } catch (err) {
      next(err);
    }
  });

  router.post('/auth/passkeys/challenge', async (req, res) => {
    const rpId = req.hostname || 'localhost';
    res.json({ options: createWebAuthnChallenge(req.auth!.userId, rpId) });
  });

  router.post('/auth/sso', requireRole('owner', 'admin'), async (req, res, next) => {
    try {
      const auth = req.auth!;
      const generateScim = Boolean(req.body?.rotateScimToken);
      const rawScim = generateScim ? `lp_scim_${generateOpaqueToken(24)}` : null;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [ex] = await tx.select().from(ssoConnections).where(eq(ssoConnections.workspaceId, auth.workspaceId)).limit(1);
        const vals = {
          provider: req.body?.provider === 'workos' ? 'workos' : 'native_saml',
          idpEntityId: String(req.body?.idpEntityId || '').trim(),
          idpSsoUrl: String(req.body?.idpSsoUrl || '').trim(),
          idpCertPem: String(req.body?.idpCertPem || '').trim(),
          enforced: Boolean(req.body?.enforced),
          enabled: Boolean(req.body?.enabled),
          ...(rawScim ? { scimTokenHash: sha256Hex(rawScim) } : {}),
          updatedAt: new Date(),
        };
        if (ex) return tx.update(ssoConnections).set(vals).where(eq(ssoConnections.id, ex.id)).returning();
        return tx.insert(ssoConnections).values({ workspaceId: auth.workspaceId, ...vals }).returning();
      });
      res.json({ sso: { ...row, scimTokenHash: undefined, hasScimToken: Boolean(row.scimTokenHash) }, scimTokenOnce: rawScim });
    } catch (err) {
      next(err);
    }
  });

  // ---------- 4. SLACK & QUICKBOOKS / XERO INTEGRATIONS ----------
  router.get('/integrations', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(integrationConnections).where(eq(integrationConnections.workspaceId, auth.workspaceId))
      );
      res.json({
        integrations: rows.map(({ webhookUrlEncrypted, credentialsEncrypted, ...r }) => ({
          ...r,
          hasWebhook: Boolean(webhookUrlEncrypted),
          hasCredentials: Boolean(credentialsEncrypted),
        })),
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/integrations', requireRole('owner', 'admin'), async (req, res, next) => {
    try {
      const provider = ['slack', 'quickbooks', 'xero'].includes(req.body?.provider) ? String(req.body.provider) : '';
      if (!provider) return void res.status(400).json({ error: 'provider must be slack, quickbooks, or xero.' });
      const auth = req.auth!;
      const encKey = getEnv().ENCRYPTION_MASTER_KEY;
      const whEnc = req.body?.webhookUrl ? encryptSecret(String(req.body.webhookUrl).trim(), encKey) : undefined;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [ex] = await tx.select().from(integrationConnections).where(and(eq(integrationConnections.workspaceId, auth.workspaceId), eq(integrationConnections.provider, provider))).limit(1);
        const vals = {
          enabled: Boolean(req.body?.enabled ?? true),
          ...(whEnc !== undefined ? { webhookUrlEncrypted: whEnc, lastStatus: 'configured' } : {}),
          updatedAt: new Date(),
        };
        if (ex) return tx.update(integrationConnections).set(vals).where(eq(integrationConnections.id, ex.id)).returning();
        return tx.insert(integrationConnections).values({ workspaceId: auth.workspaceId, provider, ...vals }).returning();
      });
      res.json({ integration: { ...row, webhookUrlEncrypted: undefined, credentialsEncrypted: undefined } });
    } catch (err) {
      next(err);
    }
  });

  router.post('/integrations/slack/test', requireRole('owner', 'admin'), async (req, res, next) => {
    try {
      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(integrationConnections).where(and(eq(integrationConnections.workspaceId, auth.workspaceId), eq(integrationConnections.provider, 'slack'))).limit(1)
      );
      const url = row?.webhookUrlEncrypted ? decryptSecret(row.webhookUrlEncrypted, getEnv().ENCRYPTION_MASTER_KEY) : '';
      const result = await sendSlackAlert({ webhookUrl: url, event: 'test', text: 'Slack alert connection verified from LeadPulse.' });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/integrations/accounting/sync', requireRole('owner', 'admin'), async (req, res, next) => {
    try {
      const provider: 'quickbooks' | 'xero' = req.body?.provider === 'xero' ? 'xero' : 'quickbooks';
      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(integrationConnections).where(and(eq(integrationConnections.workspaceId, auth.workspaceId), eq(integrationConnections.provider, provider))).limit(1)
      );
      const result = await syncInvoiceToAccountingAdapter({
        provider,
        invoiceId: String(req.body?.invoiceId || 'INV-TEST'),
        amountCents: Number(req.body?.amountCents || 0),
        currency: String(req.body?.currency || 'USD'),
        customerEmail: String(req.body?.customerEmail || ''),
        hasCredentials: Boolean(row?.credentialsEncrypted),
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // ---------- 5. WORKSPACE i18n & RTL LOCALE ----------
  router.get('/i18n/locale', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(workspaceLocaleSettings).where(eq(workspaceLocaleSettings.workspaceId, auth.workspaceId)).limit(1)
      );
      const meta = getLocaleMeta(row?.defaultLocale || 'en');
      res.json({ defaultLocale: meta.locale, rtlEnabled: Boolean(row?.rtlEnabled || meta.dir === 'rtl'), dir: row?.rtlEnabled ? 'rtl' : meta.dir });
    } catch (err) {
      next(err);
    }
  });

  router.post('/i18n/locale', requireRole('owner', 'admin'), async (req, res, next) => {
    try {
      const auth = req.auth!;
      const locale = ['en', 'hi', 'es', 'ar'].includes(String(req.body?.defaultLocale)) ? String(req.body.defaultLocale) : 'en';
      const meta = getLocaleMeta(locale);
      const rtlEnabled = req.body?.rtlEnabled !== undefined ? Boolean(req.body.rtlEnabled) : meta.dir === 'rtl';
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [ex] = await tx.select().from(workspaceLocaleSettings).where(eq(workspaceLocaleSettings.workspaceId, auth.workspaceId)).limit(1);
        if (ex) return tx.update(workspaceLocaleSettings).set({ defaultLocale: locale, rtlEnabled, updatedAt: new Date() }).where(eq(workspaceLocaleSettings.id, ex.id)).returning();
        return tx.insert(workspaceLocaleSettings).values({ workspaceId: auth.workspaceId, defaultLocale: locale, rtlEnabled }).returning();
      });
      res.json({ settings: row, dir: row.rtlEnabled ? 'rtl' : 'ltr' });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
