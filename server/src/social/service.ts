import { and, desc, eq, isNull } from 'drizzle-orm';
import { decryptSecret } from '../crypto.js';
import { withTenantDb } from '../db/index.js';
import {
  contacts,
  conversations,
  messages,
  socialDmConnections,
} from '../db/schema.js';
import { getEnv } from '../env.js';
import { domainEvents } from '../events.js';
import { broadcastInboxMessage, broadcastToWorkspaceAgents } from '../inbox/ws-hub.js';
import {
  isWhatsApp24hWindowOpen as checkMeta24hWindow,
  verifyMetaWebhookSignature,
} from '../whatsapp/service.js';

export type SocialProvider = 'instagram' | 'facebook' | 'tiktok' | 'linkedin';
export type SocialMsgChannel = 'instagram_dm' | 'facebook_messenger' | 'tiktok_dm' | 'linkedin_dm';

export { verifyMetaWebhookSignature };

export function isMeta24hWindowOpen(lastInboundAt: Date | string | null | undefined, nowMs = Date.now()) {
  return checkMeta24hWindow(lastInboundAt, nowMs);
}

export function providerToMsgChannel(provider: SocialProvider): SocialMsgChannel {
  switch (provider) {
    case 'instagram':
      return 'instagram_dm';
    case 'facebook':
      return 'facebook_messenger';
    case 'tiktok':
      return 'tiktok_dm';
    case 'linkedin':
      return 'linkedin_dm';
  }
}

export function msgChannelToProvider(channel: string): SocialProvider | null {
  switch (channel) {
    case 'instagram_dm':
      return 'instagram';
    case 'facebook_messenger':
      return 'facebook';
    case 'tiktok_dm':
      return 'tiktok';
    case 'linkedin_dm':
      return 'linkedin';
    default:
      return null;
  }
}

export function isSocialMsgChannel(channel: string): channel is SocialMsgChannel {
  return msgChannelToProvider(channel) !== null;
}

export function isMetaSocialChannel(channel: string): boolean {
  return channel === 'instagram_dm' || channel === 'facebook_messenger';
}

export class SocialWindowClosedError extends Error {
  readonly code = 'WINDOW_CLOSED';
  constructor(message = 'Outside Meta\'s 24-hour messaging window for this Instagram/Facebook thread. Wait for a new inbound message or reply privately to a recent comment.') {
    super(message);
    this.name = 'SocialWindowClosedError';
  }
}

export class SocialPendingApprovalError extends Error {
  readonly code = 'PENDING_APPROVAL';
  constructor(message: string) {
    super(message);
    this.name = 'SocialPendingApprovalError';
  }
}

export class SocialNotConfiguredError extends Error {
  readonly code = 'NOT_CONFIGURED';
  constructor(message = 'Social DM connection is not configured for this workspace. Connect it inside Inbox > Social DMs.') {
    super(message);
    this.name = 'SocialNotConfiguredError';
  }
}

