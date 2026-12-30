import { Router, type NextFunction, type Request, type Response } from 'express';
import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { decryptSecret, encryptSecret, generateOpaqueToken } from '../crypto.js';
import { getSystemDb, withTenantDb } from '../db/index.js';
import {
  activities,
  companies,
  contacts,
  contactTags,
  formPartialSessions,
  forms,
  formSubmissions,
  formVersions,
  legacyFunnels,
  mediaAssets,
  opportunities,
  pipelines,
  pipelineStages,
  scoringRules,
  tags,
  workspaceMemberships,
} from '../db/schema.js';
import { getEnv } from '../env.js';
import { domainEvents } from '../events.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { ensureWorkspaceCrmDefaults } from '../crm/bootstrap.js';
import {
  extractDomain,
  normalizeEmail,
  normalizePhoneE164,
  splitFullName,
} from '../crm/normalize.js';
import { evaluateScoringRules, type ScoringRuleRow } from '../crm/scoring.js';
import {
  evaluateBranchRules,
  extractHiddenFields,
  FORM_MODES,
  formSchemaDefinition,
  legacyFunnelToFormSchema,
  type FormField,
  type FormSchema,
} from '../forms/engine.js';
import { verifyTurnstileToken } from '../forms/turnstile.js';
import { sendSignedWebhook } from '../forms/webhooks.js';
import { createRedisRateLimiter } from '../redis.js';
import { buildPrivateObjectKey, createPresignedUploadUrl } from '../storage.js';
import { ALLOWED_MEDIA_MIME_TYPES, isPublicHttpsUrl, MAX_MEDIA_BYTES, slugify } from '../validation.js';

const uuidParam = z.string().uuid();

function parseUuid(raw: unknown): string | null {
  const r = uuidParam.safeParse(raw);
  return r.success ? r.data : null;
}

