import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { and, asc, desc, eq, gt, isNull, lt, sql } from 'drizzle-orm';
import { WebSocket, type WebSocketServer } from 'ws';
import { z } from 'zod';
import {
  addDaysToDateKey,
  computeAvailableSlots,
  type CalendarType,
  type RoundRobinMode,
  type ServiceMenuItem,
} from '../calendars/availability.js';
import { normalizeEmail, normalizePhoneE164, splitFullName } from '../crm/normalize.js';
import { decryptSecret, generateOpaqueToken, sha256Hex } from '../crypto.js';
import { getSystemDb, withTenantDb } from '../db/index.js';
import {
  activities,
  aiAgents,
  availabilityRules,
  bookings,
  calendarHosts,
  calendars,
  callRecordings,
  calls,
  contacts,
  conversations,
  dateOverrides,
  messages,
  voiceAiAgents,
  voiceAiSessions,
  workspaceMemberships,
} from '../db/schema.js';
import { getEnv } from '../env.js';
import { domainEvents } from '../events.js';
import { broadcastToWorkspaceAgents } from '../inbox/ws-hub.js';
import {
  detectEscalationIntent,
  validateBookingToolArgs,
  validateGetSlotsToolArgs,
} from '../ai/rag-and-safety.js';
import { debitWorkspaceWalletAtomic, sendCompliantSms } from '../sms/service.js';
import { summarizeTranscriptText } from './voice-adapter.js';

export type VoicePipelineMode = 'openai_realtime' | 'modular_stt_llm_tts';

