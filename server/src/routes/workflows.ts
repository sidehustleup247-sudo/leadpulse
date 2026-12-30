import { Router, type Request, type RequestHandler, type Response } from 'express';
import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { generateOpaqueToken, sha256Hex } from '../crypto.js';
import { getSystemDb, withTenantDb } from '../db/index.js';
import {
  contacts,
  workflowEnrollments,
  workflows,
  workflowStepLogs,
  workflowVersions,
  workspaceMemberships,
  workspaces,
} from '../db/schema.js';
import { domainEvents } from '../events.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { normalizeEmail, normalizePhoneE164, splitFullName } from '../crm/normalize.js';
import { createRedisRateLimiter } from '../redis.js';
import {
  getStarterWorkflowGraph,
  validateWorkflowGraph,
  WORKFLOW_NODE_TYPES,
  WORKFLOW_TRIGGER_TYPES,
  workflowGraphSchema,
  type WorkflowGraph,
} from '../workflows/engine.js';
import {
  enrollContactInWorkflow,
  retryEnrollmentStep,
} from '../workflows/runner.js';

const uuidSchema = z.string().uuid();
const parseUuid = (v: unknown): string | null => {
  const r = uuidSchema.safeParse(v);
  return r.success ? r.data : null;
};

const createWorkflowSchema = z.object({
  name: z.string().trim().min(1).max(160),
  description: z.string().trim().max(600).default(''),
  template: z.enum(['booking_goal', 'lead_followup', 'missed_call_textback', 'blank']).optional().default('booking_goal'),
  graph: workflowGraphSchema.optional(),
  allowReEnrollment: z.boolean().optional().default(true),
  reEnrollCooldownSeconds: z.coerce.number().int().min(0).max(86_400 * 365).optional().default(0),
  maxStepsPerRun: z.coerce.number().int().min(1).max(200).optional().default(50),
});

const updateWorkflowSchema = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  description: z.string().trim().max(600).optional(),
  graph: workflowGraphSchema.optional(),
  allowReEnrollment: z.boolean().optional(),
  reEnrollCooldownSeconds: z.coerce.number().int().min(0).max(86_400 * 365).optional(),
  maxStepsPerRun: z.coerce.number().int().min(1).max(200).optional(),
});

const publishWorkflowSchema = z.object({
  changeNote: z.string().trim().max(300).optional().default(''),
});

const manualEnrollSchema = z.object({
  contactId: z.string().uuid().nullable().optional(),
  payload: z.record(z.unknown()).optional().default({}),
  idempotencyKey: z.string().trim().max(120).optional(),
});

const killSwitchSchema = z.object({
  paused: z.boolean(),
});