export function matchCommentKeyword(
  commentText: string,
  rule: { keyword: string; matchMode: string; postId?: string },
  incomingPostId = ''
): boolean {
  if (rule.postId && rule.postId.trim() && incomingPostId && rule.postId.trim() !== incomingPostId.trim()) {
    return false;
  }
  const kw = String(rule.keyword || '').trim().toLowerCase();
  if (!kw) return false;
  const text = String(commentText || '').trim().toLowerCase();
  if (!text) return false;
  if (rule.matchMode === 'exact') {
    return text.replace(/[.!?,]+$/g, '').trim() === kw;
  }
  if (rule.matchMode === 'starts_with') {
    return text.startsWith(kw);
  }
  // Word-boundary safe contains match when keyword is alphanumeric
  const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|\\W)${escaped}(?:$|\\W)`, 'i').test(text) || text.includes(kw);
}

export interface ParsedSocialDmMessage {
  provider: 'instagram' | 'facebook';
  pageOrIgId: string;
  senderId: string;
  recipientId: string;
  providerMsgId: string;
  timestamp: Date;
  body: string;
  isStoryReply: boolean;
  storyUrl?: string;
  attachments: Array<{ type: string; url?: string }>;
  metadata: Record<string, unknown>;
}

export interface ParsedSocialReceipt {
  provider: 'instagram' | 'facebook';
  pageOrIgId: string;
  senderId: string;
  kind: 'delivery' | 'read';
  providerMsgIds: string[];
  watermarkMs?: number;
}

export interface ParsedSocialComment {
  provider: 'instagram' | 'facebook';
  pageOrIgId: string;
  externalCommentId: string;
  postId: string;
  authorId: string;
  authorName: string;
  commentText: string;
  timestamp: Date;
}

export function extractMetaSocialWebhookEvents(payload: Record<string, any>): {
  messages: ParsedSocialDmMessage[];
  receipts: ParsedSocialReceipt[];
  comments: ParsedSocialComment[];
} {
  const outMsgs: ParsedSocialDmMessage[] = [];
  const outReceipts: ParsedSocialReceipt[] = [];
  const outComments: ParsedSocialComment[] = [];

  const obj = String(payload?.object || '').toLowerCase();
  const provider: 'instagram' | 'facebook' | null =
    obj === 'instagram' ? 'instagram' : obj === 'page' ? 'facebook' : null;
  if (!provider) return { messages: outMsgs, receipts: outReceipts, comments: outComments };

  for (const entry of Array.isArray(payload?.entry) ? payload.entry : []) {
    const pageOrIgId = String(entry?.id || '');
    if (!pageOrIgId) continue;

    // 1. Messaging events (DMs, media, story replies, delivery/read receipts)
    for (const ev of Array.isArray(entry?.messaging) ? entry.messaging : []) {
      const senderId = String(ev?.sender?.id || '');
      const recipientId = String(ev?.recipient?.id || pageOrIgId);
      const tsMs = Number(ev?.timestamp || 0);
      const timestamp = tsMs > 0 ? new Date(tsMs) : new Date();

      if (ev?.delivery) {
        const mids = Array.isArray(ev.delivery.mids) ? ev.delivery.mids.map(String) : [];
        outReceipts.push({
          provider,
          pageOrIgId,
          senderId,
          kind: 'delivery',
          providerMsgIds: mids,
          watermarkMs: Number(ev.delivery.watermark || 0) || undefined,
        });
        continue;
      }

      if (ev?.read) {
        outReceipts.push({
          provider,
          pageOrIgId,
          senderId,
          kind: 'read',
          providerMsgIds: [],
          watermarkMs: Number(ev.read.watermark || 0) || undefined,
        });
        continue;
      }

      if (ev?.reaction) {
        const emoji = String(ev.reaction.emoji || ev.reaction.reaction || '');
        outMsgs.push({
          provider,
          pageOrIgId,
          senderId,
          recipientId,
          providerMsgId: String(ev.reaction.mid || `react_${tsMs}`),
          timestamp,
          body: ev.reaction.action === 'unreact' ? 'Removed reaction' : `Reacted ${emoji || 'like'}`,
          isStoryReply: false,
          attachments: [],
          metadata: { socialType: 'reaction', reactedMid: ev.reaction.mid || '', emoji },
        });
        continue;
      }

      const msg = ev?.message;
      if (!msg || msg.is_echo) continue;

      const atts: Array<{ type: string; url?: string }> = [];
      for (const a of Array.isArray(msg.attachments) ? msg.attachments : []) {
        atts.push({ type: String(a?.type || 'file'), url: typeof a?.payload?.url === 'string' ? a.payload.url : undefined });
      }
      const storyUrl =
        typeof msg?.reply_to?.story?.url === 'string'
          ? msg.reply_to.story.url
          : atts.find((a) => a.type === 'story_mention')?.url;
      const isStoryReply = Boolean(msg?.reply_to?.story || atts.some((a) => a.type === 'story_mention'));

      let body = String(msg.text || '').trim();
      if (!body) {
        if (isStoryReply) body = '[Story reply]';
        else if (atts.length > 0) body = `[${atts[0].type} attachment]`;
        else body = '[Message]';
      } else if (isStoryReply) {
        body = `[Story reply] ${body}`;
      }

      outMsgs.push({
        provider,
        pageOrIgId,
        senderId,
        recipientId,
        providerMsgId: String(msg.mid || ''),
        timestamp,
        body,
        isStoryReply,
        ...(storyUrl ? { storyUrl } : {}),
        attachments: atts,
        metadata: {
          socialType: isStoryReply ? 'story_reply' : atts.length ? 'media' : 'text',
          isStoryReply,
          ...(storyUrl ? { storyUrl } : {}),
          attachments: atts,
        },
      });
    }

    // 2. Post Comments (Instagram `comments` + Facebook Page `feed` item=comment verb=add)
    for (const ch of Array.isArray(entry?.changes) ? entry.changes : []) {
      const field = String(ch?.field || '');
      const val = ch?.value || {};
      if (provider === 'instagram' && field === 'comments') {
        const cid = String(val.id || '');
        const text = String(val.text || '');
        if (!cid || !text) continue;
        outComments.push({
          provider: 'instagram',
          pageOrIgId,
          externalCommentId: cid,
          postId: String(val?.media?.id || ''),
          authorId: String(val?.from?.id || ''),
          authorName: String(val?.from?.username || val?.from?.name || ''),
          commentText: text,
          timestamp: new Date(),
        });
      } else if (provider === 'facebook' && field === 'feed' && val?.item === 'comment' && val?.verb === 'add') {
        const cid = String(val.comment_id || '');
        const text = String(val.message || '');
        if (!cid || !text) continue;
        outComments.push({
          provider: 'facebook',
          pageOrIgId,
          externalCommentId: cid,
          postId: String(val.post_id || ''),
          authorId: String(val?.from?.id || ''),
          authorName: String(val?.from?.name || ''),
          commentText: text,
          timestamp: Number(val.created_time) > 0 ? new Date(Number(val.created_time) * 1000) : new Date(),
        });
      }
    }
  }

  return { messages: outMsgs, receipts: outReceipts, comments: outComments };
}

export interface SocialDmSendParams {
  pageOrIgId: string;
  accessToken: string;
  recipientId: string;
  replyToCommentId?: string;
  text: string;
  mediaUrl?: string;
  mediaType?: 'image' | 'video' | 'audio' | 'file';
  apiVersion?: string;
  fetchFn?: typeof fetch;
}

export interface SocialDmAdapter {
  provider: SocialProvider;
  isAvailable(env?: NodeJS.ProcessEnv): { available: boolean; reason?: string };
  sendDm(params: SocialDmSendParams): Promise<{ providerMsgId: string }>;
}

function makeMetaGraphAdapter(provider: 'instagram' | 'facebook'): SocialDmAdapter {
  return {
    provider,
    isAvailable: () => ({ available: true }),
    async sendDm(params) {
      if (!params.pageOrIgId || !params.accessToken) {
        throw new SocialNotConfiguredError(`Connect a ${provider} Page/IG access token before sending.`);
      }
      const ver = params.apiVersion || process.env.META_GRAPH_API_VERSION || 'v21.0';
      const fn = params.fetchFn ?? globalThis.fetch;
      const recipient = params.replyToCommentId
        ? { comment_id: params.replyToCommentId }
        : { id: params.recipientId };
      const message = params.mediaUrl
        ? { attachment: { type: params.mediaType || 'image', payload: { url: params.mediaUrl, is_reusable: true } } }
        : { text: params.text };

      const payload: Record<string, unknown> = {
        recipient,
        message,
        ...(provider === 'facebook' && !params.replyToCommentId ? { messaging_type: 'RESPONSE' } : {}),
      };
      const url = `https://graph.facebook.com/${encodeURIComponent(ver)}/${encodeURIComponent(params.pageOrIgId)}/messages`;
      const res = await fn(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${params.accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = (await res.json().catch(() => ({}))) as { message_id?: string; error?: { message?: string } };
      if (!res.ok) throw new Error(data?.error?.message || `Meta ${provider} DM send failed (HTTP ${res.status})`);
      return { providerMsgId: String(data.message_id || '') };
    },
  };
}

