import 'dotenv/config';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { closeDb, getSystemDb, withTenantDb } from '../server/src/db/index.js';
import {
  agencies,
  contacts,
  dataExportJobs,
  deletionRequests,
  funnels,
  funnelSteps,
  saasPlans,
  snapshotImports,
  snapshots,
  tags,
  tenantSubscriptions,
  usageLedger,
  users,
  workspaceMemberships,
  workspaces,
} from '../server/src/db/schema.js';
import { hashPassword } from '../server/src/crypto.js';
import { createApp } from '../server/src/app.js';
import { closeRedis } from '../server/src/redis.js';
import { closeQueue } from '../server/src/queue.js';

const HAS_DB = Boolean(process.env.DATABASE_URL && process.env.REDIS_URL);

test(
  'Step 18 Platform: RLS (6 tables), Snapshot clone w/ UUID remap, SaaS rebilling markup + auto-top-up + overage, GDPR ZIP & erasure, DLQ & health probes',
  { skip: !HAS_DB ? 'DATABASE_URL or REDIS_URL not configured' : false },
  async () => {
    const sysDb = getSystemDb();
    const runTag = crypto.randomBytes(4).toString('hex');
    let agencyAId = '';
    let agencyBId = '';
    let userAId = '';
    let userBId = '';
    let server: ReturnType<ReturnType<typeof createApp>['listen']> | null = null;

    try {
      const [agA] = await sysDb.insert(agencies).values({ name: `S18 Ag A ${runTag}`, slug: `s18-ag-a-${runTag}` }).returning();
      const [agB] = await sysDb.insert(agencies).values({ name: `S18 Ag B ${runTag}`, slug: `s18-ag-b-${runTag}` }).returning();
      agencyAId = agA.id;
      agencyBId = agB.id;
      const [wsA1] = await sysDb.insert(workspaces).values({ agencyId: agA.id, name: 'S18 Src WS', slug: `s18-ws-a1-${runTag}` }).returning();
      const [wsA2] = await sysDb.insert(workspaces).values({ agencyId: agA.id, name: 'S18 Clone WS', slug: `s18-ws-a2-${runTag}` }).returning();
      const [wsB] = await sysDb.insert(workspaces).values({ agencyId: agB.id, name: 'S18 Other WS', slug: `s18-ws-b-${runTag}` }).returning();
      const pw = `Step18Test_${runTag}!`;
      const [uA] = await sysDb.insert(users).values({ email: `s18-a-${runTag}@example.test`, passwordHash: hashPassword(pw), fullName: 'Owner A' }).returning();
      const [uB] = await sysDb.insert(users).values({ email: `s18-b-${runTag}@example.test`, passwordHash: hashPassword(pw), fullName: 'Owner B' }).returning();
      userAId = uA.id;
      userBId = uB.id;
      await sysDb.insert(workspaceMemberships).values([
        { workspaceId: wsA1.id, userId: uA.id, role: 'owner' },
        { workspaceId: wsA2.id, userId: uA.id, role: 'owner' },
        { workspaceId: wsB.id, userId: uB.id, role: 'owner' },
      ]);

      // Seed blueprint assets in wsA1 (funnel + step + tag + contact)
      await withTenantDb({ userId: uA.id, workspaceId: wsA1.id }, async (tx) => {
        const [f] = await tx.insert(funnels).values({ workspaceId: wsA1.id, slug: `dental-${runTag}`, name: 'Dental Blueprint Funnel', category: 'Dental' }).returning();
        await tx.insert(funnelSteps).values({ workspaceId: wsA1.id, funnelId: f.id, slug: 'opt-in', name: 'Opt In', stepType: 'opt_in', position: 0 });
        await tx.insert(tags).values({ workspaceId: wsA1.id, name: 'VIP Dental', color: '#059669' });
        await tx.insert(contacts).values({ workspaceId: wsA1.id, fullName: 'Privacy Subject', email: `erase-${runTag}@example.test` });
      });

      const app = createApp();
      server = app.listen(0, '127.0.0.1');
      await new Promise<void>((r) => server!.once('listening', r));
      const { port } = server.address() as { port: number };
      const base = `http://127.0.0.1:${port}`;

      // 1. Health / Liveness / Readiness + X-Trace-Id header
      const live = await fetch(`${base}/api/health/live`);
      assert.equal(live.status, 200);
      assert.ok(live.headers.get('x-trace-id'));
      const ready = await fetch(`${base}/api/health/ready`);
      assert.equal(ready.status, 200);

      const login = async (email: string) => {
        const r = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: pw }) });
        return r.headers.get('set-cookie')!.split(';')[0];
      };
      const cookieA = await login(uA.email);
      const cookieB = await login(uB.email);

      // 2. Export Snapshot from wsA1 -> switch to wsA2 -> Import w/ UUID remap!
      const expSnapRes = await fetch(`${base}/api/platform/snapshots/export`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ name: 'Dental Master v1', niche: 'Dental' }),
      });
      assert.equal(expSnapRes.status, 201);
      const { snapshot } = (await expSnapRes.json()) as { snapshot: { id: string; sha256Hash: string } };
      assert.equal(snapshot.sha256Hash.length, 64);

      await fetch(`${base}/api/workspaces/switch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ workspaceId: wsA2.id }),
      });
      const impRes = await fetch(`${base}/api/platform/snapshots/${snapshot.id}/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ conflictStrategy: 'duplicate' }),
      });
      assert.equal(impRes.status, 201);
      const impJson = (await impRes.json()) as { summary: { funnels: number; funnelSteps: number; tags: number } };
      assert.equal(impJson.summary.funnels, 1);
      assert.equal(impJson.summary.funnelSteps, 1);
      assert.equal(impJson.summary.tags, 1);

      // Switch back to wsA1 for rebilling + privacy tests
      await fetch(`${base}/api/workspaces/switch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ workspaceId: wsA1.id }),
      });

      // 3. SaaS Plans ($97/$297/$497) + Subscribe w/ Auto-Top-Up + Rebilling Debit w/ Markup!
      const seedRes = await fetch(`${base}/api/platform/plans/seed-defaults`, { method: 'POST', headers: { Cookie: cookieA } });
      assert.equal(seedRes.status, 201);
      const { plans } = (await seedRes.json()) as { plans: Array<{ id: string; monthlyPriceCents: number }> };
      const starter = plans.find((p) => p.monthlyPriceCents === 9700)!;

      await fetch(`${base}/api/platform/subscriptions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ planId: starter.id, autoTopupEnabled: true }),
      });

      const deb = (await (await fetch(`${base}/api/platform/rebilling/debit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ unit: 'sms_segment', unitsCount: 2, wholesaleMicrosPerUnit: 10000, idempotencyKey: `rb_${runTag}` }),
      })).json()) as { wholesaleMicros: number; markupPct: number; billedMicros: number; autoToppedUpMicros: number; overageAlert: boolean };
      assert.equal(deb.wholesaleMicros, 20000);
      assert.equal(deb.markupPct, 30);
      assert.equal(deb.billedMicros, 26000);
      assert.equal(deb.overageAlert, true);
      assert.ok(deb.autoToppedUpMicros > 0, 'Auto-top-up should fire below threshold');

      // 4. GDPR/DPDP ZIP export + cross-tenant 404 + Right-to-Erasure!
      const zipJobRes = await fetch(`${base}/api/platform/privacy/export`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ regulation: 'DPDP' }),
      });
      assert.equal(zipJobRes.status, 201);
      const { job } = (await zipJobRes.json()) as { job: { id: string } };
      const zipA = await fetch(`${base}/api/platform/privacy/exports/${job.id}/zip`, { headers: { Cookie: cookieA } });
      assert.equal(zipA.status, 200);
      assert.match(zipA.headers.get('content-type') || '', /application\/zip/);
      assert.equal((await fetch(`${base}/api/platform/privacy/exports/${job.id}/zip`, { headers: { Cookie: cookieB } })).status, 404);

      const eraseRes = await fetch(`${base}/api/platform/privacy/erase`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ regulation: 'GDPR', subjectEmail: `erase-${runTag}@example.test` }),
      });
      assert.equal(eraseRes.status, 201);
      assert.equal(((await eraseRes.json()) as any).deletionRequest.cascadeSummaryJson.scrubbedContacts, 1);

      // 5. Audit-Log CSV export + Webhook DLQ inspector
      const csvRes = await fetch(`${base}/api/platform/audit-logs/export?format=csv`, { headers: { Cookie: cookieA } });
      assert.equal(csvRes.status, 200);
      assert.match(csvRes.headers.get('content-type') || '', /text\/csv/);
      assert.equal((await fetch(`${base}/api/platform/webhooks/dlq`, { headers: { Cookie: cookieA } })).status, 200);

      // 6. Strict RLS isolation across ALL 6 Step 18 tables from Workspace B!
      const bCounts = await withTenantDb({ userId: uB.id, workspaceId: wsB.id }, async (tx) => ({
        s: (await tx.select().from(snapshots)).length,
        si: (await tx.select().from(snapshotImports)).length,
        sp: (await tx.select().from(saasPlans)).length,
        ts: (await tx.select().from(tenantSubscriptions)).length,
        de: (await tx.select().from(dataExportJobs)).length,
        dr: (await tx.select().from(deletionRequests)).length,
      }));
      assert.deepEqual(bCounts, { s: 0, si: 0, sp: 0, ts: 0, de: 0, dr: 0 });
    } finally {
      if (server) await new Promise<void>((r) => server!.close(() => r()));
      await sysDb.transaction(async (tx) => {
        await tx.execute(sql`ALTER TABLE lp_v2.usage_ledger DISABLE TRIGGER usage_ledger_immutable_trg`);
        await tx.execute(sql`ALTER TABLE lp_v2.activities DISABLE TRIGGER activities_immutable_trg`);
        try {
          if (agencyAId) await tx.delete(agencies).where(eq(agencies.id, agencyAId));
          if (agencyBId) await tx.delete(agencies).where(eq(agencies.id, agencyBId));
          if (userAId) await tx.delete(users).where(eq(users.id, userAId));
          if (userBId) await tx.delete(users).where(eq(users.id, userBId));
        } finally {
          await tx.execute(sql`ALTER TABLE lp_v2.activities ENABLE TRIGGER activities_immutable_trg`);
          await tx.execute(sql`ALTER TABLE lp_v2.usage_ledger ENABLE TRIGGER usage_ledger_immutable_trg`);
        }
      });
      await closeQueue().catch(() => undefined);
      await closeRedis().catch(() => undefined);
      await closeDb().catch(() => undefined);
    }
  }
);
