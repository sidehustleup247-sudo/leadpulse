import crypto from 'node:crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { and, asc, desc, eq, gte, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { sha256Hex } from '../crypto.js';
import { getSystemDb, withTenantDb } from '../db/index.js';
import {
  comments,
  communities,
  communityEvents,
  communityMembers,
  communitySpaces,
  enrollments,
  eventRsvps,
  lmsOffers,
  lmsProducts,
  moderationReports,
  notificationPrefs,
  offerProducts,
  posts,
  reactions,
  sessions,
  users,
  workspaceMemberships,
  xpEvents,
} from '../db/schema.js';
import { domainEvents } from '../events.js';
import { broadcastToCommunityWorkspace } from '../inbox/ws-hub.js';
import { requireAuth, requireRole, SESSION_COOKIE_NAME } from '../middleware/auth.js';
import { getRedis } from '../redis.js';
import { slugify } from '../validation.js';
import {
  buildEventIcs,
  buildNestedCommentTree,
  calculateLevelFromXp,
  checkContentSafety,
  extractMentions,
} from '../communities/helpers.js';

const uuidSchema = z.string().uuid();
const parseUuid = (v: unknown): string | null => {
  const r = uuidSchema.safeParse(v);
  return r.success ? r.data : null;
};

function isStaffRole(role: string): boolean {
  return role === 'owner' || role === 'admin' || role === 'manager';
}

async function resolveSession(req: Request) {
  const rawToken = req.cookies?.[SESSION_COOKIE_NAME];
  if (typeof rawToken !== 'string' || !rawToken) return null;
  const sysDb = getSystemDb();
  const [sess] = await sysDb
    .select()
    .from(sessions)
    .where(and(eq(sessions.tokenHash, sha256Hex(rawToken)), isNull(sessions.revokedAt)))
    .limit(1);
  if (!sess || sess.expiresAt.getTime() <= Date.now()) return null;
  const [u] = await sysDb.select().from(users).where(eq(users.id, sess.userId)).limit(1);
  if (!u || !u.isActive) return null;
  const [m] = await sysDb
    .select({ role: workspaceMemberships.role })
    .from(workspaceMemberships)
    .where(and(eq(workspaceMemberships.workspaceId, sess.activeWorkspaceId), eq(workspaceMemberships.userId, u.id)))
    .limit(1);
  if (!m) return null;
  return {
    userId: u.id,
    workspaceId: sess.activeWorkspaceId,
    role: m.role,
    email: u.email,
    fullName: u.fullName || u.email,
  };
}

async function ensureMemberRecord(params: {
  workspaceId: string;
  communityId: string;
  userId: string;
  displayName: string;
  role: string;
}) {
  const sysDb = getSystemDb();
  const [existing] = await sysDb
    .select()
    .from(communityMembers)
    .where(and(eq(communityMembers.communityId, params.communityId), eq(communityMembers.userId, params.userId)))
    .limit(1);
  if (existing) return existing;
  const commRole = isStaffRole(params.role) ? 'admin' : 'member';
  const [ins] = await sysDb
    .insert(communityMembers)
    .values({
      workspaceId: params.workspaceId,
      communityId: params.communityId,
      userId: params.userId,
      role: commRole,
      displayName: params.displayName,
      xpTotal: 0,
      level: 1,
      status: 'active',
    })
    .onConflictDoNothing()
    .returning();
  if (ins) return ins;
  const [again] = await sysDb
    .select()
    .from(communityMembers)
    .where(and(eq(communityMembers.communityId, params.communityId), eq(communityMembers.userId, params.userId)))
    .limit(1);
  return again;
}

async function hasOfferAccess(params: {
  workspaceId: string;
  userId: string;
  requiredOfferId: string | null;
  staff: boolean;
}): Promise<boolean> {
  if (params.staff || !params.requiredOfferId) return true;
  const sysDb = getSystemDb();
  const joins = await sysDb
    .select({ lmsProductId: offerProducts.lmsProductId })
    .from(offerProducts)
    .where(and(eq(offerProducts.workspaceId, params.workspaceId), eq(offerProducts.offerId, params.requiredOfferId)));
  if (joins.length === 0) return false;
  const pids = joins.map((j) => j.lmsProductId);
  const enrs = await sysDb
    .select({ id: enrollments.id })
    .from(enrollments)
    .where(
      and(
        eq(enrollments.workspaceId, params.workspaceId),
        eq(enrollments.userId, params.userId),
        inArray(enrollments.lmsProductId, pids),
        eq(enrollments.status, 'active')
      )
    )
    .limit(1);
  return enrs.length > 0;
}