function escapeHtmlAttr(str: string): string {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const formCreateSchema = z.object({
  slug: z.string().trim().min(1).max(120).optional(),
  name: z.string().trim().min(1).max(160).optional(),
  category: z.string().trim().min(1).max(120).default('General'),
  brandName: z.string().trim().min(1).max(120).default('LeadPulse'),
  accentColor: z.string().trim().regex(/^#[0-9a-fA-F]{3,8}$/).default('#2563eb'),
  headline: z.string().trim().min(1).max(300),
  subheadline: z.string().trim().max(600).default(''),
  offerBadge: z.string().trim().max(200).default(''),
  ctaText: z.string().trim().max(120).default('Submit Request'),
  mode: z.enum(FORM_MODES).default('quiz'),
  webhookUrl: z.string().trim().max(500).default(''),
  webhookSecret: z.string().trim().max(256).optional(),
  turnstileEnabled: z.boolean().default(false),
  autoCreateDeal: z.boolean().default(false),
  dealValueCents: z.coerce.number().int().min(0).max(1_000_000_000).default(150000),
  pipelineId: z.string().uuid().nullable().optional(),
  stageId: z.string().uuid().nullable().optional(),
  submitTags: z.array(z.string().trim().min(1).max(60)).max(20).default(['Inbound']),
  schema: formSchemaDefinition.optional(),
  publishNow: z.boolean().optional().default(false),
  legacyFunnelId: z.string().trim().max(120).optional(),
});

const formUpdateSchema = formCreateSchema.partial();

const publicPartialSchema = z.object({
  sessionToken: z.string().trim().min(8).max(120),
  currentStepKey: z.string().trim().max(80).default(''),
  currentStepIndex: z.coerce.number().int().min(0).max(100).default(0),
  answers: z.record(z.unknown()).default({}),
  hiddenFields: z.record(z.unknown()).optional().default({}),
});

const publicSubmitSchema = z.object({
  sessionToken: z.string().trim().max(120).optional(),
  answers: z.record(z.unknown()).default({}),
  hiddenFields: z.record(z.unknown()).optional().default({}),
  turnstileToken: z.string().trim().max(4096).optional().default(''),
});

const publicUploadSchema = z.object({
  filename: z.string().trim().min(1).max(160),
  mimeType: z.enum(ALLOWED_MEDIA_MIME_TYPES),
  sizeBytes: z.number().int().min(1).max(MAX_MEDIA_BYTES),
});

async function seedFormsFromLegacyFunnels(
  tx: Parameters<Parameters<typeof withTenantDb>[1]>[0],
  workspaceId: string,
  userId: string
) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'forms:' + workspaceId}))`);
  const existing = await tx
    .select({ id: forms.id })
    .from(forms)
    .where(and(eq(forms.workspaceId, workspaceId), isNull(forms.deletedAt)))
    .limit(1);
  if (existing.length > 0) return;

  const legFunnels = await tx
    .select()
    .from(legacyFunnels)
    .where(and(eq(legacyFunnels.workspaceId, workspaceId), isNull(legacyFunnels.deletedAt)))
    .orderBy(asc(legacyFunnels.sortOrder));

  for (const lf of legFunnels) {
    const schema = legacyFunnelToFormSchema({ questions: lf.questionsJson });
    const baseSlug = slugify(lf.slug || lf.category, 'form');
    const suffix = generateOpaqueToken(3).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 4);
    const slug = `${baseSlug}-${suffix}`;
    const [created] = await tx
      .insert(forms)
      .values({
        workspaceId,
        slug,
        name: lf.category,
        category: lf.category,
        brandName: lf.brandName,
        accentColor: lf.accentColor,
        headline: lf.headline,
        subheadline: lf.subheadline,
        offerBadge: lf.offerBadge,
        ctaText: lf.ctaText,
        mode: 'quiz',
        status: 'published',
        webhookUrl: lf.webhookUrl || '',
        draftSchemaJson: schema as unknown as Record<string, unknown>,
        legacyFunnelId: lf.legacyId,
      })
      .returning();

    const [ver] = await tx
      .insert(formVersions)
      .values({
        workspaceId,
        formId: created.id,
        versionNumber: 1,
        mode: 'quiz',
        schemaJson: schema as unknown as Record<string, unknown>,
        brandingJson: {
          brandName: lf.brandName,
          accentColor: lf.accentColor,
          headline: lf.headline,
          subheadline: lf.subheadline,
          offerBadge: lf.offerBadge,
          ctaText: lf.ctaText,
          category: lf.category,
        },
        publishedByUserId: userId,
      })
      .returning();

    await tx
      .update(forms)
      .set({ activeVersionId: ver.id })
      .where(eq(forms.id, created.id));
  }
}

async function ensureTagIds(
  tx: Parameters<Parameters<typeof withTenantDb>[1]>[0],
  workspaceId: string,
  tagNames: string[]
): Promise<string[]> {
  const ids: string[] = [];
  for (const raw of tagNames) {
    const clean = raw.trim();
    if (!clean) continue;
    await tx.insert(tags).values({ workspaceId, name: clean }).onConflictDoNothing();
    const [row] = await tx
      .select({ id: tags.id })
      .from(tags)
      .where(and(eq(tags.workspaceId, workspaceId), sql`lower(${tags.name}) = lower(${clean})`))
      .limit(1);
    if (row) ids.push(row.id);
  }
  return ids;
}

function asScoringRules(rows: Array<typeof scoringRules.$inferSelect>): ScoringRuleRow[] {
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    ruleKind: r.ruleKind,
    conditionJson: r.conditionJson,
    points: r.points,
    isActive: r.isActive,
    priority: r.priority,
  }));
}

function extractCrmFieldsFromAnswers(fields: FormField[], answers: Record<string, unknown>) {
  let fullName = '';
  let email = '';
  let phone = '';
  let company = '';
  const extraNotes: string[] = [];
  let optionScoreBonus = 0;

  for (const f of fields) {
    const val = answers[f.key];
    if (val === undefined || val === null || val === '') continue;
    const text = Array.isArray(val)
      ? val.map(String).join(', ')
      : typeof val === 'object'
      ? String((val as Record<string, unknown>).filename || (val as Record<string, unknown>).objectKey || 'Attached')
      : String(val).trim();

    if (f.crmMap === 'fullName' || (!fullName && f.key === 'full_name')) fullName = text;
    else if (f.crmMap === 'email' || (!email && f.type === 'email')) email = text;
    else if (f.crmMap === 'phone' || (!phone && f.type === 'phone')) phone = text;
    else if (f.crmMap === 'company' || (!company && f.key === 'company')) company = text;
    else {
      extraNotes.push(`${f.label}: ${text}`);
    }

    if (f.options && f.options.length > 0) {
      const picked = Array.isArray(val) ? val.map(String) : [String(val)];
      for (const opt of f.options) {
        if (picked.includes(opt.value || opt.label) && typeof opt.score === 'number') {
          optionScoreBonus += opt.score;
        }
      }
    }
  }

  return {
    fullName: fullName || (email ? email.split('@')[0] : 'Unknown'),
    email: normalizeEmail(email),
    phoneRaw: phone,
    phoneE164: normalizePhoneE164(phone),
    company,
    notes: extraNotes.join(' • '),
    optionScoreBonus,
  };
}

function sanitizeFormForAdmin(f: typeof forms.$inferSelect) {
  return {
    id: f.id,
    slug: f.slug,
    name: f.name,
    category: f.category,
    brandName: f.brandName,
    accentColor: f.accentColor,
    headline: f.headline,
    subheadline: f.subheadline,
    offerBadge: f.offerBadge,
    ctaText: f.ctaText,
    mode: f.mode,
    status: f.status,
    activeVersionId: f.activeVersionId,
    webhookUrl: f.webhookUrl,
    hasWebhookSecret: Boolean(f.webhookSecretEncrypted),
    turnstileEnabled: f.turnstileEnabled,
    autoCreateDeal: f.autoCreateDeal,
    dealValueCents: f.dealValueCents,
    pipelineId: f.pipelineId,
    stageId: f.stageId,
    submitTags: f.submitTagsJson,
    draftSchema: f.draftSchemaJson,
    legacyFunnelId: f.legacyFunnelId,
    createdAt: f.createdAt,
    updatedAt: f.updatedAt,
  };
}

// ==========================================
// ADMIN FORMS ROUTER (mounted under /api)
// ==========================================
export function createFormsAdminRouter(
  apiRateLimit: (req: Request, res: Response, next: NextFunction) => void | Promise<void>
) {
  const router = Router();
  router.use('/forms', apiRateLimit, requireAuth);

  router.get('/forms', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        await seedFormsFromLegacyFunnels(tx, auth.workspaceId, auth.userId);
        const list = await tx
          .select()
          .from(forms)
          .where(and(eq(forms.workspaceId, auth.workspaceId), isNull(forms.deletedAt)))
          .orderBy(desc(forms.updatedAt));

        const subCounts = await tx
          .select({ formId: formSubmissions.formId, cnt: sql<number>`count(*)::int` })
          .from(formSubmissions)
          .where(eq(formSubmissions.workspaceId, auth.workspaceId))
          .groupBy(formSubmissions.formId);
        const partCounts = await tx
          .select({ formId: formPartialSessions.formId, cnt: sql<number>`count(*)::int` })
          .from(formPartialSessions)
          .where(and(eq(formPartialSessions.workspaceId, auth.workspaceId), eq(formPartialSessions.isCompleted, false)))
          .groupBy(formPartialSessions.formId);

        const sMap = new Map(subCounts.map((r) => [r.formId, r.cnt]));
        const pMap = new Map(partCounts.map((r) => [r.formId, r.cnt]));

        return list.map((f) => ({
          ...sanitizeFormForAdmin(f),
          submissionCount: sMap.get(f.id) ?? 0,
          abandonedCount: pMap.get(f.id) ?? 0,
        }));
      });
      res.json({ forms: rows });
    } catch (err) {
      next(err);
    }
  });

  router.post('/forms', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const auth = req.auth!;
      const parsed = formCreateSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid form payload.' });
        return;
      }
      const d = parsed.data;
      const env = getEnv();
      const baseSlug = slugify(d.slug || d.category || d.name || 'form', 'form');
      const slug = `${baseSlug}-${generateOpaqueToken(3).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 5)}`;
      const schema = d.schema || legacyFunnelToFormSchema({ questions: [] });
      const rawWebhookSecret = d.webhookSecret || (d.webhookUrl ? `whsec_${generateOpaqueToken(20)}` : '');
      const encSecret = rawWebhookSecret ? encryptSecret(rawWebhookSecret, env.ENCRYPTION_MASTER_KEY) : null;

      const created = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [f] = await tx
          .insert(forms)
          .values({
            workspaceId: auth.workspaceId,
            slug,
            name: d.name || d.category,
            category: d.category,
            brandName: d.brandName,
            accentColor: d.accentColor,
            headline: d.headline,
            subheadline: d.subheadline,
            offerBadge: d.offerBadge,
            ctaText: d.ctaText,
            mode: d.mode,
            status: d.publishNow ? 'published' : 'draft',
            webhookUrl: d.webhookUrl,
            webhookSecretEncrypted: encSecret,
            turnstileEnabled: d.turnstileEnabled,
            autoCreateDeal: d.autoCreateDeal,
            dealValueCents: d.dealValueCents,
            pipelineId: d.pipelineId ?? null,
            stageId: d.stageId ?? null,
            submitTagsJson: d.submitTags,
            draftSchemaJson: schema as unknown as Record<string, unknown>,
            legacyFunnelId: d.legacyFunnelId ?? null,
          })
          .returning();

        let version = null;
        if (d.publishNow) {
          const [v] = await tx
            .insert(formVersions)
            .values({
              workspaceId: auth.workspaceId,
              formId: f.id,
              versionNumber: 1,
              mode: d.mode,
              schemaJson: schema as unknown as Record<string, unknown>,
              brandingJson: {
                brandName: f.brandName,
                accentColor: f.accentColor,
                headline: f.headline,
                subheadline: f.subheadline,
                offerBadge: f.offerBadge,
                ctaText: f.ctaText,
                category: f.category,
              },
              publishedByUserId: auth.userId,
            })
            .returning();
          version = v;
          const [updated] = await tx
            .update(forms)
            .set({ activeVersionId: v.id })
            .where(eq(forms.id, f.id))
            .returning();
          return { form: updated, version };
        }
        return { form: f, version };
      });

      if (created.version) {
        await domainEvents.emit({
          type: 'form.published',
          workspaceId: auth.workspaceId,
          actorUserId: auth.userId,
          entityType: 'form',
          entityId: created.form.id,
          payload: { slug: created.form.slug, versionNumber: created.version.versionNumber },
          ipAddress: req.ip,
        });
      }

      res.status(201).json({
        form: sanitizeFormForAdmin(created.form),
        version: created.version,
        webhookSecret: rawWebhookSecret || undefined,
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/forms/:id', async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid form id.' });
      const auth = req.auth!;
      const data = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [f] = await tx
          .select()
          .from(forms)
          .where(and(eq(forms.id, id), eq(forms.workspaceId, auth.workspaceId), isNull(forms.deletedAt)))
          .limit(1);
        if (!f) return null;
        const versions = await tx
          .select({
            id: formVersions.id,
            versionNumber: formVersions.versionNumber,
            mode: formVersions.mode,
            createdAt: formVersions.createdAt,
          })
          .from(formVersions)
          .where(eq(formVersions.formId, id))
          .orderBy(desc(formVersions.versionNumber))
          .limit(20);
        return { form: sanitizeFormForAdmin(f), versions };
      });
      if (!data) return void res.status(404).json({ error: 'Form not found.' });
      res.json(data);
    } catch (err) {
      next(err);
    }
  });

  router.patch('/forms/:id', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid form id.' });
      const parsed = formUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid update payload.' });
      }
      const d = parsed.data;
      const auth = req.auth!;
      const env = getEnv();

      const updates: Record<string, unknown> = { updatedAt: new Date() };
      if (d.name !== undefined) updates.name = d.name;
      if (d.category !== undefined) updates.category = d.category;
      if (d.brandName !== undefined) updates.brandName = d.brandName;
      if (d.accentColor !== undefined) updates.accentColor = d.accentColor;
      if (d.headline !== undefined) updates.headline = d.headline;
      if (d.subheadline !== undefined) updates.subheadline = d.subheadline;
      if (d.offerBadge !== undefined) updates.offerBadge = d.offerBadge;
      if (d.ctaText !== undefined) updates.ctaText = d.ctaText;
      if (d.mode !== undefined) updates.mode = d.mode;
      if (d.webhookUrl !== undefined) updates.webhookUrl = d.webhookUrl;
      if (d.webhookSecret !== undefined && d.webhookSecret.length > 0) {
        updates.webhookSecretEncrypted = encryptSecret(d.webhookSecret, env.ENCRYPTION_MASTER_KEY);
      }
      if (d.turnstileEnabled !== undefined) updates.turnstileEnabled = d.turnstileEnabled;
      if (d.autoCreateDeal !== undefined) updates.autoCreateDeal = d.autoCreateDeal;
      if (d.dealValueCents !== undefined) updates.dealValueCents = d.dealValueCents;
      if (d.pipelineId !== undefined) updates.pipelineId = d.pipelineId;
      if (d.stageId !== undefined) updates.stageId = d.stageId;
      if (d.submitTags !== undefined) updates.submitTagsJson = d.submitTags;
      if (d.schema !== undefined) updates.draftSchemaJson = d.schema as unknown as Record<string, unknown>;

      const [updated] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) =>
        tx
          .update(forms)
          .set(updates)
          .where(and(eq(forms.id, id), eq(forms.workspaceId, auth.workspaceId), isNull(forms.deletedAt)))
          .returning()
      );
      if (!updated) return void res.status(404).json({ error: 'Form not found.' });
      res.json({ form: sanitizeFormForAdmin(updated) });
    } catch (err) {
      next(err);
    }
  });

  router.post('/forms/:id/publish', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid form id.' });
      const auth = req.auth!;
      const env = getEnv();

      const out = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [f] = await tx
          .select()
          .from(forms)
          .where(and(eq(forms.id, id), eq(forms.workspaceId, auth.workspaceId), isNull(forms.deletedAt)))
          .limit(1);
        if (!f) return null;

        // Validate schema strictly before publishing
        const schemaCheck = formSchemaDefinition.safeParse(f.draftSchemaJson);
        if (!schemaCheck.success) {
          throw new Error(`Cannot publish invalid schema: ${schemaCheck.error.issues[0]?.message}`);
        }

        const [lastVer] = await tx
          .select({ versionNumber: formVersions.versionNumber })
          .from(formVersions)
          .where(eq(formVersions.formId, id))
          .orderBy(desc(formVersions.versionNumber))
          .limit(1);
        const nextNum = (lastVer?.versionNumber ?? 0) + 1;

        const [ver] = await tx
          .insert(formVersions)
          .values({
            workspaceId: auth.workspaceId,
            formId: f.id,
            versionNumber: nextNum,
            mode: f.mode,
            schemaJson: schemaCheck.data as unknown as Record<string, unknown>,
            brandingJson: {
              brandName: f.brandName,
              accentColor: f.accentColor,
              headline: f.headline,
              subheadline: f.subheadline,
              offerBadge: f.offerBadge,
              ctaText: f.ctaText,
              category: f.category,
            },
            publishedByUserId: auth.userId,
          })
          .returning();

        const webhookSecretEnc =
          !f.webhookSecretEncrypted && f.webhookUrl
            ? encryptSecret(`whsec_${generateOpaqueToken(20)}`, env.ENCRYPTION_MASTER_KEY)
            : f.webhookSecretEncrypted;

        const [updated] = await tx
          .update(forms)
          .set({
            status: 'published',
            activeVersionId: ver.id,
            webhookSecretEncrypted: webhookSecretEnc,
            updatedAt: new Date(),
          })
          .where(eq(forms.id, f.id))
          .returning();

        return { form: updated, version: ver };
      });
      if (!out) return void res.status(404).json({ error: 'Form not found.' });

      await domainEvents.emit({
        type: 'form.published',
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        entityType: 'form',
        entityId: out.form.id,
        payload: { slug: out.form.slug, versionNumber: out.version.versionNumber },
        ipAddress: req.ip,
      });

      res.json({ form: sanitizeFormForAdmin(out.form), version: out.version });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/forms/:id', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid form id.' });
      const auth = req.auth!;
      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) =>
        tx
          .update(forms)
          .set({ deletedAt: new Date(), updatedAt: new Date() })
          .where(and(eq(forms.id, id), eq(forms.workspaceId, auth.workspaceId)))
      );
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // Drop-off Analytics & Recent Submissions (with HMAC Webhook Delivery Log)
  router.get('/forms/:id/analytics', async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid form id.' });
      const auth = req.auth!;
      const analytics = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const partials = await tx
          .select()
          .from(formPartialSessions)
          .where(and(eq(formPartialSessions.formId, id), eq(formPartialSessions.workspaceId, auth.workspaceId)));
        const subs = await tx
          .select()
          .from(formSubmissions)
          .where(and(eq(formSubmissions.formId, id), eq(formSubmissions.workspaceId, auth.workspaceId)))
          .orderBy(desc(formSubmissions.createdAt))
          .limit(50);

        const totalStarted = partials.length;
        const completedSessions = partials.filter((p) => p.isCompleted).length;
        const abandonedSessions = partials.filter((p) => !p.isCompleted);

        // Step-by-step drop-off aggregation
        const dropOffByStep = new Map<string, number>();
        for (const p of abandonedSessions) {
          const stepKey = p.currentStepKey || `step_${p.currentStepIndex + 1}`;
          dropOffByStep.set(stepKey, (dropOffByStep.get(stepKey) ?? 0) + 1);
        }

        // Source attribution breakdown (UTM)
        const bySource = new Map<string, number>();
        for (const s of subs) {
          const src = (s.hiddenFieldsJson as Record<string, string>)?.utm_source || 'direct';
          bySource.set(src, (bySource.get(src) ?? 0) + 1);
        }

        return {
          totalStarted,
          completedCount: subs.length,
          completedSessions,
          abandonedCount: abandonedSessions.length,
          completionRate: totalStarted > 0 ? Math.round((completedSessions / totalStarted) * 100) : subs.length > 0 ? 100 : 0,
          dropOffByStep: [...dropOffByStep.entries()]
            .map(([stepKey, count]) => ({ stepKey, count }))
            .sort((a, b) => b.count - a.count),
          byUtmSource: [...bySource.entries()].map(([source, count]) => ({ source, count })),
          recentSubmissions: subs.map((s) => ({
            id: s.id,
            contactId: s.contactId,
            opportunityId: s.opportunityId,
            computedScore: s.computedScore,
            outcomeKey: s.outcomeKey,
            turnstileStatus: s.turnstileStatus,
            hiddenFields: s.hiddenFieldsJson,
            answers: s.answersJson,
            webhookStatus: s.webhookStatus,
            webhookAttempts: s.webhookAttempts,
            webhookLastError: s.webhookLastError,
            webhookDeliveryLog: s.webhookDeliveryLogJson,
            createdAt: s.createdAt,
          })),
        };
      });
      res.json(analytics);
    } catch (err) {
      next(err);
    }
  });

  // Send a signed test webhook payload
  router.post('/forms/:id/webhook-test', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid form id.' });
      const auth = req.auth!;
      const env = getEnv();
      const [f] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) =>
        tx
          .select()
          .from(forms)
          .where(and(eq(forms.id, id), eq(forms.workspaceId, auth.workspaceId), isNull(forms.deletedAt)))
          .limit(1)
      );
      if (!f) return void res.status(404).json({ error: 'Form not found.' });
      if (!f.webhookUrl) return void res.status(400).json({ error: 'Set a Webhook URL before sending a test.' });
      if (!isPublicHttpsUrl(f.webhookUrl)) {
        return void res.status(400).json({ error: 'Webhook URL must be a public https:// URL.' });
      }
      const secret = f.webhookSecretEncrypted
        ? decryptSecret(f.webhookSecretEncrypted, env.ENCRYPTION_MASTER_KEY)
        : `whsec_${generateOpaqueToken(16)}`;

      const result = await sendSignedWebhook({
        url: f.webhookUrl,
        secret,
        event: 'form.test',
        payload: {
          event: 'form.test',
          formId: f.id,
          slug: f.slug,
          sample: true,
          sentAt: new Date().toISOString(),
        },
        maxAttempts: 2,
        baseDelayMs: 250,
      });
      res.json({ result });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

// ==========================================
// PUBLIC FORMS ROUTER (/f/:slug, /embed.js, /api/public/forms/:slug*)
// Ships ZERO admin code on hosted routes!
// ==========================================
export function createFormsPublicRouter() {
  const router = Router();
  const publicLimit = createRedisRateLimiter({
    keyPrefix: 'public_form',
    limit: 60,
    windowSeconds: 60,
  });

  async function resolvePublishedForm(slug: string) {
    const sysDb = getSystemDb();
    const [form] = await sysDb
      .select()
      .from(forms)
      .where(
        and(
          sql`lower(${forms.slug}) = lower(${slug})`,
          eq(forms.status, 'published'),
          isNull(forms.deletedAt)
        )
      )
      .limit(1);
    if (!form) return null;

    const [version] = form.activeVersionId
      ? await sysDb.select().from(formVersions).where(eq(formVersions.id, form.activeVersionId)).limit(1)
      : await sysDb
          .select()
          .from(formVersions)
          .where(eq(formVersions.formId, form.id))
          .orderBy(desc(formVersions.versionNumber))
          .limit(1);

    // Owner/first member actor ID so writes execute strictly inside withTenantDb() under RLS
    const [member] = await sysDb
      .select({ userId: workspaceMemberships.userId })
      .from(workspaceMemberships)
      .where(eq(workspaceMemberships.workspaceId, form.workspaceId))
      .orderBy(asc(workspaceMemberships.createdAt))
      .limit(1);

    if (!member) return null;
    return { form, version: version ?? null, actorUserId: member.userId };
  }

  // Auto-resizing embed script widget (<script src="/embed.js" data-form-slug="..." data-mode="inline|popup"></script>)
  router.get('/embed.js', (_req, res) => {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.send(`(function () {
  var script = document.currentScript;
  if (!script) return;
  var slug = script.getAttribute('data-form-slug');
  if (!slug) return;
  var mode = script.getAttribute('data-mode') || 'inline';
  var accent = script.getAttribute('data-color') || '#2563eb';
  var label = script.getAttribute('data-button-label') || 'Open Form';
  var origin = new URL(script.src).origin;
  var src = origin + '/f/' + encodeURIComponent(slug) + '?embed=1' + (window.location.search ? '&' + window.location.search.slice(1) : '');

  function makeIframe() {
    var iframe = document.createElement('iframe');
    iframe.src = src;
    iframe.style.width = '100%';
    iframe.style.minHeight = '420px';
    iframe.style.border = '0';
    iframe.style.borderRadius = '14px';
    iframe.style.display = 'block';
    iframe.setAttribute('loading', 'lazy');
    iframe.setAttribute('title', 'LeadPulse Form ' + slug);
    window.addEventListener('message', function (ev) {
      if (ev.origin !== origin) return;
      if (ev.data && ev.data.type === 'lp-form-resize' && ev.data.slug === slug && Number(ev.data.height) > 100) {
        iframe.style.height = Math.min(2600, Math.ceil(Number(ev.data.height)) + 12) + 'px';
      }
    });
    return iframe;
  }

  if (mode === 'popup') {
    var btn = document.createElement('button');
    btn.textContent = label;
    btn.style.cssText = 'position:fixed;right:20px;bottom:20px;z-index:2147483000;background:' + accent + ';color:#fff;border:0;border-radius:999px;padding:12px 18px;font:600 14px system-ui,sans-serif;cursor:pointer;box-shadow:0 8px 24px rgba(0,0,0,0.2);';
    btn.addEventListener('click', function () {
      var bg = document.createElement('div');
      bg.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,.55);z-index:2147483001;display:flex;align-items:center;justify-content:center;padding:16px;';
      var box = document.createElement('div');
      box.style.cssText = 'width:100%;max-width:680px;max-height:92vh;overflow:auto;background:#fff;border-radius:16px;position:relative;padding:8px;';
      var close = document.createElement('button');
      close.textContent = '✕';
      close.style.cssText = 'position:absolute;top:10px;right:12px;border:0;background:#f1f5f9;border-radius:999px;width:30px;height:30px;cursor:pointer;font-weight:700;z-index:2;';
      close.addEventListener('click', function () { bg.remove(); });
      bg.addEventListener('click', function (e) { if (e.target === bg) bg.remove(); });
      box.appendChild(close);
      box.appendChild(makeIframe());
      bg.appendChild(box);
      document.body.appendChild(bg);
    });
    document.body.appendChild(btn);
  } else {
    var wrap = document.createElement('div');
    wrap.appendChild(makeIframe());
    script.parentNode.insertBefore(wrap, script.nextSibling);
  }
})();`);
  });

  // Hosted standalone /f/:slug page (ZERO admin code shipped!)
  router.get('/f/:slug', async (req, res, next) => {
    try {
      const slug = String(req.params.slug || '').trim();
      const resolved = await resolvePublishedForm(slug);
      if (!resolved) {
        res.status(404).type('html').send('<!doctype html><html><body style="font-family:system-ui;padding:40px;text-align:center;"><h1>Form not found</h1><p>This form is unavailable or not yet published.</p></body></html>');
        return;
      }
      // Allow embedding in iframes on external client sites
      res.removeHeader('X-Frame-Options');
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self' https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self' https://*.supabase.co https://*.amazonaws.com https://*.r2.cloudflarestorage.com https://challenges.cloudflare.com; frame-src 'self' https://challenges.cloudflare.com; frame-ancestors *; object-src 'none'; base-uri 'self'"
      );
      const isEmbed = req.query.embed === '1';
      res.type('html').send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtmlAttr(resolved.form.headline)} — ${escapeHtmlAttr(resolved.form.brandName)}</title>
  <link rel="stylesheet" href="/form-public.css" />
</head>
<body class="lp-public-body${isEmbed ? ' is-embed' : ''}">
  <main class="lp-public-wrap">
    <div id="lp-public-form-mount" data-form-slug="${escapeHtmlAttr(resolved.form.slug)}"></div>
  </main>
  <script type="module" src="/form-renderer.js"></script>
</body>
</html>`);
    } catch (err) {
      next(err);
    }
  });

  // Public form metadata (never exposes webhookUrl or secrets!)
  router.get('/api/public/forms/:slug', publicLimit, async (req, res, next) => {
    try {
      const resolved = await resolvePublishedForm(String(req.params.slug || ''));
      if (!resolved) return void res.status(404).json({ error: 'Published form not found.' });
      const { form, version } = resolved;
      const branding = (version?.brandingJson || {}) as Record<string, string>;
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        slug: form.slug,
        mode: version?.mode || form.mode,
        category: branding.category || form.category,
        brandName: branding.brandName || form.brandName,
        accentColor: branding.accentColor || form.accentColor,
        headline: branding.headline || form.headline,
        subheadline: branding.subheadline || form.subheadline,
        offerBadge: branding.offerBadge || form.offerBadge,
        ctaText: branding.ctaText || form.ctaText,
        turnstileEnabled: form.turnstileEnabled,
        turnstileSiteKey: process.env.TURNSTILE_SITE_KEY || '',
        schema: version?.schemaJson || form.draftSchemaJson,
        versionId: version?.id || null,
      });
    } catch (err) {
      next(err);
    }
  });

  // Partial-submission autosave for drop-off analytics
  router.post('/api/public/forms/:slug/partial', publicLimit, async (req, res, next) => {
    try {
      const resolved = await resolvePublishedForm(String(req.params.slug || ''));
      if (!resolved) return void res.status(404).json({ error: 'Published form not found.' });
      const parsed = publicPartialSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: 'Invalid partial payload.' });
      const hidden = extractHiddenFields(parsed.data.hiddenFields);

      await withTenantDb(
        { userId: resolved.actorUserId, workspaceId: resolved.form.workspaceId },
        async (tx) => {
          await tx
            .insert(formPartialSessions)
            .values({
              workspaceId: resolved.form.workspaceId,
              formId: resolved.form.id,
              versionId: resolved.version?.id ?? null,
              sessionToken: parsed.data.sessionToken,
              currentStepKey: parsed.data.currentStepKey,
              currentStepIndex: parsed.data.currentStepIndex,
              answersJson: parsed.data.answers,
              hiddenFieldsJson: hidden,
              isCompleted: false,
              lastSavedAt: new Date(),
            })
            .onConflictDoUpdate({
              target: [formPartialSessions.formId, formPartialSessions.sessionToken],
              set: {
                currentStepKey: parsed.data.currentStepKey,
                currentStepIndex: parsed.data.currentStepIndex,
                answersJson: parsed.data.answers,
                hiddenFieldsJson: hidden,
                lastSavedAt: new Date(),
              },
            });
        }
      );
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // Presigned private file upload URL for form file_upload fields
  router.post('/api/public/forms/:slug/upload-url', publicLimit, async (req, res, next) => {
    try {
      const resolved = await resolvePublishedForm(String(req.params.slug || ''));
      if (!resolved) return void res.status(404).json({ error: 'Published form not found.' });
      const parsed = publicUploadSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid file.' });

      const objectKey = buildPrivateObjectKey(resolved.form.workspaceId, parsed.data.filename);
      const signed = await createPresignedUploadUrl({
        objectKey,
        mimeType: parsed.data.mimeType,
        sizeBytes: parsed.data.sizeBytes,
      });

      await withTenantDb(
        { userId: resolved.actorUserId, workspaceId: resolved.form.workspaceId },
        async (tx) => {
          await tx.insert(mediaAssets).values({
            workspaceId: resolved.form.workspaceId,
            uploadedByUserId: resolved.actorUserId,
            storageProvider: signed.provider,
            bucket: signed.bucket,
            objectKey,
            originalFilename: parsed.data.filename,
            mimeType: parsed.data.mimeType,
            sizeBytes: parsed.data.sizeBytes,
          });
        }
      );

      res.status(201).json({ objectKey, uploadUrl: signed.uploadUrl, expiresIn: signed.expiresIn });
    } catch (err) {
      next(err);
    }
  });

  // Public Form Submit -> Turnstile -> Branching -> CRM Upsert -> Deal/Tags/Activity -> form.submitted -> HMAC Webhook
  router.post('/api/public/forms/:slug/submit', publicLimit, async (req, res, next) => {
    try {
      const resolved = await resolvePublishedForm(String(req.params.slug || ''));
      if (!resolved) return void res.status(404).json({ error: 'Published form not found.' });
      const parsed = publicSubmitSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: 'Invalid submission payload.' });

      const { form, version, actorUserId } = resolved;
      const turnstile = await verifyTurnstileToken({
        enabled: form.turnstileEnabled,
        token: parsed.data.turnstileToken,
        remoteIp: req.ip ?? null,
      });
      if (!turnstile.ok) {
        res.status(403).json({ error: turnstile.reason || 'Bot check failed.', turnstileStatus: turnstile.status });
        return;
      }

      const rawSchema = (version?.schemaJson || form.draftSchemaJson) as FormSchema;
      const fields = Array.isArray(rawSchema?.fields) ? rawSchema.fields : [];
      const rules = Array.isArray(rawSchema?.rules) ? rawSchema.rules : [];
      const outcomes = Array.isArray(rawSchema?.outcomes) ? rawSchema.outcomes : [];
      const hidden = extractHiddenFields(parsed.data.hiddenFields);

      const branch = evaluateBranchRules(rules, parsed.data.answers);
      const outcomeKey = branch.outcomeKey || 'default';
      const outcome = outcomes.find((o) => o.key === outcomeKey) || {
        key: outcomeKey,
        title: 'Thank You!',
        message: 'Your submission has been received.',
        redirectUrl: '',
        disqualified: branch.action === 'disqualify',
      };

      const mapped = extractCrmFieldsFromAnswers(fields, parsed.data.answers);
      const allTags = [...new Set([...(form.submitTagsJson || []), ...branch.addTags])];

      // Perform ALL CRM & submission writes strictly under PostgreSQL RLS
      const txResult = await withTenantDb(
        { userId: actorUserId, workspaceId: form.workspaceId },
        async (tx) => {
          await ensureWorkspaceCrmDefaults(tx, form.workspaceId);

          // Company lookup/create
          let companyId: string | null = null;
          if (mapped.company) {
            const [existingCo] = await tx
              .select({ id: companies.id })
              .from(companies)
              .where(and(eq(companies.workspaceId, form.workspaceId), sql`lower(${companies.name}) = lower(${mapped.company})`, isNull(companies.deletedAt)))
              .limit(1);
            if (existingCo) {
              companyId = existingCo.id;
            } else {
              const [newCo] = await tx
                .insert(companies)
                .values({
                  workspaceId: form.workspaceId,
                  name: mapped.company,
                  domain: extractDomain(mapped.email),
                })
                .returning({ id: companies.id });
              companyId = newCo.id;
            }
          }

          // Contact dedupe/upsert by normalized email or E.164 phone
          let existingContact: typeof contacts.$inferSelect | null = null;
          if (mapped.email) {
            const [r] = await tx
              .select()
              .from(contacts)
              .where(and(eq(contacts.workspaceId, form.workspaceId), eq(contacts.email, mapped.email), isNull(contacts.deletedAt), isNull(contacts.mergedIntoId)))
              .limit(1);
            if (r) existingContact = r;
          }
          if (!existingContact && mapped.phoneE164) {
            const [r] = await tx
              .select()
              .from(contacts)
              .where(and(eq(contacts.workspaceId, form.workspaceId), eq(contacts.phoneE164, mapped.phoneE164), isNull(contacts.deletedAt), isNull(contacts.mergedIntoId)))
              .limit(1);
            if (r) existingContact = r;
          }

          const ruleRows = asScoringRules(
            await tx.select().from(scoringRules).where(eq(scoringRules.workspaceId, form.workspaceId))
          );
          const { score: ruleScore } = evaluateScoringRules(
            {
              email: mapped.email,
              phoneE164: mapped.phoneE164,
              phoneRaw: mapped.phoneRaw,
              source: 'Inbound Funnel',
              category: form.category,
              notes: mapped.notes,
              tags: allTags,
              activityTypes: ['form_submit'],
            },
            ruleRows
          );
          const finalScore = Math.max(0, Math.min(100, ruleScore + mapped.optionScoreBonus));

          let contactId: string;
          if (existingContact) {
            const mergedCustom = {
              ...(existingContact.customFieldsJson || {}),
              ...(Object.keys(hidden).length > 0 ? { attribution: hidden } : {}),
            };
            await tx
              .update(contacts)
              .set({
                fullName: mapped.fullName !== 'Unknown' ? mapped.fullName : existingContact.fullName,
                phoneRaw: mapped.phoneRaw || existingContact.phoneRaw,
                phoneE164: mapped.phoneE164 || existingContact.phoneE164,
                companyId: companyId ?? existingContact.companyId,
                leadScore: Math.max(existingContact.leadScore, finalScore),
                notes: [existingContact.notes, mapped.notes].filter(Boolean).join('\n').slice(0, 4000),
                customFieldsJson: mergedCustom,
                lastActivityAt: new Date(),
                updatedAt: new Date(),
              })
              .where(eq(contacts.id, existingContact.id));
            contactId = existingContact.id;
          } else {
            const parts = splitFullName(mapped.fullName);
            const [created] = await tx
              .insert(contacts)
              .values({
                workspaceId: form.workspaceId,
                companyId,
                firstName: parts.firstName,
                lastName: parts.lastName,
                fullName: parts.fullName,
                email: mapped.email,
                phoneRaw: mapped.phoneRaw,
                phoneE164: mapped.phoneE164,
                source: 'Inbound Funnel',
                category: form.category,
                status: outcome.disqualified ? 'New' : finalScore >= 85 ? 'Qualified' : 'New',
                leadScore: finalScore,
                notes: mapped.notes,
                customFieldsJson: Object.keys(hidden).length > 0 ? { attribution: hidden } : {},
              })
              .returning({ id: contacts.id });
            contactId = created.id;
          }

          if (allTags.length > 0) {
            const tagIds = await ensureTagIds(tx, form.workspaceId, allTags);
            for (const tid of tagIds) {
              await tx
                .insert(contactTags)
                .values({ workspaceId: form.workspaceId, contactId, tagId: tid })
                .onConflictDoNothing();
            }
          }

          let opportunityId: string | null = null;
          if (form.autoCreateDeal && !outcome.disqualified) {
            let pipelineId = form.pipelineId;
            let stageId = form.stageId;
            if (!pipelineId) {
              const [pl] = await tx
                .select()
                .from(pipelines)
                .where(and(eq(pipelines.workspaceId, form.workspaceId), isNull(pipelines.deletedAt)))
                .orderBy(desc(pipelines.isDefault), asc(pipelines.createdAt))
                .limit(1);
              pipelineId = pl?.id ?? null;
            }
            if (pipelineId && !stageId) {
              const [st] = await tx
                .select()
                .from(pipelineStages)
                .where(eq(pipelineStages.pipelineId, pipelineId))
                .orderBy(asc(pipelineStages.position))
                .limit(1);
              stageId = st?.id ?? null;
            }
            if (pipelineId && stageId) {
              const [opp] = await tx
                .insert(opportunities)
                .values({
                  workspaceId: form.workspaceId,
                  contactId,
                  companyId,
                  pipelineId,
                  stageId,
                  title: `${mapped.fullName} — ${form.category}`,
                  valueCents: form.dealValueCents,
                  ownerId: actorUserId,
                })
                .returning({ id: opportunities.id });
              opportunityId = opp.id;
            }
          }

          await tx.insert(activities).values({
            workspaceId: form.workspaceId,
            contactId,
            companyId,
            opportunityId,
            actorUserId,
            activityType: 'form_submit',
            summary: `Submitted form "${form.name}" (score ${finalScore}${hidden.utm_source ? `, utm: ${hidden.utm_source}` : ''})`,
            payloadJson: { formId: form.id, slug: form.slug, outcomeKey, hiddenFields: hidden },
          });

          const [submission] = await tx
            .insert(formSubmissions)
            .values({
              workspaceId: form.workspaceId,
              formId: form.id,
              versionId: version?.id ?? null,
              sessionToken: parsed.data.sessionToken ?? null,
              contactId,
              opportunityId,
              answersJson: parsed.data.answers,
              hiddenFieldsJson: hidden,
              computedScore: finalScore,
              outcomeKey,
              turnstileStatus: turnstile.status,
              ipAddress: req.ip ?? null,
              userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'].slice(0, 300) : null,
            })
            .returning();

          if (parsed.data.sessionToken) {
            await tx
              .insert(formPartialSessions)
              .values({
                workspaceId: form.workspaceId,
                formId: form.id,
                versionId: version?.id ?? null,
                sessionToken: parsed.data.sessionToken,
                currentStepKey: 'submitted',
                currentStepIndex: fields.length,
                answersJson: parsed.data.answers,
                hiddenFieldsJson: hidden,
                isCompleted: true,
                completedAt: new Date(),
                lastSavedAt: new Date(),
              })
              .onConflictDoUpdate({
                target: [formPartialSessions.formId, formPartialSessions.sessionToken],
                set: {
                  isCompleted: true,
                  completedAt: new Date(),
                  lastSavedAt: new Date(),
                  answersJson: parsed.data.answers,
                  hiddenFieldsJson: hidden,
                },
              });
          }

          return { submission, contactId, opportunityId, finalScore, outcome };
        }
      );

      // Dispatch HMAC-signed webhook with retry & delivery log
      let webhookResult = null;
      if (form.webhookUrl) {
        const env = getEnv();
        const secret = form.webhookSecretEncrypted
          ? decryptSecret(form.webhookSecretEncrypted, env.ENCRYPTION_MASTER_KEY)
          : `whsec_${form.id}`;
        webhookResult = await sendSignedWebhook({
          url: form.webhookUrl,
          secret,
          event: 'form.submitted',
          payload: {
            event: 'form.submitted',
            formId: form.id,
            slug: form.slug,
            submissionId: txResult.submission.id,
            contactId: txResult.contactId,
            opportunityId: txResult.opportunityId,
            score: txResult.finalScore,
            outcomeKey,
            tags: allTags,
            answers: parsed.data.answers,
            hiddenFields: hidden,
            submittedAt: new Date().toISOString(),
          },
          maxAttempts: 3,
          baseDelayMs: 250,
        });

        await withTenantDb({ userId: actorUserId, workspaceId: form.workspaceId }, async (tx) => {
          await tx
            .update(formSubmissions)
            .set({
              webhookStatus: webhookResult!.status,
              webhookAttempts: webhookResult!.attempts,
              webhookLastError: webhookResult!.lastError,
              webhookDeliveryLogJson: webhookResult!.logs as unknown as Array<Record<string, unknown>>,
            })
            .where(eq(formSubmissions.id, txResult.submission.id));
        });
      }

      await domainEvents.emit({
        type: 'form.submitted',
        workspaceId: form.workspaceId,
        actorUserId,
        entityType: 'form_submission',
        entityId: txResult.submission.id,
        payload: {
          formId: form.id,
          slug: form.slug,
          contactId: txResult.contactId,
          opportunityId: txResult.opportunityId,
          score: txResult.finalScore,
          utmSource: hidden.utm_source || '',
          webhookStatus: webhookResult?.status || 'none',
        },
        ipAddress: req.ip,
      });

      res.status(201).json({
        submissionId: txResult.submission.id,
        contactId: txResult.contactId,
        opportunityId: txResult.opportunityId,
        score: txResult.finalScore,
        outcome: txResult.outcome,
        turnstileStatus: turnstile.status,
        webhookStatus: webhookResult?.status || 'none',
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
