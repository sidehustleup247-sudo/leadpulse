import 'dotenv/config';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { closeDb, getSystemDb, withTenantDb } from '../server/src/db/index.js';
import {
  activities,
  agencies,
  contacts,
  mobileDevices,
  pushTokens,
  tasks,
  users,
  workspaceBranding,
  workspaceMemberships,
  workspaces,
} from '../server/src/db/schema.js';
import { hashPassword } from '../server/src/crypto.js';
import { createApp } from '../server/src/app.js';
import { setPushAdapterForTests, type PushMessagePayload } from '../server/src/mobile/push.js';
import { closeRedis } from '../server/src/redis.js';
import { closeQueue } from '../server/src/queue.js';

const HAS_DB = Boolean(process.env.DATABASE_URL && process.env.REDIS_URL);

test(
  'Step 17 Mobile & PWA: RLS (3 tables), branding swap between 2 workspaces, push dispatch + deep links + isolation, and idempotent offline queue replay',
  { skip: !HAS_DB ? 'DATABASE_URL or REDIS_URL not configured' : false },
  async () => {
    const sysDb = getSystemDb();
    const runTag = crypto.randomBytes(4).toString('hex');
    let agencyAId = '';
    let agencyBId = '';
    let userAId = '';
    let userBId = '';
    let server: ReturnType<ReturnType<typeof createApp>['listen']> | null = null;
    const sentPushes: PushMessagePayload[] = [];

    setPushAdapterForTests({
      send: async (payload) => {
        sentPushes.push(payload);
        return { delivered: true, providerMsgId: `push_${sentPushes.length}` };
      },
    });

    try {
      const [agA] = await sysDb.insert(agencies).values({ name: `S17 Ag A ${runTag}`, slug: `s17-ag-a-${runTag}` }).returning();
      const [agB] = await sysDb.insert(agencies).values({ name: `S17 Ag B ${runTag}`, slug: `s17-ag-b-${runTag}` }).returning();
      agencyAId = agA.id;
      agencyBId = agB.id;
      const [wsA] = await sysDb.insert(workspaces).values({ agencyId: agA.id, name: 'Apex Dental', slug: `s17-ws-a-${runTag}` }).returning();
      const [wsB] = await sysDb.insert(workspaces).values({ agencyId: agB.id, name: 'Solar Pro', slug: `s17-ws-b-${runTag}` }).returning();
      const pw = `Step17Test_${runTag}!`;
      const [uA] = await sysDb.insert(users).values({ email: `s17-a-${runTag}@example.test`, passwordHash: hashPassword(pw), fullName: 'Owner A' }).returning();
      const [uB] = await sysDb.insert(users).values({ email: `s17-b-${runTag}@example.test`, passwordHash: hashPassword(pw), fullName: 'Owner B' }).returning();
      userAId = uA.id;
      userBId = uB.id;
      await sysDb.insert(workspaceMemberships).values([
        { workspaceId: wsA.id, userId: uA.id, role: 'owner' },
        { workspaceId: wsB.id, userId: uB.id, role: 'owner' },
      ]);
      const [contactA] = await withTenantDb({ userId: uA.id, workspaceId: wsA.id }, (tx) =>
        tx.insert(contacts).values({ workspaceId: wsA.id, fullName: 'Pat Client', email: `pat-${runTag}@example.test` }).returning()
      );

      const app = createApp();
      server = app.listen(0, '127.0.0.1');
      await new Promise<void>((r) => server!.once('listening', r));
      const { port } = server.address() as { port: number };
      const base = `http://127.0.0.1:${port}`;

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

      // 1. PWA Manifest & SW served cleanly
      const swRes = await fetch(`${base}/sw.js`);
      assert.equal(swRes.status, 200);
      assert.equal(swRes.headers.get('service-worker-allowed'), '/');

      // 2. Dynamic Branding Swap between Workspace A and Workspace B!
      await fetch(`${base}/api/mobile/branding`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({
          appName: 'Apex Dental Connect',
          primaryColor: '#059669',
          enabledTabs: ['inbox', 'contacts', 'dashboard'],
          terminology: { lead: 'Patient', deal: 'Case' },
        }),
      });
      await fetch(`${base}/api/mobile/branding`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookieB },
        body: JSON.stringify({
          appName: 'Solar Pro Field',
          primaryColor: '#ea580c',
          enabledTabs: ['inbox', 'pipelines', 'calendar', 'dashboard'],
          terminology: { lead: 'Homeowner', deal: 'Project' },
        }),
      });

      const bA = (await (await fetch(`${base}/api/mobile/branding`, { headers: { Cookie: cookieA } })).json()) as any;
      const bB = (await (await fetch(`${base}/api/mobile/branding`, { headers: { Cookie: cookieB } })).json()) as any;
      assert.equal(bA.appName, 'Apex Dental Connect');
      assert.equal(bA.primaryColor, '#059669');
      assert.equal(bA.terminology.lead, 'Patient');
      assert.equal(bB.appName, 'Solar Pro Field');
      assert.equal(bB.primaryColor, '#ea580c');
      assert.equal(bB.terminology.lead, 'Homeowner');

      const manifestA = (await (await fetch(`${base}/manifest.webmanifest`, { headers: { Cookie: cookieA } })).json()) as any;
      assert.equal(manifestA.name, 'Apex Dental Connect');
      assert.equal(manifestA.theme_color, '#059669');

      // 3. Register FCM/APNs devices + Push Dispatch w/ Deep Links & Cross-Tenant Isolation!
      await fetch(`${base}/api/mobile/devices/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ deviceName: 'iPhone A', platform: 'ios', biometricEnabled: true, pushProvider: 'apns', pushToken: `apns_a_${runTag}` }),
      });
      await fetch(`${base}/api/mobile/devices/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieB },
        body: JSON.stringify({ deviceName: 'Pixel B', platform: 'android', pushProvider: 'fcm', pushToken: `fcm_b_${runTag}` }),
      });

      const pushRes = await fetch(`${base}/api/mobile/push/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ eventType: 'call.missed', entityId: 'call_42', payload: { from: '+15551112222' } }),
      });
      const pushJson = (await pushRes.json()) as { targeted: number; delivered: number; deepLink: string };
      assert.equal(pushJson.targeted, 1);
      assert.equal(pushJson.delivered, 1);
      assert.equal(pushJson.deepLink, 'leadpulse://inbox/call_42?filter=missed');
      assert.equal(sentPushes.length, 1);
      assert.equal(sentPushes[0].token, `apns_a_${runTag}`, 'Workspace B token must NOT receive Workspace A push!');

      // 4. Offline Action Queue Replay (idempotent deduplication!)
      const batch = {
        actions: [
          { clientActionId: `note_${runTag}`, actionType: 'note', payload: { contactId: contactA.id, summary: 'Offline note sync' } },
          { clientActionId: `task_${runTag}`, actionType: 'task_create', payload: { contactId: contactA.id, title: 'Offline follow-up' } },
        ],
      };
      const sync1 = (await (await fetch(`${base}/api/mobile/offline-sync`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookieA }, body: JSON.stringify(batch) })).json()) as any;
      assert.equal(sync1.results[0].status, 'applied');
      assert.equal(sync1.results[1].status, 'applied');

      // Replaying exact same batch MUST deduplicate!
      const sync2 = (await (await fetch(`${base}/api/mobile/offline-sync`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookieA }, body: JSON.stringify(batch) })).json()) as any;
      assert.equal(sync2.results[0].status, 'deduplicated');
      assert.equal(sync2.results[1].status, 'deduplicated');

      const countsA = await withTenantDb({ userId: uA.id, workspaceId: wsA.id }, async (tx) => ({
        acts: (await tx.select().from(activities).where(eq(activities.contactId, contactA.id))).length,
        tks: (await tx.select().from(tasks).where(eq(tasks.workspaceId, wsA.id))).length,
      }));
      assert.deepEqual(countsA, { acts: 1, tks: 1 });

      // 5. Strict RLS isolation across ALL 3 Step 17 tables (B only sees its own 1 branding, 1 device, 1 token!)
      const rowsB = await withTenantDb({ userId: uB.id, workspaceId: wsB.id }, async (tx) => ({
        brandings: await tx.select().from(workspaceBranding),
        devices: await tx.select().from(mobileDevices),
        tokens: await tx.select().from(pushTokens),
      }));
      assert.equal(rowsB.brandings.length, 1);
      assert.equal(rowsB.brandings[0].appName, 'Solar Pro Field');
      assert.equal(rowsB.devices.length, 1);
      assert.equal(rowsB.tokens.length, 1);
      assert.equal(rowsB.tokens[0].token, `fcm_b_${runTag}`);
    } finally {
      setPushAdapterForTests(null);
      if (server) await new Promise<void>((r) => server!.close(() => r()));
      await sysDb.transaction(async (tx) => {
        await tx.execute(sql`ALTER TABLE lp_v2.activities DISABLE TRIGGER activities_immutable_trg`);
        try {
          if (agencyAId) await tx.delete(agencies).where(eq(agencies.id, agencyAId));
          if (agencyBId) await tx.delete(agencies).where(eq(agencies.id, agencyBId));
          if (userAId) await tx.delete(users).where(eq(users.id, userAId));
          if (userBId) await tx.delete(users).where(eq(users.id, userBId));
        } finally {
          await tx.execute(sql`ALTER TABLE lp_v2.activities ENABLE TRIGGER activities_immutable_trg`);
        }
      });
      await closeQueue().catch(() => undefined);
      await closeRedis().catch(() => undefined);
      await closeDb().catch(() => undefined);
    }
  }
);