async function awardXp(params: {
  workspaceId: string;
  communityId: string;
  userId: string;
  points: number;
  reason: string;
  sourceType: string;
  sourceId?: string;
  actorUserId: string;
}): Promise<{ xpTotal: number; level: number; leveledUp: boolean }> {
  if (params.points === 0) return { xpTotal: 0, level: 1, leveledUp: false };
  const sysDb = getSystemDb();
  await sysDb.insert(xpEvents).values({
    workspaceId: params.workspaceId,
    communityId: params.communityId,
    userId: params.userId,
    points: params.points,
    reason: params.reason,
    sourceType: params.sourceType,
    sourceId: params.sourceId ?? null,
  });

  const [mem] = await sysDb
    .select()
    .from(communityMembers)
    .where(and(eq(communityMembers.communityId, params.communityId), eq(communityMembers.userId, params.userId)))
    .limit(1);
  const prevLevel = mem?.level ?? 1;
  const nextXp = Math.max(0, (mem?.xpTotal ?? 0) + params.points);
  const nextLevel = calculateLevelFromXp(nextXp);

  if (mem) {
    await sysDb
      .update(communityMembers)
      .set({ xpTotal: nextXp, level: nextLevel, updatedAt: new Date() })
      .where(eq(communityMembers.id, mem.id));
  } else {
    await sysDb.insert(communityMembers).values({
      workspaceId: params.workspaceId,
      communityId: params.communityId,
      userId: params.userId,
      xpTotal: nextXp,
      level: nextLevel,
      status: 'active',
    });
  }

  const leveledUp = nextLevel > prevLevel;
  broadcastToCommunityWorkspace(params.workspaceId, {
    type: 'community.xp.updated',
    communityId: params.communityId,
    userId: params.userId,
    xpTotal: nextXp,
    level: nextLevel,
    leveledUp,
  });
  if (leveledUp) {
    await domainEvents.emit({
      type: 'community.xp_leveled_up',
      workspaceId: params.workspaceId,
      actorUserId: params.actorUserId,
      entityType: 'community_member',
      entityId: mem?.id,
      payload: { communityId: params.communityId, userId: params.userId, xpTotal: nextXp, level: nextLevel },
    });
  }
  return { xpTotal: nextXp, level: nextLevel, leveledUp };
}

async function checkSpamLimit(communityId: string, userId: string, limitPerMin: number): Promise<boolean> {
  const key = `lp:comm:spam:${communityId}:${userId}:${Math.floor(Date.now() / 60_000)}`;
  const count = await getRedis().incr(key);
  if (count === 1) await getRedis().expire(key, 120);
  return count <= Math.max(1, limitPerMin);
}

const createCommunitySchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(1000).default(''),
  xpPerLike: z.coerce.number().int().min(0).max(500).default(5),
  xpPerPost: z.coerce.number().int().min(0).max(500).default(10),
  xpPerComment: z.coerce.number().int().min(0).max(500).default(2),
  profanityWords: z.array(z.string().trim().max(40)).default([]),
  spamRatePerMin: z.coerce.number().int().min(1).max(100).default(5),
  maxLinksPerPost: z.coerce.number().int().min(0).max(20).default(3),
  vipOfferId: z.string().uuid().nullable().optional(),
});

const createSpaceSchema = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(600).default(''),
  icon: z.string().trim().max(8).default('💬'),
  visibility: z.enum(['public', 'private', 'offer_gated', 'read_only']).default('public'),
  requiredOfferId: z.string().uuid().nullable().optional(),
  position: z.coerce.number().int().min(0).default(10),
});

const createPostSchema = z.object({
  title: z.string().trim().max(200).default(''),
  bodyText: z.string().trim().min(1).max(10000),
  mediaUrls: z.array(z.string().url().max(600)).max(6).default([]),
  pollQuestion: z.string().trim().max(240).optional(),
  pollOptions: z.array(z.string().trim().min(1).max(120)).max(8).optional(),
});

const createEventSchema = z.object({
  title: z.string().trim().min(1).max(160),
  description: z.string().trim().max(2000).default(''),
  startsAt: z.string().datetime(),
  endsAt: z.string().datetime(),
  timezone: z.string().trim().min(1).max(80).default('UTC'),
  meetingUrl: z.string().trim().max(500).default(''),
  locationText: z.string().trim().max(300).default(''),
  maxAttendees: z.coerce.number().int().min(1).max(100000).nullable().optional(),
});

