import 'dotenv/config';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { closeDb, getSystemDb, withTenantDb } from '../server/src/db/index.js';
import {
  activities,
  agencies,
  contacts,
  contactTags,
  opportunities,
  tags,
  users,
  workflowEnrollments,
  workflows,
  workflowStepLogs,
  workflowVersions,
  workspaceMemberships,
  workspaces,
} from '../server/src/db/schema.js';
import { hashPassword } from '../server/src/crypto.js';
import { createApp } from '../server/src/app.js';
import {
  processDomainEventForWorkflows,
  setWorkflowWebhookOptionsForTests,
} from '../server/src/workflows/runner.js';
import { closeRedis } from '../server/src/redis.js';
import { closeQueue } from '../server/src/queue.js';

const HAS_DB = Boolean(process.env.DATABASE_URL && process.env.REDIS_URL);

test(
  'Step 10 Workflows: RLS (4 tables), immutable versions, version pinning, Goal exit, DLQ idempotent retry & kill switch',
  { skip: !HAS_DB ? 'DATABASE_URL or REDIS_URL not configured' : false },
  async () => {
    const sysDb = getSystemDb();
    const runTag = crypto.randomBytes(4).toString('hex');
    let agencyAId = '';
    let agencyBId = '';
    let userAId = '';
    let userBId = '';
    let server: ReturnType<ReturnType<typeof createApp>['listen']> | null = null;

    let webhookShouldFail = true;
    let webhookCalls = 0;
    setWorkflowWebhookOptionsForTests({
      allowInsecureLocalForTest: true,
      fetchImpl: (async () => {
        webhookCalls += 1;
        if (webhookShouldFail) {
          return new Response('boom', { status: 500 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    });

    try {
      const [agA] = await sysDb.insert(agencies).values({ name: `S10 Ag A ${runTag}`, slug: `s10-ag-a-${runTag}` }).returning();
      const [agB] = await sysDb.insert(agencies).values({ name: `S10 Ag B ${runTag}`, slug: `s10-ag-b-${runTag}` }).returning();
      agencyAId = agA.id;
      agencyBId = agB.id;
      const [wsA] = await sysDb.insert(workspaces).values({ agencyId: agA.id, name: 'S10 WS A', slug: `s10-ws-a-${runTag}` }).returning();
      const [wsB] = await sysDb.insert(workspaces).values({ agencyId: agB.id, name: 'S10 WS B', slug: `s10-ws-b-${runTag}` }).returning();
      const pw = `Step10Test_${runTag}!`;
      const [uA] = await sysDb.insert(users).values({ email: `s10-a-${runTag}@example.test`, passwordHash: hashPassword(pw), fullName: 'S10 A' }).returning();
      const [uB] = await sysDb.insert(users).values({ email: `s10-b-${runTag}@example.test`, passwordHash: hashPassword(pw), fullName: 'S10 B' }).returning();
      userAId = uA.id;
      userBId = uB.id;
      await sysDb.insert(workspaceMemberships).values([
        { workspaceId: wsA.id, userId: uA.id, role: 'owner' },
        { workspaceId: wsB.id, userId: uB.id, role: 'owner' },
      ]);

      const [contact] = await withTenantDb({ userId: uA.id, workspaceId: wsA.id }, (tx) =>
        tx
          .insert(contacts)
          .values({
            workspaceId: wsA.id,
            firstName: 'Ada',
            lastName: 'Test',
            fullName: 'Ada Test',
            email: `ada-${runTag}@example.test`,
            phoneRaw: '+15125550177',
            phoneE164: '+15125550177',
            source: 'Quiz',
            status: 'New',
          })
          .returning()
      );

      const app = createApp();
      server = app.listen(0, '127.0.0.1');
      await new Promise<void>((r) => server!.once('listening', r));
      const { port } = server.address() as { port: number };
      const base = `http://127.0.0.1:${port}`;

      const loginA = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: uA.email, password: pw }),
      });
      const cookieA = loginA.headers.get('set-cookie')!.split(';')[0];

      // 1. Cycle-without-wait MUST be blocked on publish (400)
      const badCreate = await fetch(`${base}/api/workflows`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({
          name: `Bad Loop ${runTag}`,
          graph: {
            nodes: [
              { id: 't1', type: 'trigger', label: 'Start', x: 0, y: 0, config: { eventType: 'contact.created' } },
              { id: 'a1', type: 'add_tag', label: 'Loop', x: 100, y: 0, config: { tagName: 'Loop' } },
            ],
            edges: [
              { id: 'e1', source: 't1', target: 'a1', branch: 'default', label: '' },
              { id: 'e2', source: 'a1', target: 'a1', branch: 'default', label: '' },
            ],
          },
        }),
      });
      assert.equal(badCreate.status, 201);
      const { workflow: badWf } = (await badCreate.json()) as { workflow: { id: string } };
      const badPub = await fetch(`${base}/api/workflows/${badWf.id}/publish`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({}),
      });
      assert.equal(badPub.status, 400);

      // 2. Create & publish v1 Booking Goal Nurture workflow
      const createRes = await fetch(`${base}/api/workflows`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ name: `Booking Nurture ${runTag}`, template: 'booking_goal' }),
      });
      assert.equal(createRes.status, 201);
      const { workflow: wf, inboundWebhookUrl } = (await createRes.json()) as {
        workflow: { id: string; draftGraphJson: Record<string, unknown> };
        inboundWebhookUrl: string;
      };

      const pubV1Res = await fetch(`${base}/api/workflows/${wf.id}/publish`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ changeNote: 'v1 initial' }),
      });
      assert.equal(pubV1Res.status, 201);
      const { version: v1 } = (await pubV1Res.json()) as { version: { id: string; versionNumber: number } };
      assert.equal(v1.versionNumber, 1);

      // Verify immutable workflow_versions trigger blocks UPDATE
      let immutFailed = false;
      try {
        await sysDb
          .update(workflowVersions)
          .set({ changeNote: 'tampered' })
          .where(eq(workflowVersions.id, v1.id));
      } catch {
        immutFailed = true;
      }
      assert.equal(immutFailed, true, 'workflow_versions must be immutable at DB level');

      // 3. Fire form.submitted -> adds tag, creates opportunity, logs activity, waits for booking.created
      await processDomainEventForWorkflows({
        type: 'form.submitted',
        workspaceId: wsA.id,
        actorUserId: uA.id,
        entityType: 'contact',
        entityId: contact.id,
        payload: { contactId: contact.id },
        occurredAt: new Date().toISOString(),
      });

      const [enrV1] = await withTenantDb({ userId: uA.id, workspaceId: wsA.id }, (tx) =>
        tx
          .select()
          .from(workflowEnrollments)
          .where(and(eq(workflowEnrollments.workflowId, wf.id), eq(workflowEnrollments.contactId, contact.id)))
      );
      assert.ok(enrV1);
      assert.equal(enrV1.versionId, v1.id);
      assert.equal(enrV1.status, 'waiting');
      assert.equal(enrV1.waitEventType, 'booking.created');

      await withTenantDb({ userId: uA.id, workspaceId: wsA.id }, async (tx) => {
        const cTags = await tx
          .select({ name: tags.name })
          .from(contactTags)
          .innerJoin(tags, eq(tags.id, contactTags.tagId))
          .where(eq(contactTags.contactId, contact.id));
        assert.ok(cTags.some((t) => t.name === 'Quiz Lead'));
        const opps = await tx.select().from(opportunities).where(eq(opportunities.contactId, contact.id));
        assert.equal(opps.length, 1);
        const acts = await tx.select().from(activities).where(eq(activities.contactId, contact.id));
        assert.ok(acts.some((a) => a.summary.includes('[Workflow]')));
      });

      // 4. Publish v2 -> mid-flight enrollment MUST stay pinned to v1!
      const pubV2Res = await fetch(`${base}/api/workflows/${wf.id}/publish`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ changeNote: 'v2 edit' }),
      });
      assert.equal(pubV2Res.status, 201);
      const { version: v2 } = (await pubV2Res.json()) as { version: { id: string; versionNumber: number } };
      assert.equal(v2.versionNumber, 2);

      const [stillV1] = await withTenantDb({ userId: uA.id, workspaceId: wsA.id }, (tx) =>
        tx.select().from(workflowEnrollments).where(eq(workflowEnrollments.id, enrV1.id))
      );
      assert.equal(stillV1.versionId, v1.id);

      // 5. Fire booking.created -> Goal exits v1 enrollment cleanly as goal_exited!
      await processDomainEventForWorkflows({
        type: 'booking.created',
        workspaceId: wsA.id,
        actorUserId: uA.id,
        entityType: 'booking',
        entityId: crypto.randomUUID(),
        payload: { contactId: contact.id },
        occurredAt: new Date().toISOString(),
      });

      const [exited] = await withTenantDb({ userId: uA.id, workspaceId: wsA.id }, (tx) =>
        tx.select().from(workflowEnrollments).where(eq(workflowEnrollments.id, enrV1.id))
      );
      assert.equal(exited.status, 'goal_exited');

      // 6. Strict RLS Isolation across ALL 4 Step 10 tables
      await withTenantDb({ userId: uB.id, workspaceId: wsB.id }, async (tx) => {
        assert.equal((await tx.select().from(workflows)).length, 0);
        assert.equal((await tx.select().from(workflowVersions)).length, 0);
        assert.equal((await tx.select().from(workflowEnrollments)).length, 0);
        assert.equal((await tx.select().from(workflowStepLogs)).length, 0);
      });

      // 7. Failed webhook -> DLQ 1-click Retry Step (without re-running add_tag!)
      const retryWfRes = await fetch(`${base}/api/workflows`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({
          name: `Retry Test ${runTag}`,
          graph: {
            nodes: [
              { id: 'trg', type: 'trigger', label: 'Manual', x: 0, y: 0, config: { eventType: 'manual' } },
              { id: 'tag', type: 'add_tag', label: 'Tag Once', x: 180, y: 0, config: { tagName: 'Retried Once' } },
              { id: 'hook', type: 'webhook', label: 'Send Hook', x: 360, y: 0, config: { url: 'http://127.0.0.1:9999/mock' } },
            ],
            edges: [
              { id: 'e1', source: 'trg', target: 'tag', branch: 'default', label: '' },
              { id: 'e2', source: 'tag', target: 'hook', branch: 'default', label: '' },
            ],
          },
        }),
      });
      const { workflow: retryWf } = (await retryWfRes.json()) as { workflow: { id: string } };
      await fetch(`${base}/api/workflows/${retryWf.id}/publish`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({}),
      });

      const enrollFailRes = await fetch(`${base}/api/workflows/${retryWf.id}/enroll`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ contactId: contact.id }),
      });
      const enrollFailJson = (await enrollFailRes.json()) as { result: { enrollmentId: string; status: string } };
      assert.equal(enrollFailJson.result.status, 'failed');
      assert.ok(webhookCalls >= 1);

      webhookShouldFail = false;
      const retryRes = await fetch(`${base}/api/workflows/enrollments/${enrollFailJson.result.enrollmentId}/retry`, {
        method: 'POST',
        headers: { Cookie: cookieA },
      });
      assert.equal(retryRes.status, 200);
      const retryJson = (await retryRes.json()) as { result: { status: string } };
      assert.equal(retryJson.result.status, 'completed');

      const logsRes = await fetch(`${base}/api/workflows/enrollments/${enrollFailJson.result.enrollmentId}/logs`, {
        headers: { Cookie: cookieA },
      });
      const { logs } = (await logsRes.json()) as { logs: Array<{ nodeId: string; status: string }> };
      assert.equal(logs.filter((l) => l.nodeId === 'tag').length, 1, 'add_tag must execute only once');
      assert.ok(logs.some((l) => l.nodeId === 'hook' && l.status === 'failed'));
      assert.ok(logs.some((l) => l.nodeId === 'hook' && l.status === 'succeeded'));

      // 8. Emergency workspace kill switch stops all new trigger enrollments!
      const killRes = await fetch(`${base}/api/workflows/kill-switch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ paused: true }),
      });
      assert.equal(killRes.status, 200);
      const hookRes = await fetch(`${base}${inboundWebhookUrl}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: `blocked-${runTag}@example.test` }),
      });
      const hookJson = (await hookRes.json()) as { result: { skipped?: string } };
      assert.equal(hookJson.result.skipped, 'kill_switch');
    } finally {
      setWorkflowWebhookOptionsForTests({});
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
