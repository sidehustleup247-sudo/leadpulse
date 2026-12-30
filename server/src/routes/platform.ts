import { Router, type NextFunction, type Request, type Response } from 'express';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { getSystemDb, withTenantDb } from '../db/index.js';
import {
  auditLogs,
  dataExportJobs,
  deletionRequests,
  formSubmissions,
  jobs,
  saasPlans,
  snapshotImports,
  snapshots,
  tenantSubscriptions,
  workflowEnrollments,
  workspaces,
} from '../db/schema.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { exportWorkspaceSnapshot, importSnapshotToWorkspace, type SnapshotBundle } from '../platform/snapshots.js';
import { debitUsageWithRebilling, DEFAULT_SAAS_PLANS } from '../platform/rebilling.js';
import { executeRightToErasure, generatePrivacyExportZip } from '../platform/gdpr.js';
import { getObservabilityStatus } from '../platform/observability.js';

const exportZipCache = new Map<string, Buffer>();
const uuidSchema = z.string().uuid();
const parseUuid = (v: unknown) => {
  const r = uuidSchema.safeParse(v);
  return r.success ? r.data : null;
};

export function createPlatformAdminRouter(
  apiRateLimit: (req: Request, res: Response, next: NextFunction) => void | Promise<void>
) {
  const router = Router();
  router.use(apiRateLimit, requireAuth);

  // Overview
  router.get('/platform/overview', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const data = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const snaps = await tx.select({
          id: snapshots.id, name: snapshots.name, niche: snapshots.niche,
          versionNumber: snapshots.versionNumber, sha256Hash: snapshots.sha256Hash, createdAt: snapshots.createdAt,
        }).from(snapshots).where(eq(snapshots.workspaceId, auth.workspaceId)).orderBy(desc(snapshots.createdAt));
        const imports = await tx.select().from(snapshotImports).where(eq(snapshotImports.workspaceId, auth.workspaceId)).orderBy(desc(snapshotImports.createdAt));
        const plans = await tx.select().from(saasPlans).where(eq(saasPlans.workspaceId, auth.workspaceId));
        const [sub] = await tx.select().from(tenantSubscriptions).where(eq(tenantSubscriptions.workspaceId, auth.workspaceId)).limit(1);
        const exports = await tx.select().from(dataExportJobs).where(eq(dataExportJobs.workspaceId, auth.workspaceId)).orderBy(desc(dataExportJobs.createdAt));
        const deletions = await tx.select().from(deletionRequests).where(eq(deletionRequests.workspaceId, auth.workspaceId)).orderBy(desc(deletionRequests.createdAt));
        return { snaps, imports, plans, sub: sub || null, exports, deletions };
      });
      res.json({ observability: getObservabilityStatus(), ...data });
    } catch (err) {
      next(err);
    }
  });

  // 1. Sub-Account Snapshots Export & Import (1-click cloning!)
  router.post('/platform/snapshots/export', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const [ws] = await getSystemDb().select({ agencyId: workspaces.agencyId }).from(workspaces).where(eq(workspaces.id, auth.workspaceId)).limit(1);
      if (!ws) { res.status(404).json({ error: 'Workspace not found.' }); return; }
      const snap = await exportWorkspaceSnapshot({
        userId: auth.userId,
        workspaceId: auth.workspaceId,
        agencyId: ws.agencyId,
        name: String(req.body?.name || 'Niche Blueprint').trim(),
        niche: String(req.body?.niche || 'General').trim(),
        description: String(req.body?.description || ''),
        versionNumber: Math.max(1, Number(req.body?.versionNumber || 1)),
      });
      res.status(201).json({ snapshot: snap });
    } catch (err) {
      next(err);
    }
  });

  router.post('/platform/snapshots/:snapshotId/import', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const snapshotId = parseUuid(req.params.snapshotId);
      if (!snapshotId) { res.status(400).json({ error: 'Invalid snapshot ID.' }); return; }
      const strategy = (['skip', 'overwrite', 'duplicate'].includes(String(req.body?.conflictStrategy))
        ? String(req.body.conflictStrategy)
        : 'duplicate') as 'skip' | 'overwrite' | 'duplicate';

      // Verify caller belongs to same agency or workspace via system lookup
      const [snap] = await getSystemDb().select().from(snapshots).where(eq(snapshots.id, snapshotId)).limit(1);
      const [ws] = await getSystemDb().select({ agencyId: workspaces.agencyId }).from(workspaces).where(eq(workspaces.id, auth.workspaceId)).limit(1);
      if (!snap || !ws || snap.agencyId !== ws.agencyId) {
        res.status(404).json({ error: 'Snapshot not found in your agency.' });
        return;
      }

      const result = await importSnapshotToWorkspace({
        userId: auth.userId,
        targetWorkspaceId: auth.workspaceId,
        snapshotId: snap.id,
        bundle: snap.bundleJson as unknown as SnapshotBundle,
        conflictStrategy: strategy,
      });
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  });

  // 2. SaaS Mode Plans ($97 / $297 / $497) + Rebilling Debit w/ Markup, Auto-Top-Up & Overage Alert
  router.post('/platform/plans/seed-defaults', requireRole('owner', 'admin'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const [ws] = await getSystemDb().select({ agencyId: workspaces.agencyId }).from(workspaces).where(eq(workspaces.id, auth.workspaceId)).limit(1);
      if (!ws) { res.status(404).json({ error: 'Workspace not found.' }); return; }
      const seeded = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const out = [];
        for (const p of DEFAULT_SAAS_PLANS) {
          const [row] = await tx
            .insert(saasPlans)
            .values({ workspaceId: auth.workspaceId, agencyId: ws.agencyId, ...p })
            .onConflictDoNothing()
            .returning();
          if (row) out.push(row);
        }
        return out;
      });
      res.status(201).json({ plans: seeded });
    } catch (err) {
      next(err);
    }
  });

  router.post('/platform/subscriptions', requireRole('owner', 'admin'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const planId = parseUuid(req.body?.planId);
      if (!planId) { res.status(400).json({ error: 'Valid planId required.' }); return; }
      const [sub] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .insert(tenantSubscriptions)
          .values({
            workspaceId: auth.workspaceId,
            planId,
            status: 'active',
            autoTopupEnabled: Boolean(req.body?.autoTopupEnabled),
            customMarkupOverridesJson: (req.body?.customMarkupOverrides && typeof req.body.customMarkupOverrides === 'object') ? req.body.customMarkupOverrides : {},
          })
          .onConflictDoUpdate({
            target: tenantSubscriptions.workspaceId,
            set: {
              planId,
              autoTopupEnabled: Boolean(req.body?.autoTopupEnabled),
              customMarkupOverridesJson: (req.body?.customMarkupOverrides && typeof req.body.customMarkupOverrides === 'object') ? req.body.customMarkupOverrides : {},
              updatedAt: new Date(),
            },
          })
          .returning()
      );
      res.json({ subscription: sub });
    } catch (err) {
      next(err);
    }
  });

  router.post('/platform/rebilling/debit', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const resDebit = await debitUsageWithRebilling({
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        unit: String(req.body?.unit || 'sms_segment'),
        unitsCount: Math.max(1, Math.floor(Number(req.body?.unitsCount || 1))),
        wholesaleMicrosPerUnit: Math.max(0, Number(req.body?.wholesaleMicrosPerUnit || 10000)),
        idempotencyKey: String(req.body?.idempotencyKey || `rb_${Date.now()}`),
      });
      res.json(resDebit);
    } catch (err) {
      next(err);
    }
  });

  // 3. GDPR / CCPA / India DPDP Data Export ZIP + Right-to-Erasure
  router.post('/platform/privacy/export', requireRole('owner', 'admin'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const reg = (['GDPR', 'CCPA', 'DPDP'].includes(String(req.body?.regulation)) ? String(req.body.regulation) : 'GDPR') as 'GDPR' | 'CCPA' | 'DPDP';
      const out = await generatePrivacyExportZip({
        userId: auth.userId,
        workspaceId: auth.workspaceId,
        regulation: reg,
        subjectContactId: parseUuid(req.body?.subjectContactId),
      });
      exportZipCache.set(out.job.id, out.zipBytes);
      res.status(201).json({ job: out.job, sha256: out.sha256, byteSize: out.zipBytes.length });
    } catch (err) {
      next(err);
    }
  });

  router.get('/platform/privacy/exports/:jobId/zip', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const jobId = parseUuid(req.params.jobId);
      if (!jobId) { res.status(400).send('Invalid ID'); return; }
      const [job] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select({ id: dataExportJobs.id }).from(dataExportJobs).where(and(eq(dataExportJobs.id, jobId), eq(dataExportJobs.workspaceId, auth.workspaceId))).limit(1)
      );
      if (!job) { res.status(404).send('Export job not found.'); return; }
      const buf = exportZipCache.get(jobId);
      if (!buf) { res.status(404).send('ZIP artifact not in cache.'); return; }
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="privacy-export-${jobId}.zip"`);
      res.send(buf);
    } catch (err) {
      next(err);
    }
  });

  router.post('/platform/privacy/erase', requireRole('owner', 'admin'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const reg = (['GDPR', 'CCPA', 'DPDP'].includes(String(req.body?.regulation)) ? String(req.body.regulation) : 'GDPR') as 'GDPR' | 'CCPA' | 'DPDP';
      const rec = await executeRightToErasure({
        userId: auth.userId,
        workspaceId: auth.workspaceId,
        regulation: reg,
        subjectEmail: String(req.body?.subjectEmail || ''),
        subjectContactId: parseUuid(req.body?.subjectContactId),
      });
      res.status(201).json({ deletionRequest: rec });
    } catch (err) {
      next(err);
    }
  });

  // 4. Audit-Log Export (JSON or CSV)
  router.get('/platform/audit-logs/export', requireRole('owner', 'admin'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const format = String(req.query.format || 'json');
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(auditLogs).where(eq(auditLogs.workspaceId, auth.workspaceId)).orderBy(desc(auditLogs.createdAt)).limit(1000)
      );
      if (format === 'csv') {
        const csv = [
          'id,action,entity_type,entity_id,ip_address,created_at',
          ...rows.map((r) => [r.id, r.action, r.entityType, r.entityId || '', r.ipAddress || '', r.createdAt.toISOString()].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',')),
        ].join('\n');
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="audit-logs.csv"');
        res.send(csv);
        return;
      }
      res.json({ count: rows.length, auditLogs: rows });
    } catch (err) {
      next(err);
    }
  });

  // 5. Webhook & Background Job DLQ Inspector
  router.get('/platform/webhooks/dlq', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const data = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const failedJobs = await tx
          .select()
          .from(jobs)
          .where(and(eq(jobs.workspaceId, auth.workspaceId), inArray(jobs.status, ['failed', 'dead_letter'])))
          .orderBy(desc(jobs.updatedAt));
        const failedFormHooks = await tx
          .select({ id: formSubmissions.id, formId: formSubmissions.formId, webhookAttempts: formSubmissions.webhookAttempts, webhookLastError: formSubmissions.webhookLastError, createdAt: formSubmissions.createdAt })
          .from(formSubmissions)
          .where(and(eq(formSubmissions.workspaceId, auth.workspaceId), eq(formSubmissions.webhookStatus, 'failed')))
          .orderBy(desc(formSubmissions.createdAt));
        const failedWorkflows = await tx
          .select({ id: workflowEnrollments.id, workflowId: workflowEnrollments.workflowId, lastError: workflowEnrollments.lastError, updatedAt: workflowEnrollments.updatedAt })
          .from(workflowEnrollments)
          .where(and(eq(workflowEnrollments.workspaceId, auth.workspaceId), eq(workflowEnrollments.status, 'failed')))
          .orderBy(desc(workflowEnrollments.updatedAt));
        return { failedJobs, failedFormHooks, failedWorkflows };
      });
      res.json(data);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