function escXml(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export interface VoiceAiConfigStatus {
  twilioVoice: boolean;
  openaiRealtime: boolean;
  deepgramStt: boolean;
  elevenlabsTts: boolean;
  realtimeModel: string;
  ready: boolean;
  modularReady: boolean;
  missing: string[];
  reason: string | null;
}

export function getVoiceAiConfigStatus(env: NodeJS.ProcessEnv = process.env): VoiceAiConfigStatus {
  const twilioVoice = Boolean((env.TWILIO_ACCOUNT_SID || '').trim() && (env.TWILIO_AUTH_TOKEN || '').trim());
  const openaiRealtime = Boolean((env.OPENAI_API_KEY || '').trim());
  const deepgramStt = Boolean((env.DEEPGRAM_API_KEY || '').trim());
  const elevenlabsTts = Boolean((env.ELEVENLABS_API_KEY || '').trim());
  const realtimeModel = (env.OPENAI_REALTIME_MODEL || 'gpt-4o-realtime-preview').trim();
  const missing: string[] = [];
  if (!twilioVoice) missing.push('TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN');
  if (!openaiRealtime) missing.push('OPENAI_API_KEY (Realtime)');
  const ready = twilioVoice && openaiRealtime;
  const modularReady = twilioVoice && deepgramStt && elevenlabsTts && openaiRealtime;
  return {
    twilioVoice,
    openaiRealtime,
    deepgramStt,
    elevenlabsTts,
    realtimeModel,
    ready,
    modularReady,
    missing,
    reason: ready
      ? null
      : `Live Voice AI audio requires ${missing.join(' and ')}. Calls fall back cleanly to human transfer or voicemail until configured.`,
  };
}

export function signVoiceStreamToken(sessionId: string, callSid: string, secret: string): string {
  const exp = Math.floor(Date.now() / 1000) + 1800; // 30m
  const payload = Buffer.from(JSON.stringify({ s: sessionId, c: callSid, exp })).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifyVoiceStreamToken(token: string, expectedSessionId: string, secret: string): { callSid: string } | null {
  if (!token || !secret) return null;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  if (sig.length !== expected.length) return null;
  try {
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { s?: string; c?: string; exp?: number };
    if (data.s !== expectedSessionId || !data.c || !data.exp || data.exp < Math.floor(Date.now() / 1000)) return null;
    return { callSid: data.c };
  } catch {
    return null;
  }
}

export function calculateVoiceAiCostMicros(durationSeconds: number, mode: VoicePipelineMode): number {
  const secs = Math.max(0, Math.round(durationSeconds));
  if (secs === 0) return 0;
  // openai_realtime ~$0.30/min (5,000 micros/sec); modular STT+LLM+TTS ~$0.12/min (2,000 micros/sec)
  const perSec = mode === 'modular_stt_llm_tts' ? 2_000 : 5_000;
  return Math.max(1, secs * perSec);
}

export function shouldTransferVoiceCaller(utterance: string, lowConfidence = false): {
  transfer: boolean;
  reason: string | null;
} {
  if (lowConfidence) {
    return { transfer: true, reason: 'Low AI confidence — transferring caller to a human team member.' };
  }
  const esc = detectEscalationIntent(utterance);
  if (esc.shouldEscalate) {
    return { transfer: true, reason: esc.reason || 'Caller requested escalation.' };
  }
  return { transfer: false, reason: null };
}

const voiceSmsSchema = z
  .object({
    toPhone: z.string().trim().min(7).max(32),
    message: z.string().trim().min(1).max(320),
  })
  .strict();

export function validateVoiceSmsFollowupArgs(rawArgs: unknown): { toPhone: string; message: string } {
  const parsed = voiceSmsSchema.safeParse(rawArgs);
  if (!parsed.success) {
    throw new Error(`Invalid send_followup_sms arguments: ${parsed.error.issues[0]?.message || 'bad schema'}`);
  }
  const e164 = normalizePhoneE164(parsed.data.toPhone);
  if (!e164) throw new Error('Invalid destination phone number.');
  if (/(?:<\s*script|javascript:|DROP\s+TABLE)/i.test(parsed.data.message)) {
    throw new Error('Unsafe content blocked in SMS follow-up message.');
  }
  return { toPhone: e164, message: parsed.data.message };
}

/**
 * Generates TwiML for a Voice AI Receptionist call:
 * 1) ALWAYS emits mandatory recording disclosure FIRST before streaming or transferring!
 * 2) When live Realtime keys are missing, NEVER emits a fake stream — honestly falls back to human transfer or voicemail.
 * 3) When configured, bridges audio via <Connect><Stream> to HMAC-signed /ws/voice-stream + max-duration safety fallback.
 */
export function buildVoiceAiInboundTwiml(params: {
  webhookBaseUrl: string;
  streamUrl: string;
  sessionId: string;
  callSid: string;
  voiceAgentId: string;
  recordingDisclosureText: string;
  fallbackTransferNumber?: string;
  maxCallSeconds: number;
  recordingEnabled?: boolean;
  configured: boolean;
}): { xml: string; disclosurePlayed: boolean; mode: 'stream' | 'fallback_transfer' | 'fallback_voicemail' } {
  const base = params.webhookBaseUrl.replace(/\/$/, '');
  const disclosure =
    params.recordingDisclosureText.trim() ||
    'This call is answered by an AI assistant and may be recorded for quality and training purposes.';
  const maxSecs = Math.max(30, Math.min(1800, Math.round(params.maxCallSeconds || 300)));
  const recordAttr = params.recordingEnabled
    ? ` record="record-from-answer-dual" recordingStatusCallback="${escXml(`${base}/api/webhooks/voice/recording`)}"`
    : '';
  const statusAttr = ` action="${escXml(`${base}/api/webhooks/voice/status`)}"`;

  const lines: string[] = ['<?xml version="1.0" encoding="UTF-8"?>', '<Response>'];
  // Mandatory AI + recording disclosure BEFORE any stream or conversation!
  lines.push(`<Say>${escXml(disclosure)}</Say>`);

  if (!params.configured) {
    if (params.fallbackTransferNumber) {
      lines.push('<Say>Our AI receptionist is currently offline. Connecting you to a team member now.</Say>');
      lines.push(`<Dial timeout="25"${recordAttr}${statusAttr}><Number>${escXml(params.fallbackTransferNumber)}</Number></Dial>`);
      lines.push('</Response>');
      return { xml: lines.join(''), disclosurePlayed: true, mode: 'fallback_transfer' };
    }
    lines.push('<Say>Our AI receptionist is currently offline. Please leave a message after the tone.</Say>');
    lines.push(`<Record maxLength="180" recordingStatusCallback="${escXml(`${base}/api/webhooks/voice/recording`)}" action="${escXml(`${base}/api/webhooks/voice/status?voicemail=1`)}" />`);
    lines.push('</Response>');
    return { xml: lines.join(''), disclosurePlayed: true, mode: 'fallback_voicemail' };
  }

  lines.push(`<Connect>`);
  lines.push(`<Stream url="${escXml(params.streamUrl)}">`);
  lines.push(`<Parameter name="sessionId" value="${escXml(params.sessionId)}" />`);
  lines.push(`<Parameter name="callSid" value="${escXml(params.callSid)}" />`);
  lines.push(`<Parameter name="voiceAgentId" value="${escXml(params.voiceAgentId)}" />`);
  lines.push(`<Parameter name="maxCallSeconds" value="${maxSecs}" />`);
  lines.push(`</Stream>`);
  lines.push(`</Connect>`);
  if (params.fallbackTransferNumber) {
    lines.push(`<Dial timeout="25"${recordAttr}${statusAttr}><Number>${escXml(params.fallbackTransferNumber)}</Number></Dial>`);
  }
  lines.push('</Response>');
  return { xml: lines.join(''), disclosurePlayed: true, mode: 'stream' };
}

export function buildWarmTransferTwiml(params: {
  transferTo: string;
  reason?: string;
  webhookBaseUrl?: string;
  recordingEnabled?: boolean;
}): string {
  const base = (params.webhookBaseUrl || '').replace(/\/$/, '');
  const recordAttr =
    params.recordingEnabled && base
      ? ` record="record-from-answer-dual" recordingStatusCallback="${escXml(`${base}/api/webhooks/voice/recording`)}"`
      : '';
  const statusAttr = base ? ` action="${escXml(`${base}/api/webhooks/voice/status`)}"` : '';
  const msg = params.reason
    ? 'Let me transfer you to a team member right away who can help with that.'
    : 'Connecting you to our team now.';
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Say>${escXml(msg)}</Say><Dial timeout="30"${recordAttr}${statusAttr}><Number>${escXml(params.transferTo)}</Number></Dial></Response>`;
}

export const VOICE_AI_REALTIME_TOOLS = [
  {
    type: 'function',
    name: 'check_calendar_availability',
    description: 'Check real available booking slots for a LeadPulse calendar on a date (YYYY-MM-DD).',
    parameters: {
      type: 'object',
      properties: {
        calendarId: { type: 'string' },
        date: { type: 'string', description: 'YYYY-MM-DD' },
        timezone: { type: 'string', description: 'IANA timezone' },
      },
      required: ['calendarId', 'date'],
      additionalProperties: false,
    },
  },
  {
    type: 'function',
    name: 'book_appointment',
    description: 'Book an appointment on a LeadPulse calendar using an exact ISO startsAt from check_calendar_availability.',
    parameters: {
      type: 'object',
      properties: {
        calendarId: { type: 'string' },
        startsAt: { type: 'string' },
        visitorTimezone: { type: 'string' },
        visitorName: { type: 'string' },
        visitorEmail: { type: 'string' },
        visitorPhone: { type: 'string' },
        notes: { type: 'string' },
      },
      required: ['calendarId', 'startsAt', 'visitorName', 'visitorEmail'],
      additionalProperties: false,
    },
  },
  {
    type: 'function',
    name: 'capture_lead_info',
    description: 'Save caller name and email address to the CRM contact record.',
    parameters: {
      type: 'object',
      properties: {
        fullName: { type: 'string' },
        email: { type: 'string' },
      },
      required: ['fullName'],
      additionalProperties: false,
    },
  },
  {
    type: 'function',
    name: 'send_followup_sms',
    description: 'Send a short follow-up SMS link to the caller phone number.',
    parameters: {
      type: 'object',
      properties: {
        toPhone: { type: 'string' },
        message: { type: 'string' },
      },
      required: ['toPhone', 'message'],
      additionalProperties: false,
    },
  },
  {
    type: 'function',
    name: 'transfer_to_human',
    description: 'Warm-transfer the caller immediately to a human phone number when requested or confidence is low.',
    parameters: {
      type: 'object',
      properties: {
        reason: { type: 'string' },
      },
      required: ['reason'],
      additionalProperties: false,
    },
  },
];

async function triggerTwilioCallRedirect(callSid: string, twiml: string): Promise<boolean> {
  const sid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
  const token = (process.env.TWILIO_AUTH_TOKEN || '').trim();
  if (!sid || !token || !callSid) return false;
  const auth = Buffer.from(`${sid}:${token}`).toString('base64');
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Calls/${encodeURIComponent(callSid)}.json`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ Twiml: twiml }),
  });
  return res.ok;
}

