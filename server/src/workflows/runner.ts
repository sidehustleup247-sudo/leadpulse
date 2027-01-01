import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { getSystemDb, withTenantDb } from '../db/index.js';
import {
  activities,
  contacts,
  contactTags,
  opportunities,
  pipelines,
  pipelineStages,
  suppressions,
  tags,
  tasks,
  workflowEnrollments,
  workflows,
  workflowStepLogs,
  workflowVersions,
  workspaces,
} from '../db/schema.js';
import { domainEvents, type DomainEvent } from '../events.js';
import { getEmailProviderAdapter } from '../email/providers.js';
import { sendSignedWebhook } from '../forms/webhooks.js';
import { broadcastToWorkspaceAgents } from '../inbox/ws-hub.js';
import { getJobQueue } from '../queue.js';
import { sendCompliantSms } from '../sms/service.js';
import { sendCompliantWhatsAppMessage } from '../whatsapp/service.js';
import { sendCompliantSocialDm, type SocialProvider } from '../social/service.js';
import {
  buildStepIdempotencyKey,
  conditionAstSchema,
  evaluateConditionAst,
  interpolateWorkflowText,
  pickAbBranch,
  type WorkflowEdge,
  type WorkflowGraph,
  type WorkflowNode,
} from './engine.js';

let webhookTestOpts: {
  allowInsecureLocalForTest?: boolean;
  fetchImpl?: typeof fetch;
} = {};

export function setWorkflowWebhookOptionsForTests(opts: {
  allowInsecureLocalForTest?: boolean;
  fetchImpl?: typeof fetch;
}) {
  webhookTestOpts = opts;
}

const IGNORED_INTERNAL_EVENTS = new Set([
  'workflow.published',
  'workflow.enrolled',
  'workflow.goal_exited',
  'workflow.failed',
]);

async function loadContactWithTags(
  userId: string,
  workspaceId: string,
  contactId: string | null
): Promise<{ contact: Record<string, unknown> | null; tagNames: string[] }> {
  if (!contactId) return { contact: null, tagNames: [] };
  return withTenantDb({ userId, workspaceId }, async (tx) => {
    const [c] = await tx
      .select()
      .from(contacts)
      .where(and(eq(contacts.id, contactId), isNull(contacts.deletedAt)))
      .limit(1);
    if (!c) return { contact: null, tagNames: [] };
    const tRows = await tx
      .select({ name: tags.name })
      .from(contactTags)
      .innerJoin(tags, eq(tags.id, contactTags.tagId))
      .where(eq(contactTags.contactId, c.id));
    return {
      contact: c as unknown as Record<string, unknown>,
      tagNames: tRows.map((t) => t.name),
    };
  });
}

async function isWorkspacePaused(workspaceId: string): Promise<boolean> {
  const [ws] = await getSystemDb()
    .select({ workflowsPaused: workspaces.workflowsPaused })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .limit(1);
  return Boolean(ws?.workflowsPaused);
}