const tiktokDmAdapter: SocialDmAdapter = {
  provider: 'tiktok',
  isAvailable(env = process.env) {
    const ok = Boolean((env.TIKTOK_CLIENT_KEY || '').trim() && (env.TIKTOK_CLIENT_SECRET || '').trim());
    return ok
      ? { available: true }
      : { available: false, reason: 'Pending Partner API Approval (add TIKTOK_CLIENT_KEY & TIKTOK_CLIENT_SECRET)' };
  },
  async sendDm() {
    const status = this.isAvailable();
    if (!status.available) {
      throw new SocialPendingApprovalError(`TikTok DMs: ${status.reason}.`);
    }
    throw new SocialPendingApprovalError('TikTok DMs: Live partner messaging endpoint activation required.');
  },
};

const linkedinDmAdapter: SocialDmAdapter = {
  provider: 'linkedin',
  isAvailable(env = process.env) {
    const ok = Boolean((env.LINKEDIN_CLIENT_ID || '').trim() && (env.LINKEDIN_CLIENT_SECRET || '').trim());
    return ok
      ? { available: true }
      : { available: false, reason: 'Pending Partner API Approval (add LINKEDIN_CLIENT_ID & LINKEDIN_CLIENT_SECRET)' };
  },
  async sendDm() {
    const status = this.isAvailable();
    if (!status.available) {
      throw new SocialPendingApprovalError(`LinkedIn Messaging: ${status.reason}.`);
    }
    throw new SocialPendingApprovalError('LinkedIn Messaging: Live partner messaging endpoint activation required.');
  },
};