// ==========================================
// PUBLIC INBOUND WEBHOOK TRIGGER
// ==========================================
export function createWorkflowsPublicRouter() {
  const router = Router();
  const limit = createRedisRateLimiter({ keyPrefix: 'wf_hook', limit: 60, windowSeconds: 60 });

  router.post('/api/public/workflows/:workflowId/webhook/:secretToken', limit, async (req: Request, res: Response, next) => {
    try {
      const wfId = parseUuid(req.params.workflowId);
      const rawToken = String(req.params.secretToken || '');
      if (!wfId || !rawToken) {
        res.status(400).json({ error: 'Invalid workflow webhook URL.' });
        return;
      }
      const tokenHash = sha256Hex(rawToken);
      const sysDb = getSystemDb();
      const [wf] = await sysDb
        .select()
        .from(workflows)
        .where(and(eq(workflows.id, wfId), eq(workflows.webhookSecretHash, tokenHash), isNull(workflows.deletedAt)))
        .limit(1);
      if (!wf || wf.status !== 'published') {
        res.status(404).json({ error: 'Published workflow webhook not found.' });
        return;
      }
      const [member] = await sysDb
        .select({ userId: workspaceMemberships.userId })
        .from(workspaceMemberships)
        .where(eq(workspaceMemberships.workspaceId, wf.workspaceId))
        .orderBy(asc(workspaceMemberships.createdAt))
        .limit(1);
      if (!member) {
        res.status(500).json({ error: 'Workspace owner unavailable.' });
        return;
      }

      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      let contactId: string | null = null;
      const email = typeof body.email === 'string' ? normalizeEmail(body.email) : '';
      const phone = typeof body.phone === 'string' ? normalizePhoneE164(body.phone) : null;
      if (email || phone) {
        contactId = await withTenantDb({ userId: member.userId, workspaceId: wf.workspaceId }, async (tx) => {
          if (email) {
            const [ex] = await tx
              .select({ id: contacts.id })
              .from(contacts)
              .where(and(eq(contacts.workspaceId, wf.workspaceId), sql`lower(${contacts.email}) = lower(${email})`, isNull(contacts.deletedAt)))
              .limit(1);
            if (ex) return ex.id;
          }
          const fullName = String(body.name || body.fullName || email || 'Webhook Lead');
          const { firstName, lastName } = splitFullName(fullName);
          const [created] = await tx
            .insert(contacts)
            .values({
              workspaceId: wf.workspaceId,
              firstName,
              lastName,
              fullName,
              email,
              phoneRaw: String(body.phone || ''),
              phoneE164: phone,
              source: 'Inbound Workflow Webhook',
              status: 'New',
            })
            .returning({ id: contacts.id });
          return created.id;
        });
      }

      const result = await enrollContactInWorkflow({
        workflowId: wf.id,
        workspaceId: wf.workspaceId,
        actorUserId: member.userId,
        contactId,
        triggerEventType: 'inbound.webhook',
        contextPayload: body,
      });

      res.status(202).json({ ok: true, result });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

// ==========================================
// ADMIN ROUTER (/api/workflows*)
// ==========================================
export function createWorkflowsAdminRouter(apiRateLimit: RequestHandler) {
  const router = Router();
  router.use(apiRateLimit, requireAuth);

  // List workflows + workspace kill switch + metadata
  router.get('/workflows', async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const data = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [ws] = await tx
          .select({ workflowsPaused: workspaces.workflowsPaused })
          .from(workspaces)
          .where(eq(workspaces.id, auth.workspaceId))
          .limit(1);

        const wfRows = await tx
          .select({
            id: workflows.id,
            workspaceId: workflows.workspaceId,
            name: workflows.name,
            description: workflows.description,
            status: workflows.status,
            activeVersionId: workflows.activeVersionId,
            draftGraphJson: workflows.draftGraphJson,
            triggerTypesJson: workflows.triggerTypesJson,
            allowReEnrollment: workflows.allowReEnrollment,
            reEnrollCooldownSeconds: workflows.reEnrollCooldownSeconds,
            maxStepsPerRun: workflows.maxStepsPerRun,
            createdAt: workflows.createdAt,
            updatedAt: workflows.updatedAt,
          })
          .from(workflows)
          .where(and(eq(workflows.workspaceId, auth.workspaceId), isNull(workflows.deletedAt)))
          .orderBy(desc(workflows.updatedAt));

        const enrollStats = await tx
          .select({
            workflowId: workflowEnrollments.workflowId,
            status: workflowEnrollments.status,
            cnt: sql<number>`count(*)::int`,
          })
          .from(workflowEnrollments)
          .where(eq(workflowEnrollments.workspaceId, auth.workspaceId))
          .groupBy(workflowEnrollments.workflowId, workflowEnrollments.status);

        const versionRows = await tx
          .select({
            id: workflowVersions.id,
            workflowId: workflowVersions.workflowId,
            versionNumber: workflowVersions.versionNumber,
            publishedAt: workflowVersions.publishedAt,
          })
          .from(workflowVersions)
          .where(eq(workflowVersions.workspaceId, auth.workspaceId))
          .orderBy(desc(workflowVersions.versionNumber));

        return { ws, wfRows, enrollStats, versionRows };
      });

      const items = data.wfRows.map((w) => {
        const stats: Record<string, number> = {};
        for (const row of data.enrollStats) {
          if (row.workflowId === w.id) stats[row.status] = row.cnt;
        }
        const versions = data.versionRows.filter((v) => v.workflowId === w.id);
        return { ...w, stats, versions };
      });

      res.json({
        workflowsPaused: Boolean(data.ws?.workflowsPaused),
        triggerTypes: WORKFLOW_TRIGGER_TYPES,
        nodeTypes: WORKFLOW_NODE_TYPES,
        workflows: items,
      });
    } catch (err) {
      next(err);
    }
  });

  // Emergency workspace-wide kill switch
  router.post('/workflows/kill-switch', requireRole('owner', 'admin'), async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const parsed = killSwitchSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'paused boolean is required.' });
        return;
      }
      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .update(workspaces)
          .set({ workflowsPaused: parsed.data.paused, updatedAt: new Date() })
          .where(eq(workspaces.id, auth.workspaceId))
      );
      res.json({ workflowsPaused: parsed.data.paused });
    } catch (err) {
      next(err);
    }
  });

  // Create workflow draft
  router.post('/workflows', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const parsed = createWorkflowSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid workflow payload.' });
        return;
      }
      const d = parsed.data;
      const graph: WorkflowGraph = d.graph ?? getStarterWorkflowGraph(d.template);
      const validation = validateWorkflowGraph(graph);
      const rawWebhookToken = generateOpaqueToken(20);

      const created = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [wf] = await tx
          .insert(workflows)
          .values({
            workspaceId: auth.workspaceId,
            name: d.name,
            description: d.description,
            status: 'draft',
            draftGraphJson: graph as unknown as { nodes: Array<Record<string, unknown>>; edges: Array<Record<string, unknown>> },
            triggerTypesJson: validation.triggerTypes,
            webhookSecretHash: sha256Hex(rawWebhookToken),
            allowReEnrollment: d.allowReEnrollment,
            reEnrollCooldownSeconds: d.reEnrollCooldownSeconds,
            maxStepsPerRun: d.maxStepsPerRun,
            createdByUserId: auth.userId,
          })
          .returning();
        return wf;
      });

      const { webhookSecretHash: _h, ...safeWf } = created;
      res.status(201).json({
        workflow: safeWf,
        validation,
        inboundWebhookUrl: `/api/public/workflows/${created.id}/webhook/${rawWebhookToken}`,
      });
    } catch (err) {
      next(err);
    }
  });

  // Get single workflow + immutable versions
  router.get('/workflows/:id', async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const wfId = parseUuid(req.params.id);
      if (!wfId) {
        res.status(400).json({ error: 'Invalid workflow ID.' });
        return;
      }
      const data = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [wf] = await tx
          .select()
          .from(workflows)
          .where(and(eq(workflows.id, wfId), eq(workflows.workspaceId, auth.workspaceId), isNull(workflows.deletedAt)))
          .limit(1);
        if (!wf) return null;
        const versions = await tx
          .select()
          .from(workflowVersions)
          .where(eq(workflowVersions.workflowId, wfId))
          .orderBy(desc(workflowVersions.versionNumber));
        return { wf, versions };
      });
      if (!data) {
        res.status(404).json({ error: 'Workflow not found.' });
        return;
      }
      const { webhookSecretHash: _h, ...safeWf } = data.wf;
      res.json({ workflow: safeWf, versions: data.versions });
    } catch (err) {
      next(err);
    }
  });

  // Save draft graph / settings
  router.patch('/workflows/:id', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const wfId = parseUuid(req.params.id);
      if (!wfId) {
        res.status(400).json({ error: 'Invalid workflow ID.' });
        return;
      }
      const parsed = updateWorkflowSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid update.' });
        return;
      }
      const d = parsed.data;
      const patch: Record<string, unknown> = { updatedAt: new Date() };
      let validation = null;
      if (d.name !== undefined) patch.name = d.name;
      if (d.description !== undefined) patch.description = d.description;
      if (d.allowReEnrollment !== undefined) patch.allowReEnrollment = d.allowReEnrollment;
      if (d.reEnrollCooldownSeconds !== undefined) patch.reEnrollCooldownSeconds = d.reEnrollCooldownSeconds;
      if (d.maxStepsPerRun !== undefined) patch.maxStepsPerRun = d.maxStepsPerRun;
      if (d.graph !== undefined) {
        validation = validateWorkflowGraph(d.graph);
        patch.draftGraphJson = d.graph;
      }

      const [updated] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .update(workflows)
          .set(patch)
          .where(and(eq(workflows.id, wfId), eq(workflows.workspaceId, auth.workspaceId), isNull(workflows.deletedAt)))
          .returning()
      );
      if (!updated) {
        res.status(404).json({ error: 'Workflow not found.' });
        return;
      }
      const { webhookSecretHash: _h, ...safeWf } = updated;
      res.json({ workflow: safeWf, validation });
    } catch (err) {
      next(err);
    }
  });

  // Validate graph without mutating DB
  router.post('/workflows/:id/validate', async (req: Request, res: Response, next) => {
    try {
      const parsed = workflowGraphSchema.safeParse(req.body?.graph);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid graph JSON.' });
        return;
      }
      res.json({ validation: validateWorkflowGraph(parsed.data) });
    } catch (err) {
      next(err);
    }
  });

  // Publish immutable workflow_versions snapshot (blocks cyclic-without-wait graphs!)
  router.post('/workflows/:id/publish', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const wfId = parseUuid(req.params.id);
      if (!wfId) {
        res.status(400).json({ error: 'Invalid workflow ID.' });
        return;
      }
      const bodyParsed = publishWorkflowSchema.safeParse(req.body ?? {});
      const changeNote = bodyParsed.success ? bodyParsed.data.changeNote : '';

      const outcome = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [wf] = await tx
          .select()
          .from(workflows)
          .where(and(eq(workflows.id, wfId), eq(workflows.workspaceId, auth.workspaceId), isNull(workflows.deletedAt)))
          .limit(1);
        if (!wf) return { notFound: true as const };

        const graphParsed = workflowGraphSchema.safeParse(wf.draftGraphJson);
        if (!graphParsed.success) {
          return { invalid: ['Draft graph JSON failed schema validation.'] };
        }
        const validation = validateWorkflowGraph(graphParsed.data);
        if (!validation.valid) {
          return { invalid: validation.errors };
        }

        const [maxVer] = await tx
          .select({ maxNum: sql<number>`coalesce(max(${workflowVersions.versionNumber}), 0)::int` })
          .from(workflowVersions)
          .where(eq(workflowVersions.workflowId, wfId));
        const nextNum = (maxVer?.maxNum ?? 0) + 1;

        const [ver] = await tx
          .insert(workflowVersions)
          .values({
            workspaceId: auth.workspaceId,
            workflowId: wfId,
            versionNumber: nextNum,
            graphJson: graphParsed.data as unknown as { nodes: Array<Record<string, unknown>>; edges: Array<Record<string, unknown>> },
            triggerTypesJson: validation.triggerTypes,
            changeNote,
            publishedByUserId: auth.userId,
          })
          .returning();

        const [updatedWf] = await tx
          .update(workflows)
          .set({
            status: 'published',
            activeVersionId: ver.id,
            triggerTypesJson: validation.triggerTypes,
            updatedAt: new Date(),
          })
          .where(eq(workflows.id, wfId))
          .returning();

        return { version: ver, workflow: updatedWf, validation };
      });

      if ('notFound' in outcome) {
        res.status(404).json({ error: 'Workflow not found.' });
        return;
      }
      if ('invalid' in outcome) {
        const errs = outcome.invalid ?? [];
        res.status(400).json({ error: errs[0] || 'Workflow validation failed.', errors: errs });
        return;
      }

      await domainEvents.emit({
        type: 'workflow.published',
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        entityType: 'workflow',
        entityId: wfId,
        payload: { versionId: outcome.version.id, versionNumber: outcome.version.versionNumber },
        ipAddress: req.ip,
      });

      const { webhookSecretHash: _h, ...safeWf } = outcome.workflow;
      res.status(201).json({ workflow: safeWf, version: outcome.version, validation: outcome.validation });
    } catch (err) {
      next(err);
    }
  });

  // Pause single workflow
  router.post('/workflows/:id/pause', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const wfId = parseUuid(req.params.id);
      if (!wfId) {
        res.status(400).json({ error: 'Invalid workflow ID.' });
        return;
      }
      const [updated] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .update(workflows)
          .set({ status: 'paused', updatedAt: new Date() })
          .where(and(eq(workflows.id, wfId), eq(workflows.workspaceId, auth.workspaceId)))
          .returning()
      );
      if (!updated) {
        res.status(404).json({ error: 'Workflow not found.' });
        return;
      }
      const { webhookSecretHash: _h, ...safeWf } = updated;
      res.json({ workflow: safeWf });
    } catch (err) {
      next(err);
    }
  });

  // Soft-delete workflow
  router.delete('/workflows/:id', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const wfId = parseUuid(req.params.id);
      if (!wfId) {
        res.status(400).json({ error: 'Invalid workflow ID.' });
        return;
      }
      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .update(workflows)
          .set({ deletedAt: new Date(), status: 'paused', updatedAt: new Date() })
          .where(and(eq(workflows.id, wfId), eq(workflows.workspaceId, auth.workspaceId)))
      );
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // Manual enroll contact
  router.post('/workflows/:id/enroll', requireRole('owner', 'admin', 'manager', 'agent'), async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const wfId = parseUuid(req.params.id);
      if (!wfId) {
        res.status(400).json({ error: 'Invalid workflow ID.' });
        return;
      }
      const parsed = manualEnrollSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid enrollment payload.' });
        return;
      }
      const result = await enrollContactInWorkflow({
        workflowId: wfId,
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        contactId: parsed.data.contactId ?? null,
        triggerEventType: 'manual',
        contextPayload: parsed.data.payload,
        idempotencyKey: parsed.data.idempotencyKey,
      });
      res.status(201).json({ result });
    } catch (err) {
      next(err);
    }
  });

  // List enrollments for a workflow
  router.get('/workflows/:id/enrollments', async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const wfId = parseUuid(req.params.id);
      if (!wfId) {
        res.status(400).json({ error: 'Invalid workflow ID.' });
        return;
      }
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) =>
        tx
          .select({
            id: workflowEnrollments.id,
            workflowId: workflowEnrollments.workflowId,
            versionId: workflowEnrollments.versionId,
            contactId: workflowEnrollments.contactId,
            triggerEventType: workflowEnrollments.triggerEventType,
            status: workflowEnrollments.status,
            currentNodeId: workflowEnrollments.currentNodeId,
            stepsExecuted: workflowEnrollments.stepsExecuted,
            waitUntil: workflowEnrollments.waitUntil,
            waitEventType: workflowEnrollments.waitEventType,
            lastError: workflowEnrollments.lastError,
            startedAt: workflowEnrollments.startedAt,
            completedAt: workflowEnrollments.completedAt,
            versionNumber: workflowVersions.versionNumber,
          })
          .from(workflowEnrollments)
          .innerJoin(workflowVersions, eq(workflowVersions.id, workflowEnrollments.versionId))
          .where(and(eq(workflowEnrollments.workflowId, wfId), eq(workflowEnrollments.workspaceId, auth.workspaceId)))
          .orderBy(desc(workflowEnrollments.startedAt))
          .limit(100)
      );
      res.json({ enrollments: rows });
    } catch (err) {
      next(err);
    }
  });

  // Step execution logs (observability & DLQ inspector)
  router.get('/workflows/enrollments/:enrollmentId/logs', async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const enrId = parseUuid(req.params.enrollmentId);
      if (!enrId) {
        res.status(400).json({ error: 'Invalid enrollment ID.' });
        return;
      }
      const logs = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .select()
          .from(workflowStepLogs)
          .where(and(eq(workflowStepLogs.enrollmentId, enrId), eq(workflowStepLogs.workspaceId, auth.workspaceId)))
          .orderBy(asc(workflowStepLogs.executedAt))
      );
      res.json({ logs });
    } catch (err) {
      next(err);
    }
  });

  // 1-click Retry Step (DLQ recovery!)
  router.post(
    '/workflows/enrollments/:enrollmentId/retry',
    requireRole('owner', 'admin', 'manager'),
    async (req: Request, res: Response, next) => {
      try {
        const auth = req.auth!;
        const enrId = parseUuid(req.params.enrollmentId);
        if (!enrId) {
          res.status(400).json({ error: 'Invalid enrollment ID.' });
          return;
        }
        const result = await retryEnrollmentStep({
          enrollmentId: enrId,
          workspaceId: auth.workspaceId,
          actorUserId: auth.userId,
        });
        res.json({ result });
      } catch (err) {
        next(err);
      }
    }
  );

  // Cancel active/waiting enrollment
  router.post(
    '/workflows/enrollments/:enrollmentId/cancel',
    requireRole('owner', 'admin', 'manager'),
    async (req: Request, res: Response, next) => {
      try {
        const auth = req.auth!;
        const enrId = parseUuid(req.params.enrollmentId);
        if (!enrId) {
          res.status(400).json({ error: 'Invalid enrollment ID.' });
          return;
        }
        await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
          tx
            .update(workflowEnrollments)
            .set({ status: 'cancelled', currentNodeId: null, waitUntil: null, waitEventType: null, completedAt: new Date(), updatedAt: new Date() })
            .where(and(eq(workflowEnrollments.id, enrId), eq(workflowEnrollments.workspaceId, auth.workspaceId)))
        );
        res.json({ ok: true });
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}