async function executeSingleNode(params: {
  node: WorkflowNode;
  edgesFromNode: WorkflowEdge[];
  enrollment: typeof workflowEnrollments.$inferSelect;
  actorUserId: string;
  contact: Record<string, unknown> | null;
  tagNames: string[];
}): Promise<{
  status: 'succeeded' | 'waiting' | 'skipped';
  output: Record<string, unknown>;
  nextNodeId: string | null;
  waitUntil?: Date | null;
  waitEventType?: string | null;
  exitStatus?: 'completed' | 'goal_exited';
}> {
  const { node, edgesFromNode, enrollment, actorUserId, contact, tagNames } = params;
  const cfg = node.config || {};
  const wsId = enrollment.workspaceId;
  const contactId = enrollment.contactId;
  const ctx = { contact, event: enrollment.contextJson || {} };
  const defaultNext = edgesFromNode[0]?.target ?? null;

  switch (node.type) {
    case 'trigger':
      return { status: 'succeeded', output: { triggered: true }, nextNodeId: defaultNext };

    case 'add_tag': {
      const tagName = String(cfg.tagName || '').trim();
      if (!tagName || !contactId) {
        return { status: 'skipped', output: { reason: 'missing tagName or contactId' }, nextNodeId: defaultNext };
      }
      await withTenantDb({ userId: actorUserId, workspaceId: wsId }, async (tx) => {
        let [t] = await tx
          .select()
          .from(tags)
          .where(and(eq(tags.workspaceId, wsId), sql`lower(${tags.name}) = lower(${tagName})`))
          .limit(1);
        if (!t) {
          const [ins] = await tx
            .insert(tags)
            .values({ workspaceId: wsId, name: tagName, color: String(cfg.color || '#2563eb') })
            .returning();
          t = ins;
        }
        await tx
          .insert(contactTags)
          .values({ workspaceId: wsId, contactId, tagId: t.id })
          .onConflictDoNothing();
      });
      return { status: 'succeeded', output: { tagAdded: tagName }, nextNodeId: defaultNext };
    }

    case 'remove_tag': {
      const tagName = String(cfg.tagName || '').trim();
      if (!tagName || !contactId) {
        return { status: 'skipped', output: { reason: 'missing tagName or contactId' }, nextNodeId: defaultNext };
      }
      await withTenantDb({ userId: actorUserId, workspaceId: wsId }, async (tx) => {
        const [t] = await tx
          .select()
          .from(tags)
          .where(and(eq(tags.workspaceId, wsId), sql`lower(${tags.name}) = lower(${tagName})`))
          .limit(1);
        if (t) {
          await tx
            .delete(contactTags)
            .where(and(eq(contactTags.contactId, contactId), eq(contactTags.tagId, t.id)));
        }
      });
      return { status: 'succeeded', output: { tagRemoved: tagName }, nextNodeId: defaultNext };
    }

    case 'update_contact': {
      if (!contactId) return { status: 'skipped', output: { reason: 'no contactId' }, nextNodeId: defaultNext };
      const patch: Record<string, unknown> = { updatedAt: new Date() };
      if (typeof cfg.status === 'string' && cfg.status) patch.status = cfg.status;
      if (typeof cfg.category === 'string' && cfg.category) patch.category = cfg.category;
      if (typeof cfg.dndEmail === 'boolean') patch.dndEmail = cfg.dndEmail;
      if (typeof cfg.dndSms === 'boolean') patch.dndSms = cfg.dndSms;
      if (typeof cfg.notes === 'string') patch.notes = interpolateWorkflowText(cfg.notes, ctx);
      await withTenantDb({ userId: actorUserId, workspaceId: wsId }, (tx) =>
        tx.update(contacts).set(patch).where(and(eq(contacts.id, contactId), eq(contacts.workspaceId, wsId)))
      );
      return { status: 'succeeded', output: { updatedFields: Object.keys(patch) }, nextNodeId: defaultNext };
    }

    case 'create_opportunity': {
      const title = interpolateWorkflowText(String(cfg.title || 'Workflow Opportunity'), ctx);
      const valueCents = Math.max(0, Number(cfg.valueCents ?? 0));
      const createdId = await withTenantDb({ userId: actorUserId, workspaceId: wsId }, async (tx) => {
        let pipelineId = typeof cfg.pipelineId === 'string' && cfg.pipelineId ? cfg.pipelineId : null;
        let stageId = typeof cfg.stageId === 'string' && cfg.stageId ? cfg.stageId : null;
        if (!pipelineId) {
          const [p] = await tx
            .select({ id: pipelines.id })
            .from(pipelines)
            .where(and(eq(pipelines.workspaceId, wsId), isNull(pipelines.deletedAt)))
            .orderBy(desc(pipelines.isDefault), asc(pipelines.createdAt))
            .limit(1);
          if (!p) {
            const [np] = await tx.insert(pipelines).values({ workspaceId: wsId, name: 'Default Pipeline', isDefault: true }).returning();
            pipelineId = np.id;
          } else {
            pipelineId = p.id;
          }
        }
        if (!stageId) {
          const [st] = await tx
            .select({ id: pipelineStages.id })
            .from(pipelineStages)
            .where(eq(pipelineStages.pipelineId, pipelineId))
            .orderBy(asc(pipelineStages.position))
            .limit(1);
          if (!st) {
            const [ns] = await tx
              .insert(pipelineStages)
              .values({ workspaceId: wsId, pipelineId, name: 'New', position: 0, winProbability: 20 })
              .returning();
            stageId = ns.id;
          } else {
            stageId = st.id;
          }
        }
        const [opp] = await tx
          .insert(opportunities)
          .values({
            workspaceId: wsId,
            contactId,
            pipelineId,
            stageId,
            title,
            valueCents,
            status: 'open',
          })
          .returning({ id: opportunities.id });
        return opp.id;
      });
      return { status: 'succeeded', output: { opportunityId: createdId, title, valueCents }, nextNodeId: defaultNext };
    }

    case 'move_opportunity': {
      const stageId = typeof cfg.stageId === 'string' ? cfg.stageId : '';
      if (!stageId || !contactId) {
        return { status: 'skipped', output: { reason: 'missing stageId or contactId' }, nextNodeId: defaultNext };
      }
      await withTenantDb({ userId: actorUserId, workspaceId: wsId }, async (tx) => {
        const [opp] = await tx
          .select({ id: opportunities.id })
          .from(opportunities)
          .where(and(eq(opportunities.workspaceId, wsId), eq(opportunities.contactId, contactId), eq(opportunities.status, 'open')))
          .orderBy(desc(opportunities.updatedAt))
          .limit(1);
        if (opp) {
          await tx
            .update(opportunities)
            .set({ stageId, stageEnteredAt: new Date(), updatedAt: new Date() })
            .where(eq(opportunities.id, opp.id));
        }
      });
      return { status: 'succeeded', output: { movedToStageId: stageId }, nextNodeId: defaultNext };
    }

    case 'create_task': {
      const title = interpolateWorkflowText(String(cfg.title || 'Follow up'), ctx);
      const priority = (['low', 'medium', 'high'].includes(String(cfg.priority)) ? String(cfg.priority) : 'medium') as 'low' | 'medium' | 'high';
      const dueInHours = Number(cfg.dueInHours ?? 24);
      const dueAt = new Date(Date.now() + Math.max(0, dueInHours) * 3_600_000);
      await withTenantDb({ userId: actorUserId, workspaceId: wsId }, (tx) =>
        tx.insert(tasks).values({
          workspaceId: wsId,
          contactId,
          title,
          priority,
          dueAt,
        })
      );
      return { status: 'succeeded', output: { taskCreated: title }, nextNodeId: defaultNext };
    }

    case 'add_note':
    case 'internal_notification': {
      const msg = interpolateWorkflowText(String(cfg.message || cfg.summary || node.label), ctx);
      if (contactId) {
        await withTenantDb({ userId: actorUserId, workspaceId: wsId }, (tx) =>
          tx.insert(activities).values({
            workspaceId: wsId,
            contactId,
            actorUserId,
            activityType: 'note',
            summary: `[Workflow] ${msg}`,
            payloadJson: { workflowId: enrollment.workflowId, enrollmentId: enrollment.id, nodeId: node.id },
          })
        );
      }
      if (node.type === 'internal_notification') {
        broadcastToWorkspaceAgents(wsId, {
          type: 'workflow.notification',
          workflowId: enrollment.workflowId,
          enrollmentId: enrollment.id,
          message: msg,
        });
      }
      return { status: 'succeeded', output: { message: msg }, nextNodeId: defaultNext };
    }

    case 'send_email': {
      const to = String(contact?.email || cfg.to || '').trim();
      if (!to) return { status: 'skipped', output: { reason: 'no recipient email' }, nextNodeId: defaultNext };
      if (contact?.dndEmail) return { status: 'skipped', output: { reason: 'dnd_email=true' }, nextNodeId: defaultNext };
      const [sup] = await withTenantDb({ userId: actorUserId, workspaceId: wsId }, (tx) =>
        tx
          .select({ id: suppressions.id })
          .from(suppressions)
          .where(and(eq(suppressions.workspaceId, wsId), sql`lower(${suppressions.email}) = lower(${to})`))
          .limit(1)
      );
      if (sup) return { status: 'skipped', output: { reason: 'email suppressed' }, nextNodeId: defaultNext };
      const subject = interpolateWorkflowText(String(cfg.subject || 'Quick follow-up'), ctx);
      const body = interpolateWorkflowText(String(cfg.body || 'Hi {{first_name}}, thanks for connecting!'), ctx);
      const adapter = getEmailProviderAdapter('dev_sink');
      const sent = await adapter.send({
        stream: 'transactional',
        from: String(cfg.fromEmail || 'noreply@leadpulse.local'),
        to,
        subject,
        text: body,
        html: `<p>${body.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>`,
      });
      return { status: 'succeeded', output: { emailProvider: sent.provider, providerMsgId: sent.providerMsgId, to }, nextNodeId: defaultNext };
    }

    case 'send_sms': {
      const toPhone = String(contact?.phoneE164 || contact?.phoneRaw || cfg.toPhone || '').trim();
      if (!toPhone) return { status: 'skipped', output: { reason: 'no recipient phone' }, nextNodeId: defaultNext };
      const body = interpolateWorkflowText(String(cfg.body || 'Hi {{first_name}}, thanks for reaching out!'), ctx);
      const res = await sendCompliantSms({
        actorUserId,
        workspaceId: wsId,
        toPhone,
        body,
        contactId,
        bypassQuietHours: Boolean(cfg.bypassQuietHours),
      });
      return { status: 'succeeded', output: { smsProvider: res.provider, providerMsgId: res.providerMsgId }, nextNodeId: defaultNext };
    }

    case 'send_whatsapp_template': {
      const templateName = String(cfg.templateName || '').trim();
      if (!templateName) return { status: 'skipped', output: { reason: 'missing templateName' }, nextNodeId: defaultNext };
      if (contact?.dndWhatsapp) return { status: 'skipped', output: { reason: 'dnd_whatsapp=true' }, nextNodeId: defaultNext };
      const toPhone = String(contact?.phoneE164 || contact?.phoneRaw || cfg.toPhone || '').trim();
      if (!toPhone) return { status: 'skipped', output: { reason: 'no recipient phone' }, nextNodeId: defaultNext };
      const rawVars = Array.isArray(cfg.variables)
        ? cfg.variables.map((v) => interpolateWorkflowText(String(v ?? ''), ctx))
        : typeof cfg.variables === 'object' && cfg.variables
        ? Object.fromEntries(
            Object.entries(cfg.variables as Record<string, unknown>).map(([k, v]) => [
              k,
              interpolateWorkflowText(String(v ?? ''), ctx),
            ])
          )
        : [];
      const res = await sendCompliantWhatsAppMessage({
        actorUserId,
        workspaceId: wsId,
        contactId,
        toPhone,
        templateName,
        templateLanguage: String(cfg.templateLanguage || 'en_US'),
        templateVariables: rawVars,
      });
      return {
        status: 'succeeded',
        output: { channel: 'whatsapp', templateName, providerMsgId: res.providerMsgId },
        nextNodeId: defaultNext,
      };
    }

    case 'send_social_dm': {
      const evtCtx = (enrollment.contextJson || {}) as Record<string, unknown>;
      const provider = String(cfg.provider || evtCtx.provider || 'instagram') as SocialProvider;
      const rawText = String(cfg.body || cfg.dmReplyText || evtCtx.dmReplyText || '').trim();
      if (!rawText) return { status: 'skipped', output: { reason: 'missing DM reply text' }, nextNodeId: defaultNext };
      const text = interpolateWorkflowText(rawText, ctx);
      const replyToCommentId = typeof cfg.replyToCommentId === 'string' && cfg.replyToCommentId
        ? cfg.replyToCommentId
        : typeof evtCtx.externalCommentId === 'string'
        ? evtCtx.externalCommentId
        : undefined;
      const res = await sendCompliantSocialDm({
        actorUserId,
        workspaceId: wsId,
        provider,
        connectionId: typeof cfg.connectionId === 'string' ? cfg.connectionId : typeof evtCtx.connectionId === 'string' ? evtCtx.connectionId : null,
        contactId,
        recipientId: typeof evtCtx.authorId === 'string' ? evtCtx.authorId : undefined,
        replyToCommentId,
        body: text,
      });
      return {
        status: 'succeeded',
        output: { provider, replyToCommentId: replyToCommentId || null, providerMsgId: res.providerMsgId },
        nextNodeId: defaultNext,
      };
    }

    case 'webhook': {
      const url = String(cfg.url || '').trim();
      const secret = String(cfg.secret || 'wf-webhook-default');
      if (!url) throw new Error('Webhook node missing URL.');
      const res = await sendSignedWebhook({
        url,
        secret,
        event: 'workflow.webhook',
        payload: {
          workflowId: enrollment.workflowId,
          enrollmentId: enrollment.id,
          contactId,
          contact,
          event: enrollment.contextJson,
        },
        maxAttempts: 2,
        baseDelayMs: 100,
        allowInsecureLocalForTest: webhookTestOpts.allowInsecureLocalForTest,
        fetchImpl: webhookTestOpts.fetchImpl,
      });
      if (res.status === 'failed') {
        throw new Error(res.lastError || 'Outbound webhook failed.');
      }
      return { status: 'succeeded', output: { webhookStatus: res.status, attempts: res.attempts }, nextNodeId: defaultNext };
    }

    case 'if_else': {
      const parsed = conditionAstSchema.safeParse({
        logic: cfg.logic || 'AND',
        rules: Array.isArray(cfg.rules) ? cfg.rules : [],
      });
      const matched = parsed.success
        ? evaluateConditionAst(parsed.data, { contact, event: enrollment.contextJson, tags: tagNames })
        : false;
      const targetBranch = matched ? 'yes' : 'no';
      const chosenEdge =
        edgesFromNode.find((e) => e.branch.toLowerCase() === targetBranch) ||
        (matched ? edgesFromNode[0] : edgesFromNode[1] ?? null);
      return {
        status: 'succeeded',
        output: { matched, branch: targetBranch },
        nextNodeId: chosenEdge?.target ?? null,
      };
    }

    case 'ab_split': {
      const chosen = pickAbBranch(
        enrollment.id,
        node.id,
        edgesFromNode,
        (cfg.weights as Record<string, number>) || undefined
      );
      return {
        status: 'succeeded',
        output: { chosenBranch: chosen?.branch ?? 'none' },
        nextNodeId: chosen?.target ?? null,
      };
    }

    case 'wait': {
      const durationSec = Number(cfg.durationSeconds ?? 0);
      const waitEventType = typeof cfg.waitEventType === 'string' && cfg.waitEventType ? cfg.waitEventType : null;
      const waitUntil =
        typeof cfg.untilIso === 'string' && cfg.untilIso
          ? new Date(cfg.untilIso)
          : durationSec > 0
          ? new Date(Date.now() + durationSec * 1000)
          : null;
      return {
        status: 'waiting',
        output: { waitUntil: waitUntil?.toISOString() ?? null, waitEventType },
        nextNodeId: defaultNext,
        waitUntil,
        waitEventType,
      };
    }

    case 'goal':
      return {
        status: 'succeeded',
        output: { goalReached: true },
        nextNodeId: defaultNext,
        exitStatus: cfg.exitOnGoal === false ? undefined : 'goal_exited',
      };

    case 'request_review': {
      const { createAndSendReviewRequest } = await import('../reviews/service.js');
      const res = await createAndSendReviewRequest({
        workspaceId: wsId,
        actorUserId,
        contactId,
        connectionId: typeof cfg.connectionId === 'string' && cfg.connectionId ? cfg.connectionId : null,
        channel: cfg.channel === 'email' ? 'email' : 'sms',
        recipient: String(contact?.phoneE164 || contact?.email || ''),
        businessName: String(cfg.businessName || ''),
        reviewUrl: String(cfg.reviewUrl || ''),
      });
      return { status: 'succeeded', output: { reviewRequestId: res.request.id, trackingUrl: res.trackingUrl }, nextNodeId: defaultNext };
    }

    case 'grant_offer': {
      const offerId = String(cfg.offerId || '').trim();
      if (!offerId || !contactId) {
        return { status: 'skipped', output: { reason: 'missing offerId or contactId' }, nextNodeId: defaultNext };
      }
      const { grantOfferToUser } = await import('../lms/service.js');
      const res = await grantOfferToUser({
        workspaceId: wsId,
        actorUserId,
        offerId,
        contactId,
        source: 'workflow_grant_offer',
      });
      return { status: 'succeeded', output: { offerId, enrolledProductIds: res.enrolledProductIds, userId: res.userId }, nextNodeId: defaultNext };
    }

    case 'revoke_offer': {
      const offerId = String(cfg.offerId || '').trim();
      if (!offerId || !contactId) {
        return { status: 'skipped', output: { reason: 'missing offerId or contactId' }, nextNodeId: defaultNext };
      }
      const { revokeOfferFromUser } = await import('../lms/service.js');
      const res = await revokeOfferFromUser({
        workspaceId: wsId,
        actorUserId,
        offerId,
        contactId,
        targetStatus: cfg.targetStatus === 'paused' ? 'paused' : 'revoked',
        reason: String(cfg.reason || 'workflow_revoke_offer'),
      });
      return { status: 'succeeded', output: { offerId, affectedCount: res.affectedCount }, nextNodeId: defaultNext };
    }

    case 'exit_workflow':
      return {
        status: 'succeeded',
        output: { exited: true },
        nextNodeId: null,
        exitStatus: 'completed',
      };

    default:
      return { status: 'skipped', output: { reason: `Unknown node type ${node.type}` }, nextNodeId: defaultNext };
  }
}