const adapterMap = new Map<SocialProvider, SocialDmAdapter>([
  ['instagram', makeMetaGraphAdapter('instagram')],
  ['facebook', makeMetaGraphAdapter('facebook')],
  ['tiktok', tiktokDmAdapter],
  ['linkedin', linkedinDmAdapter],
]);

export function getSocialDmAdapter(provider: SocialProvider): SocialDmAdapter {
  return adapterMap.get(provider)!;
}

export function setSocialDmAdapterForTests(provider: SocialProvider, adapter: SocialDmAdapter | null) {
  if (adapter) {
    adapterMap.set(provider, adapter);
    return;
  }
  if (provider === 'instagram' || provider === 'facebook') adapterMap.set(provider, makeMetaGraphAdapter(provider));
  else if (provider === 'tiktok') adapterMap.set(provider, tiktokDmAdapter);
  else adapterMap.set(provider, linkedinDmAdapter);
}

export function listSocialProviderStatuses(env = process.env) {
  return (['instagram', 'facebook', 'tiktok', 'linkedin'] as SocialProvider[]).map((p) => {
    const info = getSocialDmAdapter(p).isAvailable(env);
    return {
      provider: p,
      channel: providerToMsgChannel(p),
      available: info.available,
      status: info.available ? 'ready' : 'pending_approval',
      reason: info.reason || null,
    };
  });
}

