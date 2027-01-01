import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Router, type Request, type RequestHandler, type Response } from 'express';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { generateOpaqueToken } from '../crypto.js';
import { getSystemDb, withTenantDb } from '../db/index.js';
import {
  activities,
  aiAgents,
  calendars,
  callRecordings,
  calls,
  callTranscripts,
  contacts,
  ivrFlows,
  numberPools,
  phoneNumbers,
  voiceAiAgents,
  voiceAiSessions,
  workflows,
  workflowVersions,
} from '../db/schema.js';
import { getEnv } from '../env.js';
import { domainEvents } from '../events.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { normalizePhoneE164 } from '../crm/normalize.js';
import { enqueueWorkspaceJob } from '../queue.js';
import { createRedisRateLimiter } from '../redis.js';
import { getSmsProviderAdapter, verifyTwilioSignature } from '../sms/twilio.js';
import { createPresignedDownloadUrl } from '../storage.js';
import { getStarterWorkflowGraph, validateWorkflowGraph } from '../workflows/engine.js';
import {
  assignDniNumber,
  executeCallTranscriptionJob,
  heartbeatDniSession,
  recordAndCorrelateInboundCall,
} from '../calls/service.js';
import {
  buildInboundCallTwiml,
  buildIvrSelectionTwiml,
  buildWhisperTwiml,
  createTwilioVoiceAccessToken,
  uploadGoogleAdsOfflineConversion,
  type BusinessHoursConfig,
  type IvrMenuOption,
  type RingGroupMember,
} from '../calls/voice-adapter.js';
import {
  buildVoiceAiInboundTwiml,
  getVoiceAiConfigStatus,
  signVoiceStreamToken,
} from '../calls/voice-ai.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_ROOT = path.resolve(__dirname, '../../..');

const uuidSchema = z.string().uuid();
const parseUuid = (v: unknown): string | null => {
  const r = uuidSchema.safeParse(v);
  return r.success ? r.data : null;
};

function getWebhookFullUrl(req: Request): string {
  const base = (process.env.TWILIO_WEBHOOK_BASE_URL || '').replace(/\/$/, '');
  if (base) return `${base}${req.originalUrl}`;
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
  return `${proto}://${req.headers.host}${req.originalUrl}`;
}

function getWebhookBase(req: Request): string {
  const base = (process.env.TWILIO_WEBHOOK_BASE_URL || '').replace(/\/$/, '');
  if (base) return base;
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
  return `${proto}://${req.headers.host}`;
}

function stringParams(body: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (body && typeof body === 'object') {
    for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
      if (v !== undefined && v !== null) out[k] = String(v);
    }
  }
  return out;
}

function verifyVoiceWebhookSig(req: Request): boolean {
  const token = process.env.TWILIO_AUTH_TOKEN || '';
  if (!token) return true; // Allows pure local dev without Twilio; strictly enforced whenever configured!
  const sig = String(req.headers['x-twilio-signature'] || '');
  return verifyTwilioSignature(token, getWebhookFullUrl(req), stringParams(req.body), sig);
}

const dniAssignSchema = z.object({
  poolKey: z.string().trim().min(1).max(120),
  existingSessionToken: z.string().trim().max(200).optional(),
  visitorId: z.string().trim().max(120).optional().default(''),
  utmSource: z.string().trim().max(120).optional().default(''),
  utmMedium: z.string().trim().max(120).optional().default(''),
  utmCampaign: z.string().trim().max(160).optional().default(''),
  utmTerm: z.string().trim().max(160).optional().default(''),
  utmContent: z.string().trim().max(160).optional().default(''),
  gclid: z.string().trim().max(200).optional().default(''),
  fbclid: z.string().trim().max(200).optional().default(''),
  referrer: z.string().trim().max(400).optional().default(''),
  landingUrl: z.string().trim().max(500).optional().default(''),
});

const poolCreateSchema = z.object({
  name: z.string().trim().min(1).max(160),
  poolType: z.enum(['static', 'dynamic']).default('dynamic'),
  sourceLabel: z.string().trim().max(120).default(''),
  swapTargetNumber: z.string().trim().max(40).default(''),
  forwardToNumber: z.string().trim().max(40).default(''),
  whisperMessage: z.string().trim().max(300).default(''),
  ringGroup: z
    .array(
      z.object({
        name: z.string().trim().max(80).default('Agent'),
        phoneE164: z.string().trim().min(7).max(40),
        timeoutSeconds: z.coerce.number().int().min(5).max(60).optional(),
      })
    )
    .max(10)
    .default([]),
  businessHours: z
    .object({
      enabled: z.boolean().default(false),
      timezone: z.string().default('America/New_York'),
      openTime: z.string().regex(/^\d{2}:\d{2}$/).default('09:00'),
      closeTime: z.string().regex(/^\d{2}:\d{2}$/).default('17:00'),
      days: z.array(z.number().int().min(0).max(6)).default([1, 2, 3, 4, 5]),
      afterHoursAction: z.enum(['voicemail', 'forward']).default('voicemail'),
      afterHoursForward: z.string().default(''),
    })
    .optional(),
  ivrFlowId: z.string().uuid().nullable().optional(),
  voicemailGreeting: z.string().trim().max(500).default('Sorry we missed your call. Please leave a message after the tone.'),
  recordingEnabled: z.boolean().default(true),
  recordingDisclosureEnabled: z.boolean().default(true),
  recordingDisclosureText: z.string().trim().max(400).default('This call may be recorded for quality and training purposes.'),
  disclosureJurisdiction: z.enum(['one_party', 'two_party', 'all_party']).default('all_party'),
  missedCallSmsEnabled: z.boolean().default(true),
  missedCallSmsTemplate: z.string().trim().max(320).default('Sorry we missed your call! How can we help you today?'),
  leaseTtlSeconds: z.coerce.number().int().min(60).max(86400).default(1800),
});