export async function runEnrollmentFromNode(params: {
  enrollmentId: string;
  workspaceId: string;
  actorUserId: string;
  attemptBucket?: number;
}) {
  const { enrollmentId, workspaceId, actorUserId, attemptBucket = 0 } = params;
  if (await isWorkspacePaused(workspaceId)) {
    return { status: 'paused_kill_switch' as const };
  }

  const loaded = await withTenantDb({ userId: actorUserId, workspaceId }, async (tx) => {
    const [enrollment] = await tx
      .select()
      .from(workflowEnrollments)
      .where(and(eq(workflowEnrollments.id, enrollmentId), eq(workflowEnrollments.workspaceId, workspaceId)))
      .limit(1);
    if (!enrollment) return null;
    const [wf] = await tx.select().from(workflows).where(eq(workflows.id, enrollment.workflowId)).limit(1);
    const [ver] = await tx
      .select()
      .from(workflowVersions)
      .where(eq(workflowVersions.id, enrollment.versionId))
      .limit(1);
    const succeededLogs = await tx
      .select({ idempotencyKey: workflowStepLogs.idempotencyKey })
      .from(workflowStepLogs)
      .where(and(eq(workflowStepLogs.enrollmentId, enrollment.id), eq(workflowStepLogs.status, 'succeeded')));
    return { enrollment, wf, ver, succeededKeys: new Set(succeededLogs.map((l) => l.idempotencyKey)) };
  });

  if (!loaded || !loaded.ver || !loaded.wf) return { status: 'missing' as const };
  let enrollment = loaded.enrollment;
  const succeededKeys = loaded.succeededKeys;
  if (['completed', 'goal_exited', 'cancelled'].includes(enrollment.status)) {
    return { status: enrollment.status };
  }

  const graph = loaded.ver.graphJson as unknown as WorkflowGraph;
  const nodeMap = new Map(graph.nodes.map((n) => [n.id, n]));
  const maxSteps = Math.max(1, Math.min(200, loaded.wf.maxStepsPerRun || 50));

  let { contact, tagNames } = await loadContactWithTags(actorUserId, workspaceId, enrollment.contactId);
  let curNodeId: string | null = enrollment.currentNodeId;
  let stepsExecuted = enrollment.stepsExecuted;
  let bucket = attemptBucket;

  while (curNodeId) {
    if (stepsExecuted >= maxSteps) {
      const err = `Exceeded maxStepsPerRun (${maxSteps}).`;
      await withTenantDb({ userId: actorUserId, workspaceId }, (tx) =>
        tx.update(workflowEnrollments).set({ status: 'failed', lastError: err, updatedAt: new Date() }).where(eq(workflowEnrollments.id, enrollment.id))
      );
      return { status: 'failed' as const, error: err };
    }

    const node = nodeMap.get(curNodeId);
    if (!node) break;

    const idemKey = buildStepIdempotencyKey(enrollment.id, node.id, bucket);
    const edgesFromNode = graph.edges.filter((e) => e.source === node.id);

    // Check idempotency ledger so retries never double-execute completed side effects!
    if (succeededKeys.has(idemKey)) {
      curNodeId = edgesFromNode[0]?.target ?? null;
      bucket = 0;
      continue;
    }

    const started = Date.now();
    try {
      const stepRes = await executeSingleNode({
        node,
        edgesFromNode,
        enrollment,
        actorUserId,
        contact,
        tagNames,
      });
      const durationMs = Date.now() - started;

      if (stepRes.status === 'waiting') {
        await withTenantDb({ userId: actorUserId, workspaceId }, async (tx) => {
          await tx
            .insert(workflowStepLogs)
            .values({
              workspaceId,
              enrollmentId: enrollment.id,
              nodeId: node.id,
              nodeType: node.type,
              nodeLabel: node.label,
              idempotencyKey: idemKey,
              status: 'waiting',
              inputJson: node.config,
              outputJson: stepRes.output,
              durationMs,
            })
            .onConflictDoNothing();
          await tx
            .update(workflowEnrollments)
            .set({
              status: 'waiting',
              currentNodeId: stepRes.nextNodeId,
              stepsExecuted: stepsExecuted + 1,
              waitUntil: stepRes.waitUntil ?? null,
              waitEventType: stepRes.waitEventType ?? null,
              lastError: null,
              updatedAt: new Date(),
            })
            .where(eq(workflowEnrollments.id, enrollment.id));
        });

        // Schedule durable BullMQ delayed resume job for timed waits when delay <= 30 days
        if (stepRes.waitUntil) {
          const delayMs = Math.max(1000, stepRes.waitUntil.getTime() - Date.now());
          if (delayMs <= 30 * 86_400_000) {
            await getJobQueue()
              .add(
                'workflow.resume',
                {
                  dbJobId: enrollment.id,
                  workspaceId,
                  actorUserId,
                  jobType: 'workflow.resume',
                  data: { enrollmentId: enrollment.id },
                },
                { delay: delayMs, jobId: `wf-resume-${enrollment.id}-${node.id}` }
              )
              .catch(() => undefined);
          }
        }
        return { status: 'waiting' as const };
      }

      // Refresh contact/tags if a step modified them
      if (['add_tag', 'remove_tag', 'update_contact'].includes(node.type)) {
        const refreshed = await loadContactWithTags(actorUserId, workspaceId, enrollment.contactId);
        contact = refreshed.contact;
        tagNames = refreshed.tagNames;
      }

      stepsExecuted += 1;
      await withTenantDb({ userId: actorUserId, workspaceId }, async (tx) => {
        await tx
          .insert(workflowStepLogs)
          .values({
            workspaceId,
            enrollmentId: enrollment.id,
            nodeId: node.id,
            nodeType: node.type,
            nodeLabel: node.label,
            idempotencyKey: idemKey,
            status: stepRes.status,
            inputJson: node.config,
            outputJson: stepRes.output,
            durationMs,
          })
          .onConflictDoUpdate({
            target: [workflowStepLogs.enrollmentId, workflowStepLogs.idempotencyKey],
            set: { status: stepRes.status, outputJson: stepRes.output, errorMessage: null, durationMs },
          });
      });
      if (stepRes.status === 'succeeded') succeededKeys.add(idemKey);

      if (stepRes.exitStatus) {
        await withTenantDb({ userId: actorUserId, workspaceId }, (tx) =>
          tx
            .update(workflowEnrollments)
            .set({
              status: stepRes.exitStatus!,
              currentNodeId: null,
              stepsExecuted,
              waitUntil: null,
              waitEventType: null,
              completedAt: new Date(),
              lastError: null,
              updatedAt: new Date(),
            })
            .where(eq(workflowEnrollments.id, enrollment.id))
        );
        return { status: stepRes.exitStatus };
      }

      curNodeId = stepRes.nextNodeId;
      bucket = 0;
    } catch (err) {
      const durationMs = Date.now() - started;
      const errMsg = err instanceof Error ? err.message : String(err);
      await withTenantDb({ userId: actorUserId, workspaceId }, async (tx) => {
        await tx
          .insert(workflowStepLogs)
          .values({
            workspaceId,
            enrollmentId: enrollment.id,
            nodeId: node.id,
            nodeType: node.type,
            nodeLabel: node.label,
            idempotencyKey: idemKey,
            status: 'failed',
            inputJson: node.config,
            outputJson: {},
            errorMessage: errMsg,
            attempt: bucket + 1,
            durationMs,
          })
          .onConflictDoUpdate({
            target: [workflowStepLogs.enrollmentId, workflowStepLogs.idempotencyKey],
            set: { status: 'failed', errorMessage: errMsg, attempt: bucket + 1, durationMs },
          });
        await tx
          .update(workflowEnrollments)
          .set({
            status: 'failed',
            currentNodeId: node.id,
            stepsExecuted,
            lastError: errMsg,
            updatedAt: new Date(),
          })
          .where(eq(workflowEnrollments.id, enrollment.id));
      });
      await domainEvents.emit({
        type: 'workflow.failed',
        workspaceId,
        actorUserId,
        entityType: 'workflow_enrollment',
        entityId: enrollment.id,
        payload: { workflowId: enrollment.workflowId, nodeId: node.id, error: errMsg },
      });
      return { status: 'failed' as const, error: errMsg };
    }
  }

  await withTenantDb({ userId: actorUserId, workspaceId }, (tx) =>
    tx
      .update(workflowEnrollments)
      .set({
        status: 'completed',
        currentNodeId: null,
        stepsExecuted,
        waitUntil: null,
        waitEventType: null,
        completedAt: new Date(),
        lastError: null,
        updatedAt: new Date(),
      })
      .where(eq(workflowEnrollments.id, enrollment.id))
  );
  return { status: 'completed' as const };
}