export async function sendCompliantSocialDm(params: {
  actorUserId: string;
  workspaceId: string;
  provider: SocialProvider;
  conversationId?: string | null;
  connectionId?: string | null;
  contactId?: string | null;
  recipientId?: string;
  replyToCommentId?: string;
  body: string;
  mediaUrl?: string;
  mediaType?: 'image' | 'video' | 'audio' | 'file';
  bypassPersist?: boolean;
}): Promise<{
  providerMsgId: string;
  messageRow: typeof messages.$inferSelect | null;
  conversationId: string | null;
}> {
  const adapter = getSocialDmAdapter(params.provider);
  const avail = adapter.isAvailable(process.env);
  if (!avail.available) {
    throw new SocialPendingApprovalError(`${params.provider}: ${avail.reason}`);
  }

  const encKey = getEnv().ENCRYPTION_MASTER_KEY;
  const ctx = await withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, async (tx) => {
    const [conn] = params.connectionId
      ? await tx.select().from(socialDmConnections).where(and(eq(socialDmConnections.id, params.connectionId), eq(socialDmConnections.workspaceId, params.workspaceId))).limit(1)
      : await tx.select().from(socialDmConnections).where(and(eq(socialDmConnections.workspaceId, params.workspaceId), eq(socialDmConnections.provider, params.provider))).orderBy(desc(socialDmConnections.updatedAt)).limit(1);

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
    return { conn: conn || null, conv, contact };
  });

  if (!ctx.conn || !ctx.conn.accessTokenEncrypted) {
    throw new SocialNotConfiguredError();
  }

  // Enforce Meta's 24-hour messaging window for DMs (private reply to a comment_id is Meta's permitted exception!)
  if ((params.provider === 'instagram' || params.provider === 'facebook') && !params.replyToCommentId) {
    const win = isMeta24hWindowOpen(ctx.conv?.lastInboundAt ?? null);
    if (!win.open) {
      throw new SocialWindowClosedError();
    }
  }

  const cf = (ctx.contact?.customFieldsJson || {}) as Record<string, unknown>;
  const recipientId = String(
    params.recipientId ||
      cf[`${params.provider}_id`] ||
      (ctx.conv?.visitorTokenHash?.startsWith(`${params.provider}:`) ? ctx.conv.visitorTokenHash.slice(params.provider.length + 1) : '') ||
      ''
  ).trim();

  if (!recipientId && !params.replyToCommentId) {
    throw new Error(`Missing recipient ${params.provider} ID for this conversation.`);
  }

  const accessToken = decryptSecret(ctx.conn.accessTokenEncrypted, encKey);
  const pageOrIgId = params.provider === 'instagram' && ctx.conn.igBusinessId ? ctx.conn.igBusinessId : ctx.conn.externalPageId;
  const sent = await adapter.sendDm({
    pageOrIgId,
    accessToken,
    recipientId,
    replyToCommentId: params.replyToCommentId,
    text: params.body,
    mediaUrl: params.mediaUrl,
    mediaType: params.mediaType,
  });

  if (params.bypassPersist || !ctx.conv) {
    return { providerMsgId: sent.providerMsgId, messageRow: null, conversationId: ctx.conv?.id || null };
  }

  const now = new Date();
  const channel = providerToMsgChannel(params.provider);
  const msgRow = await withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, async (tx) => {
    const [ins] = await tx
      .insert(messages)
      .values({
        workspaceId: params.workspaceId,
        conversationId: ctx.conv!.id,
        contactId: ctx.conv!.contactId,
        senderUserId: params.actorUserId,
        channel,
        direction: 'outbound',
        status: 'sent',
        body: params.body || (params.mediaUrl ? `[${params.mediaType || 'media'}]` : ''),
        isInternal: false,
        providerMsgId: sent.providerMsgId || null,
        metadataJson: {
          socialType: params.mediaUrl ? 'media' : params.replyToCommentId ? 'comment_dm' : 'text',
          ...(params.mediaUrl ? { mediaUrl: params.mediaUrl } : {}),
          ...(params.replyToCommentId ? { replyToCommentId: params.replyToCommentId } : {}),
        },
      })
      .returning();

    await tx
      .update(conversations)
      .set({
        unreadCount: 0,
        lastMessagePreview: (params.body || '[media]').slice(0, 140),
        lastMessageAt: now,
        firstResponseAt: ctx.conv!.firstResponseAt || now,
        updatedAt: now,
      })
      .where(eq(conversations.id, ctx.conv!.id));

    return ins;
  });

  broadcastInboxMessage(params.workspaceId, ctx.conv.id, msgRow);
  broadcastToWorkspaceAgents(params.workspaceId, { type: 'conversation.updated', conversationId: ctx.conv.id });
  await domainEvents.emit({
    type: 'message.sent',
    workspaceId: params.workspaceId,
    actorUserId: params.actorUserId,
    entityType: 'conversation',
    entityId: ctx.conv.id,
    payload: { messageId: msgRow.id, channel },
  });

  return { providerMsgId: sent.providerMsgId, messageRow: msgRow, conversationId: ctx.conv.id };
}