async function finalizeVoiceAiSession(params: {
  sessionId: string;
  workspaceId: string;
  actorUserId: string;
  callId: string | null;
  contactId: string | null;
  fromE164: string;
  toE164: string;
  pipelineMode: VoicePipelineMode;
  transcript: string;
  status: 'completed' | 'transferred' | 'max_duration' | 'failed' | 'unconfigured';
  outcome: string;
  bookedBookingId: string | null;
  transferredTo: string | null;
  toolAudit: Array<Record<string, unknown>>;
  startedAtMs: number;
}) {
  const durationSeconds = Math.max(0, Math.round((Date.now() - params.startedAtMs) / 1000));
  const analysis = summarizeTranscriptText(params.transcript);
  const costMicros = params.status === 'unconfigured' ? 0 : calculateVoiceAiCostMicros(durationSeconds, params.pipelineMode);

  let recordingUrl: string | null = null;
  if (params.callId) {
    const [rec] = await withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, (tx) =>
      tx.select({ objectKey: callRecordings.objectKey }).from(callRecordings).where(eq(callRecordings.callId, params.callId!)).limit(1)
    );
    recordingUrl = rec?.objectKey || null;
  }

  await withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, async (tx) => {
    await tx
      .update(voiceAiSessions)
      .set({
        status: params.status,
        transcript: params.transcript.slice(0, 20_000),
        summary: analysis.summary,
        sentiment: analysis.sentiment,
        outcome: params.outcome,
        bookedBookingId: params.bookedBookingId,
        transferredTo: params.transferredTo,
        durationSeconds,
        costMicros,
        toolCallsJson: params.toolAudit,
        recordingUrl,
        endedAt: new Date(),
      })
      .where(and(eq(voiceAiSessions.id, params.sessionId), eq(voiceAiSessions.workspaceId, params.workspaceId)));

    if (params.contactId) {
      await tx.insert(activities).values({
        workspaceId: params.workspaceId,
        contactId: params.contactId,
        actorUserId: params.actorUserId,
        activityType: 'note',
        summary: `Voice AI Receptionist call (${params.outcome}, ${durationSeconds}s, ${analysis.sentiment}): ${analysis.summary}`,
        payloadJson: {
          voiceSessionId: params.sessionId,
          bookedBookingId: params.bookedBookingId,
          transferredTo: params.transferredTo,
          costMicros,
          recordingUrl,
        },
      });

      const [conv] = await tx
        .select({ id: conversations.id })
        .from(conversations)
        .where(and(eq(conversations.workspaceId, params.workspaceId), eq(conversations.contactId, params.contactId), isNull(conversations.deletedAt)))
        .orderBy(desc(conversations.lastMessageAt))
        .limit(1);
      if (conv) {
        await tx.insert(messages).values({
          workspaceId: params.workspaceId,
          conversationId: conv.id,
          contactId: params.contactId,
          channel: 'call',
          direction: 'inbound',
          status: 'delivered',
          body: `Voice AI Summary (${params.outcome} · ${analysis.sentiment} · ${durationSeconds}s)\n${analysis.summary}${params.bookedBookingId ? `\nBooking ID: ${params.bookedBookingId}` : ''}${params.transferredTo ? `\nTransferred to: ${params.transferredTo}` : ''}${recordingUrl ? `\nRecording: ${recordingUrl}` : ''}`,
          metadataJson: { source: 'voice_ai_receptionist', voiceSessionId: params.sessionId, recordingUrl },
        });
        broadcastToWorkspaceAgents(params.workspaceId, { type: 'conversation.updated', conversationId: conv.id });
      }
    }
  });

  if (costMicros > 0) {
    try {
      await debitWorkspaceWalletAtomic({
        actorUserId: params.actorUserId,
        workspaceId: params.workspaceId,
        amountMicros: costMicros,
        unit: 'voice_ai_minute',
        unitsCount: Math.max(1, Math.ceil(durationSeconds / 60)),
        referenceId: params.sessionId,
        description: `Voice AI Receptionist (${durationSeconds}s, ${params.pipelineMode})`,
      });
    } catch (err) {
      console.error('[voice-ai] usage_ledger debit skipped:', err instanceof Error ? err.message : err);
    }
  }
}