export async function retryEnrollmentStep(params: {
  enrollmentId: string;
  workspaceId: string;
  actorUserId: string;
}) {
  const { enrollmentId, workspaceId, actorUserId } = params;
  const [existing] = await withTenantDb({ userId: actorUserId, workspaceId }, (tx) =>
    tx
      .select()
      .from(workflowEnrollments)
      .where(and(eq(workflowEnrollments.id, enrollmentId), eq(workflowEnrollments.workspaceId, workspaceId)))
      .limit(1)
  );
  if (!existing) throw new Error('Enrollment not found.');
  if (existing.status !== 'failed') throw new Error('Only failed enrollments can be retried.');

  const logs = await withTenantDb({ userId: actorUserId, workspaceId }, (tx) =>
    tx
      .select({ attempt: workflowStepLogs.attempt })
      .from(workflowStepLogs)
      .where(and(eq(workflowStepLogs.enrollmentId, enrollmentId), eq(workflowStepLogs.nodeId, existing.currentNodeId || '')))
      .orderBy(desc(workflowStepLogs.attempt))
      .limit(1)
  );
  const nextBucket = (logs[0]?.attempt ?? 0);

  await withTenantDb({ userId: actorUserId, workspaceId }, (tx) =>
    tx.update(workflowEnrollments).set({ status: 'active', lastError: null, updatedAt: new Date() }).where(eq(workflowEnrollments.id, enrollmentId))
  );
  return runEnrollmentFromNode({ enrollmentId, workspaceId, actorUserId, attemptBucket: nextBucket });
}

