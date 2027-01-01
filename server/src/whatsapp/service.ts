import crypto from 'node:crypto';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { decryptSecret } from '../crypto.js';
import { withTenantDb } from '../db/index.js';
import {
  contacts,
  conversations,
  messages,
  whatsappAccounts,
  whatsappTemplates,
} from '../db/schema.js';
import { getEnv } from '../env.js';
import { domainEvents } from '../events.js';
import { broadcastInboxMessage, broadcastToWorkspaceAgents } from '../inbox/ws-hub.js';

export const WHATSAPP_WINDOW_MS = 24 * 60 * 60 * 1000;

export class WhatsAppWindowClosedError extends Error {
  readonly code = 'WINDOW_CLOSED';
  constructor(message = 'Outside the 24-hour WhatsApp customer service window. Select an approved Meta template to message this contact.') {
    super(message);
    this.name = 'WhatsAppWindowClosedError';
  }
}

export class WhatsAppOptOutError extends Error {
  readonly code = 'OPTED_OUT';
  constructor(message = 'This contact has opted out of WhatsApp messages (STOP/UNSUBSCRIBE).') {
    super(message);
    this.name = 'WhatsAppOptOutError';
  }
}

export class WhatsAppNotConfiguredError extends Error {
  readonly code = 'NOT_CONFIGURED';
  constructor(message = 'WhatsApp Business Cloud API is not configured for this workspace. Add your Phone Number ID and encrypted Meta access token in Inbox > WhatsApp.') {
    super(message);
    this.name = 'WhatsAppNotConfiguredError';
  }
}

export function verifyMetaWebhookSignature(
  rawBody: Buffer | string,
  signatureHeader: string | undefined,
  appSecret: string
): boolean {
  if (!signatureHeader || !appSecret) return false;
  if (!signatureHeader.startsWith('sha256=')) return false;
  const suppliedHex = signatureHeader.slice('sha256='.length).trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(suppliedHex)) return false;
  const expectedHex = crypto
    .createHmac('sha256', appSecret)
    .update(rawBody)
    .digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(suppliedHex, 'hex'), Buffer.from(expectedHex, 'hex'));
  } catch {
    return false;
  }
}

export function isWhatsApp24hWindowOpen(
  lastInboundAt: Date | string | null | undefined,
  nowMs = Date.now()
): { open: boolean; remainingMs: number; expiresAt: string | null } {
  if (!lastInboundAt) return { open: false, remainingMs: 0, expiresAt: null };
  const inboundMs = lastInboundAt instanceof Date ? lastInboundAt.getTime() : Date.parse(lastInboundAt);
  if (Number.isNaN(inboundMs)) return { open: false, remainingMs: 0, expiresAt: null };
  const expiresMs = inboundMs + WHATSAPP_WINDOW_MS;
  const remainingMs = Math.max(0, expiresMs - nowMs);
  return {
    open: nowMs - inboundMs < WHATSAPP_WINDOW_MS && nowMs >= inboundMs - 60_000,
    remainingMs,
    expiresAt: new Date(expiresMs).toISOString(),
  };
}