// ==========================================
// PORTAL COMMUNITY ROUTER (/api/portal/communities/*, /api/portal/posts/*, etc.)
// ==========================================
export function createCommunitiesPortalRouter() {
  const router = Router();

  router.get('/api/portal/communities', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const sess = await resolveSession(req);
      if (!sess) { res.status(401).json({ error: 'Authentication required.' }); return; }
      const staff = isStaffRole(sess.role);

      const data = await withTenantDb({ userId: sess.userId, workspaceId: sess.workspaceId }, async (tx) => {
        const comms = await tx
          .select()
          .from(communities)
          .where(and(eq(communities.workspaceId, sess.workspaceId), isNull(communities.deletedAt)))
          .orderBy(asc(communities.createdAt));
        const spaces = await tx.select().from(communitySpaces).where(eq(communitySpaces.workspaceId, sess.workspaceId)).orderBy(asc(communitySpaces.position));
        return { comms, spaces };
      });

      const out = [];
      for (const c of data.comms) {
        const me = await ensureMemberRecord({
          workspaceId: sess.workspaceId,
          communityId: c.id,
          userId: sess.userId,
          displayName: sess.fullName,
          role: sess.role,
        });
        const cSpaces = [];
        for (const s of data.spaces.filter((sp) => sp.communityId === c.id)) {
          const allowed =
            s.visibility === 'offer_gated'
              ? await hasOfferAccess({ workspaceId: sess.workspaceId, userId: sess.userId, requiredOfferId: s.requiredOfferId, staff })
              : s.visibility === 'private'
              ? staff || me.role !== 'member'
              : true;
          cSpaces.push({ ...s, locked: !allowed });
        }
        out.push({ ...c, member: me, spaces: cSpaces });
      }
      res.json({ communities: out });
    } catch (err) {
      next(err);
    }
  });

  // Posts + Full-Text Search + Nested Comments + Offer Gating check!
  router.get('/api/portal/communities/:communityId/spaces/:spaceId/posts', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const sess = await resolveSession(req);
      if (!sess) { res.status(401).json({ error: 'Authentication required.' }); return; }
      const communityId = parseUuid(req.params.communityId);
      const spaceId = parseUuid(req.params.spaceId);
      if (!communityId || !spaceId) { res.status(400).json({ error: 'Invalid IDs.' }); return; }
      const staff = isStaffRole(sess.role);
      const q = String(req.query.q || '').trim();

      const [space] = await withTenantDb({ userId: sess.userId, workspaceId: sess.workspaceId }, (tx) =>
        tx.select().from(communitySpaces).where(and(eq(communitySpaces.id, spaceId), eq(communitySpaces.communityId, communityId))).limit(1)
      );
      if (!space) { res.status(404).json({ error: 'Space not found.' }); return; }

      if (space.visibility === 'offer_gated') {
        const ok = await hasOfferAccess({ workspaceId: sess.workspaceId, userId: sess.userId, requiredOfferId: space.requiredOfferId, staff });
        if (!ok) {
          res.status(403).json({ error: 'Offer purchase required to access this community space.' });
          return;
        }
      }

      const data = await withTenantDb({ userId: sess.userId, workspaceId: sess.workspaceId }, async (tx) => {
        const postRows = q
          ? await tx
              .select()
              .from(posts)
              .where(
                and(
                  eq(posts.spaceId, spaceId),
                  eq(posts.status, 'published'),
                  sql`to_tsvector('english', coalesce(${posts.title}, '') || ' ' || coalesce(${posts.bodyText}, '')) @@ plainto_tsquery('english', ${q})`
                )
              )
              .orderBy(desc(posts.isPinned), desc(posts.createdAt))
          : await tx
              .select()
              .from(posts)
              .where(and(eq(posts.spaceId, spaceId), eq(posts.status, 'published')))
              .orderBy(desc(posts.isPinned), desc(posts.createdAt));

        const postIds = postRows.map((p) => p.id);
        const commentRows = postIds.length
          ? await tx
              .select()
              .from(comments)
              .where(and(inArray(comments.postId, postIds), eq(comments.status, 'published')))
              .orderBy(asc(comments.createdAt))
          : [];
        const rxRows = await tx
          .select()
          .from(reactions)
          .where(eq(reactions.communityId, communityId));
        return { postRows, commentRows, rxRows };
      });

      const enriched = data.postRows.map((p) => {
        const flatC = data.commentRows.filter((c) => c.postId === p.id);
        const pRx = data.rxRows.filter((r) => r.targetType === 'post' && r.targetId === p.id);
        return {
          ...p,
          reactions: pRx,
          comments: buildNestedCommentTree(flatC),
        };
      });
      res.json({ space, posts: enriched });
    } catch (err) {
      next(err);
    }
  });

  // Create Post (checks mute/ban, read_only, offer gating, spam rate limit, profanity, link limit + XP + WS broadcast!)
  router.post('/api/portal/communities/:communityId/spaces/:spaceId/posts', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const sess = await resolveSession(req);
      if (!sess) { res.status(401).json({ error: 'Authentication required.' }); return; }
      const communityId = parseUuid(req.params.communityId);
      const spaceId = parseUuid(req.params.spaceId);
      const parsed = createPostSchema.safeParse(req.body);
      if (!communityId || !spaceId || !parsed.success) {
        res.status(400).json({ error: 'Invalid post payload.' });
        return;
      }

      const staff = isStaffRole(sess.role);
      const [comm] = await getSystemDb().select().from(communities).where(and(eq(communities.id, communityId), eq(communities.workspaceId, sess.workspaceId))).limit(1);
      const [space] = await getSystemDb().select().from(communitySpaces).where(and(eq(communitySpaces.id, spaceId), eq(communitySpaces.communityId, communityId))).limit(1);
      if (!comm || !space) { res.status(404).json({ error: 'Space not found.' }); return; }

      const me = await ensureMemberRecord({ workspaceId: sess.workspaceId, communityId, userId: sess.userId, displayName: sess.fullName, role: sess.role });
      if (!staff && ['muted', 'suspended', 'banned'].includes(me.status)) {
        res.status(403).json({ error: `Cannot post while account is ${me.status}.` });
        return;
      }
      if (space.visibility === 'read_only' && !staff && me.role === 'member') {
        res.status(403).json({ error: 'This announcement space is read-only.' });
        return;
      }
      if (space.visibility === 'offer_gated') {
        const ok = await hasOfferAccess({ workspaceId: sess.workspaceId, userId: sess.userId, requiredOfferId: space.requiredOfferId, staff });
        if (!ok) { res.status(403).json({ error: 'Offer purchase required to post here.' }); return; }
      }

      if (!(await checkSpamLimit(communityId, sess.userId, comm.spamRatePerMin))) {
        res.status(429).json({ error: 'Posting rate limit exceeded. Please wait a minute.' });
        return;
      }

      const safety = checkContentSafety({
        text: `${parsed.data.title} ${parsed.data.bodyText}`,
        profanityWords: comm.profanityWordsJson || [],
        maxLinks: comm.maxLinksPerPost,
      });
      if (!safety.ok) { res.status(400).json({ error: safety.reason }); return; }

      const pollJson =
        parsed.data.pollQuestion && parsed.data.pollOptions && parsed.data.pollOptions.length >= 2
          ? {
              question: parsed.data.pollQuestion,
              options: parsed.data.pollOptions.map((label, idx) => ({ id: `opt_${idx + 1}`, label, voterIds: [] as string[] })),
            }
          : null;

      const mentions = extractMentions(`${parsed.data.title} ${parsed.data.bodyText}`);
      const [created] = await withTenantDb({ userId: sess.userId, workspaceId: sess.workspaceId }, (tx) =>
        tx
          .insert(posts)
          .values({
            workspaceId: sess.workspaceId,
            communityId,
            spaceId,
            authorUserId: sess.userId,
            authorName: me.displayName || sess.fullName,
            title: parsed.data.title,
            bodyText: parsed.data.bodyText,
            mediaUrlsJson: parsed.data.mediaUrls,
            pollJson,
            mentionsJson: mentions,
          })
          .returning()
      );

      await awardXp({
        workspaceId: sess.workspaceId,
        communityId,
        userId: sess.userId,
        points: comm.xpPerPost,
        reason: 'created_post',
        sourceType: 'post',
        sourceId: created.id,
        actorUserId: sess.userId,
      });
      broadcastToCommunityWorkspace(sess.workspaceId, { type: 'community.post.created', communityId, spaceId, post: created });
      res.status(201).json({ post: created });
    } catch (err) {
      next(err);
    }
  });

  // Poll Voting
  router.post('/api/portal/posts/:postId/vote', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const sess = await resolveSession(req);
      if (!sess) { res.status(401).json({ error: 'Authentication required.' }); return; }
      const postId = parseUuid(req.params.postId);
      const optionId = String(req.body?.optionId || '');
      if (!postId || !optionId) { res.status(400).json({ error: 'Invalid vote.' }); return; }

      const updated = await withTenantDb({ userId: sess.userId, workspaceId: sess.workspaceId }, async (tx) => {
        const [p] = await tx.select().from(posts).where(and(eq(posts.id, postId), eq(posts.workspaceId, sess.workspaceId))).limit(1);
        if (!p || !p.pollJson) return null;
        const nextPoll = {
          question: p.pollJson.question,
          options: p.pollJson.options.map((o) => {
            const cleaned = o.voterIds.filter((v) => v !== sess.userId);
            return { ...o, voterIds: o.id === optionId ? [...cleaned, sess.userId] : cleaned };
          }),
        };
        const [row] = await tx.update(posts).set({ pollJson: nextPoll, updatedAt: new Date() }).where(eq(posts.id, postId)).returning();
        return row;
      });
      if (!updated) { res.status(404).json({ error: 'Poll post not found.' }); return; }
      res.json({ post: updated });
    } catch (err) {
      next(err);
    }
  });

  // Pin / Unpin Post (Staff or Moderator)
  router.post('/api/portal/posts/:postId/pin', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const sess = await resolveSession(req);
      if (!sess) { res.status(401).json({ error: 'Authentication required.' }); return; }
      if (!isStaffRole(sess.role)) { res.status(403).json({ error: 'Moderator permissions required.' }); return; }
      const postId = parseUuid(req.params.postId);
      if (!postId) { res.status(400).json({ error: 'Invalid post ID.' }); return; }
      const [updated] = await withTenantDb({ userId: sess.userId, workspaceId: sess.workspaceId }, async (tx) => {
        const [p] = await tx.select().from(posts).where(and(eq(posts.id, postId), eq(posts.workspaceId, sess.workspaceId))).limit(1);
        if (!p) return [];
        return tx.update(posts).set({ isPinned: !p.isPinned, updatedAt: new Date() }).where(eq(posts.id, postId)).returning();
      });
      if (!updated) { res.status(404).json({ error: 'Post not found.' }); return; }
      res.json({ post: updated });
    } catch (err) {
      next(err);
    }
  });

  // Nested Comment
  router.post('/api/portal/posts/:postId/comments', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const sess = await resolveSession(req);
      if (!sess) { res.status(401).json({ error: 'Authentication required.' }); return; }
      const postId = parseUuid(req.params.postId);
      const bodyText = String(req.body?.bodyText || '').trim().slice(0, 4000);
      const parentCommentId = parseUuid(req.body?.parentCommentId);
      if (!postId || !bodyText) { res.status(400).json({ error: 'Comment text required.' }); return; }

      const [post] = await getSystemDb().select().from(posts).where(and(eq(posts.id, postId), eq(posts.workspaceId, sess.workspaceId))).limit(1);
      if (!post) { res.status(404).json({ error: 'Post not found.' }); return; }
      const [comm] = await getSystemDb().select().from(communities).where(eq(communities.id, post.communityId)).limit(1);
      const me = await ensureMemberRecord({ workspaceId: sess.workspaceId, communityId: post.communityId, userId: sess.userId, displayName: sess.fullName, role: sess.role });
      if (!isStaffRole(sess.role) && ['muted', 'suspended', 'banned'].includes(me.status)) {
        res.status(403).json({ error: `Cannot comment while account is ${me.status}.` });
        return;
      }
      const safety = checkContentSafety({ text: bodyText, profanityWords: comm?.profanityWordsJson || [], maxLinks: comm?.maxLinksPerPost ?? 3 });
      if (!safety.ok) { res.status(400).json({ error: safety.reason }); return; }

      const mentions = extractMentions(bodyText);
      const [created] = await withTenantDb({ userId: sess.userId, workspaceId: sess.workspaceId }, async (tx) => {
        const [c] = await tx
          .insert(comments)
          .values({
            workspaceId: sess.workspaceId,
            communityId: post.communityId,
            postId,
            parentCommentId,
            authorUserId: sess.userId,
            authorName: me.displayName || sess.fullName,
            bodyText,
            mentionsJson: mentions,
          })
          .returning();
        await tx.update(posts).set({ commentsCount: sql`${posts.commentsCount} + 1` }).where(eq(posts.id, postId));
        return [c];
      });

      await awardXp({
        workspaceId: sess.workspaceId,
        communityId: post.communityId,
        userId: sess.userId,
        points: comm?.xpPerComment ?? 2,
        reason: 'created_comment',
        sourceType: 'comment',
        sourceId: created.id,
        actorUserId: sess.userId,
      });
      broadcastToCommunityWorkspace(sess.workspaceId, { type: 'community.comment.created', communityId: post.communityId, postId, comment: created });
      res.status(201).json({ comment: created });
    } catch (err) {
      next(err);
    }
  });

  // Emoji Reactions (awards Skool-style XP to AUTHOR & recalculates Level 1-9!)
  router.post('/api/portal/reactions', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const sess = await resolveSession(req);
      if (!sess) { res.status(401).json({ error: 'Authentication required.' }); return; }
      const targetType = req.body?.targetType === 'comment' ? 'comment' : 'post';
      const targetId = parseUuid(req.body?.targetId);
      const emoji = String(req.body?.emoji || '👍').slice(0, 8);
      if (!targetId) { res.status(400).json({ error: 'Invalid target ID.' }); return; }

      const sysDb = getSystemDb();
      const target =
        targetType === 'post'
          ? (await sysDb.select().from(posts).where(and(eq(posts.id, targetId), eq(posts.workspaceId, sess.workspaceId))).limit(1))[0]
          : (await sysDb.select().from(comments).where(and(eq(comments.id, targetId), eq(comments.workspaceId, sess.workspaceId))).limit(1))[0];
      if (!target) { res.status(404).json({ error: 'Target not found.' }); return; }
      const [comm] = await sysDb.select().from(communities).where(eq(communities.id, target.communityId)).limit(1);

      const [existing] = await sysDb
        .select()
        .from(reactions)
        .where(
          and(
            eq(reactions.targetType, targetType),
            eq(reactions.targetId, targetId),
            eq(reactions.userId, sess.userId),
            eq(reactions.emoji, emoji)
          )
        )
        .limit(1);

      let added = false;
      if (existing) {
        await sysDb.delete(reactions).where(eq(reactions.id, existing.id));
        if (targetType === 'post') {
          await sysDb.update(posts).set({ likesCount: sql`GREATEST(0, ${posts.likesCount} - 1)` }).where(eq(posts.id, targetId));
        } else {
          await sysDb.update(comments).set({ likesCount: sql`GREATEST(0, ${comments.likesCount} - 1)` }).where(eq(comments.id, targetId));
        }
      } else {
        added = true;
        await sysDb.insert(reactions).values({
          workspaceId: sess.workspaceId,
          communityId: target.communityId,
          targetType,
          targetId,
          userId: sess.userId,
          emoji,
        });
        if (targetType === 'post') {
          await sysDb.update(posts).set({ likesCount: sql`${posts.likesCount} + 1` }).where(eq(posts.id, targetId));
        } else {
          await sysDb.update(comments).set({ likesCount: sql`${comments.likesCount} + 1` }).where(eq(comments.id, targetId));
        }
      }

      // Award XP to the content AUTHOR (even if liked by someone else — Skool gamification loop!)
      const xpRes = await awardXp({
        workspaceId: sess.workspaceId,
        communityId: target.communityId,
        userId: target.authorUserId,
        points: added ? comm?.xpPerLike ?? 5 : -(comm?.xpPerLike ?? 5),
        reason: added ? 'received_like' : 'like_removed',
        sourceType: targetType,
        sourceId: targetId,
        actorUserId: sess.userId,
      });

      broadcastToCommunityWorkspace(sess.workspaceId, {
        type: 'community.reaction.updated',
        communityId: target.communityId,
        targetType,
        targetId,
        emoji,
        added,
      });
      res.json({ ok: true, added, authorXp: xpRes });
    } catch (err) {
      next(err);
    }
  });

  // Leaderboard (7d / 30d / all-time!)
  router.get('/api/portal/communities/:communityId/leaderboard', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const sess = await resolveSession(req);
      if (!sess) { res.status(401).json({ error: 'Authentication required.' }); return; }
      const communityId = parseUuid(req.params.communityId);
      if (!communityId) { res.status(400).json({ error: 'Invalid community ID.' }); return; }
      const period = String(req.query.period || 'all');

      const data = await withTenantDb({ userId: sess.userId, workspaceId: sess.workspaceId }, async (tx) => {
        const mems = await tx
          .select()
          .from(communityMembers)
          .where(eq(communityMembers.communityId, communityId))
          .orderBy(desc(communityMembers.xpTotal));
        if (period === 'all') {
          return mems.map((m) => ({
            userId: m.userId,
            displayName: m.displayName || 'Member',
            xp: m.xpTotal,
            level: m.level,
          }));
        }
        const days = period === '7d' ? 7 : 30;
        const since = new Date(Date.now() - days * 86_400_000);
        const evts = await tx
          .select({ userId: xpEvents.userId, points: xpEvents.points })
          .from(xpEvents)
          .where(and(eq(xpEvents.communityId, communityId), gte(xpEvents.createdAt, since)));
        const sums = new Map<string, number>();
        for (const e of evts) sums.set(e.userId, (sums.get(e.userId) ?? 0) + e.points);
        return mems
          .map((m) => ({
            userId: m.userId,
            displayName: m.displayName || 'Member',
            xp: Math.max(0, sums.get(m.userId) ?? 0),
            level: m.level,
          }))
          .sort((a, b) => b.xp - a.xp);
      });
      res.json({ period, leaderboard: data.slice(0, 50) });
    } catch (err) {
      next(err);
    }
  });

  // Searchable Member Directory
  router.get('/api/portal/communities/:communityId/members', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const sess = await resolveSession(req);
      if (!sess) { res.status(401).json({ error: 'Authentication required.' }); return; }
      const communityId = parseUuid(req.params.communityId);
      if (!communityId) { res.status(400).json({ error: 'Invalid ID.' }); return; }
      const q = String(req.query.q || '').trim().toLowerCase();
      const rows = await withTenantDb({ userId: sess.userId, workspaceId: sess.workspaceId }, (tx) =>
        tx.select().from(communityMembers).where(eq(communityMembers.communityId, communityId)).orderBy(desc(communityMembers.xpTotal))
      );
      const filtered = q
        ? rows.filter((m) => `${m.displayName} ${m.bio} ${m.location}`.toLowerCase().includes(q))
        : rows;
      res.json({ members: filtered });
    } catch (err) {
      next(err);
    }
  });

  // Community Events Calendar + RSVP + .ics Export
  router.get('/api/portal/communities/:communityId/events', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const sess = await resolveSession(req);
      if (!sess) { res.status(401).json({ error: 'Authentication required.' }); return; }
      const communityId = parseUuid(req.params.communityId);
      if (!communityId) { res.status(400).json({ error: 'Invalid ID.' }); return; }
      const data = await withTenantDb({ userId: sess.userId, workspaceId: sess.workspaceId }, async (tx) => {
        const evts = await tx.select().from(communityEvents).where(eq(communityEvents.communityId, communityId)).orderBy(asc(communityEvents.startsAt));
        const rsvps = await tx.select().from(eventRsvps).where(eq(eventRsvps.workspaceId, sess.workspaceId));
        return { evts, rsvps };
      });
      res.json({
        events: data.evts.map((e) => ({
          ...e,
          goingCount: data.rsvps.filter((r) => r.eventId === e.id && r.status === 'going').length,
          myRsvp: data.rsvps.find((r) => r.eventId === e.id && r.userId === sess.userId)?.status || null,
        })),
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/api/portal/communities/:communityId/events', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const sess = await resolveSession(req);
      if (!sess || !isStaffRole(sess.role)) { res.status(403).json({ error: 'Staff permissions required.' }); return; }
      const communityId = parseUuid(req.params.communityId);
      const parsed = createEventSchema.safeParse(req.body);
      if (!communityId || !parsed.success) { res.status(400).json({ error: 'Invalid event payload.' }); return; }
      const [event] = await withTenantDb({ userId: sess.userId, workspaceId: sess.workspaceId }, (tx) =>
        tx
          .insert(communityEvents)
          .values({
            workspaceId: sess.workspaceId,
            communityId,
            title: parsed.data.title,
            description: parsed.data.description,
            startsAt: new Date(parsed.data.startsAt),
            endsAt: new Date(parsed.data.endsAt),
            timezone: parsed.data.timezone,
            meetingUrl: parsed.data.meetingUrl,
            locationText: parsed.data.locationText,
            maxAttendees: parsed.data.maxAttendees ?? null,
            createdByUserId: sess.userId,
          })
          .returning()
      );
      res.status(201).json({ event });
    } catch (err) {
      next(err);
    }
  });

  router.post('/api/portal/events/:eventId/rsvp', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const sess = await resolveSession(req);
      if (!sess) { res.status(401).json({ error: 'Authentication required.' }); return; }
      const eventId = parseUuid(req.params.eventId);
      const status = ['going', 'interested', 'declined'].includes(String(req.body?.status)) ? String(req.body.status) : 'going';
      if (!eventId) { res.status(400).json({ error: 'Invalid event ID.' }); return; }
      await withTenantDb({ userId: sess.userId, workspaceId: sess.workspaceId }, (tx) =>
        tx
          .insert(eventRsvps)
          .values({ workspaceId: sess.workspaceId, eventId, userId: sess.userId, status })
          .onConflictDoUpdate({ target: [eventRsvps.eventId, eventRsvps.userId], set: { status } })
      );
      res.json({ ok: true, status });
    } catch (err) {
      next(err);
    }
  });

  router.get('/api/portal/events/:eventId/ics', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const eventId = parseUuid(req.params.eventId);
      if (!eventId) { res.status(400).send('Invalid ID'); return; }
      const [ev] = await getSystemDb().select().from(communityEvents).where(eq(communityEvents.id, eventId)).limit(1);
      if (!ev) { res.status(404).send('Event not found.'); return; }
      const ics = buildEventIcs({
        id: ev.id,
        title: ev.title,
        description: ev.description,
        startsAt: ev.startsAt,
        endsAt: ev.endsAt,
        meetingUrl: ev.meetingUrl,
        locationText: ev.locationText,
      });
      res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="event-${slugify(ev.title, 'event')}.ics"`);
      res.send(ics);
    } catch (err) {
      next(err);
    }
  });

  // Member Reporting -> Moderation Queue
  router.post('/api/portal/communities/:communityId/reports', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const sess = await resolveSession(req);
      if (!sess) { res.status(401).json({ error: 'Authentication required.' }); return; }
      const communityId = parseUuid(req.params.communityId);
      const targetType = ['post', 'comment', 'member'].includes(String(req.body?.targetType)) ? String(req.body.targetType) : 'post';
      const targetId = parseUuid(req.body?.targetId);
      const reason = String(req.body?.reason || 'Inappropriate content').trim().slice(0, 500);
      if (!communityId || !targetId) { res.status(400).json({ error: 'Invalid report.' }); return; }
      const [report] = await withTenantDb({ userId: sess.userId, workspaceId: sess.workspaceId }, (tx) =>
        tx
          .insert(moderationReports)
          .values({
            workspaceId: sess.workspaceId,
            communityId,
            reporterUserId: sess.userId,
            targetType,
            targetId,
            reason,
            status: 'open',
          })
          .returning()
      );
      await domainEvents.emit({
        type: 'community.report_created',
        workspaceId: sess.workspaceId,
        actorUserId: sess.userId,
        entityType: 'moderation_report',
        entityId: report.id,
        payload: { communityId, targetType, targetId, reason },
      });
      res.status(201).json({ report });
    } catch (err) {
      next(err);
    }
  });

  // Notification Digest Preferences (instant / daily / off)
  router.get('/api/portal/communities/:communityId/notification-prefs', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const sess = await resolveSession(req);
      if (!sess) { res.status(401).json({ error: 'Authentication required.' }); return; }
      const communityId = parseUuid(req.params.communityId);
      if (!communityId) { res.status(400).json({ error: 'Invalid ID.' }); return; }
      const [pref] = await withTenantDb({ userId: sess.userId, workspaceId: sess.workspaceId }, (tx) =>
        tx.select().from(notificationPrefs).where(and(eq(notificationPrefs.communityId, communityId), eq(notificationPrefs.userId, sess.userId))).limit(1)
      );
      res.json({ prefs: pref || { emailDigest: 'daily', notifyReplies: true, notifyMentions: true, notifyEvents: true, notifyLikes: false } });
    } catch (err) {
      next(err);
    }
  });

  router.put('/api/portal/communities/:communityId/notification-prefs', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const sess = await resolveSession(req);
      if (!sess) { res.status(401).json({ error: 'Authentication required.' }); return; }
      const communityId = parseUuid(req.params.communityId);
      if (!communityId) { res.status(400).json({ error: 'Invalid ID.' }); return; }
      const emailDigest = (['instant', 'daily', 'off'].includes(String(req.body?.emailDigest)) ? String(req.body.emailDigest) : 'daily') as 'instant' | 'daily' | 'off';
      const [prefs] = await withTenantDb({ userId: sess.userId, workspaceId: sess.workspaceId }, (tx) =>
        tx
          .insert(notificationPrefs)
          .values({
            workspaceId: sess.workspaceId,
            communityId,
            userId: sess.userId,
            emailDigest,
            notifyReplies: req.body?.notifyReplies !== false,
            notifyMentions: req.body?.notifyMentions !== false,
            notifyEvents: req.body?.notifyEvents !== false,
            notifyLikes: Boolean(req.body?.notifyLikes),
            updatedAt: new Date(),
          })
          .onConflictDoUpdate({
            target: [notificationPrefs.communityId, notificationPrefs.userId],
            set: {
              emailDigest,
              notifyReplies: req.body?.notifyReplies !== false,
              notifyMentions: req.body?.notifyMentions !== false,
              notifyEvents: req.body?.notifyEvents !== false,
              notifyLikes: Boolean(req.body?.notifyLikes),
              updatedAt: new Date(),
            },
          })
          .returning()
      );
      res.json({ prefs });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

// ==========================================
// ADMIN COMMUNITIES ROUTER (/api/communities/*)
// ==========================================
export function createCommunitiesAdminRouter(
  apiRateLimit: (req: Request, res: Response, next: NextFunction) => void | Promise<void>
) {
  const router = Router();
  router.use(apiRateLimit, requireAuth);

  router.get('/communities/overview', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const data = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const comms = await tx.select().from(communities).where(and(eq(communities.workspaceId, auth.workspaceId), isNull(communities.deletedAt))).orderBy(desc(communities.createdAt));
        const spaces = await tx.select().from(communitySpaces).where(eq(communitySpaces.workspaceId, auth.workspaceId)).orderBy(asc(communitySpaces.position));
        const members = await tx.select().from(communityMembers).where(eq(communityMembers.workspaceId, auth.workspaceId)).orderBy(desc(communityMembers.xpTotal));
        const reports = await tx.select().from(moderationReports).where(eq(moderationReports.workspaceId, auth.workspaceId)).orderBy(desc(moderationReports.createdAt));
        const offers = await tx.select({ id: lmsOffers.id, title: lmsOffers.title }).from(lmsOffers).where(and(eq(lmsOffers.workspaceId, auth.workspaceId), isNull(lmsOffers.deletedAt)));
        const courses = await tx.select({ id: lmsProducts.id, title: lmsProducts.title, minCommunityLevel: lmsProducts.minCommunityLevel }).from(lmsProducts).where(and(eq(lmsProducts.workspaceId, auth.workspaceId), isNull(lmsProducts.deletedAt)));
        return { comms, spaces, members, reports, offers, courses };
      });
      res.json({
        communities: data.comms.map((c) => ({
          ...c,
          spaces: data.spaces.filter((s) => s.communityId === c.id),
          memberCount: data.members.filter((m) => m.communityId === c.id).length,
        })),
        members: data.members,
        reports: data.reports,
        offers: data.offers,
        courses: data.courses,
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/communities', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const parsed = createCommunitySchema.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid community payload.' }); return; }
      const d = parsed.data;
      const slug = `${slugify(d.name, 'community')}-${crypto.randomBytes(2).toString('hex')}`;

      const created = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [comm] = await tx
          .insert(communities)
          .values({
            workspaceId: auth.workspaceId,
            slug,
            name: d.name,
            description: d.description,
            xpPerLike: d.xpPerLike,
            xpPerPost: d.xpPerPost,
            xpPerComment: d.xpPerComment,
            profanityWordsJson: d.profanityWords,
            spamRatePerMin: d.spamRatePerMin,
            maxLinksPerPost: d.maxLinksPerPost,
          })
          .returning();

        const defaults = [
          { slug: 'announcements', name: 'Announcements', icon: '📢', visibility: 'read_only' as const, position: 0 },
          { slug: 'general', name: 'General', icon: '💬', visibility: 'public' as const, position: 1 },
          { slug: 'wins', name: 'Wins', icon: '🏆', visibility: 'public' as const, position: 2 },
          { slug: 'qa', name: 'Q&A', icon: '❓', visibility: 'public' as const, position: 3 },
        ];
        for (const s of defaults) {
          await tx.insert(communitySpaces).values({ workspaceId: auth.workspaceId, communityId: comm.id, ...s });
        }
        if (d.vipOfferId) {
          await tx.insert(communitySpaces).values({
            workspaceId: auth.workspaceId,
            communityId: comm.id,
            slug: 'vip',
            name: 'VIP Lounge',
            icon: '🔒',
            visibility: 'offer_gated',
            requiredOfferId: d.vipOfferId,
            position: 4,
          });
        }
        return comm;
      });
      res.status(201).json({ community: created });
    } catch (err) {
      next(err);
    }
  });

  router.post('/communities/:communityId/spaces', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const communityId = parseUuid(req.params.communityId);
      if (!communityId) { res.status(400).json({ error: 'Invalid community ID.' }); return; }
      const parsed = createSpaceSchema.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid space payload.' }); return; }
      const slug = `${slugify(parsed.data.name, 'space')}-${crypto.randomBytes(2).toString('hex')}`;
      const [space] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .insert(communitySpaces)
          .values({
            workspaceId: auth.workspaceId,
            communityId,
            slug,
            name: parsed.data.name,
            description: parsed.data.description,
            icon: parsed.data.icon,
            visibility: parsed.data.visibility,
            requiredOfferId: parsed.data.requiredOfferId ?? null,
            position: parsed.data.position,
          })
          .returning()
      );
      res.status(201).json({ space });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/communities/members/:memberId/moderate', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const memberId = parseUuid(req.params.memberId);
      if (!memberId) { res.status(400).json({ error: 'Invalid member ID.' }); return; }
      const status = (['active', 'muted', 'suspended', 'banned'].includes(String(req.body?.status)) ? String(req.body.status) : 'active') as
        | 'active'
        | 'muted'
        | 'suspended'
        | 'banned';
      const mutedUntil = status === 'muted' ? new Date(Date.now() + Number(req.body?.mutedMinutes || 60) * 60_000) : null;
      const [updated] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .update(communityMembers)
          .set({ status, mutedUntil, updatedAt: new Date() })
          .where(and(eq(communityMembers.id, memberId), eq(communityMembers.workspaceId, auth.workspaceId)))
          .returning()
      );
      if (!updated) { res.status(404).json({ error: 'Member not found.' }); return; }
      res.json({ member: updated });
    } catch (err) {
      next(err);
    }
  });

  router.post('/communities/reports/:reportId/resolve', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const reportId = parseUuid(req.params.reportId);
      const action = String(req.body?.action || 'dismiss'); // hide_post | delete_post | hide_comment | mute_member | ban_member | dismiss
      if (!reportId) { res.status(400).json({ error: 'Invalid report ID.' }); return; }

      const updated = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [rep] = await tx.select().from(moderationReports).where(and(eq(moderationReports.id, reportId), eq(moderationReports.workspaceId, auth.workspaceId))).limit(1);
        if (!rep) return null;

        if (rep.targetType === 'post' && (action === 'hide_post' || action === 'delete_post')) {
          await tx.update(posts).set({ status: action === 'delete_post' ? 'deleted' : 'hidden', updatedAt: new Date() }).where(eq(posts.id, rep.targetId));
        } else if (rep.targetType === 'comment' && (action === 'hide_comment' || action === 'delete_comment')) {
          await tx.update(comments).set({ status: action === 'delete_comment' ? 'deleted' : 'hidden', updatedAt: new Date() }).where(eq(comments.id, rep.targetId));
        } else if (action === 'mute_member' || action === 'ban_member') {
          await tx
            .update(communityMembers)
            .set({ status: action === 'ban_member' ? 'banned' : 'muted', updatedAt: new Date() })
            .where(and(eq(communityMembers.communityId, rep.communityId), eq(communityMembers.userId, rep.targetId)));
        }

        const [done] = await tx
          .update(moderationReports)
          .set({
            status: action === 'dismiss' ? 'dismissed' : 'resolved',
            actionTaken: action,
            resolvedByUserId: auth.userId,
            resolvedAt: new Date(),
          })
          .where(eq(moderationReports.id, reportId))
          .returning();
        return done;
      });
      if (!updated) { res.status(404).json({ error: 'Report not found.' }); return; }
      res.json({ report: updated });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
