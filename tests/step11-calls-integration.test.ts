import 'dotenv/config';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { closeDb, getSystemDb, withTenantDb } from '../server/src/db/index.js';
import {
  agencies,
  callRecordings,
  calls,
  callTranscripts,
  conversations,
  dniSessions,
  ivrFlows,
  numberPools,
  phoneNumbers,
  users,
  workflows,
  workspaceMemberships,
  workspaces,
} from '../server/src/db/schema.js';
import { hashPassword } from '../server/src/crypto.js';
import { createApp } from '../server/src/app.js';
import { computeTwilioSignature } from '../server/src/sms/twilio.js';
import { setGoogleAdsUploaderForTests } from '../server/src/calls/voice-adapter.js';
import { processDomainEventForWorkflows } from '../server/src/workflows/runner.js';
import { domainEvents } from '../server/src/events.js';
import { closeRedis } from '../server/src/redis.js';
import { closeQueue } from '../server/src/queue.js';

const HAS_DB = Boolean(process.env.DATABASE_URL && process.env.REDIS_URL);

test(
  'Step 11 Call Tracking: RLS (7 tables), DNI lease/correlation, signed voice webhooks, dual recording + Google Ads hook & missed-call text-back',
  { skip: !HAS_DB ? 'DATABASE_URL or REDIS_URL not configured' : false },
  async () => {
    const sysDb = getSystemDb();
    const runTag = crypto.randomBytes(4).toString('hex');
    const twToken = `vtok_${runTag}`;
    const prevTw = process.env.TWILIO_AUTH_TOKEN;
    const prevBase = process.env.TWILIO_WEBHOOK_BASE_URL;
    process.env.TWILIO_AUTH_TOKEN = twToken;

    let agencyAId = '';
    let agencyBId = '';
    let userAId = '';
    let userBId = '';
    let server: ReturnType<ReturnType<typeof createApp>['listen']> | null = null;
    let uploadedGclid = '';

    setGoogleAdsUploaderForTests(async ({ gclid }) => {
      uploadedGclid = gclid;
      return { uploaded: true, status: 'uploaded_test' };
    });

    try {
      const [agA] = await sysDb.insert(agencies).values({ name: `S11 Ag A ${runTag}`, slug: `s11-ag-a-${runTag}` }).returning();
      const [agB] = await sysDb.insert(agencies).values({ name: `S11 Ag B ${runTag}`, slug: `s11-ag-b-${runTag}` }).returning();
      agencyAId = agA.id;
      agencyBId = agB.id;
      const [wsA] = await sysDb.insert(workspaces).values({ agencyId: agA.id, name: 'S11 WS A', slug: `s11-ws-a-${runTag}` }).returning();
      const [wsB] = await sysDb.insert(workspaces).values({ agencyId: agB.id, name: 'S11 WS B', slug: `s11-ws-b-${runTag}` }).returning();
      const pw = `Step11Test_${runTag}!`;
      const [uA] = await sysDb.insert(users).values({ email: `s11-a-${runTag}@example.test`, passwordHash: hashPassword(pw), fullName: 'S11 A' }).returning();
      const [uB] = await sysDb.insert(users).values({ email: `s11-b-${runTag}@example.test`, passwordHash: hashPassword(pw), fullName: 'S11 B' }).returning();
      userAId = uA.id;
      userBId = uB.id;
      await sysDb.insert(workspaceMemberships).values([
        { workspaceId: wsA.id, userId: uA.id, role: 'owner' },
        { workspaceId: wsB.id, userId: uB.id, role: 'owner' },
      ]);

      const app = createApp();
      server = app.listen(0, '127.0.0.1');
      await new Promise<void>((r) => server!.once('listening', r));
      const { port } = server.address() as { port: number };
      const base = `http://127.0.0.1:${port}`;
      process.env.TWILIO_WEBHOOK_BASE_URL = base;

      const loginA = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: uA.email, password: pw }),
      });
      const cookieA = loginA.headers.get('set-cookie')!.split(';')[0];

      // 1. Public lp-dni.js asset serves with cross-origin CORP header
      const dniScriptRes = await fetch(`${base}/lp-dni.js`);
      assert.equal(dniScriptRes.status, 200);
      assert.equal(dniScriptRes.headers.get('cross-origin-resource-policy'), 'cross-origin');

      // 2. Create IVR + Dynamic DNI Pool + 2 Tracking Numbers
      const ivrRes = await fetch(`${base}/api/calls/ivr`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({
          name: `Main IVR ${runTag}`,
          greetingText: 'Press 1 for Sales',
          menuOptions: [{ digit: '1', label: 'Sales', action: 'forward', target: '+15125550199' }],
        }),
      });
      assert.equal(ivrRes.status, 201);

      const poolRes = await fetch(`${base}/api/calls/pools`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({
          name: `Google Ads DNI ${runTag}`,
          poolType: 'dynamic',
          sourceLabel: 'Google Ads',
          swapTargetNumber: '(555) 000-1111',
          forwardToNumber: '+15125550199',
          whisperMessage: 'Lead from Google Ads',
          disclosureJurisdiction: 'all_party',
          recordingEnabled: true,
          recordingDisclosureEnabled: true,
        }),
      });
      assert.equal(poolRes.status, 201);
      const { pool } = (await poolRes.json()) as { pool: { id: string; poolKey: string } };

      const num1 = `+1512${String(Math.floor(1000000 + Math.random() * 8999999))}`;
      const num2 = `+1512${String(Math.floor(1000000 + Math.random() * 8999999))}`;
      for (const phoneE164 of [num1, num2]) {
        const buyRes = await fetch(`${base}/api/calls/numbers/buy`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({ phoneE164, poolId: pool.id, numberType: 'local' }),
        });
        assert.equal(buyRes.status, 201);
      }

      // 3. DNI Lease Assignment & Heartbeat (distinct visitors get distinct pool numbers; repeat visitor reuses!)
      const l1Res = await fetch(`${base}/api/dni/assign`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          poolKey: pool.poolKey,
          utmSource: 'google',
          utmCampaign: 'solar-q1',
          gclid: `GCLID_${runTag}`,
          landingUrl: 'https://example.com/solar?gclid=test',
        }),
      });
      assert.equal(l1Res.status, 200);
      const l1 = (await l1Res.json()) as { sessionToken: string; assignedPhone: string; reused: boolean };
      assert.equal(l1.reused, false);

      const l2Res = await fetch(`${base}/api/dni/assign`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ poolKey: pool.poolKey, utmCampaign: 'meta-retarget' }),
      });
      const l2 = (await l2Res.json()) as { assignedPhone: string };
      assert.notEqual(l1.assignedPhone, l2.assignedPhone, '2 concurrent visitors must get distinct pool numbers');

      const reuseRes = await fetch(`${base}/api/dni/assign`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ poolKey: pool.poolKey, existingSessionToken: l1.sessionToken }),
      });
      const reused = (await reuseRes.json()) as { assignedPhone: string; reused: boolean };
      assert.equal(reused.reused, true);
      assert.equal(reused.assignedPhone, l1.assignedPhone);

      const hbRes = await fetch(`${base}/api/dni/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionToken: l1.sessionToken }),
      });
      assert.equal(hbRes.status, 200);

      // 4. Signed voice webhook rejects bad signature (403)
      const callSid = `CA_test_${runTag}`;
      const inboundParams = { CallSid: callSid, From: '+15125550142', To: l1.assignedPhone };
      const badSigRes = await fetch(`${base}/api/webhooks/voice/inbound`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': 'bad' },
        body: new URLSearchParams(inboundParams).toString(),
      });
      assert.equal(badSigRes.status, 403);

      // Properly signed inbound webhook correlates DNI session + returns disclosure/dual-rec TwiML!
      const inboundUrl = `${base}/api/webhooks/voice/inbound`;
      const inboundRes = await fetch(inboundUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Twilio-Signature': computeTwilioSignature(twToken, inboundUrl, inboundParams),
        },
        body: new URLSearchParams(inboundParams).toString(),
      });
      assert.equal(inboundRes.status, 200);
      const twimlXml = await inboundRes.text();
      assert.ok(twimlXml.includes('record-from-answer-dual'));
      assert.ok(twimlXml.includes('may be recorded'));
      assert.ok(twimlXml.includes('/api/webhooks/voice/whisper'));

      const [callRow] = await withTenantDb({ userId: uA.id, workspaceId: wsA.id }, (tx) =>
        tx.select().from(calls).where(eq(calls.providerCallSid, callSid))
      );
      assert.ok(callRow);
      assert.equal(callRow.attributionJson.utmCampaign, 'solar-q1');
      assert.equal(callRow.attributionJson.gclid, `GCLID_${runTag}`);
      assert.equal(callRow.disclosurePlayed, true);

      // Verify Inbox thread created for call
      const callConvs = await withTenantDb({ userId: uA.id, workspaceId: wsA.id }, (tx) =>
        tx.select().from(conversations).where(eq(conversations.channel, 'call'))
      );
      assert.equal(callConvs.length, 1);

      // 5. Signed recording callback + transcription/sentiment + Google Ads upload hook
      const recUrl = `${base}/api/webhooks/voice/recording`;
      const recParams = { CallSid: callSid, RecordingSid: `RE_${runTag}`, RecordingChannels: '2', RecordingDuration: '45' };
      const recRes = await fetch(recUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Twilio-Signature': computeTwilioSignature(twToken, recUrl, recParams),
        },
        body: new URLSearchParams(recParams).toString(),
      });
      assert.equal(recRes.status, 204);

      const trRes = await fetch(`${base}/api/calls/${callRow.id}/transcribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ transcriptText: 'Great, please send a quote and schedule an appointment tomorrow.' }),
      });
      assert.equal(trRes.status, 200);
      const { transcript } = (await trRes.json()) as { transcript: { sentiment: string } };
      assert.equal(transcript.sentiment, 'positive');
      assert.equal(uploadedGclid, `GCLID_${runTag}`);

      // 6. Strict RLS Isolation across ALL 7 Step 11 tables
      await withTenantDb({ userId: uB.id, workspaceId: wsB.id }, async (tx) => {
        assert.equal((await tx.select().from(ivrFlows)).length, 0);
        assert.equal((await tx.select().from(numberPools)).length, 0);
        assert.equal((await tx.select().from(phoneNumbers)).length, 0);
        assert.equal((await tx.select().from(dniSessions)).length, 0);
        assert.equal((await tx.select().from(calls)).length, 0);
        assert.equal((await tx.select().from(callRecordings)).length, 0);
        assert.equal((await tx.select().from(callTranscripts)).length, 0);
      });

      // 7. 1-Click Install Missed-Call Text-Back workflow + verify `call.missed` emits on no-answer!
      const installRes = await fetch(`${base}/api/calls/install-missed-call-workflow`, {
        method: 'POST',
        headers: { Cookie: cookieA },
      });
      assert.equal(installRes.status, 201);
      const { workflow: mcWf } = (await installRes.json()) as { workflow: { id: string; status: string } };
      assert.equal(mcWf.status, 'published');

      let missedEventSeen = false;
      let missedEventPayload: import('../server/src/events.js').DomainEvent | null = null;
      domainEvents.on('call.missed', (evt) => {
        if (evt.workspaceId === wsA.id && evt.entityId === callRow.id) {
          missedEventSeen = true;
          missedEventPayload = evt;
        }
      });

      const statusUrl = `${base}/api/webhooks/voice/status`;
      const statusParams = { CallSid: callSid, DialCallStatus: 'no-answer', DialCallDuration: '0' };
      const statusRes = await fetch(statusUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Twilio-Signature': computeTwilioSignature(twToken, statusUrl, statusParams),
        },
        body: new URLSearchParams(statusParams).toString(),
      });
      assert.equal(statusRes.status, 200);
      assert.equal(missedEventSeen, true, 'no-answer status webhook must emit call.missed immediately');
      if (missedEventPayload) {
        await processDomainEventForWorkflows(missedEventPayload);
      }

      // Check installed workflow row exists under RLS
      const wfs = await withTenantDb({ userId: uA.id, workspaceId: wsA.id }, (tx) =>
        tx.select().from(workflows).where(eq(workflows.id, mcWf.id))
      );
      assert.equal(wfs.length, 1);
    } finally {
      setGoogleAdsUploaderForTests(null);
      if (prevTw === undefined) delete process.env.TWILIO_AUTH_TOKEN;
      else process.env.TWILIO_AUTH_TOKEN = prevTw;
      if (prevBase === undefined) delete process.env.TWILIO_WEBHOOK_BASE_URL;
      else process.env.TWILIO_WEBHOOK_BASE_URL = prevBase;
      if (server) {
        server.closeAllConnections?.();
        server.close();
      }
      await sysDb
        .transaction(async (tx) => {
          await tx.execute(sql`ALTER TABLE lp_v2.workflow_versions DISABLE TRIGGER workflow_versions_immutable_trg`);
          await tx.execute(sql`ALTER TABLE lp_v2.activities DISABLE TRIGGER activities_immutable_trg`);
          if (agencyAId) await tx.delete(agencies).where(eq(agencies.id, agencyAId));
          if (agencyBId) await tx.delete(agencies).where(eq(agencies.id, agencyBId));
          if (userAId) await tx.delete(users).where(eq(users.id, userAId));
          if (userBId) await tx.delete(users).where(eq(users.id, userBId));
          await tx.execute(sql`ALTER TABLE lp_v2.activities ENABLE TRIGGER activities_immutable_trg`);
          await tx.execute(sql`ALTER TABLE lp_v2.workflow_versions ENABLE TRIGGER workflow_versions_immutable_trg`);
        })
        .catch(() => undefined);
      await Promise.all([closeQueue(), closeRedis(), closeDb()]);
    }
  }
);