const OPT_OUT_WORDS = new Set(['STOP', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT', 'OPT OUT', 'OPTOUT']);
const OPT_IN_WORDS = new Set(['START', 'UNSTOP', 'SUBSCRIBE', 'OPT IN', 'OPTIN']);

export function classifyWhatsAppKeyword(text: string): 'opt_out' | 'opt_in' | null {
  const cleaned = String(text || '')
    .trim()
    .toUpperCase()
    .replace(/[.!?,]+$/g, '')
    .replace(/\s+/g, ' ');
  if (!cleaned) return null;
  if (OPT_OUT_WORDS.has(cleaned)) return 'opt_out';
  if (OPT_IN_WORDS.has(cleaned)) return 'opt_in';
  return null;
}

export function extractTemplateBodyText(components: Array<Record<string, unknown>> | undefined): string {
  if (!Array.isArray(components)) return '';
  const body = components.find((c) => String(c.type || '').toUpperCase() === 'BODY');
  return typeof body?.text === 'string' ? body.text : '';
}

export function renderWhatsAppTemplate(
  bodyText: string,
  variables: string[] | Record<string, unknown> = []
): { renderedText: string; bodyParams: string[] } {
  const raw = String(bodyText || '');
  if (Array.isArray(variables)) {
    const bodyParams = variables.map((v) => String(v ?? ''));
    const renderedText = raw.replace(/\{\{\s*(\d+)\s*\}\}/g, (_m, idx) => {
      const i = Number(idx) - 1;
      return i >= 0 && i < bodyParams.length ? bodyParams[i] : '';
    });
    return { renderedText, bodyParams };
  }
  const indices: number[] = [];
  for (const m of raw.matchAll(/\{\{\s*(\d+)\s*\}\}/g)) {
    const n = Number(m[1]);
    if (!indices.includes(n)) indices.push(n);
  }
  indices.sort((a, b) => a - b);
  const bodyParams = indices.map((n) => String(variables[String(n)] ?? variables[`var${n}`] ?? ''));
  const renderedText = raw
    .replace(/\{\{\s*(\d+)\s*\}\}/g, (_m, idx) => {
      const n = Number(idx);
      const pos = indices.indexOf(n);
      return pos >= 0 ? bodyParams[pos] : '';
    })
    .replace(/\{\{\s*([a-zA-Z_][a-zA-Z0-9_.]*)\s*\}\}/g, (_m, k) => String(variables[k] ?? ''));
  return { renderedText, bodyParams };
}

export interface ParsedWhatsAppInboundMessage {
  phoneNumberId: string;
  wabaId: string;
  waId: string;
  fromPhoneE164: string;
  profileName: string;
  providerMsgId: string;
  timestamp: Date;
  waType: string;
  body: string;
  metadata: Record<string, unknown>;
}

export interface ParsedWhatsAppStatusReceipt {
  phoneNumberId: string;
  providerMsgId: string;
  status: 'sent' | 'delivered' | 'read' | 'failed';
  recipientId: string;
  timestamp: Date;
  errorText?: string;
}

export function extractInboundWhatsAppEvents(payload: Record<string, any>): {
  messages: ParsedWhatsAppInboundMessage[];
  statuses: ParsedWhatsAppStatusReceipt[];
} {
  const outMessages: ParsedWhatsAppInboundMessage[] = [];
  const outStatuses: ParsedWhatsAppStatusReceipt[] = [];

  for (const entry of Array.isArray(payload?.entry) ? payload.entry : []) {
    const wabaId = String(entry?.id || '');
    for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
      const val = change?.value || {};
      const phoneNumberId = String(val?.metadata?.phone_number_id || '');
      if (!phoneNumberId) continue;

      const profileMap = new Map<string, string>();
      for (const c of Array.isArray(val?.contacts) ? val.contacts : []) {
        if (c?.wa_id) profileMap.set(String(c.wa_id), String(c?.profile?.name || ''));
      }

      for (const m of Array.isArray(val?.messages) ? val.messages : []) {
        const waId = String(m?.from || '').replace(/[^0-9]/g, '');
        const fromPhoneE164 = waId ? `+${waId}` : '';
        const providerMsgId = String(m?.id || '');
        const tsSec = Number(m?.timestamp || 0);
        const timestamp = tsSec > 0 ? new Date(tsSec * 1000) : new Date();
        const waType = String(m?.type || 'text');

        let body = '';
        const metadata: Record<string, unknown> = { waType, waId };
        if (waType === 'text') {
          body = String(m?.text?.body || '');
        } else if (waType === 'image') {
          body = String(m?.image?.caption || '[Image]');
          metadata.mediaId = m?.image?.id;
          metadata.mimeType = m?.image?.mime_type;
          if (m?.image?.caption) metadata.caption = m.image.caption;
        } else if (waType === 'audio') {
          body = '[Audio message]';
          metadata.mediaId = m?.audio?.id;
          metadata.mimeType = m?.audio?.mime_type;
          metadata.voice = Boolean(m?.audio?.voice);
        } else if (waType === 'document') {
          const fname = String(m?.document?.filename || 'Document');
          body = m?.document?.caption ? `[Document: ${fname}] ${m.document.caption}` : `[Document: ${fname}]`;
          metadata.mediaId = m?.document?.id;
          metadata.mimeType = m?.document?.mime_type;
          metadata.filename = fname;
        } else if (waType === 'video') {
          body = String(m?.video?.caption || '[Video]');
          metadata.mediaId = m?.video?.id;
          metadata.mimeType = m?.video?.mime_type;
        } else if (waType === 'location') {
          const lat = m?.location?.latitude;
          const lng = m?.location?.longitude;
          const locName = String(m?.location?.name || '');
          const addr = String(m?.location?.address || '');
          body = `[Location${locName ? `: ${locName}` : ''}] ${lat}, ${lng}${addr ? ` — ${addr}` : ''}`;
          metadata.latitude = lat;
          metadata.longitude = lng;
          if (locName) metadata.locationName = locName;
          if (addr) metadata.locationAddress = addr;
        } else if (waType === 'reaction') {
          const emoji = String(m?.reaction?.emoji || '');
          body = emoji ? `Reacted ${emoji}` : 'Removed reaction';
          metadata.reactionEmoji = emoji;
          metadata.reactedToProviderMsgId = m?.reaction?.message_id || '';
        } else {
          body = `[${waType}]`;
        }

        outMessages.push({
          phoneNumberId,
          wabaId,
          waId,
          fromPhoneE164,
          profileName: profileMap.get(waId) || '',
          providerMsgId,
          timestamp,
          waType,
          body,
          metadata,
        });
      }

      for (const st of Array.isArray(val?.statuses) ? val.statuses : []) {
        const rawStatus = String(st?.status || '').toLowerCase();
        if (!['sent', 'delivered', 'read', 'failed'].includes(rawStatus)) continue;
        const tsSec = Number(st?.timestamp || 0);
        const errFirst = Array.isArray(st?.errors) && st.errors[0] ? `${st.errors[0].title || st.errors[0].message || st.errors[0].code}` : undefined;
        outStatuses.push({
          phoneNumberId,
          providerMsgId: String(st?.id || ''),
          status: rawStatus as ParsedWhatsAppStatusReceipt['status'],
          recipientId: String(st?.recipient_id || ''),
          timestamp: tsSec > 0 ? new Date(tsSec * 1000) : new Date(),
          ...(errFirst ? { errorText: errFirst } : {}),
        });
      }
    }
  }
  return { messages: outMessages, statuses: outStatuses };
}

export interface WhatsAppTransport {
  sendText(params: {
    phoneNumberId: string;
    accessToken: string;
    toPhoneE164: string;
    body: string;
    apiVersion?: string;
    fetchFn?: typeof fetch;
  }): Promise<{ providerMsgId: string }>;
  sendTemplate(params: {
    phoneNumberId: string;
    accessToken: string;
    toPhoneE164: string;
    templateName: string;
    language: string;
    bodyParams: string[];
    apiVersion?: string;
    fetchFn?: typeof fetch;
  }): Promise<{ providerMsgId: string }>;
  syncTemplates(params: {
    wabaId: string;
    accessToken: string;
    apiVersion?: string;
    fetchFn?: typeof fetch;
  }): Promise<Array<{ metaTemplateId: string; name: string; language: string; category: string; status: string; bodyText: string; componentsJson: Array<Record<string, unknown>> }>>;
}

function normalizeRecipientWaId(phone: string): string {
  return String(phone || '').replace(/[^0-9]/g, '');
}

const realWhatsAppTransport: WhatsAppTransport = {
  async sendText({ phoneNumberId, accessToken, toPhoneE164, body, apiVersion, fetchFn }) {
    if (!phoneNumberId || !accessToken) throw new WhatsAppNotConfiguredError();
    const ver = apiVersion || process.env.META_GRAPH_API_VERSION || 'v21.0';
    const fn = fetchFn ?? globalThis.fetch;
    const res = await fn(`https://graph.facebook.com/${encodeURIComponent(ver)}/${encodeURIComponent(phoneNumberId)}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: normalizeRecipientWaId(toPhoneE164),
        type: 'text',
        text: { preview_url: false, body },
      }),
    });
    const data = (await res.json().catch(() => ({}))) as { messages?: Array<{ id?: string }>; error?: { message?: string } };
    if (!res.ok) throw new Error(data?.error?.message || `Meta WhatsApp text send failed (HTTP ${res.status})`);
    return { providerMsgId: String(data?.messages?.[0]?.id || '') };
  },

  async sendTemplate({ phoneNumberId, accessToken, toPhoneE164, templateName, language, bodyParams, apiVersion, fetchFn }) {
    if (!phoneNumberId || !accessToken) throw new WhatsAppNotConfiguredError();
    const ver = apiVersion || process.env.META_GRAPH_API_VERSION || 'v21.0';
    const fn = fetchFn ?? globalThis.fetch;
    const components =
      bodyParams.length > 0
        ? [{ type: 'body', parameters: bodyParams.map((text) => ({ type: 'text', text })) }]
        : [];
    const res = await fn(`https://graph.facebook.com/${encodeURIComponent(ver)}/${encodeURIComponent(phoneNumberId)}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: normalizeRecipientWaId(toPhoneE164),
        type: 'template',
        template: {
          name: templateName,
          language: { code: language || 'en_US' },
          ...(components.length ? { components } : {}),
        },
      }),
    });
    const data = (await res.json().catch(() => ({}))) as { messages?: Array<{ id?: string }>; error?: { message?: string } };
    if (!res.ok) throw new Error(data?.error?.message || `Meta WhatsApp template send failed (HTTP ${res.status})`);
    return { providerMsgId: String(data?.messages?.[0]?.id || '') };
  },

  async syncTemplates({ wabaId, accessToken, apiVersion, fetchFn }) {
    if (!wabaId || !accessToken) {
      throw new WhatsAppNotConfiguredError('Both waba_id and Meta access token are required to sync WhatsApp templates.');
    }
    const ver = apiVersion || process.env.META_GRAPH_API_VERSION || 'v21.0';
    const fn = fetchFn ?? globalThis.fetch;
    const res = await fn(
      `https://graph.facebook.com/${encodeURIComponent(ver)}/${encodeURIComponent(wabaId)}/message_templates?limit=200`,
      { method: 'GET', headers: { Authorization: `Bearer ${accessToken}` } }
    );
    const data = (await res.json().catch(() => ({}))) as { data?: Array<Record<string, any>>; error?: { message?: string } };
    if (!res.ok) throw new Error(data?.error?.message || `Meta template sync failed (HTTP ${res.status})`);
    return (data.data || []).map((t) => {
      const comps = Array.isArray(t.components) ? (t.components as Array<Record<string, unknown>>) : [];
      return {
        metaTemplateId: String(t.id || ''),
        name: String(t.name || ''),
        language: String(t.language || 'en_US'),
        category: String(t.category || 'UTILITY'),
        status: String(t.status || 'PENDING').toUpperCase(),
        bodyText: extractTemplateBodyText(comps),
        componentsJson: comps,
      };
    });
  },
};