/**
 * Handles Twilio Media Streams WebSocket upgrade at /ws/voice-stream.
 * Strictly authenticates HMAC-signed token; NEVER simulates fake live audio if keys are missing.
 */
export function handleVoiceMediaStreamUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  url: URL,
  wss: WebSocketServer
) {
  const sessionId = url.searchParams.get('session') || '';
  const token = url.searchParams.get('token') || '';
  const env = getEnv();
  const verified = verifyVoiceStreamToken(token, sessionId, env.SESSION_SECRET);
  if (!verified) {
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  wss.handleUpgrade(req, socket, head, async (twilioWs) => {
    const startedAtMs = Date.now();
    const transcriptLines: string[] = [];
    const toolAudit: Array<Record<string, unknown>> = [];
    let streamSid = '';
    let openaiWs: WebSocket | null = null;
    let cutoffTimer: NodeJS.Timeout | null = null;
    let finalized = false;
    let outcome = 'answered';
    let finalStatus: 'completed' | 'transferred' | 'max_duration' | 'failed' | 'unconfigured' = 'completed';
    let bookedBookingId: string | null = null;
    let transferredTo: string | null = null;

    const sysDb = getSystemDb();
    const [sessionRow] = await sysDb.select().from(voiceAiSessions).where(eq(voiceAiSessions.id, sessionId)).limit(1);
    if (!sessionRow) {
      twilioWs.close(1008, 'Voice session not found');
      return;
    }
    const [agentRow] = sessionRow.voiceAgentId
      ? await sysDb.select().from(voiceAiAgents).where(eq(voiceAiAgents.id, sessionRow.voiceAgentId)).limit(1)
      : [null];
    const [ownerMember] = await sysDb
      .select({ userId: workspaceMemberships.userId })
      .from(workspaceMemberships)
      .where(eq(workspaceMemberships.workspaceId, sessionRow.workspaceId))
      .orderBy(asc(workspaceMemberships.createdAt))
      .limit(1);
    if (!agentRow || !ownerMember) {
      twilioWs.close(1011, 'Voice AI agent unavailable');
      return;
    }

    const [linkedAi] = agentRow.aiAgentId
      ? await sysDb.select().from(aiAgents).where(eq(aiAgents.id, agentRow.aiAgentId)).limit(1)
      : [null];
    const openaiKey =
      (linkedAi?.apiKeyEncrypted ? decryptSecret(linkedAi.apiKeyEncrypted, env.ENCRYPTION_MASTER_KEY) : '') ||
      (process.env.OPENAI_API_KEY || '').trim();

    if (!openaiKey) {
      await sysDb
        .update(voiceAiSessions)
        .set({ status: 'unconfigured', outcome: 'unconfigured', endedAt: new Date() })
        .where(eq(voiceAiSessions.id, sessionRow.id));
      twilioWs.close(1011, 'OpenAI Realtime API key not configured');
      return;
    }

    const finalizeOnce = async () => {
      if (finalized) return;
      finalized = true;
      if (cutoffTimer) clearTimeout(cutoffTimer);
      try { openaiWs?.close(); } catch {}
      await finalizeVoiceAiSession({
        sessionId: sessionRow.id,
        workspaceId: sessionRow.workspaceId,
        actorUserId: ownerMember.userId,
        callId: sessionRow.callId,
        contactId: sessionRow.contactId,
        fromE164: sessionRow.fromE164,
        toE164: sessionRow.toE164,
        pipelineMode: agentRow.pipelineMode as VoicePipelineMode,
        transcript: transcriptLines.join('\n'),
        status: finalStatus,
        outcome,
        bookedBookingId,
        transferredTo,
        toolAudit,
        startedAtMs,
      });
    };

    // Enforce hard max_call_seconds cutoff server-side
    const maxMs = Math.max(30, Math.min(1800, agentRow.maxCallSeconds || 300)) * 1000;
    cutoffTimer = setTimeout(async () => {
      finalStatus = 'max_duration';
      outcome = 'max_duration';
      if (agentRow.fallbackTransferNumber) {
        transferredTo = agentRow.fallbackTransferNumber;
        await triggerTwilioCallRedirect(
          sessionRow.callSid,
          buildWarmTransferTwiml({ transferTo: agentRow.fallbackTransferNumber, reason: 'max_duration' })
        ).catch(() => false);
      }
      twilioWs.close(1000, 'Max call duration reached');
      await finalizeOnce();
    }, maxMs);

    const calList = await withTenantDb({ userId: ownerMember.userId, workspaceId: sessionRow.workspaceId }, (tx) =>
      tx
        .select({ id: calendars.id, name: calendars.name, durationMinutes: calendars.durationMinutes, timezone: calendars.timezone })
        .from(calendars)
        .where(and(eq(calendars.workspaceId, sessionRow.workspaceId), eq(calendars.isActive, true), isNull(calendars.deletedAt)))
        .limit(8)
    );
    const allowedCalIds = calList.map((c) => c.id);

    const model = (process.env.OPENAI_REALTIME_MODEL || 'gpt-4o-realtime-preview').trim();
    openaiWs = new WebSocket(`wss://api.openai.com/v1/realtime?model=${encodeURIComponent(model)}`, {
      headers: {
        Authorization: `Bearer ${openaiKey}`,
        'OpenAI-Beta': 'realtime=v1',
      },
    });

    openaiWs.on('open', () => {
      const instructions = [
        linkedAi?.systemInstructions || 'You are a helpful, concise 24/7 AI phone receptionist.',
        `Greeting to start with: "${agentRow.greeting}"`,
        `Available calendars: ${calList.map((c) => `${c.name} (id: ${c.id})`).join(', ') || 'None'}.`,
        'If the caller asks for a human, refund, legal/medical advice, or you are unsure, call transfer_to_human immediately.',
      ].join('\n');
      openaiWs?.send(
        JSON.stringify({
          type: 'session.update',
          session: {
            turn_detection: { type: 'server_vad' },
            input_audio_format: 'g711_ulaw',
            output_audio_format: 'g711_ulaw',
            voice: agentRow.voiceId || 'alloy',
            instructions,
            modalities: ['text', 'audio'],
            input_audio_transcription: { model: 'whisper-1' },
            tools: VOICE_AI_REALTIME_TOOLS,
          },
        })
      );
    });

    openaiWs.on('message', async (raw) => {
      let ev: any;
      try { ev = JSON.parse(String(raw)); } catch { return; }

      // Barge-in / Interruption support: stop Twilio playback immediately when caller speaks!
      if (ev.type === 'input_audio_buffer.speech_started' && streamSid && twilioWs.readyState === WebSocket.OPEN) {
        twilioWs.send(JSON.stringify({ event: 'clear', streamSid }));
      }
      if (ev.type === 'response.audio.delta' && ev.delta && streamSid && twilioWs.readyState === WebSocket.OPEN) {
        twilioWs.send(JSON.stringify({ event: 'media', streamSid, media: { payload: ev.delta } }));
      }
      if (ev.type === 'conversation.item.input_audio_transcription.completed' && ev.transcript) {
        const line = `Caller: ${String(ev.transcript).trim()}`;
        transcriptLines.push(line);
        const check = shouldTransferVoiceCaller(String(ev.transcript));
        if (check.transfer && agentRow.fallbackTransferNumber && !transferredTo) {
          finalStatus = 'transferred';
          outcome = 'transferred';
          transferredTo = agentRow.fallbackTransferNumber;
          await triggerTwilioCallRedirect(
            sessionRow.callSid,
            buildWarmTransferTwiml({ transferTo: agentRow.fallbackTransferNumber, reason: check.reason || undefined })
          ).catch(() => false);
          twilioWs.close(1000, 'Escalated to human');
          await finalizeOnce();
        }
      }
      if (ev.type === 'response.audio_transcript.done' && ev.transcript) {
        transcriptLines.push(`AI: ${String(ev.transcript).trim()}`);
      }
      if (ev.type === 'response.function_call_arguments.done') {
        const toolName = String(ev.name || '');
        let args: Record<string, unknown> = {};
        try { args = JSON.parse(String(ev.arguments || '{}')); } catch {}
        let output: Record<string, unknown> = { ok: false };
        try {
          if (toolName === 'transfer_to_human') {
            if (!agentRow.fallbackTransferNumber) {
              output = { ok: false, error: 'No fallback transfer number configured.' };
            } else {
              finalStatus = 'transferred';
              outcome = 'transferred';
              transferredTo = agentRow.fallbackTransferNumber;
              await triggerTwilioCallRedirect(
                sessionRow.callSid,
                buildWarmTransferTwiml({ transferTo: agentRow.fallbackTransferNumber, reason: String(args.reason || '') })
              );
              output = { ok: true, transferredTo };
            }
          } else if (toolName === 'check_calendar_availability') {
            const v = validateGetSlotsToolArgs(args, allowedCalIds);
            const wsStart = new Date(`${addDaysToDateKey(v.date, -1)}T00:00:00Z`);
            const wsEnd = new Date(`${addDaysToDateKey(v.date, 2)}T00:00:00Z`);
            const slots = await withTenantDb({ userId: ownerMember.userId, workspaceId: sessionRow.workspaceId }, async (tx) => {
              const [cal] = await tx.select().from(calendars).where(eq(calendars.id, v.calendarId)).limit(1);
              if (!cal) return [];
              const hosts = await tx.select().from(calendarHosts).where(eq(calendarHosts.calendarId, cal.id));
              const rules = await tx.select().from(availabilityRules).where(eq(availabilityRules.calendarId, cal.id));
              const overrides = await tx.select().from(dateOverrides).where(eq(dateOverrides.calendarId, cal.id));
              const ex = await tx.select({
                calendarId: bookings.calendarId, hostUserId: bookings.hostUserId, startsAt: bookings.startsAt,
                endsAt: bookings.endsAt, status: bookings.status, enforceExclusive: bookings.enforceExclusive,
              }).from(bookings).where(and(eq(bookings.workspaceId, sessionRow.workspaceId), eq(bookings.status, 'confirmed'), lt(bookings.startsAt, wsEnd), gt(bookings.endsAt, wsStart)));
              return computeAvailableSlots({
                calendar: {
                  id: cal.id, calendarType: cal.calendarType as CalendarType, roundRobinMode: cal.roundRobinMode as RoundRobinMode,
                  timezone: cal.timezone, durationMinutes: cal.durationMinutes, slotIncrementMinutes: cal.slotIncrementMinutes,
                  bufferBeforeMinutes: cal.bufferBeforeMinutes, bufferAfterMinutes: cal.bufferAfterMinutes, minNoticeMinutes: cal.minNoticeMinutes,
                  bookingHorizonDays: cal.bookingHorizonDays, dailyCap: cal.dailyCap, capacity: cal.capacity, serviceMenu: cal.serviceMenuJson as ServiceMenuItem[],
                },
                hosts: hosts.map((h) => ({ userId: h.userId, displayName: h.displayName, weight: h.weight, priority: h.priority, lastAssignedAt: h.lastAssignedAt })),
                rules, overrides: overrides.map((o) => ({ hostUserId: o.hostUserId, overrideDate: String(o.overrideDate), isUnavailable: o.isUnavailable, startTime: o.startTime, endTime: o.endTime, reason: o.reason })),
                existingBookings: ex, externalBusy: [], targetDate: v.date, visitorTimezone: v.timezone, serviceId: null, matchVisitorDate: false,
              });
            });
            output = { ok: true, slots: slots.slice(0, 8).map((s) => ({ startsAt: s.startsAt, label: `${s.visitorDate} ${s.visitorLocalTime}` })) };
          } else if (toolName === 'book_appointment') {
            const v = validateBookingToolArgs(args, allowedCalIds);
            const st = new Date(v.startsAt);
            const booked = await withTenantDb({ userId: ownerMember.userId, workspaceId: sessionRow.workspaceId }, async (tx) => {
              const [cal] = await tx.select().from(calendars).where(eq(calendars.id, v.calendarId)).limit(1);
              if (!cal) throw new Error('Calendar not found.');
              const hosts = await tx.select().from(calendarHosts).where(eq(calendarHosts.calendarId, cal.id));
              const hostId = hosts[0]?.userId ?? ownerMember.userId;
              const en = new Date(st.getTime() + (cal.durationMinutes || 30) * 60_000);
              await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`calhost:${hostId}`}))`);
              const dup = await tx.select({ id: bookings.id }).from(bookings).where(and(eq(bookings.workspaceId, sessionRow.workspaceId), eq(bookings.hostUserId, hostId), eq(bookings.status, 'confirmed'), lt(bookings.startsAt, en), gt(bookings.endsAt, st))).limit(1);
              if (dup.length) throw new Error('Slot already booked.');
              const [b] = await tx.insert(bookings).values({
                workspaceId: sessionRow.workspaceId, calendarId: cal.id, hostUserId: hostId, contactId: sessionRow.contactId,
                startsAt: st, endsAt: en, visitorTimezone: v.visitorTimezone, visitorName: v.visitorName, visitorEmail: v.visitorEmail,
                visitorPhone: normalizePhoneE164(v.visitorPhone) || sessionRow.fromE164, status: 'confirmed',
                enforceExclusive: cal.calendarType !== 'class_group', manageTokenHash: sha256Hex(generateOpaqueToken(24)),
                notes: v.notes || 'Booked via Voice AI Receptionist',
              }).returning();
              return b;
            });
            bookedBookingId = booked.id;
            outcome = 'booked';
            await domainEvents.emit({ type: 'booking.created', workspaceId: sessionRow.workspaceId, actorUserId: ownerMember.userId, entityType: 'booking', entityId: booked.id, payload: { source: 'voice_ai_receptionist' } });
            output = { ok: true, bookingId: booked.id, startsAt: booked.startsAt };
          } else if (toolName === 'capture_lead_info' && sessionRow.contactId) {
            const fullName = String(args.fullName || '').trim().slice(0, 120);
            const email = typeof args.email === 'string' ? normalizeEmail(args.email) : '';
            const sp = splitFullName(fullName);
            await withTenantDb({ userId: ownerMember.userId, workspaceId: sessionRow.workspaceId }, (tx) =>
              tx.update(contacts).set({
                fullName: sp.fullName, firstName: sp.firstName, lastName: sp.lastName,
                ...(email ? { email } : {}), updatedAt: new Date(),
              }).where(eq(contacts.id, sessionRow.contactId!))
            );
            if (outcome === 'answered') outcome = 'lead_captured';
            output = { ok: true, saved: true };
          } else if (toolName === 'send_followup_sms' && agentRow.smsFollowupEnabled) {
            const v = validateVoiceSmsFollowupArgs(args);
            const sms = await sendCompliantSms({
              actorUserId: ownerMember.userId, workspaceId: sessionRow.workspaceId,
              toPhone: v.toPhone, contactId: sessionRow.contactId, body: v.message,
            });
            output = { ok: true, providerMsgId: sms.providerMsgId };
          }
        } catch (err) {
          output = { ok: false, error: err instanceof Error ? err.message : 'Tool execution failed' };
        }
        toolAudit.push({ name: toolName, args, output });
        openaiWs?.send(JSON.stringify({
          type: 'conversation.item.create',
          item: { type: 'function_call_output', call_id: ev.call_id, output: JSON.stringify(output) },
        }));
        if (toolName === 'transfer_to_human' && transferredTo) {
          twilioWs.close(1000, 'Transferred');
          await finalizeOnce();
          return;
        }
        openaiWs?.send(JSON.stringify({ type: 'response.create' }));
      }
    });

    twilioWs.on('message', (raw) => {
      let msg: any;
      try { msg = JSON.parse(String(raw)); } catch { return; }
      if (msg.event === 'start') {
        streamSid = String(msg.start?.streamSid || '');
      } else if (msg.event === 'media' && msg.media?.payload && openaiWs?.readyState === WebSocket.OPEN) {
        openaiWs.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: msg.media.payload }));
      } else if (msg.event === 'stop') {
        void finalizeOnce();
      }
    });

    twilioWs.on('close', () => { void finalizeOnce(); });
    openaiWs.on('error', () => {
      finalStatus = 'failed';
      outcome = 'failed';
      void finalizeOnce();
    });
  });
}
