import { Router, type NextFunction, type Request, type Response } from 'express';
import { and, desc, eq, gte, sql } from 'drizzle-orm';
import { z } from 'zod';
import { encryptSecret } from '../crypto.js';
import { withTenantDb } from '../db/index.js';
import {
  aiAgents,
  aiKnowledgeChunks,
  aiKnowledgeSources,
  aiRuns,
  conversations,
} from '../db/schema.js';
import { getEnv } from '../env.js';
import { domainEvents } from '../events.js';
import { broadcastToWorkspaceAgents } from '../inbox/ws-hub.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { InsufficientWalletBalanceError } from '../sms/service.js';
import { isPublicHttpsUrl } from '../validation.js';
import { AI_DEFAULT_MODELS, AiNotConfiguredError, listAiProviderStatuses } from '../ai/providers.js';
import {
  chunkKnowledgeText,
  estimateTokens,
  extractTextFromPdfBuffer,
  stripHtmlToText,
  type AiProviderName,
} from '../ai/rag-and-safety.js';
import {
  AiSafetyCapError,
  retrieveWorkspaceKnowledge,
  runAiConversationTurn,
} from '../ai/service.js';

const uuidParam = z.string().uuid();
const parseUuid = (v: unknown) => {
  const r = uuidParam.safeParse(v);
  return r.success ? r.data : null;
};

const businessHoursSchema = z.object({
  enabled: z.boolean().default(false),
  timezone: z.string().trim().min(1).max(64).default('UTC'),
  openTime: z.string().regex(/^\d{2}:\d{2}$/).default('09:00'),
  closeTime: z.string().regex(/^\d{2}:\d{2}$/).default('17:00'),
  days: z.array(z.number().int().min(0).max(6)).default([1, 2, 3, 4, 5]),
});

const agentUpsertSchema = z.object({
  name: z.string().trim().min(1).max(100).default('LeadPulse AI Assistant'),
  systemInstructions: z.string().trim().max(4000).default(''),
  tone: z.enum(['friendly', 'professional', 'concise', 'consultative', 'enthusiastic']).default('friendly'),
  provider: z.enum(['openai', 'gemini', 'anthropic']).default('openai'),
  model: z.string().trim().max(100).optional(),
  apiKey: z.string().trim().max(300).optional(),
  clearByokKey: z.boolean().optional().default(false),
  enabledChannels: z
    .array(z.enum(['web_chat', 'sms', 'email', 'whatsapp', 'instagram_dm', 'facebook_messenger']))
    .default(['web_chat', 'sms', 'email', 'whatsapp', 'instagram_dm', 'facebook_messenger']),
  businessHours: businessHoursSchema.optional(),
  autoReplyMode: z.enum(['off', 'suggest', 'auto']).default('suggest'),
  maxTurnsPerThread: z.coerce.number().int().min(1).max(50).default(6),
  confidenceThreshold: z.coerce.number().int().min(0).max(100).default(65),
  allowCalendarTools: z.boolean().default(true),
  allowCrmTools: z.boolean().default(true),
  defaultCalendarId: z.string().uuid().nullable().optional(),
  dailyCostCapMicros: z.coerce.number().int().min(10_000).max(500_000_000).default(5_000_000),
  maxDailyRuns: z.coerce.number().int().min(1).max(10_000).default(500),
  escalationMessage: z.string().trim().min(1).max(500).default('I am looping in a team member to help you right away.'),
  isActive: z.boolean().default(true),
});

const knowledgeTextSchema = z.object({
  agentId: z.string().uuid().nullable().optional(),
  sourceType: z.enum(['faq', 'text']).default('faq'),
  title: z.string().trim().min(1).max(160),
  content: z.string().trim().min(5).max(50_000),
});

const knowledgePdfSchema = z.object({
  agentId: z.string().uuid().nullable().optional(),
  title: z.string().trim().min(1).max(160),
  pdfBase64: z.string().min(10).max(10_000_000),
});

const knowledgeUrlSchema = z.object({
  agentId: z.string().uuid().nullable().optional(),
  title: z.string().trim().max(160).optional(),
  url: z.string().trim().url().max(500),
});

function sanitizeAgentRow(a: typeof aiAgents.$inferSelect) {
  return {
    id: a.id,
    name: a.name,
    systemInstructions: a.systemInstructions,
    tone: a.tone,
    provider: a.provider,
    model: a.model,
    hasByokKey: Boolean(a.apiKeyEncrypted),
    enabledChannels: a.enabledChannelsJson,
    businessHours: a.businessHoursJson,
    autoReplyMode: a.autoReplyMode,
    maxTurnsPerThread: a.maxTurnsPerThread,
    confidenceThreshold: a.confidenceThreshold,
    allowCalendarTools: a.allowCalendarTools,
    allowCrmTools: a.allowCrmTools,
    defaultCalendarId: a.defaultCalendarId,
    dailyCostCapMicros: a.dailyCostCapMicros,
    maxDailyRuns: a.maxDailyRuns,
    escalationMessage: a.escalationMessage,
    isActive: a.isActive,
    updatedAt: a.updatedAt,
  };
}