let activeTransport: WhatsAppTransport = realWhatsAppTransport;
export function getWhatsAppTransport(): WhatsAppTransport {
  return activeTransport;
}
export function setWhatsAppTransportForTests(transport: WhatsAppTransport | null) {
  activeTransport = transport ?? realWhatsAppTransport;
}

export async function sendCompliantWhatsAppMessage(params: {
  actorUserId: string;
  workspaceId: string;
  conversationId?: string | null;
  contactId?: string | null;
  toPhone?: string;
  body?: string;
  templateName?: string;
  templateLanguage?: string;
  templateVariables?: string[] | Record<string, unknown>;
  bypassPersist?: boolean;
}): Promise<{
  providerMsgId: string;
  renderedBody: string;
  messageRow: typeof messages.$inferSelect | null;
  conversationId: string | null;
}> {
  const encKey = getEnv().ENCRYPTION_MASTER_KEY;
  const ctx = await withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, async (tx) => {
    const [acct] = await tx
      .select()
      .from(whatsappAccounts)
      .where(eq(whatsappAccounts.workspaceId, params.workspaceId))
      .orderBy(desc(whatsappAccounts.updatedAt))
      .limit(1);

    let conv: typeof conversations.$inferSelect | null = null;
    if (params.conversationId) {
      [conv] = await tx
        .select()
        .from(conversations)
        .where(and(eq(conversations.id, params.conversationId), eq(conversations.workspaceId, params.workspaceId), isNull(conversations.deletedAt)))
        .limit(1);
    }

    const cId = params.contactId || conv?.contactId || null;
    let contact: typeof contacts.$inferSelect | null = null;
    if (cId) {
      [contact] = await tx.select().from(contacts).where(and(eq(contacts.id, cId), eq(contacts.workspaceId, params.workspaceId))).limit(1);
    }

    let tpl: typeof whatsappTemplates.$inferSelect | null = null;
    if (params.templateName) {
      const conds = [
        eq(whatsappTemplates.workspaceId, params.workspaceId),
        eq(whatsappTemplates.name, params.templateName),
      ];
      if (params.templateLanguage) conds.push(eq(whatsappTemplates.language, params.templateLanguage));
      [tpl] = await tx.select().from(whatsappTemplates).where(and(...conds)).limit(1);
    }

    return { acct: acct || null, conv, contact, tpl };
  });

  if (!ctx.acct || !ctx.acct.phoneNumberId || !ctx.acct.accessTokenEncrypted) {
    throw new WhatsAppNotConfiguredError();
  }
  if (ctx.contact?.dndWhatsapp) {
    throw new WhatsAppOptOutError();
  }
  const toPhone = String(params.toPhone || ctx.contact?.phoneE164 || ctx.contact?.phoneRaw || '').trim();
  if (!toPhone) {
    throw new Error('Linked contact has no WhatsApp phone number (E.164).');
  }

  const accessToken = decryptSecret(ctx.acct.accessTokenEncrypted, encKey);
  const windowState = isWhatsApp24hWindowOpen(ctx.conv?.lastInboundAt ?? null);

  let providerMsgId = '';
  let renderedBody = '';
  let msgMetadata: Record<string, unknown> = { waType: params.templateName ? 'template' : 'text' };

  if (params.templateName) {
    if (!ctx.tpl || ctx.tpl.status.toUpperCase() !== 'APPROVED') {
      throw new Error(`WhatsApp template "${params.templateName}" is not approved or not synced yet.`);
    }
    const rendered = renderWhatsAppTemplate(ctx.tpl.bodyText, params.templateVariables || []);
    const sent = await activeTransport.sendTemplate({
      phoneNumberId: ctx.acct.phoneNumberId,
      accessToken,
      toPhoneE164: toPhone,
      templateName: ctx.tpl.name,
      language: ctx.tpl.language,
      bodyParams: rendered.bodyParams,
    });
    providerMsgId = sent.providerMsgId;
    renderedBody = rendered.renderedText || `[Template: ${ctx.tpl.name}]`;
    msgMetadata = { waType: 'template', templateName: ctx.tpl.name, language: ctx.tpl.language, bodyParams: rendered.bodyParams };
  } else {
    if (!windowState.open) {
      throw new WhatsAppWindowClosedError();
    }
    const body = String(params.body || '').trim();
    if (!body) throw new Error('Message body is required.');
    const sent = await activeTransport.sendText({
      phoneNumberId: ctx.acct.phoneNumberId,
      accessToken,
      toPhoneE164: toPhone,
      body,
    });
    providerMsgId = sent.providerMsgId;
    renderedBody = body;
  }

  if (params.bypassPersist) {
    return { providerMsgId, renderedBody, messageRow: null, conversationId: ctx.conv?.id || null };
  }

  const now = new Date();
  const persisted = await withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, async (tx) => {
    let convId = ctx.conv?.id || null;
    if (!convId && ctx.contact) {
      const [existing] = await tx
        .select({ id: conversations.id })
        .from(conversations)
        .where(and(eq(conversations.workspaceId, params.workspaceId), eq(conversations.contactId, ctx.contact.id), eq(conversations.channel, 'whatsapp'), isNull(conversations.deletedAt)))
        .orderBy(desc(conversations.lastMessageAt))
        .limit(1);
      if (existing) {
        convId = existing.id;
      } else {
        const [newConv] = await tx
          .insert(conversations)
          .values({
            workspaceId: params.workspaceId,
            contactId: ctx.contact.id,
            channel: 'whatsapp',
            status: 'open',
            subject: `WhatsApp: ${ctx.contact.fullName || toPhone}`,
            lastMessagePreview: renderedBody.slice(0, 140),
            lastMessageAt: now,
          })
          .returning({ id: conversations.id });
        convId = newConv.id;
      }
    }
    if (!convId) return { messageRow: null, conversationId: null };

    const [ins] = await tx
      .insert(messages)
      .values({
        workspaceId: params.workspaceId,
        conversationId: convId,
        contactId: ctx.contact?.id || null,
        senderUserId: params.actorUserId,
        channel: 'whatsapp',
        direction: 'outbound',
        status: 'sent',
        body: renderedBody,
        isInternal: false,
        providerMsgId: providerMsgId || null,
        metadataJson: msgMetadata,
      })
      .returning();

    await tx
      .update(conversations)
      .set({
        unreadCount: 0,
        lastMessagePreview: renderedBody.slice(0, 140),
        lastMessageAt: now,
        firstResponseAt: ctx.conv?.firstResponseAt || now,
        updatedAt: now,
      })
      .where(eq(conversations.id, convId));

    return { messageRow: ins, conversationId: convId };
  });

  if (persisted.messageRow && persisted.conversationId) {
    broadcastInboxMessage(params.workspaceId, persisted.conversationId, persisted.messageRow);
    broadcastToWorkspaceAgents(params.workspaceId, { type: 'conversation.updated', conversationId: persisted.conversationId });
    await domainEvents.emit({
      type: 'message.sent',
      workspaceId: params.workspaceId,
      actorUserId: params.actorUserId,
      entityType: 'conversation',
      entityId: persisted.conversationId,
      payload: { messageId: persisted.messageRow.id, channel: 'whatsapp', templateName: params.templateName || null },
    });
  }

  return { providerMsgId, renderedBody, ...persisted };
}