export async function enrollContactInWorkflow(params: {
  workflowId: string;
  workspaceId: string;
  actorUserId: string;
  contactId: string | null;
  triggerEventType: string;
  contextPayload?: Record<string, unknown>;
  idempotencyKey?: string;
}) {
  if (await isWorkspacePaused(params.workspaceId)) {
    return { skipped: 'kill_switch' as const };
  }
  const setup = await withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, async (tx) => {
    const [wf] = await tx
      .select()
      .from(workflows)
      .where(and(eq(workflows.id, params.workflowId), eq(workflows.workspaceId, params.workspaceId), isNull(workflows.deletedAt)))
      .limit(1);
    if (!wf || !wf.activeVersionId) return null;

    if (!wf.allowReEnrollment && params.contactId) {
      const prev = await tx
        .select({ id: workflowEnrollments.id })
        .from(workflowEnrollments)
        .where(and(eq(workflowEnrollments.workflowId, wf.id), eq(workflowEnrollments.contactId, params.contactId)))
        .limit(1);
      if (prev.length > 0) return { skipped: 'no_re_enroll' as const };
    }

    if (wf.reEnrollCooldownSeconds > 0 && params.contactId) {
      const [latest] = await tx
        .select({ startedAt: workflowEnrollments.startedAt })
        .from(workflowEnrollments)
        .where(and(eq(workflowEnrollments.workflowId, wf.id), eq(workflowEnrollments.contactId, params.contactId)))
        .orderBy(desc(workflowEnrollments.startedAt))
        .limit(1);
      if (latest && Date.now() - latest.startedAt.getTime() < wf.reEnrollCooldownSeconds * 1000) {
        return { skipped: 'cooldown' as const };
      }
    }

    const [ver] = await tx
      .select()
      .from(workflowVersions)
      .where(eq(workflowVersions.id, wf.activeVersionId))
      .limit(1);
    if (!ver) return null;

    const graph = ver.graphJson as unknown as WorkflowGraph;
    const triggerNode =
      graph.nodes.find((n) => n.type === 'trigger' && n.config.eventType === params.triggerEventType) ||
      graph.nodes.find((n) => n.type === 'trigger');
    if (!triggerNode) return null;

    const [enrollment] = await tx
      .insert(workflowEnrollments)
      .values({
        workspaceId: params.workspaceId,
        workflowId: wf.id,
        versionId: ver.id,
        contactId: params.contactId,
        triggerEventType: params.triggerEventType,
        status: 'active',
        currentNodeId: triggerNode.id,
        contextJson: params.contextPayload ?? {},
        idempotencyKey: params.idempotencyKey ?? null,
      })
      .onConflictDoNothing()
      .returning();

    if (!enrollment) return { skipped: 'deduplicated' as const };
    return { enrollment };
  });

  if (!setup) return { skipped: 'not_published' as const };
  if ('skipped' in setup) return setup;

  const result = await runEnrollmentFromNode({
    enrollmentId: setup.enrollment.id,
    workspaceId: params.workspaceId,
    actorUserId: params.actorUserId,
  });
  return { enrollmentId: setup.enrollment.id, versionId: setup.enrollment.versionId, ...result };
}