const ivrSchema = z.object({
  name: z.string().trim().min(1).max(160),
  greetingText: z.string().trim().min(1).max(500),
  menuOptions: z
    .array(
      z.object({
        digit: z.string().regex(/^[0-9*#]$/),
        label: z.string().trim().min(1).max(80),
        action: z.enum(['forward', 'ring_group', 'voicemail', 'hangup']),
        target: z.string().trim().max(300).default(''),
      })
    )
    .max(12),
  timeoutSeconds: z.coerce.number().int().min(3).max(30).default(8),
});

const buyCallNumSchema = z.object({
  phoneE164: z.string().trim().min(7).max(40),
  poolId: z.string().uuid().nullable().optional(),
  numberType: z.enum(['local', 'toll_free']).default('local'),
  staticSourceLabel: z.string().trim().max(120).default(''),
});

const softphoneLogSchema = z.object({
  toPhone: z.string().trim().min(7).max(40),
  durationSeconds: z.coerce.number().int().min(0).max(86400).default(0),
  status: z.enum(['completed', 'no_answer', 'busy', 'failed', 'cancelled']).default('completed'),
  notes: z.string().trim().max(1000).default(''),
  contactId: z.string().uuid().nullable().optional(),
});

// ==========================================
// PUBLIC ROUTER (/lp-dni.js, /api/dni/*, /api/webhooks/voice/*)
// ==========================================
export function createCallsPublicRouter() {
  const router = Router();
  const dniLimit = createRedisRateLimiter({ keyPrefix: 'dni', limit: 120, windowSeconds: 60 });

  // Dynamic Number Insertion script (<script src=".../lp-dni.js" data-pool-key="..."></script>)
  router.get('/lp-dni.js', (_req: Request, res: Response) => {
    const filePath = path.join(FRONTEND_ROOT, 'lp-dni.js');
    if (!fs.existsSync(filePath)) {
      res.status(404).send('// lp-dni.js not found');
      return;
    }
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.sendFile(filePath);
  });

  // Public CORS preflight for DNI endpoints
  router.options(['/api/dni/assign', '/api/dni/heartbeat'], (_req: Request, res: Response) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.status(204).end();
  });

  router.post('/api/dni/assign', dniLimit, async (req: Request, res: Response, next) => {
    try {
      res.setHeader('Access-Control-Allow-Origin', '*');
      const parsed = dniAssignSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid DNI request.' });
        return;
      }
      const result = await assignDniNumber(parsed.data);
      if (!result) {
        res.status(404).json({ error: 'Number pool not found.' });
        return;
      }
      if ('error' in result) {
        res.status(409).json({ error: result.error });
        return;
      }
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/api/dni/heartbeat', dniLimit, async (req: Request, res: Response, next) => {
    try {
      res.setHeader('Access-Control-Allow-Origin', '*');
      const sessionToken = typeof req.body?.sessionToken === 'string' ? req.body.sessionToken : '';
      if (!sessionToken) {
        res.status(400).json({ error: 'sessionToken is required.' });
        return;
      }
      const result = await heartbeatDniSession(sessionToken);
      if (!result) {
        res.status(404).json({ error: 'DNI session not found or expired.' });
        return;
      }
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // Signed inbound voice call webhook -> correlates DNI session + returns TwiML XML
  router.post('/api/webhooks/voice/inbound', async (req: Request, res: Response, next) => {
    try {
      if (!verifyVoiceWebhookSig(req)) {
        res.status(403).send('Invalid Twilio signature');
        return;
      }
      const params = stringParams(req.body);
      const callSid = params.CallSid || `CA_${generateOpaqueToken(8)}`;
      const fromRaw = params.From || '+10000000000';
      const toRaw = params.To || '';

      const correlated = await recordAndCorrelateInboundCall({
        provider: process.env.TWILIO_ACCOUNT_SID ? 'twilio' : 'dev_sink',
        providerCallSid: callSid,
        fromRaw,
        toRaw,
      });

      if (!correlated) {
        res.setHeader('Content-Type', 'text/xml; charset=utf-8');
        res.send('<?xml version="1.0" encoding="UTF-8"?><Response><Say>This number is not configured.</Say><Hangup/></Response>');
        return;
      }

      const pool = correlated.pool;
      // Optional 24/7 Voice AI Receptionist: route matching numbers BEFORE standard IVR/forward!
      const toE164Norm = normalizePhoneE164(toRaw) || toRaw.trim();
      const wsVoiceAgents = await getSystemDb()
        .select()
        .from(voiceAiAgents)
        .where(and(eq(voiceAiAgents.workspaceId, correlated.call.workspaceId), eq(voiceAiAgents.isActive, true)))
        .orderBy(desc(voiceAiAgents.updatedAt));
      const matchedVoiceAgent = wsVoiceAgents.find((va) =>
        Array.isArray(va.enabledNumbersJson) &&
        va.enabledNumbersJson.some((n) => (normalizePhoneE164(String(n)) || String(n).trim()) === toE164Norm)
      );
      if (matchedVoiceAgent) {
        const cfgStatus = getVoiceAiConfigStatus(process.env);
        const webhookBase = getWebhookBase(req);
        const wsBase = webhookBase.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
        const [sessionRow] = await getSystemDb()
          .insert(voiceAiSessions)
          .values({
            workspaceId: correlated.call.workspaceId,
            voiceAgentId: matchedVoiceAgent.id,
            callId: correlated.call.id,
            contactId: correlated.contact?.id ?? null,
            callSid,
            fromE164: correlated.call.fromE164,
            toE164: correlated.call.toE164,
            status: cfgStatus.ready ? 'active' : 'unconfigured',
            outcome: cfgStatus.ready ? 'in_progress' : 'unconfigured',
            disclosurePlayed: true,
          })
          .onConflictDoUpdate({
            target: voiceAiSessions.callSid,
            set: { disclosurePlayed: true },
          })
          .returning();

        const signedTok = signVoiceStreamToken(sessionRow.id, callSid, getEnv().SESSION_SECRET);
        const streamUrl = `${wsBase}/ws/voice-stream?session=${encodeURIComponent(sessionRow.id)}&token=${encodeURIComponent(signedTok)}`;
        const voiceTwiml = buildVoiceAiInboundTwiml({
          webhookBaseUrl: webhookBase,
          streamUrl,
          sessionId: sessionRow.id,
          callSid,
          voiceAgentId: matchedVoiceAgent.id,
          recordingDisclosureText: matchedVoiceAgent.recordingDisclosureText,
          fallbackTransferNumber: matchedVoiceAgent.fallbackTransferNumber || pool?.forwardToNumber || '',
          maxCallSeconds: matchedVoiceAgent.maxCallSeconds,
          recordingEnabled: pool ? pool.recordingEnabled : true,
          configured: cfgStatus.ready,
        });
        await getSystemDb()
          .update(calls)
          .set({ disclosurePlayed: true, updatedAt: new Date() })
          .where(eq(calls.id, correlated.call.id));
        res.setHeader('Content-Type', 'text/xml; charset=utf-8');
        res.send(voiceTwiml.xml);
        return;
      }

      let ivr: { id: string; greetingText: string; menuOptions: IvrMenuOption[]; timeoutSeconds: number } | null = null;
      if (pool?.ivrFlowId) {
        const [flow] = await getSystemDb()
          .select()
          .from(ivrFlows)
          .where(and(eq(ivrFlows.id, pool.ivrFlowId), isNull(ivrFlows.deletedAt)))
          .limit(1);
        if (flow) {
          ivr = {
            id: flow.id,
            greetingText: flow.greetingText,
            menuOptions: flow.menuOptionsJson as IvrMenuOption[],
            timeoutSeconds: flow.timeoutSeconds,
          };
        }
      }

      const twiml = buildInboundCallTwiml({
        webhookBaseUrl: getWebhookBase(req),
        poolId: pool?.id ?? null,
        recordingEnabled: pool ? pool.recordingEnabled : true,
        recordingDisclosureEnabled: pool ? pool.recordingDisclosureEnabled : true,
        recordingDisclosureText: pool?.recordingDisclosureText || 'This call may be recorded for quality and training purposes.',
        disclosureJurisdiction: (pool?.disclosureJurisdiction || 'all_party') as 'one_party' | 'two_party' | 'all_party',
        forwardToNumber: pool?.forwardToNumber || '',
        whisperMessage: pool?.whisperMessage || '',
        ringGroup: (pool?.ringGroupJson || []) as RingGroupMember[],
        businessHours: (pool?.businessHoursJson || undefined) as BusinessHoursConfig | undefined,
        ivrFlow: ivr,
        voicemailGreeting: pool?.voicemailGreeting,
      });

      if (twiml.disclosurePlayed) {
        await getSystemDb()
          .update(calls)
          .set({ disclosurePlayed: true, updatedAt: new Date() })
          .where(eq(calls.id, correlated.call.id));
      }

      res.setHeader('Content-Type', 'text/xml; charset=utf-8');
      res.send(twiml.xml);
    } catch (err) {
      next(err);
    }
  });

  // Visual IVR menu Gather handler
  router.post('/api/webhooks/voice/ivr', async (req: Request, res: Response, next) => {
    try {
      if (!verifyVoiceWebhookSig(req)) {
        res.status(403).send('Invalid Twilio signature');
        return;
      }
      const ivrId = parseUuid(req.query.ivrId);
      const poolId = parseUuid(req.query.poolId);
      const digit = String(req.body?.Digits || '');
      const sysDb = getSystemDb();
      const [flow] = ivrId ? await sysDb.select().from(ivrFlows).where(eq(ivrFlows.id, ivrId)).limit(1) : [null];
      const [pool] = poolId ? await sysDb.select().from(numberPools).where(eq(numberPools.id, poolId)).limit(1) : [null];

      const xml = buildIvrSelectionTwiml({
        webhookBaseUrl: getWebhookBase(req),
        digit,
        options: (flow?.menuOptionsJson || []) as IvrMenuOption[],
        whisperMessage: pool?.whisperMessage || '',
        voicemailGreeting: pool?.voicemailGreeting,
        recordingEnabled: pool ? pool.recordingEnabled : true,
      });
      res.setHeader('Content-Type', 'text/xml; charset=utf-8');
      res.send(xml);
    } catch (err) {
      next(err);
    }
  });

  // Call whisper TwiML spoken to agent before bridging
  router.post('/api/webhooks/voice/whisper', (req: Request, res: Response) => {
    const msg = typeof req.query.msg === 'string' ? req.query.msg : 'Incoming tracked lead call.';
    res.setHeader('Content-Type', 'text/xml; charset=utf-8');
    res.send(buildWhisperTwiml(msg));
  });

  // Signed status callback -> emits `call.missed` immediately on no-answer / busy / voicemail!
  router.post('/api/webhooks/voice/status', async (req: Request, res: Response, next) => {
    try {
      if (!verifyVoiceWebhookSig(req)) {
        res.status(403).send('Invalid Twilio signature');
        return;
      }
      const params = stringParams(req.body);
      const callSid = params.CallSid || '';
      const rawStatus = (params.DialCallStatus || params.CallStatus || '').toLowerCase();
      const duration = Math.max(0, Number(params.DialCallDuration || params.CallDuration || params.RecordingDuration || 0));
      const isVoicemail = req.query.voicemail === '1';

      const mappedStatus = isVoicemail
        ? 'voicemail'
        : rawStatus === 'no-answer' || rawStatus === 'no_answer'
        ? 'no_answer'
        : rawStatus === 'busy'
        ? 'busy'
        : rawStatus === 'failed'
        ? 'failed'
        : rawStatus === 'canceled' || rawStatus === 'cancelled'
        ? 'cancelled'
        : rawStatus === 'in-progress'
        ? 'in_progress'
        : 'completed';

      const sysDb = getSystemDb();
      const [existing] = callSid
        ? await sysDb.select().from(calls).where(eq(calls.providerCallSid, callSid)).limit(1)
        : [null];

      if (existing) {
        await sysDb
          .update(calls)
          .set({
            status: mappedStatus,
            durationSeconds: duration || existing.durationSeconds,
            endedAt: ['completed', 'no_answer', 'busy', 'voicemail', 'failed', 'cancelled'].includes(mappedStatus)
              ? new Date()
              : null,
            updatedAt: new Date(),
          })
          .where(eq(calls.id, existing.id));

        const actorId = await getSystemDb()
          .select({ actorUserId: activities.actorUserId })
          .from(activities)
          .where(eq(activities.workspaceId, existing.workspaceId))
          .limit(1);
        const actorUserId = actorId[0]?.actorUserId || '';

        if (actorUserId) {
          if (['no_answer', 'busy', 'voicemail'].includes(mappedStatus)) {
            await domainEvents.emit({
              type: 'call.missed',
              workspaceId: existing.workspaceId,
              actorUserId,
              entityType: 'call',
              entityId: existing.id,
              payload: {
                callId: existing.id,
                contactId: existing.contactId,
                fromE164: existing.fromE164,
                toE164: existing.toE164,
                status: mappedStatus,
                attribution: existing.attributionJson,
              },
            });
          } else if (mappedStatus === 'completed') {
            await domainEvents.emit({
              type: 'call.ended',
              workspaceId: existing.workspaceId,
              actorUserId,
              entityType: 'call',
              entityId: existing.id,
              payload: {
                callId: existing.id,
                contactId: existing.contactId,
                durationSeconds: duration,
                attribution: existing.attributionJson,
              },
            });
          }
        }
      }

      res.setHeader('Content-Type', 'text/xml; charset=utf-8');
      res.send('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
    } catch (err) {
      next(err);
    }
  });

  // Signed dual-channel recording callback -> saves private storage ref + enqueues async transcription/sentiment job!
  router.post('/api/webhooks/voice/recording', async (req: Request, res: Response, next) => {
    try {
      if (!verifyVoiceWebhookSig(req)) {
        res.status(403).send('Invalid Twilio signature');
        return;
      }
      const params = stringParams(req.body);
      const callSid = params.CallSid || '';
      const recSid = params.RecordingSid || `RE_${generateOpaqueToken(8)}`;
      const channels = params.RecordingChannels === '1' ? 'mono' : 'dual';
      const duration = Math.max(0, Number(params.RecordingDuration || 0));
      const sysDb = getSystemDb();

      const [callRow] = callSid
        ? await sysDb.select().from(calls).where(eq(calls.providerCallSid, callSid)).limit(1)
        : [null];
      if (!callRow) {
        res.status(204).end();
        return;
      }

      const env = getEnv();
      const objectKey = `workspaces/${callRow.workspaceId}/recordings/${callRow.id}-${recSid}.mp3`;
      const [rec] = await sysDb
        .insert(callRecordings)
        .values({
          workspaceId: callRow.workspaceId,
          callId: callRow.id,
          providerRecordingSid: recSid,
          channels,
          durationSeconds: duration,
          storageProvider: env.STORAGE_PROVIDER,
          bucket: env.STORAGE_BUCKET,
          objectKey,
          mimeType: 'audio/mpeg',
          disclosureConfirmed: callRow.disclosurePlayed,
          retentionDays: 90,
        })
        .returning();

      const [act] = await sysDb
        .select({ actorUserId: activities.actorUserId })
        .from(activities)
        .where(eq(activities.workspaceId, callRow.workspaceId))
        .limit(1);
      if (act?.actorUserId) {
        await enqueueWorkspaceJob({
          workspaceId: callRow.workspaceId,
          actorUserId: act.actorUserId,
          jobType: 'call.transcribe',
          idempotencyKey: `call-transcribe:${callRow.id}:${recSid}`,
          payload: {
            callId: callRow.id,
            transcriptText: params.TranscriptText || undefined,
          },
        }).catch(() => undefined);

        await domainEvents.emit({
          type: 'call.recorded',
          workspaceId: callRow.workspaceId,
          actorUserId: act.actorUserId,
          entityType: 'call_recording',
          entityId: rec.id,
          payload: { callId: callRow.id, channels, disclosureConfirmed: rec.disclosureConfirmed },
        });
      }

      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  return router;
}

// ==========================================
// ADMIN ROUTER (/api/calls/*)
// ==========================================
export function createCallsAdminRouter(apiRateLimit: RequestHandler) {
  const router = Router();
  router.use(apiRateLimit, requireAuth);

  // Combined overview for Call Tracking & Softphone modal
  router.get('/calls/overview', async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const data = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const pools = await tx
          .select()
          .from(numberPools)
          .where(and(eq(numberPools.workspaceId, auth.workspaceId), isNull(numberPools.deletedAt)))
          .orderBy(desc(numberPools.createdAt));
        const numbers = await tx
          .select()
          .from(phoneNumbers)
          .where(and(eq(phoneNumbers.workspaceId, auth.workspaceId), isNull(phoneNumbers.deletedAt)))
          .orderBy(desc(phoneNumbers.createdAt));
        const ivrs = await tx
          .select()
          .from(ivrFlows)
          .where(and(eq(ivrFlows.workspaceId, auth.workspaceId), isNull(ivrFlows.deletedAt)))
          .orderBy(desc(ivrFlows.createdAt));
        const callRows = await tx
          .select()
          .from(calls)
          .where(eq(calls.workspaceId, auth.workspaceId))
          .orderBy(desc(calls.startedAt))
          .limit(50);
        const recordings = await tx
          .select()
          .from(callRecordings)
          .where(and(eq(callRecordings.workspaceId, auth.workspaceId), isNull(callRecordings.deletedAt)));
        const transcripts = await tx
          .select()
          .from(callTranscripts)
          .where(eq(callTranscripts.workspaceId, auth.workspaceId));
        return { pools, numbers, ivrs, callRows, recordings, transcripts };
      });

      const recByCall = new Map(data.recordings.map((r) => [r.callId, r]));
      const trByCall = new Map(data.transcripts.map((t) => [t.callId, t]));
      const env = getEnv();

      res.json({
        softphoneConfigured: Boolean(
          env.TWILIO_ACCOUNT_SID && env.TWILIO_API_KEY && env.TWILIO_API_SECRET && env.TWILIO_TWIML_APP_SID
        ),
        pools: data.pools,
        numbers: data.numbers,
        ivrs: data.ivrs,
        calls: data.callRows.map((c) => ({
          ...c,
          recording: recByCall.get(c.id) ?? null,
          transcript: trByCall.get(c.id) ?? null,
        })),
      });
    } catch (err) {
      next(err);
    }
  });

  // Pools CRUD
  router.post('/calls/pools', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const parsed = poolCreateSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid pool payload.' });
        return;
      }
      const d = parsed.data;
      const poolKey = `pool_${generateOpaqueToken(6).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 10)}`;
      const [created] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .insert(numberPools)
          .values({
            workspaceId: auth.workspaceId,
            name: d.name,
            poolKey,
            poolType: d.poolType,
            sourceLabel: d.sourceLabel,
            swapTargetNumber: d.swapTargetNumber,
            forwardToNumber: normalizePhoneE164(d.forwardToNumber) || d.forwardToNumber,
            whisperMessage: d.whisperMessage,
            ringGroupJson: d.ringGroup,
            businessHoursJson: d.businessHours ?? {
              enabled: false,
              timezone: 'America/New_York',
              openTime: '09:00',
              closeTime: '17:00',
              days: [1, 2, 3, 4, 5],
              afterHoursAction: 'voicemail',
              afterHoursForward: '',
            },
            ivrFlowId: d.ivrFlowId ?? null,
            voicemailGreeting: d.voicemailGreeting,
            recordingEnabled: d.recordingEnabled,
            recordingDisclosureEnabled: d.recordingDisclosureEnabled,
            recordingDisclosureText: d.recordingDisclosureText,
            disclosureJurisdiction: d.disclosureJurisdiction,
            missedCallSmsEnabled: d.missedCallSmsEnabled,
            missedCallSmsTemplate: d.missedCallSmsTemplate,
            leaseTtlSeconds: d.leaseTtlSeconds,
          })
          .returning()
      );
      res.status(201).json({ pool: created });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/calls/pools/:id', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const id = parseUuid(req.params.id);
      if (!id) { res.status(400).json({ error: 'Invalid pool id.' }); return; }
      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.update(numberPools).set({ deletedAt: new Date() }).where(and(eq(numberPools.id, id), eq(numberPools.workspaceId, auth.workspaceId)))
      );
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // Provision / Buy tracking number into pool (reuses Twilio/DevSink adapter)
  router.post('/calls/numbers/search', async (req: Request, res: Response, next) => {
    try {
      const numberType = req.body?.numberType === 'toll_free' ? 'toll_free' : 'local';
      const areaCode = typeof req.body?.areaCode === 'string' ? req.body.areaCode.trim() : '';
      const numbers = await getSmsProviderAdapter().searchNumbers({ numberType, areaCode });
      res.json({ numbers });
    } catch (err) {
      next(err);
    }
  });

  router.post('/calls/numbers/buy', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const parsed = buyCallNumSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid number payload.' });
        return;
      }
      const e164 = normalizePhoneE164(parsed.data.phoneE164);
      if (!e164) {
        res.status(400).json({ error: 'Invalid E.164 phone number.' });
        return;
      }
      const adapter = getSmsProviderAdapter();
      const bought = await adapter.buyNumber(e164);
      const [created] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .insert(phoneNumbers)
          .values({
            workspaceId: auth.workspaceId,
            poolId: parsed.data.poolId ?? null,
            phoneE164: bought.phoneE164,
            friendlyName: bought.phoneE164,
            numberType: parsed.data.numberType,
            provider: adapter.name,
            providerSid: bought.providerSid,
            staticSourceLabel: parsed.data.staticSourceLabel,
          })
          .returning()
      );
      res.status(201).json({ number: created });
    } catch (err) {
      next(err);
    }
  });

  // Visual IVR flows CRUD
  router.post('/calls/ivr', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const parsed = ivrSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid IVR flow.' });
        return;
      }
      const [created] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .insert(ivrFlows)
          .values({
            workspaceId: auth.workspaceId,
            name: parsed.data.name,
            greetingText: parsed.data.greetingText,
            menuOptionsJson: parsed.data.menuOptions,
            timeoutSeconds: parsed.data.timeoutSeconds,
          })
          .returning()
      );
      res.status(201).json({ ivr: created });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/calls/ivr/:id', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const id = parseUuid(req.params.id);
      if (!id) { res.status(400).json({ error: 'Invalid IVR id.' }); return; }
      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.update(ivrFlows).set({ deletedAt: new Date() }).where(and(eq(ivrFlows.id, id), eq(ivrFlows.workspaceId, auth.workspaceId)))
      );
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // Signed private recording playback URL
  router.get('/calls/recordings/:id/playback-url', async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const recId = parseUuid(req.params.id);
      if (!recId) { res.status(400).json({ error: 'Invalid recording id.' }); return; }
      const [rec] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(callRecordings).where(and(eq(callRecordings.id, recId), eq(callRecordings.workspaceId, auth.workspaceId))).limit(1)
      );
      if (!rec) { res.status(404).json({ error: 'Recording not found.' }); return; }
      const signed = await createPresignedDownloadUrl({
        objectKey: rec.objectKey,
        downloadFilename: `recording-${rec.callId}.mp3`,
        expiresInSeconds: 300,
      });
      res.json(signed);
    } catch (err) {
      next(err);
    }
  });

  // Run transcription / AI summary / sentiment on a call
  router.post('/calls/:id/transcribe', requireRole('owner', 'admin', 'manager', 'agent'), async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const callId = parseUuid(req.params.id);
      if (!callId) { res.status(400).json({ error: 'Invalid call id.' }); return; }
      const transcriptText = typeof req.body?.transcriptText === 'string' ? req.body.transcriptText : undefined;
      const result = await executeCallTranscriptionJob({
        callId,
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        transcriptTextOverride: transcriptText,
      });
      if (!result) { res.status(404).json({ error: 'Call not found.' }); return; }
      res.json({ transcript: result });
    } catch (err) {
      next(err);
    }
  });

  // Google Ads offline conversion upload hook
  router.post('/calls/:id/upload-google-ads', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const callId = parseUuid(req.params.id);
      if (!callId) { res.status(400).json({ error: 'Invalid call id.' }); return; }
      const [callRow] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(calls).where(and(eq(calls.id, callId), eq(calls.workspaceId, auth.workspaceId))).limit(1)
      );
      if (!callRow) { res.status(404).json({ error: 'Call not found.' }); return; }
      const gclid = typeof callRow.attributionJson?.gclid === 'string' ? callRow.attributionJson.gclid : '';
      const result = await uploadGoogleAdsOfflineConversion({
        gclid,
        conversionDateTime: callRow.startedAt.toISOString(),
        conversionValue: Number(req.body?.value || 100),
      });
      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .update(calls)
          .set({
            googleAdsConversionStatus: result.status,
            ...(result.uploaded ? { googleAdsUploadedAt: new Date() } : {}),
            updatedAt: new Date(),
          })
          .where(eq(calls.id, callRow.id))
      );
      res.json({ result });
    } catch (err) {
      next(err);
    }
  });

  // WebRTC Softphone Token (official Twilio Voice AccessToken)
  router.get('/calls/softphone/token', async (req: Request, res: Response) => {
    try {
      const auth = req.auth!;
      const tokenObj = createTwilioVoiceAccessToken(`lp-user-${auth.userId.slice(0, 8)}`);
      res.json(tokenObj);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  // Log outbound browser softphone call into CRM + Call Log
  router.post('/calls/softphone/log', requireRole('owner', 'admin', 'manager', 'agent'), async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const parsed = softphoneLogSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid call log payload.' });
        return;
      }
      const d = parsed.data;
      const toE164 = normalizePhoneE164(d.toPhone) || d.toPhone;
      const created = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [callRow] = await tx
          .insert(calls)
          .values({
            workspaceId: auth.workspaceId,
            contactId: d.contactId ?? null,
            provider: 'twilio_webrtc',
            providerCallSid: `CA_web_${generateOpaqueToken(8)}`,
            direction: 'outbound',
            fromE164: 'browser:softphone',
            toE164,
            status: d.status,
            durationSeconds: d.durationSeconds,
            notes: d.notes,
            endedAt: new Date(),
          })
          .returning();
        if (d.contactId) {
          await tx.insert(activities).values({
            workspaceId: auth.workspaceId,
            contactId: d.contactId,
            actorUserId: auth.userId,
            activityType: 'note',
            summary: `Outbound WebRTC call to ${toE164} (${d.status}, ${d.durationSeconds}s)${d.notes ? `: ${d.notes}` : ''}`,
            payloadJson: { callId: callRow.id },
          });
        }
        return callRow;
      });
      res.status(201).json({ call: created });
    } catch (err) {
      next(err);
    }
  });

  // 1-Click Install Step 10 Missed-Call Text-Back Workflow Template!
  router.post('/calls/install-missed-call-workflow', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const graph = getStarterWorkflowGraph('missed_call_textback');
      const validation = validateWorkflowGraph(graph);

      const installed = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [wf] = await tx
          .insert(workflows)
          .values({
            workspaceId: auth.workspaceId,
            name: 'Missed-Call Text-Back (Auto)',
            description: 'Automatically sends an SMS reply and notifies the team whenever a tracked call is missed.',
            status: 'draft',
            draftGraphJson: graph as unknown as { nodes: Array<Record<string, unknown>>; edges: Array<Record<string, unknown>> },
            triggerTypesJson: validation.triggerTypes,
            createdByUserId: auth.userId,
          })
          .returning();
        const [ver] = await tx
          .insert(workflowVersions)
          .values({
            workspaceId: auth.workspaceId,
            workflowId: wf.id,
            versionNumber: 1,
            graphJson: graph as unknown as { nodes: Array<Record<string, unknown>>; edges: Array<Record<string, unknown>> },
            triggerTypesJson: validation.triggerTypes,
            changeNote: '1-click Missed-Call Text-Back template',
            publishedByUserId: auth.userId,
          })
          .returning();
        const [published] = await tx
          .update(workflows)
          .set({ status: 'published', activeVersionId: ver.id, updatedAt: new Date() })
          .where(eq(workflows.id, wf.id))
          .returning();
        return { workflow: published, version: ver };
      });
      res.status(201).json(installed);
    } catch (err) {
      next(err);
    }
  });

  // ==========================================
  // STEP 6 OF 14: Optional 24/7 Voice AI Receptionist Admin Endpoints
  // ==========================================
  const voiceAiAgentSchema = z.object({
    aiAgentId: z.string().uuid().nullable().optional(),
    name: z.string().trim().min(1).max(120).default('AI Phone Receptionist'),
    pipelineMode: z.enum(['openai_realtime', 'modular_stt_llm_tts']).default('openai_realtime'),
    voiceId: z.string().trim().min(1).max(60).default('alloy'),
    greeting: z.string().trim().min(1).max(500).default('Hi! Thanks for calling. How can I help you today?'),
    recordingDisclosureText: z
      .string()
      .trim()
      .min(10, 'Recording disclosure must clearly inform the caller.')
      .max(500)
      .default('This call is answered by an AI assistant and may be recorded for quality and training purposes.'),
    fallbackTransferNumber: z.string().trim().max(40).default(''),
    maxCallSeconds: z.coerce.number().int().min(30).max(1800).default(300),
    enabledNumbers: z.array(z.string().trim().min(4).max(40)).max(25).default([]),
    defaultCalendarId: z.string().uuid().nullable().optional(),
    smsFollowupEnabled: z.boolean().default(true),
    isActive: z.boolean().default(true),
  });

  router.get('/calls/voice-ai', async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const data = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [agents, sessions, personaRows, calRows] = await Promise.all([
          tx.select().from(voiceAiAgents).where(eq(voiceAiAgents.workspaceId, auth.workspaceId)).orderBy(desc(voiceAiAgents.updatedAt)),
          tx.select().from(voiceAiSessions).where(eq(voiceAiSessions.workspaceId, auth.workspaceId)).orderBy(desc(voiceAiSessions.createdAt)).limit(40),
          tx.select({ id: aiAgents.id, name: aiAgents.name, provider: aiAgents.provider }).from(aiAgents).where(eq(aiAgents.workspaceId, auth.workspaceId)),
          tx.select({ id: calendars.id, name: calendars.name }).from(calendars).where(and(eq(calendars.workspaceId, auth.workspaceId), isNull(calendars.deletedAt))),
        ]);
        return { agents, sessions, aiPersonas: personaRows, calendars: calRows };
      });
      res.json({ config: getVoiceAiConfigStatus(process.env), ...data });
    } catch (err) {
      next(err);
    }
  });

  router.post('/calls/voice-ai/agents', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next) => {
    try {
      const parsed = voiceAiAgentSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid Voice AI agent config.' });
      const d = parsed.data;
      const auth = req.auth!;
      const normNums = d.enabledNumbers.map((n) => normalizePhoneE164(n) || n.trim()).filter(Boolean);
      const normTransfer = d.fallbackTransferNumber ? normalizePhoneE164(d.fallbackTransferNumber) || d.fallbackTransferNumber : '';
      const [created] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.insert(voiceAiAgents).values({
          workspaceId: auth.workspaceId,
          aiAgentId: d.aiAgentId ?? null,
          name: d.name,
          pipelineMode: d.pipelineMode,
          voiceId: d.voiceId,
          greeting: d.greeting,
          recordingDisclosureText: d.recordingDisclosureText,
          fallbackTransferNumber: normTransfer,
          maxCallSeconds: d.maxCallSeconds,
          enabledNumbersJson: normNums,
          defaultCalendarId: d.defaultCalendarId ?? null,
          smsFollowupEnabled: d.smsFollowupEnabled,
          isActive: d.isActive,
        }).returning()
      );
      res.status(201).json({ agent: created });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/calls/voice-ai/agents/:id', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid Voice AI agent ID.' });
      const parsed = voiceAiAgentSchema.partial().safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid update.' });
      const d = parsed.data;
      const auth = req.auth!;
      const updates: Record<string, unknown> = { updatedAt: new Date() };
      if (d.aiAgentId !== undefined) updates.aiAgentId = d.aiAgentId;
      if (d.name !== undefined) updates.name = d.name;
      if (d.pipelineMode !== undefined) updates.pipelineMode = d.pipelineMode;
      if (d.voiceId !== undefined) updates.voiceId = d.voiceId;
      if (d.greeting !== undefined) updates.greeting = d.greeting;
      if (d.recordingDisclosureText !== undefined) updates.recordingDisclosureText = d.recordingDisclosureText;
      if (d.fallbackTransferNumber !== undefined) updates.fallbackTransferNumber = d.fallbackTransferNumber ? normalizePhoneE164(d.fallbackTransferNumber) || d.fallbackTransferNumber : '';
      if (d.maxCallSeconds !== undefined) updates.maxCallSeconds = d.maxCallSeconds;
      if (d.enabledNumbers !== undefined) updates.enabledNumbersJson = d.enabledNumbers.map((n) => normalizePhoneE164(n) || n.trim()).filter(Boolean);
      if (d.defaultCalendarId !== undefined) updates.defaultCalendarId = d.defaultCalendarId;
      if (d.smsFollowupEnabled !== undefined) updates.smsFollowupEnabled = d.smsFollowupEnabled;
      if (d.isActive !== undefined) updates.isActive = d.isActive;

      const [updated] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.update(voiceAiAgents).set(updates).where(and(eq(voiceAiAgents.id, id), eq(voiceAiAgents.workspaceId, auth.workspaceId))).returning()
      );
      if (!updated) return void res.status(404).json({ error: 'Voice AI agent not found.' });
      res.json({ agent: updated });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/calls/voice-ai/agents/:id', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid Voice AI agent ID.' });
      const auth = req.auth!;
      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.delete(voiceAiAgents).where(and(eq(voiceAiAgents.id, id), eq(voiceAiAgents.workspaceId, auth.workspaceId)))
      );
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  router.post('/calls/voice-ai/preview-twiml', async (req: Request, res: Response) => {
    const cfg = getVoiceAiConfigStatus(process.env);
    const base = getWebhookBase(req);
    const wsBase = base.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
    const out = buildVoiceAiInboundTwiml({
      webhookBaseUrl: base,
      streamUrl: `${wsBase}/ws/voice-stream?session=preview&token=preview`,
      sessionId: 'preview',
      callSid: 'CA_PREVIEW',
      voiceAgentId: 'preview',
      recordingDisclosureText: String(req.body?.recordingDisclosureText || 'This call is answered by an AI assistant and may be recorded for quality and training purposes.'),
      fallbackTransferNumber: String(req.body?.fallbackTransferNumber || ''),
      maxCallSeconds: Number(req.body?.maxCallSeconds || 300),
      recordingEnabled: true,
      configured: cfg.ready,
    });
    res.json({ ...out, config: cfg });
  });

  return router;
}