export function createAiAgentAdminRouter(
  apiRateLimit: (req: Request, res: Response, next: NextFunction) => void | Promise<void>
) {
  const router = Router();
  router.use(apiRateLimit, requireAuth);

  router.get('/ai/providers', (_req: Request, res: Response) => {
    res.json({ providers: listAiProviderStatuses(process.env) });
  });

  router.get('/ai/agents', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(aiAgents).where(eq(aiAgents.workspaceId, auth.workspaceId)).orderBy(desc(aiAgents.updatedAt))
      );
      res.json({ agents: rows.map(sanitizeAgentRow) });
    } catch (err) {
      next(err);
    }
  });

  router.post('/ai/agents', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = agentUpsertSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid AI agent config.' });
      const d = parsed.data;
      const auth = req.auth!;
      const encKey = getEnv().ENCRYPTION_MASTER_KEY;
      const model = d.model?.trim() || AI_DEFAULT_MODELS[d.provider as AiProviderName];
      const apiKeyEncrypted = d.apiKey ? encryptSecret(d.apiKey, encKey) : null;

      const [created] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .insert(aiAgents)
          .values({
            workspaceId: auth.workspaceId,
            name: d.name,
            systemInstructions: d.systemInstructions,
            tone: d.tone,
            provider: d.provider,
            model,
            apiKeyEncrypted,
            enabledChannelsJson: d.enabledChannels,
            businessHoursJson: d.businessHours || { enabled: false, timezone: 'UTC', openTime: '09:00', closeTime: '17:00', days: [1, 2, 3, 4, 5] },
            autoReplyMode: d.autoReplyMode,
            maxTurnsPerThread: d.maxTurnsPerThread,
            confidenceThreshold: d.confidenceThreshold,
            allowCalendarTools: d.allowCalendarTools,
            allowCrmTools: d.allowCrmTools,
            defaultCalendarId: d.defaultCalendarId ?? null,
            dailyCostCapMicros: d.dailyCostCapMicros,
            maxDailyRuns: d.maxDailyRuns,
            escalationMessage: d.escalationMessage,
            isActive: d.isActive,
          })
          .returning()
      );
      res.status(201).json({ agent: sanitizeAgentRow(created) });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/ai/agents/:id', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid agent ID.' });
      const parsed = agentUpsertSchema.partial().safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid AI agent update.' });
      const d = parsed.data;
      const auth = req.auth!;
      const encKey = getEnv().ENCRYPTION_MASTER_KEY;

      const updates: Record<string, unknown> = { updatedAt: new Date() };
      if (d.name !== undefined) updates.name = d.name;
      if (d.systemInstructions !== undefined) updates.systemInstructions = d.systemInstructions;
      if (d.tone !== undefined) updates.tone = d.tone;
      if (d.provider !== undefined) updates.provider = d.provider;
      if (d.model !== undefined) updates.model = d.model.trim() || AI_DEFAULT_MODELS[(d.provider || 'openai') as AiProviderName];
      if (d.enabledChannels !== undefined) updates.enabledChannelsJson = d.enabledChannels;
      if (d.businessHours !== undefined) updates.businessHoursJson = d.businessHours;
      if (d.autoReplyMode !== undefined) updates.autoReplyMode = d.autoReplyMode;
      if (d.maxTurnsPerThread !== undefined) updates.maxTurnsPerThread = d.maxTurnsPerThread;
      if (d.confidenceThreshold !== undefined) updates.confidenceThreshold = d.confidenceThreshold;
      if (d.allowCalendarTools !== undefined) updates.allowCalendarTools = d.allowCalendarTools;
      if (d.allowCrmTools !== undefined) updates.allowCrmTools = d.allowCrmTools;
      if (d.defaultCalendarId !== undefined) updates.defaultCalendarId = d.defaultCalendarId;
      if (d.dailyCostCapMicros !== undefined) updates.dailyCostCapMicros = d.dailyCostCapMicros;
      if (d.maxDailyRuns !== undefined) updates.maxDailyRuns = d.maxDailyRuns;
      if (d.escalationMessage !== undefined) updates.escalationMessage = d.escalationMessage;
      if (d.isActive !== undefined) updates.isActive = d.isActive;
      if (d.clearByokKey) updates.apiKeyEncrypted = null;
      else if (d.apiKey) updates.apiKeyEncrypted = encryptSecret(d.apiKey, encKey);

      const [updated] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.update(aiAgents).set(updates).where(and(eq(aiAgents.id, id), eq(aiAgents.workspaceId, auth.workspaceId))).returning()
      );
      if (!updated) return void res.status(404).json({ error: 'AI agent not found.' });
      res.json({ agent: sanitizeAgentRow(updated) });
    } catch (err) {
      next(err);
    }
  });

  // ---------- Knowledge Sources (RAG) ----------
  router.get('/ai/knowledge', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .select({
            id: aiKnowledgeSources.id,
            agentId: aiKnowledgeSources.agentId,
            sourceType: aiKnowledgeSources.sourceType,
            title: aiKnowledgeSources.title,
            sourceUrl: aiKnowledgeSources.sourceUrl,
            status: aiKnowledgeSources.status,
            chunkCount: aiKnowledgeSources.chunkCount,
            lastError: aiKnowledgeSources.lastError,
            createdAt: aiKnowledgeSources.createdAt,
          })
          .from(aiKnowledgeSources)
          .where(eq(aiKnowledgeSources.workspaceId, auth.workspaceId))
          .orderBy(desc(aiKnowledgeSources.createdAt))
      );
      res.json({ sources: rows });
    } catch (err) {
      next(err);
    }
  });

  router.post('/ai/knowledge/text', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = knowledgeTextSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid knowledge document.' });
      const d = parsed.data;
      const chunks = chunkKnowledgeText(d.content);
      if (chunks.length === 0) return void res.status(400).json({ error: 'No indexable text found.' });

      const auth = req.auth!;
      const src = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [ins] = await tx
          .insert(aiKnowledgeSources)
          .values({
            workspaceId: auth.workspaceId,
            agentId: d.agentId ?? null,
            sourceType: d.sourceType,
            title: d.title,
            rawContent: d.content.slice(0, 50_000),
            status: 'ready',
            chunkCount: chunks.length,
          })
          .returning();
        await tx.insert(aiKnowledgeChunks).values(
          chunks.map((c, idx) => ({
            workspaceId: auth.workspaceId,
            sourceId: ins.id,
            chunkIndex: idx,
            content: c,
            tokenEstimate: estimateTokens(c),
          }))
        );
        return ins;
      });
      res.status(201).json({ source: src });
    } catch (err) {
      next(err);
    }
  });

  router.post('/ai/knowledge/pdf', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = knowledgePdfSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid PDF payload.' });
      const d = parsed.data;
      const cleanB64 = d.pdfBase64.replace(/^data:application\/pdf;base64,/i, '');
      const buf = Buffer.from(cleanB64, 'base64');
      let extracted = '';
      try {
        extracted = extractTextFromPdfBuffer(buf);
      } catch (err) {
        return void res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to read PDF.' });
      }
      if (extracted.length < 10) {
        return void res.status(422).json({ error: 'Could not extract readable text from this PDF (scanned/image-only PDFs require OCR or pasting text).' });
      }
      const chunks = chunkKnowledgeText(extracted);
      const auth = req.auth!;
      const src = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [ins] = await tx
          .insert(aiKnowledgeSources)
          .values({
            workspaceId: auth.workspaceId,
            agentId: d.agentId ?? null,
            sourceType: 'pdf',
            title: d.title,
            rawContent: extracted.slice(0, 50_000),
            status: 'ready',
            chunkCount: chunks.length,
          })
          .returning();
        await tx.insert(aiKnowledgeChunks).values(
          chunks.map((c, idx) => ({
            workspaceId: auth.workspaceId,
            sourceId: ins.id,
            chunkIndex: idx,
            content: c,
            tokenEstimate: estimateTokens(c),
          }))
        );
        return ins;
      });
      res.status(201).json({ source: src });
    } catch (err) {
      next(err);
    }
  });

  router.post('/ai/knowledge/url', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = knowledgeUrlSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid URL.' });
      const d = parsed.data;
      if (!isPublicHttpsUrl(d.url)) {
        return void res.status(400).json({ error: 'Only public HTTPS URLs are permitted for knowledge imports (private/local targets blocked).' });
      }
      const resp = await fetch(d.url, { headers: { 'User-Agent': 'LeadPulseBot/1.0' } });
      if (!resp.ok) return void res.status(502).json({ error: `Could not fetch URL (HTTP ${resp.status}).` });
      const rawHtml = await resp.text();
      const text = stripHtmlToText(rawHtml);
      if (text.length < 20) return void res.status(422).json({ error: 'No meaningful text extracted from URL.' });
      const chunks = chunkKnowledgeText(text.slice(0, 50_000));
      const auth = req.auth!;
      const src = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [ins] = await tx
          .insert(aiKnowledgeSources)
          .values({
            workspaceId: auth.workspaceId,
            agentId: d.agentId ?? null,
            sourceType: 'url',
            title: d.title?.trim() || new URL(d.url).hostname,
            sourceUrl: d.url,
            rawContent: text.slice(0, 50_000),
            status: 'ready',
            chunkCount: chunks.length,
          })
          .returning();
        await tx.insert(aiKnowledgeChunks).values(
          chunks.map((c, idx) => ({
            workspaceId: auth.workspaceId,
            sourceId: ins.id,
            chunkIndex: idx,
            content: c,
            tokenEstimate: estimateTokens(c),
          }))
        );
        return ins;
      });
      res.status(201).json({ source: src });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/ai/knowledge/:id', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid knowledge source ID.' });
      const auth = req.auth!;
      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.delete(aiKnowledgeSources).where(and(eq(aiKnowledgeSources.id, id), eq(aiKnowledgeSources.workspaceId, auth.workspaceId)))
      );
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  router.post('/ai/knowledge/search', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const q = String(req.body?.query || '').trim();
      if (!q) return void res.status(400).json({ error: 'Enter a search query.' });
      const auth = req.auth!;
      const chunks = await retrieveWorkspaceKnowledge({
        actorUserId: auth.userId,
        workspaceId: auth.workspaceId,
        query: q,
        limit: 5,
      });
      res.json({ chunks });
    } catch (err) {
      next(err);
    }
  });

  // ---------- Runs Audit Log & Daily Spend ----------
  router.get('/ai/runs', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const now = new Date();
      const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
      const result = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const rows = await tx
          .select()
          .from(aiRuns)
          .where(eq(aiRuns.workspaceId, auth.workspaceId))
          .orderBy(desc(aiRuns.createdAt))
          .limit(50);
        const [today] = await tx
          .select({
            runs: sql<number>`count(*)::int`,
            tokens: sql<number>`coalesce(sum(${aiRuns.totalTokens}), 0)::int`,
            costMicros: sql<number>`coalesce(sum(${aiRuns.costMicros}), 0)::int`,
            escalated: sql<number>`count(*) filter (where ${aiRuns.escalated})::int`,
          })
          .from(aiRuns)
          .where(and(eq(aiRuns.workspaceId, auth.workspaceId), gte(aiRuns.createdAt, dayStart)));
        return { runs: rows, summary: today || { runs: 0, tokens: 0, costMicros: 0, escalated: 0 } };
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // ---------- Inbox Composer: Draft with AI (Suggest Mode) ----------
  router.post('/ai/conversations/:id/draft', requireRole('owner', 'admin', 'manager', 'agent'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid conversation ID.' });
      const auth = req.auth!;
      const result = await runAiConversationTurn({
        actorUserId: auth.userId,
        workspaceId: auth.workspaceId,
        conversationId: id,
        mode: 'suggest',
        agentId: typeof req.body?.agentId === 'string' ? req.body.agentId : undefined,
      });
      res.json(result);
    } catch (err) {
      if (err instanceof AiNotConfiguredError) return void res.status(400).json({ error: err.message, code: err.code });
      if (err instanceof AiSafetyCapError) return void res.status(429).json({ error: err.message, code: err.code });
      if (err instanceof InsufficientWalletBalanceError) return void res.status(402).json({ error: err.message, code: 'INSUFFICIENT_BALANCE' });
      next(err);
    }
  });

  // ---------- Live Human Takeover Pause/Resume Toggle ----------
  router.patch('/ai/conversations/:id/pause', requireRole('owner', 'admin', 'manager', 'agent'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid conversation ID.' });
      const paused = Boolean(req.body?.paused);
      const resetTurns = Boolean(req.body?.resetTurns);
      const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 240) : paused ? 'Paused by human agent' : null;
      const auth = req.auth!;
      const now = new Date();

      const [updated] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .update(conversations)
          .set({
            aiPaused: paused,
            aiPausedReason: paused ? reason : null,
            aiPausedAt: paused ? now : null,
            ...(resetTurns && !paused ? { aiTurnsCount: 0 } : {}),
            updatedAt: now,
          })
          .where(and(eq(conversations.id, id), eq(conversations.workspaceId, auth.workspaceId)))
          .returning({
            id: conversations.id,
            aiPaused: conversations.aiPaused,
            aiPausedReason: conversations.aiPausedReason,
            aiTurnsCount: conversations.aiTurnsCount,
          })
      );
      if (!updated) return void res.status(404).json({ error: 'Conversation not found.' });

      broadcastToWorkspaceAgents(auth.workspaceId, { type: 'conversation.updated', conversationId: id });
      await domainEvents.emit({
        type: paused ? 'ai.paused' : 'ai.resumed',
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        entityType: 'conversation',
        entityId: id,
        payload: { reason },
      });
      res.json({ conversation: updated });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
