import 'dotenv/config';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { WebSocket } from 'ws';
import { eq, sql } from 'drizzle-orm';
import { closeDb, getSystemDb, withTenantDb } from '../server/src/db/index.js';
import {
  agencies,
  chatWidgets,
  contacts,
  conversations,
  messages,
  snippets,
  users,
  workspaceMemberships,
  workspaces,
} from '../server/src/db/schema.js';
import { hashPassword } from '../server/src/crypto.js';
import { createApp } from '../server/src/app.js';
import { attachInboxWebSocket } from '../server/src/inbox/ws-hub.js';
import { closeRedis } from '../server/src/redis.js';
import { closeQueue } from '../server/src/queue.js';

const HAS_DB = Boolean(process.env.DATABASE_URL && process.env.REDIS_URL);

function openWs(url: string, headers?: Record<string, string>) {
  return new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function expectWsRejected(url: string, headers?: Record<string, string>) {
  return new Promise<number>((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once('unexpected-response', (_req, res) => {
      resolve(res.statusCode || 0);
      res.resume();
    });
    ws.once('open', () => {
      ws.close();
      reject(new Error('Expected WebSocket upgrade to be rejected'));
    });
    ws.once('error', () => resolve(401));
  });
}

test(
  'Step 6 Inbox & Web Chat: RLS (4 tables), live 2-way WS chat, internal note privacy, offline SMS handoff & cross-tenant WS isolation',
  { skip: !HAS_DB ? 'DATABASE_URL or REDIS_URL not configured' : false },
  async () => {
    const sysDb = getSystemDb();
    const runTag = crypto.randomBytes(4).toString('hex');
    let agencyAId = '';
    let agencyBId = '';
    let userAId = '';
    let userBId = '';
    let server: http.Server | null = null;
    const openSockets: WebSocket[] = [];

    try {
      const [agA] = await sysDb.insert(agencies).values({ name: `S6 Ag A ${runTag}`, slug: `s6-ag-a-${runTag}` }).returning();
      const [agB] = await sysDb.insert(agencies).values({ name: `S6 Ag B ${runTag}`, slug: `s6-ag-b-${runTag}` }).returning();
      agencyAId = agA.id;
      agencyBId = agB.id;
      const [wsA] = await sysDb.insert(workspaces).values({ agencyId: agA.id, name: 'S6 WS A', slug: `s6-ws-a-${runTag}` }).returning();
      const [wsB] = await sysDb.insert(workspaces).values({ agencyId: agB.id, name: 'S6 WS B', slug: `s6-ws-b-${runTag}` }).returning();
      const pw = `Step6Test_${runTag}!`;
      const [uA] = await sysDb.insert(users).values({ email: `s6-a-${runTag}@example.test`, passwordHash: hashPassword(pw), fullName: 'Agent A' }).returning();
      const [uB] = await sysDb.insert(users).values({ email: `s6-b-${runTag}@example.test`, passwordHash: hashPassword(pw), fullName: 'Agent B' }).returning();
      userAId = uA.id;
      userBId = uB.id;
      await sysDb.insert(workspaceMemberships).values([
        { workspaceId: wsA.id, userId: uA.id, role: 'owner' },
        { workspaceId: wsB.id, userId: uB.id, role: 'owner' },
      ]);

      // Seed Workspace B rows across all 4 Step 6 tables and verify RLS isolation from Workspace A
      const bIds = await withTenantDb({ userId: uB.id, workspaceId: wsB.id }, async (tx) => {
        const [wg] = await tx.insert(chatWidgets).values({ workspaceId: wsB.id, widgetKey: `wgt_b_${runTag}`, name: 'B Widget' }).returning();
        const [cv] = await tx.insert(conversations).values({ workspaceId: wsB.id, widgetId: wg.id, subject: 'Secret B Thread' }).returning();
        const [ms] = await tx.insert(messages).values({ workspaceId: wsB.id, conversationId: cv.id, body: 'Secret B msg' }).returning();
        const [sn] = await tx.insert(snippets).values({ workspaceId: wsB.id, shortcut: 'secretb', title: 'B Snip', body: 'B' }).returning();
        return { wg, cv, ms, sn };
      });
      await withTenantDb({ userId: uA.id, workspaceId: wsA.id }, async (tx) => {
        assert.equal((await tx.select().from(chatWidgets).where(eq(chatWidgets.id, bIds.wg.id))).length, 0);
        assert.equal((await tx.select().from(conversations).where(eq(conversations.id, bIds.cv.id))).length, 0);
        assert.equal((await tx.select().from(messages).where(eq(messages.id, bIds.ms.id))).length, 0);
        assert.equal((await tx.select().from(snippets).where(eq(snippets.id, bIds.sn.id))).length, 0);
      });

      // Launch Express + WebSocket hub on ephemeral port
      const app = createApp();
      server = app.listen(0, '127.0.0.1');
      await new Promise<void>((resolve) => server!.once('listening', () => resolve()));
      attachInboxWebSocket(server);
      const port = (server.address() as { port: number }).port;
      const base = `http://127.0.0.1:${port}`;
      const wsBase = `ws://127.0.0.1:${port}`;

      const login = async (email: string) => {
        const r = await fetch(`${base}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password: pw }),
        });
        return (r.headers.getSetCookie?.() || []).find((c) => c.startsWith('lp_session='))?.split(';')[0] || '';
      };
      const cookieA = await login(`s6-a-${runTag}@example.test`);
      const cookieB = await login(`s6-b-${runTag}@example.test`);

      const reqA = async (p: string, method = 'GET', body?: unknown) => {
        const r = await fetch(`${base}${p}`, {
          method,
          headers: { Cookie: cookieA, ...(body ? { 'Content-Type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined,
        });
        return { status: r.status, body: (await r.json()) as Record<string, any> };
      };

      // 1. Unauthenticated /ws/inbox MUST reject with 401
      const unauthStatus = await expectWsRejected(`${wsBase}/ws/inbox`);
      assert.equal(unauthStatus, 401);

      // 2. Get auto-created widget for Workspace A
      const wRes = await reqA('/api/chat-widgets');
      const widgetKey = wRes.body.widgets[0].widgetKey;

      // 3. Connect Agent A and Agent B WebSockets
      const agentAEvents: Array<Record<string, any>> = [];
      const agentBEvents: Array<Record<string, any>> = [];
      const wsAgentA = await openWs(`${wsBase}/ws/inbox`, { Cookie: cookieA });
      const wsAgentB = await openWs(`${wsBase}/ws/inbox`, { Cookie: cookieB });
      openSockets.push(wsAgentA, wsAgentB);
      wsAgentA.on('message', (d) => agentAEvents.push(JSON.parse(String(d))));
      wsAgentB.on('message', (d) => agentBEvents.push(JSON.parse(String(d))));

      // 4. Visitor starts live chat (upserts CRM Contact!)
      const sessRes = await (await fetch(`${base}/api/public/chat/${widgetKey}/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'live',
          name: 'Visitor Ada',
          email: `ada-chat-${runTag}@example.test`,
          initialMessage: 'Hello from visitor tab!',
        }),
      })).json() as Record<string, any>;
      assert.ok(sessRes.conversationId && sessRes.visitorToken);

      // Wrong visitorToken on /ws/chat MUST reject with 401
      const badVisStatus = await expectWsRejected(
        `${wsBase}/ws/chat?widgetKey=${widgetKey}&conversationId=${sessRes.conversationId}&visitorToken=wrong_tok`
      );
      assert.equal(badVisStatus, 401);

      // Connect real visitor WebSocket
      const visitorEvents: Array<Record<string, any>> = [];
      const wsVis = await openWs(
        `${wsBase}/ws/chat?widgetKey=${widgetKey}&conversationId=${sessRes.conversationId}&visitorToken=${sessRes.visitorToken}`
      );
      openSockets.push(wsVis);
      wsVis.on('message', (d) => visitorEvents.push(JSON.parse(String(d))));

      // 5. Agent A sends YELLOW INTERNAL NOTE with @mention -> MUST reach Agent A, MUST NEVER reach Visitor or Agent B!
      const noteRes = await reqA(`/api/inbox/conversations/${sessRes.conversationId}/messages`, 'POST', {
        body: 'Internal check with @agentb — do not quote yet',
        isInternal: true,
      });
      assert.equal(noteRes.status, 201);
      assert.deepEqual(noteRes.body.message.mentionsJson, ['agentb']);

      // 6. Agent A sends PUBLIC reply -> MUST reach Visitor & Agent A, MUST NEVER reach Agent B!
      const pubRes = await reqA(`/api/inbox/conversations/${sessRes.conversationId}/messages`, 'POST', {
        body: 'Hi Ada! Happy to help right now.',
        isInternal: false,
      });
      assert.equal(pubRes.status, 201);

      await new Promise((r) => setTimeout(r, 350));

      assert.ok(agentAEvents.some((e) => e.type === 'message.created' && e.message?.body?.includes('Internal check')));
      assert.ok(agentAEvents.some((e) => e.type === 'message.created' && e.message?.body?.includes('Hi Ada!')));
      assert.ok(visitorEvents.some((e) => e.type === 'message.created' && e.message?.body?.includes('Hi Ada!')));

      // SECURITY ASSERTIONS: zero internal note leakage & zero cross-tenant WS leakage!
      assert.equal(
        visitorEvents.some((e) => String(e.message?.body || '').includes('Internal check')),
        false,
        'CRITICAL: internal note leaked to visitor WebSocket!'
      );
      assert.equal(
        agentBEvents.some((e) => e.type === 'message.created' || e.type === 'conversation.updated'),
        false,
        'CRITICAL: Workspace A event leaked to Workspace B WebSocket!'
      );

      // HTTP visitor message history MUST also exclude internal notes!
      const visHist = await (await fetch(
        `${base}/api/public/chat/${widgetKey}/messages?conversationId=${sessRes.conversationId}&visitorToken=${sessRes.visitorToken}`
      )).json() as Record<string, any>;
      assert.equal(visHist.messages.some((m: any) => String(m.body).includes('Internal check')), false);
      assert.ok(visHist.messages.some((m: any) => String(m.body).includes('Hi Ada!')));

      // 7. Offline leave-phone SMS handoff mode upserts CRM Contact with E.164 phone!
      const offRes = await (await fetch(`${base}/api/public/chat/${widgetKey}/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'offline_phone', name: 'Offline Sam', phone: '(512) 555-0177', initialMessage: 'Please text me!' }),
      })).json() as Record<string, any>;
      assert.ok(offRes.contactId);
      const [sam] = await withTenantDb({ userId: uA.id, workspaceId: wsA.id }, (tx) =>
        tx.select().from(contacts).where(eq(contacts.id, offRes.contactId)).limit(1)
      );
      assert.equal(sam.phoneE164, '+15125550177');
    } finally {
      for (const s of openSockets) { try { s.terminate(); } catch {} }
      if (server) {
        server.closeAllConnections?.();
        server.close();
      }
      await sysDb.transaction(async (tx) => {
        await tx.execute(sql`ALTER TABLE lp_v2.activities DISABLE TRIGGER activities_immutable_trg`);
        if (agencyAId) await tx.delete(agencies).where(eq(agencies.id, agencyAId));
        if (agencyBId) await tx.delete(agencies).where(eq(agencies.id, agencyBId));
        if (userAId) await tx.delete(users).where(eq(users.id, userAId));
        if (userBId) await tx.delete(users).where(eq(users.id, userBId));
        await tx.execute(sql`ALTER TABLE lp_v2.activities ENABLE TRIGGER activities_immutable_trg`);
      }).catch(() => undefined);
      await Promise.all([closeQueue(), closeRedis(), closeDb()]);
    }
  }
);
