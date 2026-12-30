import 'dotenv/config';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { closeDb, getSystemDb, withTenantDb } from '../server/src/db/index.js';
import {
  a2pRegistrations,
  agencies,
  consentRecords,
  contacts,
  conversations,
  messages,
  smsKeywords,
  smsNumbers,
  usageLedger,
  users,
  workspaceMemberships,
  workspaces,
} from '../server/src/db/schema.js';
import { hashPassword } from '../server/src/crypto.js';
import { createApp } from '../server/src/app.js';
import { clearDevSinkSms, computeTwilioSignature, getDevSinkSms } from '../server/src/sms/twilio.js';
import { creditWorkspaceWallet, getWalletBalanceMicros, sendCompliantSms } from '../server/src/sms/service.js';
import { closeRedis } from '../server/src/redis.js';
import { closeQueue } from '../server/src/queue.js';

const HAS_DB = Boolean(process.env.DATABASE_URL && process.env.REDIS_URL);

test(
  'Step 8 SMS/MMS: RLS (5 tables), append-only ledger, atomic concurrent wallet debit, STOP/START compliance & signed Twilio webhooks',
  { skip: !HAS_DB ? 'DATABASE_URL or REDIS_URL not configured' : false },
  async () => {
    const sysDb = getSystemDb();
    const runTag = crypto.randomBytes(4).toString('hex');
    const twToken = `twtok_${runTag}`;
    const prevTw = process.env.TWILIO_AUTH_TOKEN;
    process.env.TWILIO_AUTH_TOKEN = twToken;
    clearDevSinkSms();

    let agencyAId = '';
    let agencyBId = '';
    let userAId = '';
    let userBId = '';
    let server: ReturnType<ReturnType<typeof createApp>['listen']> | null = null;

    try {
      const [agA] = await sysDb.insert(agencies).values({ name: `S8 Ag A ${runTag}`, slug: `s8-ag-a-${runTag}` }).returning();
      const [agB] = await sysDb.insert(agencies).values({ name: `S8 Ag B ${runTag}`, slug: `s8-ag-b-${runTag}` }).returning();
      agencyAId = agA.id;
      agencyBId = agB.id;
      const [wsA] = await sysDb.insert(workspaces).values({ agencyId: agA.id, name: 'S8 WS A', slug: `s8-ws-a-${runTag}` }).returning();
      const [wsB] = await sysDb.insert(workspaces).values({ agencyId: agB.id, name: 'S8 WS B', slug: `s8-ws-b-${runTag}` }).returning();
      const pw = `Step8Test_${runTag}!`;
      const [uA] = await sysDb.insert(users).values({ email: `s8-a-${runTag}@example.test`, passwordHash: hashPassword(pw), fullName: 'S8 A' }).returning();
      const [uB] = await sysDb.insert(users).values({ email: `s8-b-${runTag}@example.test`, passwordHash: hashPassword(pw), fullName: 'S8 B' }).returning();
      userAId = uA.id;
      userBId = uB.id;
      await sysDb.insert(workspaceMemberships).values([
        { workspaceId: wsA.id, userId: uA.id, role: 'owner' },
        { workspaceId: wsB.id, userId: uB.id, role: 'owner' },
      ]);

      // Seed Workspace B rows across all 5 Step 8 tables & verify RLS isolation
      const bIds = await withTenantDb({ userId: uB.id, workspaceId: wsB.id }, async (tx) => {
        const [sn] = await tx.insert(smsNumbers).values({ workspaceId: wsB.id, phoneE164: `+15129${Math.floor(100000 + Math.random() * 899999)}` }).returning();
        const [a2] = await tx.insert(a2pRegistrations).values({ workspaceId: wsB.id, brandName: 'B Brand' }).returning();
        const [kw] = await tx.insert(smsKeywords).values({ workspaceId: wsB.id, keyword: 'PROMOB', action: 'auto_reply', replyBody: 'hi' }).returning();
        const [cr] = await tx.insert(consentRecords).values({ workspaceId: wsB.id, phoneE164: '+15125550109', consentStatus: 'granted', consentSource: 'web' }).returning();
        const [ul] = await tx.insert(usageLedger).values({ workspaceId: wsB.id, entryType: 'credit', amountMicros: 100000, balanceAfterMicros: 100000, unit: 'topup' }).returning();
        return { sn, a2, kw, cr, ul };
      });
      await withTenantDb({ userId: uA.id, workspaceId: wsA.id }, async (tx) => {
        assert.equal((await tx.select().from(smsNumbers).where(eq(smsNumbers.id, bIds.sn.id))).length, 0);
        assert.equal((await tx.select().from(a2pRegistrations).where(eq(a2pRegistrations.id, bIds.a2.id))).length, 0);
        assert.equal((await tx.select().from(smsKeywords).where(eq(smsKeywords.id, bIds.kw.id))).length, 0);
        assert.equal((await tx.select().from(consentRecords).where(eq(consentRecords.id, bIds.cr.id))).length, 0);
        assert.equal((await tx.select().from(usageLedger).where(eq(usageLedger.id, bIds.ul.id))).length, 0);
      });

      // Verify append-only trigger blocks UPDATE on usage_ledger!
      await assert.rejects(
        () => sysDb.update(usageLedger).set({ description: 'tamper' }).where(eq(usageLedger.id, bIds.ul.id)),
        /append-only/i
      );

      // 1. Atomic concurrent wallet debit test: credit exactly 2 SMS segments ($0.0158 = 15800 micros) -> fire 3 concurrent sends!
      await creditWorkspaceWallet({ actorUserId: uA.id, workspaceId: wsA.id, amountMicros: 15_800, description: 'Exact 2 segs' });
      const results = await Promise.allSettled([
        sendCompliantSms({ actorUserId: uA.id, workspaceId: wsA.id, toPhone: '+15125550111', body: 'Msg 1', bypassQuietHours: true }),
        sendCompliantSms({ actorUserId: uA.id, workspaceId: wsA.id, toPhone: '+15125550112', body: 'Msg 2', bypassQuietHours: true }),
        sendCompliantSms({ actorUserId: uA.id, workspaceId: wsA.id, toPhone: '+15125550113', body: 'Msg 3', bypassQuietHours: true }),
      ]);
      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      assert.equal(fulfilled.length, 2, 'Expected exactly 2 concurrent sends to succeed');
      assert.equal(rejected.length, 1, 'Expected 3rd concurrent send to fail with insufficient balance');
      assert.equal(await getWalletBalanceMicros(uA.id, wsA.id), 0);

      // Top up $1.00 for webhook/DND tests
      await creditWorkspaceWallet({ actorUserId: uA.id, workspaceId: wsA.id, amountMicros: 1_000_000 });

      const app = createApp();
      server = app.listen(0, '127.0.0.1');
      await new Promise<void>((resolve) => server!.once('listening', () => resolve()));
      const port = (server.address() as { port: number }).port;
      const base = `http://127.0.0.1:${port}`;
      const loginRes = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: `s8-a-${runTag}@example.test`, password: pw }),
      });
      const cookie = (loginRes.headers.getSetCookie?.() || []).find((c) => c.startsWith('lp_session='))?.split(';')[0] || '';
      const reqA = async (p: string, method = 'GET', body?: unknown) => {
        const r = await fetch(`${base}${p}`, {
          method,
          headers: { Cookie: cookie, ...(body ? { 'Content-Type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined,
        });
        return { status: r.status, body: (await r.json()) as Record<string, any> };
      };

      // 2. Provision SMS number + US A2P + India TRAI DLT registration
      const buyPhone = `+15128${Math.floor(100000 + Math.random() * 899999)}`;
      const bought = await reqA('/api/sms/numbers/buy', 'POST', { phoneE164: buyPhone, numberType: 'local' });
      assert.equal(bought.status, 201);
      const a2p = await reqA('/api/sms/a2p', 'POST', {
        region: 'IN', brandName: 'LeadPulse India', dltEntityId: '120115999', dltHeaderId: 'LPULSE', dltTemplateId: '120716000',
      });
      assert.equal(a2p.status, 201);

      // 3. Signed Twilio inbound webhook: reject bad sig (403)
      const inUrl = `${base}/api/webhooks/twilio/inbound`;
      const stopParams = { From: '+15125550199', To: buyPhone, Body: 'STOP', MessageSid: `SM_stop_${runTag}`, NumMedia: '0' };
      const badTw = await fetch(inUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'x-twilio-signature': 'bad==' },
        body: new URLSearchParams(stopParams).toString(),
      });
      assert.equal(badTw.status, 403);

      // Valid STOP webhook -> sets dnd_sms=true + revoked consent + TwiML reply + syncs into Inbox!
      const stopRes = await fetch(inUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'x-twilio-signature': computeTwilioSignature(twToken, inUrl, stopParams),
        },
        body: new URLSearchParams(stopParams).toString(),
      });
      assert.equal(stopRes.status, 200);
      const stopXml = await stopRes.text();
      assert.ok(stopXml.includes('unsubscribed'));

      const [ctAfterStop] = await withTenantDb({ userId: uA.id, workspaceId: wsA.id }, (tx) =>
        tx.select().from(contacts).where(eq(contacts.phoneE164, '+15125550199')).limit(1)
      );
      assert.equal(ctAfterStop.dndSms, true);

      // Sending outbound SMS to opted-out contact MUST fail!
      await assert.rejects(
        () => sendCompliantSms({ actorUserId: uA.id, workspaceId: wsA.id, toPhone: '+15125550199', contactId: ctAfterStop.id, body: 'Should block', bypassQuietHours: true }),
        /opted out|dnd_sms/i
      );

      // START webhook clears dnd_sms=false!
      const startParams = { From: '+15125550199', To: buyPhone, Body: 'START', MessageSid: `SM_start_${runTag}`, NumMedia: '0' };
      const startRes = await fetch(inUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'x-twilio-signature': computeTwilioSignature(twToken, inUrl, startParams),
        },
        body: new URLSearchParams(startParams).toString(),
      });
      assert.equal(startRes.status, 200);
      const [ctAfterStart] = await withTenantDb({ userId: uA.id, workspaceId: wsA.id }, (tx) =>
        tx.select().from(contacts).where(eq(contacts.id, ctAfterStop.id)).limit(1)
      );
      assert.equal(ctAfterStart.dndSms, false);

      // Status webhook updates message status -> 'delivered'
      const stUrl = `${base}/api/webhooks/twilio/status`;
      const stParams = { MessageSid: `SM_start_${runTag}`, MessageStatus: 'delivered' };
      const stRes = await fetch(stUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'x-twilio-signature': computeTwilioSignature(twToken, stUrl, stParams),
        },
        body: new URLSearchParams(stParams).toString(),
      });
      assert.equal(stRes.status, 204);
      const [smsConv] = await withTenantDb({ userId: uA.id, workspaceId: wsA.id }, (tx) =>
        tx.select().from(conversations).where(eq(conversations.channel, 'sms')).limit(1)
      );
      assert.ok(smsConv);
      const smsMsgs = await withTenantDb({ userId: uA.id, workspaceId: wsA.id }, (tx) =>
        tx.select().from(messages).where(eq(messages.conversationId, smsConv.id))
      );
      assert.ok(smsMsgs.some((m) => m.providerMsgId === `SM_start_${runTag}` && m.status === 'delivered'));
      assert.ok(getDevSinkSms().length >= 2);
    } finally {
      clearDevSinkSms();
      if (prevTw === undefined) delete process.env.TWILIO_AUTH_TOKEN;
      else process.env.TWILIO_AUTH_TOKEN = prevTw;
      if (server) {
        server.closeAllConnections?.();
        server.close();
      }
      await sysDb.transaction(async (tx) => {
        await tx.execute(sql`ALTER TABLE lp_v2.activities DISABLE TRIGGER activities_immutable_trg`);
        await tx.execute(sql`ALTER TABLE lp_v2.usage_ledger DISABLE TRIGGER usage_ledger_immutable_trg`);
        if (agencyAId) await tx.delete(agencies).where(eq(agencies.id, agencyAId));
        if (agencyBId) await tx.delete(agencies).where(eq(agencies.id, agencyBId));
        if (userAId) await tx.delete(users).where(eq(users.id, userAId));
        if (userBId) await tx.delete(users).where(eq(users.id, userBId));
        await tx.execute(sql`ALTER TABLE lp_v2.usage_ledger ENABLE TRIGGER usage_ledger_immutable_trg`);
        await tx.execute(sql`ALTER TABLE lp_v2.activities ENABLE TRIGGER activities_immutable_trg`);
      }).catch(() => undefined);
      await Promise.all([closeQueue(), closeRedis(), closeDb()]);
    }
  }
);