export async function processDomainEventForWorkflows(event: DomainEvent) {
  if (IGNORED_INTERNAL_EVENTS.has(event.type)) return;
  if (await isWorkspacePaused(event.workspaceId)) return;

  const contactId =
    event.entityType === 'contact' && event.entityId
      ? event.entityId
      : typeof event.payload.contactId === 'string'
      ? event.payload.contactId
      : null;

  // 1. Check active/waiting enrollments for Goal exits or Wait-event resumes (pinned to enrollment.versionId!)
  if (contactId) {
    const waitingRows = await withTenantDb({ userId: event.actorUserId, workspaceId: event.workspaceId }, (tx) =>
      tx
        .select()
        .from(workflowEnrollments)
        .where(
          and(
            eq(workflowEnrollments.workspaceId, event.workspaceId),
            eq(workflowEnrollments.contactId, contactId),
            inArray(workflowEnrollments.status, ['active', 'waiting'])
          )
        )
    );

    for (const enr of waitingRows) {
      const [ver] = await withTenantDb({ userId: event.actorUserId, workspaceId: event.workspaceId }, (tx) =>
        tx.select().from(workflowVersions).where(eq(workflowVersions.id, enr.versionId)).limit(1)
      );
      if (!ver) continue;
      const graph = ver.graphJson as unknown as WorkflowGraph;

      // Check Goal nodes first — e.g. stop nurture the instant they book a call!
      const goalNode = graph.nodes.find(
        (n) => n.type === 'goal' && String(n.config.eventType || '') === event.type
      );
      if (goalNode) {
        const goalExit = goalNode.config.exitOnGoal !== false;
        const goalTarget = graph.edges.find((e) => e.source === goalNode.id)?.target ?? null;
        await withTenantDb({ userId: event.actorUserId, workspaceId: event.workspaceId }, async (tx) => {
          await tx
            .insert(workflowStepLogs)
            .values({
              workspaceId: event.workspaceId,
              enrollmentId: enr.id,
              nodeId: goalNode.id,
              nodeType: 'goal',
              nodeLabel: goalNode.label,
              idempotencyKey: buildStepIdempotencyKey(enr.id, `goal:${goalNode.id}`, 0),
              status: 'succeeded',
              inputJson: { matchedEvent: event.type },
              outputJson: { goalExited: goalExit, jumpedTo: goalExit ? null : goalTarget },
            })
            .onConflictDoNothing();
          await tx
            .update(workflowEnrollments)
            .set({
              status: goalExit ? 'goal_exited' : 'active',
              currentNodeId: goalExit ? null : goalTarget,
              waitUntil: null,
              waitEventType: null,
              completedAt: goalExit ? new Date() : null,
              updatedAt: new Date(),
            })
            .where(eq(workflowEnrollments.id, enr.id));
        });
        if (!goalExit && goalTarget) {
          await runEnrollmentFromNode({
            enrollmentId: enr.id,
            workspaceId: event.workspaceId,
            actorUserId: event.actorUserId,
          });
        }
        await domainEvents.emit({
          type: 'workflow.goal_exited',
          workspaceId: event.workspaceId,
          actorUserId: event.actorUserId,
          entityType: 'workflow_enrollment',
          entityId: enr.id,
          payload: { workflowId: enr.workflowId, matchedEvent: event.type },
        });
        continue;
      }

      // Check Wait-for-event resume
      if (enr.status === 'waiting' && enr.waitEventType === event.type && enr.currentNodeId) {
        await withTenantDb({ userId: event.actorUserId, workspaceId: event.workspaceId }, (tx) =>
          tx
            .update(workflowEnrollments)
            .set({ status: 'active', waitUntil: null, waitEventType: null, updatedAt: new Date() })
            .where(eq(workflowEnrollments.id, enr.id))
        );
        await runEnrollmentFromNode({
          enrollmentId: enr.id,
          workspaceId: event.workspaceId,
          actorUserId: event.actorUserId,
        });
      }
    }
  }

  // 2. Enroll contact into any published workflow triggered by this event type
  const matchingWorkflows = await withTenantDb(
    { userId: event.actorUserId, workspaceId: event.workspaceId },
    (tx) =>
      tx
        .select({ id: workflows.id, triggerTypesJson: workflows.triggerTypesJson })
        .from(workflows)
        .where(
          and(
            eq(workflows.workspaceId, event.workspaceId),
            eq(workflows.status, 'published'),
            isNull(workflows.deletedAt)
          )
        )
  );

  for (const wf of matchingWorkflows) {
    if (Array.isArray(wf.triggerTypesJson) && wf.triggerTypesJson.includes(event.type)) {
      await enrollContactInWorkflow({
        workflowId: wf.id,
        workspaceId: event.workspaceId,
        actorUserId: event.actorUserId,
        contactId,
        triggerEventType: event.type,
        contextPayload: event.payload,
      });
    }
  }
}

let listenerRegistered = false;
export function initWorkflowEventListener() {
  if (listenerRegistered) return;
  listenerRegistered = true;
  domainEvents.on('*', async (evt) => {
    await processDomainEventForWorkflows(evt);
  });
}
