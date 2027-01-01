import crypto from 'node:crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { and, asc, desc, eq, gte, isNull, lte, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { decryptSecret, encryptSecret, generateOpaqueToken } from '../crypto.js';
import { getSystemDb, withTenantDb } from '../db/index.js';
import {
  contacts,
  conversations,
  messages,
  socialCommentEvents,
  socialCommentRules,
  socialDmConnections,
  workspaceMemberships,
} from '../db/schema.js';
import { getEnv } from '../env.js';
import { domainEvents } from '../events.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { broadcastInboxMessage, broadcastToWorkspaceAgents } from '../inbox/ws-hub.js';
import {
  extractMetaSocialWebhookEvents,
  listSocialProviderStatuses,
  matchCommentKeyword,
  providerToMsgChannel,
  verifyMetaWebhookSignature,
  type SocialProvider,
} from '../social/service.js';

const SOCIAL_OAUTH_COOKIE = 'lp_social_oauth_state';
const uuidParam = z.string().uuid();
const parseUuid = (v: unknown) => {
  const r = uuidParam.safeParse(v);
  return r.success ? r.data : null;
};

function signOAuthState(payload: string, secret: string): string {
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyOAuthState(raw: string, secret: string): Record<string, string> | null {
  const dot = raw.lastIndexOf('.');
  if (dot <= 0) return null;
  const payload = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  const expected = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  if (sig.length !== expected.length) return null;
  try {
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, string>;
  } catch {
    return null;
  }
}

const connectionUpsertSchema = z.object({
  provider: z.enum(['instagram', 'facebook', 'tiktok', 'linkedin']),
  accountName: z.string().trim().min(1).max(120),
  externalPageId: z.string().trim().min(2).max(120),
  igBusinessId: z.string().trim().max(120).optional().default(''),
  accessToken: z.string().trim().optional(),
  appSecret: z.string().trim().optional(),
  verifyToken: z.string().trim().max(160).optional(),
});

const commentRuleSchema = z.object({
  connectionId: z.string().uuid(),
  provider: z.enum(['instagram', 'facebook']),
  name: z.string().trim().min(1).max(120).default('Comment Keyword Rule'),
  postId: z.string().trim().max(120).optional().default(''),
  keyword: z.string().trim().min(1).max(80),
  matchMode: z.enum(['contains', 'exact', 'starts_with']).default('contains'),
  dmReplyText: z.string().trim().max(1000).optional().default(''),
  publicReplyText: z.string().trim().max(500).optional().default(''),
  rateLimitPerHour: z.coerce.number().int().min(1).max(500).default(30),
  isActive: z.boolean().optional().default(true),
});

/**
 * Public Social DM Webhook & Meta OAuth Callback Router.
 * Expects express.raw() on /api/webhooks/social BEFORE express.json().
 */
export function createSocialPublicRouter() {
  const router = Router();

  // 1. Meta Webhook Challenge Handshake (GET)
  router.get('/api/webhooks/social', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const mode = String(req.query['hub.mode'] || '');
      const token = String(req.query['hub.verify_token'] || '');
      const challenge = String(req.query['hub.challenge'] || '');
      if (mode !== 'subscribe' || !token) {
        res.status(403).send('Forbidden');
        return;
      }

      const envToken = (process.env.META_SOCIAL_VERIFY_TOKEN || '').trim();
      if (envToken && token === envToken) {
        res.status(200).type('text/plain').send(challenge);
        return;
      }

      const [conn] = await getSystemDb()
        .select({ id: socialDmConnections.id })
        .from(socialDmConnections)
        .where(eq(socialDmConnections.verifyToken, token))
        .limit(1);
      if (!conn) {
        res.status(403).send('Forbidden');
        return;
      }
      res.status(200).type('text/plain').send(challenge);
    } catch (err) {
      next(err);
    }
  });

  // 2. Meta OAuth Callback for Instagram DMs & Facebook Pages
  router.get('/api/social/oauth/callback', async (req: Request, res: Response) => {
    const code = String(req.query.code || '');
    const stateParam = String(req.query.state || '');
    const cookieState = String(req.cookies?.[SOCIAL_OAUTH_COOKIE] || '');
    res.clearCookie(SOCIAL_OAUTH_COOKIE);

    const appEnv = getEnv();
    if (!code || !stateParam || stateParam !== cookieState) {
      res.redirect('/?tab=inbox&social_error=invalid_oauth_state');
      return;
    }
    const parsedState = verifyOAuthState(stateParam, appEnv.SESSION_SECRET);
    if (!parsedState?.workspaceId || !parsedState?.userId) {
      res.redirect('/?tab=inbox&social_error=invalid_oauth_state');
      return;
    }
    if (!appEnv.META_APP_ID || !appEnv.META_APP_SECRET) {
      res.redirect('/?tab=inbox&social_error=meta_app_unconfigured');
      return;
    }

    try {
      const ver = appEnv.META_GRAPH_API_VERSION || 'v21.0';
      const redirectUri = `${appEnv.APP_ORIGIN}/api/social/oauth/callback`;
      const qs = new URLSearchParams({
        client_id: appEnv.META_APP_ID,
        redirect_uri: redirectUri,
        client_secret: appEnv.META_APP_SECRET,
        code,
      });
      const tokRes = await fetch(`https://graph.facebook.com/${encodeURIComponent(ver)}/oauth/access_token?${qs.toString()}`);
      const tokData = (await tokRes.json()) as { access_token?: string; error?: { message?: string } };
      if (!tokRes.ok || !tokData.access_token) {
        res.redirect('/?tab=inbox&social_error=oauth_exchange_failed');
        return;
      }

      const acctRes = await fetch(
        `https://graph.facebook.com/${encodeURIComponent(ver)}/me/accounts?fields=id,name,access_token,instagram_business_account{id,username}`,
        { headers: { Authorization: `Bearer ${tokData.access_token}` } }
      );
      const acctData = (await acctRes.json()) as {
        data?: Array<{ id: string; name: string; access_token: string; instagram_business_account?: { id: string; username?: string } }>;
      };

      const encKey = appEnv.ENCRYPTION_MASTER_KEY;
      await withTenantDb({ userId: parsedState.userId, workspaceId: parsedState.workspaceId }, async (tx) => {
        for (const pg of acctData.data || []) {
          const encPageTok = encryptSecret(pg.access_token, encKey);
          await tx
            .insert(socialDmConnections)
            .values({
              workspaceId: parsedState.workspaceId,
              provider: 'facebook',
              accountName: pg.name || `Page ${pg.id}`,
              externalPageId: pg.id,
              accessTokenEncrypted: encPageTok,
              verifyToken: appEnv.META_SOCIAL_VERIFY_TOKEN || generateOpaqueToken(12),
              status: 'connected',
            })
            .onConflictDoUpdate({
              target: [socialDmConnections.workspaceId, socialDmConnections.provider, socialDmConnections.externalPageId],
              set: {
                accountName: pg.name || `Page ${pg.id}`,
                accessTokenEncrypted: encPageTok,
                status: 'connected',
                lastError: null,
                updatedAt: new Date(),
              },
            });

          if (pg.instagram_business_account?.id) {
            const ig = pg.instagram_business_account;
            await tx
              .insert(socialDmConnections)
              .values({
                workspaceId: parsedState.workspaceId,
                provider: 'instagram',
                accountName: ig.username ? `@${ig.username}` : `${pg.name} IG`,
                externalPageId: pg.id,
                igBusinessId: ig.id,
                accessTokenEncrypted: encPageTok,
                verifyToken: appEnv.META_SOCIAL_VERIFY_TOKEN || generateOpaqueToken(12),
                status: 'connected',
              })
              .onConflictDoUpdate({
                target: [socialDmConnections.workspaceId, socialDmConnections.provider, socialDmConnections.externalPageId],
                set: {
                  accountName: ig.username ? `@${ig.username}` : `${pg.name} IG`,
                  igBusinessId: ig.id,
                  accessTokenEncrypted: encPageTok,
                  status: 'connected',
                  lastError: null,
                  updatedAt: new Date(),
                },
              });
          }
        }
      });

      res.redirect('/?tab=inbox&social_connected=1');
    } catch {
      res.redirect('/?tab=inbox&social_error=oauth_error');
    }
  });

  // 3. Inbound Instagram & Facebook Webhook (POST with X-Hub-Signature-256 HMAC!)
  router.post('/api/webhooks/social', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const rawBuf = Buffer.isBuffer(req.body)
        ? req.body
        : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}), 'utf8');

      let payload: Record<string, any>;
      try {
        payload = JSON.parse(rawBuf.toString('utf8'));
      } catch {
        res.status(400).json({ error: 'Invalid JSON payload.' });
        return;
      }

      const { messages: inboundDms, receipts, comments } = extractMetaSocialWebhookEvents(payload);
      const firstId = inboundDms[0]?.pageOrIgId || receipts[0]?.pageOrIgId || comments[0]?.pageOrIgId || '';
      const firstProvider = inboundDms[0]?.provider || receipts[0]?.provider || comments[0]?.provider || null;
      if (!firstId || !firstProvider) {
        res.status(200).json({ ok: true, processedMessages: 0, processedComments: 0 });
        return;
      }

      const sysDb = getSystemDb();
      const [conn] = await sysDb
        .select()
        .from(socialDmConnections)
        .where(
          and(
            eq(socialDmConnections.provider, firstProvider),
            or(eq(socialDmConnections.externalPageId, firstId), eq(socialDmConnections.igBusinessId, firstId))
          )
        )
        .limit(1);

      if (!conn) {
        res.status(404).json({ error: 'Unknown social page/IG ID.' });
        return;
      }

      const encKey = getEnv().ENCRYPTION_MASTER_KEY;
      const appSecret =
        (conn.appSecretEncrypted ? decryptSecret(conn.appSecretEncrypted, encKey) : '') ||
        (process.env.META_APP_SECRET || '').trim();
      const sigHeader = req.header('x-hub-signature-256') || undefined;
      if (!verifyMetaWebhookSignature(rawBuf, sigHeader, appSecret)) {
        res.status(401).json({ error: 'Invalid X-Hub-Signature-256 webhook signature.' });
        return;
      }

      const [ownerMember] = await sysDb
        .select({ userId: workspaceMemberships.userId })
        .from(workspaceMemberships)
        .where(eq(workspaceMemberships.workspaceId, conn.workspaceId))
        .orderBy(asc(workspaceMemberships.createdAt))
        .limit(1);
      if (!ownerMember) {
        res.status(500).json({ error: 'Workspace owner missing.' });
        return;
      }

      const createdMsgs: Array<{ convId: string; msg: typeof messages.$inferSelect; evtPayload: Record<string, unknown> }> = [];
      const matchedComments: Array<Record<string, unknown>> = [];
      let receiptsApplied = 0;

      await withTenantDb({ userId: ownerMember.userId, workspaceId: conn.workspaceId }, async (tx) => {
        const channel = providerToMsgChannel(conn.provider as SocialProvider);

        // Inbound DMs (text, media, story replies, reactions)
        for (const m of inboundDms) {
          if (m.providerMsgId) {
            const [dup] = await tx
              .select({ id: messages.id })
              .from(messages)
              .where(and(eq(messages.workspaceId, conn.workspaceId), eq(messages.providerMsgId, m.providerMsgId)))
              .limit(1);
            if (dup) continue;
          }

          const tokenKey = `${m.provider}:${m.senderId}`;
          let [conv] = await tx
            .select()
            .from(conversations)
            .where(and(eq(conversations.workspaceId, conn.workspaceId), eq(conversations.channel, channel), eq(conversations.visitorTokenHash, tokenKey), isNull(conversations.deletedAt)))
            .orderBy(desc(conversations.lastMessageAt))
            .limit(1);

          let contactId = conv?.contactId || null;
          if (!contactId) {
            const [newContact] = await tx
              .insert(contacts)
              .values({
                workspaceId: conn.workspaceId,
                fullName: `${m.provider === 'instagram' ? 'IG' : 'FB'} User ${m.senderId.slice(-6)}`,
                source: m.provider === 'instagram' ? 'Instagram DM' : 'Facebook Messenger',
                status: 'New',
                customFieldsJson: { [`${m.provider}_id`]: m.senderId },
              })
              .returning({ id: contacts.id });
            contactId = newContact.id;
          }

          if (!conv) {
            const [newConv] = await tx
              .insert(conversations)
              .values({
                workspaceId: conn.workspaceId,
                contactId,
                visitorTokenHash: tokenKey,
                channel,
                status: 'open',
                subject: m.provider === 'instagram' ? 'Instagram DM' : 'Facebook Messenger',
                lastMessagePreview: m.body.slice(0, 140),
                lastMessageAt: m.timestamp,
                lastInboundAt: m.timestamp,
                unreadCount: 1,
              })
              .returning();
            conv = newConv;
          } else {
            await tx
              .update(conversations)
              .set({
                status: 'open',
                unreadCount: sql`${conversations.unreadCount} + 1`,
                lastMessagePreview: m.body.slice(0, 140),
                lastMessageAt: m.timestamp,
                lastInboundAt: m.timestamp,
                updatedAt: new Date(),
              })
              .where(eq(conversations.id, conv.id));
          }

          const [msgRow] = await tx
            .insert(messages)
            .values({
              workspaceId: conn.workspaceId,
              conversationId: conv.id,
              contactId,
              channel,
              direction: 'inbound',
              status: 'delivered',
              body: m.body,
              isInternal: false,
              providerMsgId: m.providerMsgId || null,
              metadataJson: m.metadata,
              createdAt: m.timestamp,
            })
            .returning();

          createdMsgs.push({
            convId: conv.id,
            msg: msgRow,
            evtPayload: { conversationId: conv.id, contactId, channel, provider: m.provider, preview: m.body.slice(0, 140), isStoryReply: m.isStoryReply },
          });
        }

        // Delivery & Read receipts
        for (const r of receipts) {
          if (r.kind === 'delivery' && r.providerMsgIds.length > 0) {
            for (const mid of r.providerMsgIds) {
              const upd = await tx
                .update(messages)
                .set({ status: 'delivered' })
                .where(and(eq(messages.workspaceId, conn.workspaceId), eq(messages.providerMsgId, mid)))
                .returning({ id: messages.id, conversationId: messages.conversationId });
              if (upd.length > 0) {
                receiptsApplied += upd.length;
                broadcastToWorkspaceAgents(conn.workspaceId, { type: 'message.status', conversationId: upd[0].conversationId, messageId: upd[0].id, providerMsgId: mid, status: 'delivered' });
              }
            }
          } else if (r.kind === 'read' && r.watermarkMs) {
            const tokenKey = `${r.provider}:${r.senderId}`;
            const [conv] = await tx
              .select({ id: conversations.id })
              .from(conversations)
              .where(and(eq(conversations.workspaceId, conn.workspaceId), eq(conversations.channel, channel), eq(conversations.visitorTokenHash, tokenKey)))
              .limit(1);
            if (conv) {
              const upd = await tx
                .update(messages)
                .set({ status: 'read' })
                .where(
                  and(
                    eq(messages.workspaceId, conn.workspaceId),
                    eq(messages.conversationId, conv.id),
                    eq(messages.direction, 'outbound'),
                    lte(messages.createdAt, new Date(r.watermarkMs))
                  )
                )
                .returning({ id: messages.id });
              if (upd.length > 0) {
                receiptsApplied += upd.length;
                for (const u of upd) {
                  broadcastToWorkspaceAgents(conn.workspaceId, { type: 'message.status', conversationId: conv.id, messageId: u.id, status: 'read' });
                }
              }
            }
          }
        }

        // Comment-to-DM Keyword Matching (deduplicated by external_comment_id + hourly rate limit!)
        if (comments.length > 0) {
          const activeRules = await tx
            .select()
            .from(socialCommentRules)
            .where(and(eq(socialCommentRules.workspaceId, conn.workspaceId), eq(socialCommentRules.connectionId, conn.id), eq(socialCommentRules.isActive, true)));

          for (const c of comments) {
            const matchedRule = activeRules.find((rule) => matchCommentKeyword(c.commentText, rule, c.postId));
            let eventStatus: 'matched' | 'rate_limited' | 'ignored' = matchedRule ? 'matched' : 'ignored';
            let errorText: string | null = null;

            if (matchedRule) {
              const oneHourAgo = new Date(Date.now() - 3_600_000);
              const [cntRow] = await tx
                .select({ cnt: sql<number>`count(*)::int` })
                .from(socialCommentEvents)
                .where(
                  and(
                    eq(socialCommentEvents.workspaceId, conn.workspaceId),
                    eq(socialCommentEvents.ruleId, matchedRule.id),
                    gte(socialCommentEvents.createdAt, oneHourAgo),
                    or(eq(socialCommentEvents.status, 'matched'), eq(socialCommentEvents.status, 'dm_sent'))
                  )
                );
              if (Number(cntRow?.cnt || 0) >= matchedRule.rateLimitPerHour) {
                eventStatus = 'rate_limited';
                errorText = `Rule rate limit (${matchedRule.rateLimitPerHour}/hr) reached.`;
              }
            }

            // Idempotent insert — duplicate Meta webhook retries for the same comment ID are silently ignored!
            const inserted = await tx
              .insert(socialCommentEvents)
              .values({
                workspaceId: conn.workspaceId,
                connectionId: conn.id,
                ruleId: matchedRule?.id || null,
                provider: c.provider,
                externalCommentId: c.externalCommentId,
                postId: c.postId,
                authorId: c.authorId,
                authorName: c.authorName,
                commentText: c.commentText,
                matchedKeyword: matchedRule?.keyword || '',
                status: eventStatus,
                errorText,
              })
              .onConflictDoNothing({
                target: [socialCommentEvents.workspaceId, socialCommentEvents.provider, socialCommentEvents.externalCommentId],
              })
              .returning();

            if (inserted.length > 0 && eventStatus === 'matched' && matchedRule) {
              matchedComments.push({
                eventId: inserted[0].id,
                connectionId: conn.id,
                ruleId: matchedRule.id,
                provider: c.provider,
                externalCommentId: c.externalCommentId,
                postId: c.postId,
                authorId: c.authorId,
                authorName: c.authorName,
                commentText: c.commentText,
                keyword: matchedRule.keyword,
                dmReplyText: matchedRule.dmReplyText,
              });
            }
          }
        }
      });

      for (const item of createdMsgs) {
        broadcastInboxMessage(conn.workspaceId, item.convId, item.msg);
        broadcastToWorkspaceAgents(conn.workspaceId, { type: 'conversation.updated', conversationId: item.convId });
        await domainEvents.emit({
          type: 'message.received',
          workspaceId: conn.workspaceId,
          actorUserId: ownerMember.userId,
          entityType: 'conversation',
          entityId: item.convId,
          payload: item.evtPayload,
        });
      }

      for (const mc of matchedComments) {
        await domainEvents.emit({
          type: 'social.comment_matched',
          workspaceId: conn.workspaceId,
          actorUserId: ownerMember.userId,
          entityType: 'social_comment_event',
          entityId: String(mc.eventId),
          payload: mc,
        });
      }

      res.status(200).json({
        ok: true,
        processedMessages: createdMsgs.length,
        receiptsApplied,
        matchedComments: matchedComments.length,
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

/**
 * Admin Social DM Connections, Meta OAuth Start & Comment-to-DM Rules API.
 */
export function createSocialAdminRouter(
  apiRateLimit: (req: Request, res: Response, next: NextFunction) => void | Promise<void>
) {
  const router = Router();
  router.use(apiRateLimit, requireAuth);

  router.get('/social/providers', (_req: Request, res: Response) => {
    const appEnv = getEnv();
    res.json({
      providers: listSocialProviderStatuses(process.env),
      metaOauthConfigured: Boolean(appEnv.META_APP_ID && appEnv.META_APP_SECRET),
    });
  });

  router.get('/social/oauth/meta/start', requireRole('owner', 'admin', 'manager'), (req: Request, res: Response) => {
    const appEnv = getEnv();
    if (!appEnv.META_APP_ID || !appEnv.META_APP_SECRET) {
      res.status(400).json({ error: 'META_APP_ID and META_APP_SECRET are not configured on the server yet. You can still paste a Page access token manually below.' });
      return;
    }
    const auth = req.auth!;
    const rawPayload = Buffer.from(JSON.stringify({ workspaceId: auth.workspaceId, userId: auth.userId, nonce: generateOpaqueToken(8) })).toString('base64url');
    const signed = signOAuthState(rawPayload, appEnv.SESSION_SECRET);
    res.cookie(SOCIAL_OAUTH_COOKIE, signed, {
      httpOnly: true,
      sameSite: 'lax',
      secure: appEnv.COOKIE_SECURE,
      maxAge: 600_000,
    });
    const qs = new URLSearchParams({
      client_id: appEnv.META_APP_ID,
      redirect_uri: `${appEnv.APP_ORIGIN}/api/social/oauth/callback`,
      scope: 'pages_show_list,pages_messaging,pages_read_engagement,instagram_basic,instagram_manage_messages,instagram_manage_comments',
      state: signed,
      response_type: 'code',
    });
    const ver = appEnv.META_GRAPH_API_VERSION || 'v21.0';
    res.redirect(302, `https://www.facebook.com/${encodeURIComponent(ver)}/dialog/oauth?${qs.toString()}`);
  });

  router.get('/social/connections', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(socialDmConnections).where(eq(socialDmConnections.workspaceId, auth.workspaceId)).orderBy(desc(socialDmConnections.createdAt))
      );
      res.json({
        connections: rows.map((r) => ({
          id: r.id,
          provider: r.provider,
          accountName: r.accountName,
          externalPageId: r.externalPageId,
          igBusinessId: r.igBusinessId,
          verifyToken: r.verifyToken,
          hasAccessToken: Boolean(r.accessTokenEncrypted),
          hasAppSecret: Boolean(r.appSecretEncrypted),
          status: r.status,
          lastSyncedAt: r.lastSyncedAt,
          lastError: r.lastError,
        })),
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/social/connections', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = connectionUpsertSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid social DM connection.' });
        return;
      }
      const d = parsed.data;
      const auth = req.auth!;
      const encKey = getEnv().ENCRYPTION_MASTER_KEY;
      const isPartnerOnly = d.provider === 'tiktok' || d.provider === 'linkedin';
      const status = isPartnerOnly ? 'pending_approval' : d.accessToken ? 'connected' : 'unconfigured';
      const encTok = d.accessToken ? encryptSecret(d.accessToken, encKey) : null;
      const encSec = d.appSecret ? encryptSecret(d.appSecret, encKey) : null;
      const verifyToken = d.verifyToken || generateOpaqueToken(14);

      const [conn] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .insert(socialDmConnections)
          .values({
            workspaceId: auth.workspaceId,
            provider: d.provider,
            accountName: d.accountName,
            externalPageId: d.externalPageId,
            igBusinessId: d.igBusinessId,
            verifyToken,
            accessTokenEncrypted: encTok,
            appSecretEncrypted: encSec,
            status,
            lastError: isPartnerOnly ? 'Pending Partner API Approval' : null,
          })
          .onConflictDoUpdate({
            target: [socialDmConnections.workspaceId, socialDmConnections.provider, socialDmConnections.externalPageId],
            set: {
              accountName: d.accountName,
              igBusinessId: d.igBusinessId,
              ...(d.verifyToken ? { verifyToken: d.verifyToken } : {}),
              ...(encTok ? { accessTokenEncrypted: encTok } : {}),
              ...(encSec ? { appSecretEncrypted: encSec } : {}),
              status,
              lastError: isPartnerOnly ? 'Pending Partner API Approval' : null,
              updatedAt: new Date(),
            },
          })
          .returning()
      );
      res.status(201).json({
        connection: {
          id: conn.id,
          provider: conn.provider,
          accountName: conn.accountName,
          externalPageId: conn.externalPageId,
          igBusinessId: conn.igBusinessId,
          verifyToken: conn.verifyToken,
          hasAccessToken: Boolean(conn.accessTokenEncrypted),
          status: conn.status,
          lastError: conn.lastError,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/social/comment-rules', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(socialCommentRules).where(eq(socialCommentRules.workspaceId, auth.workspaceId)).orderBy(desc(socialCommentRules.createdAt))
      );
      res.json({ rules: rows });
    } catch (err) {
      next(err);
    }
  });

  router.post('/social/comment-rules', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = commentRuleSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid comment rule.' });
        return;
      }
      const d = parsed.data;
      const auth = req.auth!;
      const [rule] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .insert(socialCommentRules)
          .values({
            workspaceId: auth.workspaceId,
            connectionId: d.connectionId,
            provider: d.provider,
            name: d.name,
            postId: d.postId,
            keyword: d.keyword.toUpperCase(),
            matchMode: d.matchMode,
            dmReplyText: d.dmReplyText,
            publicReplyText: d.publicReplyText,
            rateLimitPerHour: d.rateLimitPerHour,
            isActive: d.isActive,
          })
          .returning()
      );
      res.status(201).json({ rule });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/social/comment-rules/:id', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) { res.status(400).json({ error: 'Invalid rule ID.' }); return; }
      const auth = req.auth!;
      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.delete(socialCommentRules).where(and(eq(socialCommentRules.id, id), eq(socialCommentRules.workspaceId, auth.workspaceId)))
      );
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  router.get('/social/comment-events', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(socialCommentEvents).where(eq(socialCommentEvents.workspaceId, auth.workspaceId)).orderBy(desc(socialCommentEvents.createdAt)).limit(50)
      );
      res.json({ events: rows });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
