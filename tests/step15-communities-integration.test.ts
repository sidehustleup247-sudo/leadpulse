import 'dotenv/config';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import WebSocket from 'ws';
import { eq } from 'drizzle-orm';
import { closeDb, getSystemDb, withTenantDb } from '../server/src/db/index.js';
import {
  agencies,
  comments,
  communities,
  communityEvents,
  communityMembers,
  communitySpaces,
  eventRsvps,
  moderationReports,
  notificationPrefs,
  posts,
  reactions,
  users,
  workspaceMemberships,
  workspaces,
  xpEvents,
} from '../server/src/db/schema.js';
import { hashPassword } from '../server/src/crypto.js';
import { createApp } from '../server/src/app.js';
import { attachInboxWebSocket } from '../server/src/inbox/ws-hub.js';
import { closeRedis } from '../server/src/redis.js';
import { closeQueue } from '../server/src/queue.js';

const HAS_DB = Boolean(process.env.DATABASE_URL && process.env.REDIS_URL);

test(
  'Step 15 Communities: RLS (11 tables), offer gating, live WS sync & isolation, XP level unlock into Courses, FTS, events/.ics & moderation',
  { skip: !HAS_DB ? 'DATABASE_URL or REDIS_URL not configured' : false },
  async () => {
    const sysDb = getSystemDb();
    const runTag = crypto.randomBytes(4).toString('hex');
    let agencyAId = '';
    let agencyBId = '';
    let userAId = '';
    let userBId = '';
    let memberAId = '';
    let server: ReturnType<ReturnType<typeof createApp>['listen']> | null = null;
    const sockets: WebSocket[] = [];

    try {
      const [agA] = await sysDb.insert(agencies).values({ name: `S15 Ag A ${runTag}`, slug: `s15-ag-a-${runTag}` }).returning();
      const [agB] = await sysDb.insert(agencies).values({ name: `S15 Ag B ${runTag}`, slug: `s15-ag-b-${runTag}` }).returning();
      agencyAId = agA.id;
      agencyBId = agB.id;
      const [wsA] = await sysDb.insert(workspaces).values({ agencyId: agA.id, name: 'S15 WS A', slug: `s15-ws-a-${runTag}` }).returning();
      const [wsB] = await sysDb.insert(workspaces).values({ agencyId: agB.id, name: 'S15 WS B', slug: `s15-ws-b-${runTag}` }).returning();
      const pw = `Step15Test_${runTag}!`;
      const [uA] = await sysDb.insert(users).values({ email: `s15-a-${runTag}@example.test`, passwordHash: hashPassword(pw), fullName: 'Owner A' }).returning();
      const [uB] = await sysDb.insert(users).values({ email: `s15-b-${runTag}@example.test`, passwordHash: hashPassword(pw), fullName: 'Owner B' }).returning();
      const [mA] = await sysDb.insert(users).values({ email: `s15-mem-${runTag}@example.test`, passwordHash: hashPassword(pw), fullName: 'Member A' }).returning();
      userAId = uA.id;
      userBId = uB.id;
      memberAId = mA.id;
      await sysDb.insert(workspaceMemberships).values([
        { workspaceId: wsA.id, userId: uA.id, role: 'owner' },
        { workspaceId: wsB.id, userId: uB.id, role: 'owner' },
        { workspaceId: wsA.id, userId: mA.id, role: 'portal_member' },
      ]);

      const app = createApp();
      server = app.listen(0, '127.0.0.1');
      attachInboxWebSocket(server);
      await new Promise<void>((r) => server!.once('listening', r));
      const { port } = server.address() as { port: number };
      const base = `http://127.0.0.1:${port}`;
      const wsBase = `ws://127.0.0.1:${port}`;

      const login = async (email: string) => {
        const r = await fetch(`${base}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password: pw }),
        });
        return r.headers.get('set-cookie')!.split(';')[0];
      };
      const cookieA = await login(uA.email);
      const cookieB = await login(uB.email);
      const cookieMemA = await login(mA.email);

      // 1. Setup Step 14 LMS Course (level-gated minCommunityLevel=2!) + VIP Offer
      const cRes = await fetch(`${base}/api/lms/products`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ title: `Level 2 Course ${runTag}` }),
      });
      const { product: course } = (await cRes.json()) as { product: { id: string } };
      await fetch(`${base}/api/lms/products/${course.id}/level-gate`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ minCommunityLevel: 2 }),
      });

      const oRes = await fetch(`${base}/api/lms/offers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ title: `VIP Bundle ${runTag}`, priceCents: 9900, lmsProductIds: [course.id] }),
      });
      const { offer: vipOffer } = (await oRes.json()) as { offer: { id: string } };

      // 2. Create Community w/ profanity filter, max 2 links, XP 5/like, 10/post & VIP offer_gated space
      const commRes = await fetch(`${base}/api/communities`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({
          name: `Builders Hub ${runTag}`,
          xpPerLike: 5,
          xpPerPost: 10,
          profanityWords: ['scammy'],
          maxLinksPerPost: 2,
          vipOfferId: vipOffer.id,
        }),
      });
      assert.equal(commRes.status, 201);
      const { community: comm } = (await commRes.json()) as { community: { id: string } };

      const listRes = await fetch(`${base}/api/portal/communities`, { headers: { Cookie: cookieMemA } });
      const listJson = (await listRes.json()) as {
        communities: Array<{ id: string; spaces: Array<{ id: string; slug: string; visibility: string; locked: boolean }> }>;
      };
      const spaces = listJson.communities[0].spaces;
      const announceSpace = spaces.find((s) => s.slug === 'announcements')!;
      const generalSpace = spaces.find((s) => s.slug === 'general')!;
      const vipSpace = spaces.find((s) => s.slug === 'vip')!;
      assert.equal(vipSpace.locked, true);

      // 3. Verify offer gating (403 before grant), read_only space (403 for member), profanity & link limit (400)
      assert.equal(
        (await fetch(`${base}/api/portal/communities/${comm.id}/spaces/${vipSpace.id}/posts`, { headers: { Cookie: cookieMemA } })).status,
        403
      );
      assert.equal(
        (
          await fetch(`${base}/api/portal/communities/${comm.id}/spaces/${announceSpace.id}/posts`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: cookieMemA },
            body: JSON.stringify({ bodyText: 'Trying read only' }),
          })
        ).status,
        403
      );
      assert.equal(
        (
          await fetch(`${base}/api/portal/communities/${comm.id}/spaces/${generalSpace.id}/posts`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: cookieMemA },
            body: JSON.stringify({ bodyText: 'This is scammy content' }),
          })
        ).status,
        400
      );
      assert.equal(
        (
          await fetch(`${base}/api/portal/communities/${comm.id}/spaces/${generalSpace.id}/posts`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: cookieMemA },
            body: JSON.stringify({ bodyText: 'https://a.com https://b.com https://c.com' }),
          })
        ).status,
        400
      );

      // 4. Grant VIP offer -> VIP space unlocks, BUT Level 2 Course stays LOCKED (memberA is Level 1)!
      await fetch(`${base}/api/lms/offers/${vipOffer.id}/grant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ email: mA.email }),
      });
      assert.equal(
        (await fetch(`${base}/api/portal/communities/${comm.id}/spaces/${vipSpace.id}/posts`, { headers: { Cookie: cookieMemA } })).status,
        200
      );
      assert.equal(
        (await fetch(`${base}/api/portal/courses/${course.id}`, { headers: { Cookie: cookieMemA } })).status,
        403,
        'Member at Level 1 must NOT access Level-2-gated Course!'
      );

      // 5. Security: portal_member CANNOT connect to /ws/inbox!
      await assert.rejects(
        () =>
          new Promise<void>((resolve, reject) => {
            const badWs = new WebSocket(`${wsBase}/ws/inbox`, { headers: { Cookie: cookieMemA } });
            sockets.push(badWs);
            badWs.once('open', () => resolve());
            badWs.once('error', (err) => reject(err));
          })
      );

      // 6. Live /ws/community sync + cross-tenant isolation!
      const wsAMsgs: Array<Record<string, any>> = [];
      const wsBMsgs: Array<Record<string, any>> = [];
      const openWs = (cookie: string, bucket: Array<Record<string, any>>) =>
        new Promise<void>((resolve, reject) => {
          const s = new WebSocket(`${wsBase}/ws/community`, { headers: { Cookie: cookie } });
          sockets.push(s);
          s.on('message', (raw) => {
            const msg = JSON.parse(String(raw));
            if (msg.type !== 'connected') bucket.push(msg);
          });
          s.once('open', () => resolve());
          s.once('error', reject);
        });
      await openWs(cookieA, wsAMsgs);
      await openWs(cookieB, wsBMsgs);

      // Member A creates post w/ Poll + @mention -> gets +10 XP -> LEVELS UP TO LEVEL 2!
      const postRes = await fetch(`${base}/api/portal/communities/${comm.id}/spaces/${generalSpace.id}/posts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieMemA },
        body: JSON.stringify({
          title: `Milestone Launch ${runTag}`,
          bodyText: 'Shipped our funnel today! Thanks @owner',
          pollQuestion: 'Favorite feature?',
          pollOptions: ['Courses', 'Communities'],
        }),
      });
      assert.equal(postRes.status, 201);
      const { post } = (await postRes.json()) as { post: { id: string; pollJson: { options: Array<{ id: string }> } } };

      await new Promise((r) => setTimeout(r, 350));
      assert.ok(wsAMsgs.some((m) => m.type === 'community.post.created' && m.post?.id === post.id));
      assert.equal(wsBMsgs.length, 0, 'Workspace B MUST NOT receive Workspace A community events!');

      // 7. Step 14 Course is NOW UNLOCKED (Member A reached Level 2 via XP)!
      assert.equal(
        (await fetch(`${base}/api/portal/courses/${course.id}`, { headers: { Cookie: cookieMemA } })).status,
        200,
        'Member at Level 2 MUST unlock Level-2-gated Course!'
      );

      // 8. Vote on poll, nested comment, full-text search, emoji reaction (+5 XP to author!)
      const voteRes = await fetch(`${base}/api/portal/posts/${post.id}/vote`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieMemA },
        body: JSON.stringify({ optionId: post.pollJson.options[0].id }),
      });
      assert.equal(voteRes.status, 200);

      const c1 = (
        await (
          await fetch(`${base}/api/portal/posts/${post.id}/comments`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: cookieA },
            body: JSON.stringify({ bodyText: 'Awesome work!' }),
          })
        ).json()
      ) as { comment: { id: string } };
      await fetch(`${base}/api/portal/posts/${post.id}/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieMemA },
        body: JSON.stringify({ bodyText: 'Thank you!', parentCommentId: c1.comment.id }),
      });

      const rxRes = await fetch(`${base}/api/portal/reactions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ targetType: 'post', targetId: post.id, emoji: '🔥' }),
      });
      assert.equal(rxRes.status, 200);

      const ftsRes = await fetch(`${base}/api/portal/communities/${comm.id}/spaces/${generalSpace.id}/posts?q=Milestone`, {
        headers: { Cookie: cookieMemA },
      });
      const ftsJson = (await ftsRes.json()) as { posts: Array<{ id: string; comments: Array<{ replies: unknown[] }> }> };
      assert.equal(ftsJson.posts.length, 1);
      assert.equal(ftsJson.posts[0].comments[0].replies.length, 1);

      // 9. Leaderboards (7d, 30d, all) + Event + RSVP + .ics + Notification Prefs
      const lbRes = await fetch(`${base}/api/portal/communities/${comm.id}/leaderboard?period=7d`, { headers: { Cookie: cookieMemA } });
      const lb = (await lbRes.json()) as { leaderboard: Array<{ userId: string; xp: number; level: number }> };
      assert.ok(lb.leaderboard.some((r) => r.userId === memberAId && r.xp >= 15 && r.level >= 2));

      const evRes = await fetch(`${base}/api/portal/communities/${comm.id}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({
          title: 'Live Office Hours',
          startsAt: '2026-12-31T15:00:00.000Z',
          endsAt: '2026-12-31T16:00:00.000Z',
          timezone: 'America/New_York',
        }),
      });
      const { event: ev } = (await evRes.json()) as { event: { id: string } };
      assert.equal(
        (
          await fetch(`${base}/api/portal/events/${ev.id}/rsvp`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: cookieMemA },
            body: JSON.stringify({ status: 'going' }),
          })
        ).status,
        200
      );
      const icsRes = await fetch(`${base}/api/portal/events/${ev.id}/ics`);
      assert.equal(icsRes.status, 200);
      assert.match(icsRes.headers.get('content-type') || '', /text\/calendar/);

      const prefRes = await fetch(`${base}/api/portal/communities/${comm.id}/notification-prefs`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookieMemA },
        body: JSON.stringify({ emailDigest: 'instant', notifyReplies: true }),
      });
      assert.equal(prefRes.status, 200);

      // 10. Moderation: Report -> Hide Post -> Mute Member -> muted user gets 403!
      const repRes = await fetch(`${base}/api/portal/communities/${comm.id}/reports`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieMemA },
        body: JSON.stringify({ targetType: 'post', targetId: post.id, reason: 'Off-topic test' }),
      });
      const { report } = (await repRes.json()) as { report: { id: string } };
      await fetch(`${base}/api/communities/reports/${report.id}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ action: 'hide_post' }),
      });
      const afterHide = (await (await fetch(`${base}/api/portal/communities/${comm.id}/spaces/${generalSpace.id}/posts`, { headers: { Cookie: cookieMemA } })).json()) as { posts: unknown[] };
      assert.equal(afterHide.posts.length, 0);

      const [memRow] = await withTenantDb({ userId: uA.id, workspaceId: wsA.id }, (tx) =>
        tx.select().from(communityMembers).where(eq(communityMembers.userId, memberAId))
      );
      await fetch(`${base}/api/communities/members/${memRow.id}/moderate`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ status: 'muted', mutedMinutes: 30 }),
      });
      assert.equal(
        (
          await fetch(`${base}/api/portal/communities/${comm.id}/spaces/${generalSpace.id}/posts`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: cookieMemA },
            body: JSON.stringify({ bodyText: 'Should be blocked while muted' }),
          })
        ).status,
        403
      );

      // 11. Strict RLS isolation across ALL 11 Step 15 tables from Workspace B!
      const bCounts = await withTenantDb({ userId: uB.id, workspaceId: wsB.id }, async (tx) => ({
        comm: (await tx.select().from(communities)).length,
        sp: (await tx.select().from(communitySpaces)).length,
        mem: (await tx.select().from(communityMembers)).length,
        p: (await tx.select().from(posts)).length,
        c: (await tx.select().from(comments)).length,
        r: (await tx.select().from(reactions)).length,
        x: (await tx.select().from(xpEvents)).length,
        e: (await tx.select().from(communityEvents)).length,
        rv: (await tx.select().from(eventRsvps)).length,
        mr: (await tx.select().from(moderationReports)).length,
        np: (await tx.select().from(notificationPrefs)).length,
      }));
      assert.deepEqual(bCounts, { comm: 0, sp: 0, mem: 0, p: 0, c: 0, r: 0, x: 0, e: 0, rv: 0, mr: 0, np: 0 });
    } finally {
      for (const s of sockets) {
        try { s.close(); } catch {}
      }
      if (server) await new Promise<void>((r) => server!.close(() => r()));
      if (agencyAId) await sysDb.delete(agencies).where(eq(agencies.id, agencyAId));
      if (agencyBId) await sysDb.delete(agencies).where(eq(agencies.id, agencyBId));
      if (userAId) await sysDb.delete(users).where(eq(users.id, userAId));
      if (userBId) await sysDb.delete(users).where(eq(users.id, userBId));
      if (memberAId) await sysDb.delete(users).where(eq(users.id, memberAId));
      await closeQueue().catch(() => undefined);
      await closeRedis().catch(() => undefined);
      await closeDb().catch(() => undefined);
    }
  }
);
