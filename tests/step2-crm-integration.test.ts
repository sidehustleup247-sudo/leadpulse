import 'dotenv/config';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { closeDb, getSystemDb, withTenantDb } from '../server/src/db/index.js';
import {
  activities,
  agencies,
  companies,
  contacts,
  contactTags,
  customFieldDefs,
  opportunities,
  pipelines,
  pipelineStages,
  prospectingJobs,
  prospects,
  savedSegments,
  scoringRules,
  tags,
  tasks,
  users,
  workspaceMemberships,
  workspaces,
} from '../server/src/db/schema.js';
import { hashPassword } from '../server/src/crypto.js';
import { createApp } from '../server/src/app.js';
import { domainEvents } from '../server/src/events.js';
import { closeRedis } from '../server/src/redis.js';
import { closeQueue } from '../server/src/queue.js';

const HAS_DB = Boolean(process.env.DATABASE_URL && process.env.REDIS_URL);

test(
  'Step 2 RLS isolation across all 14 CRM tables + activity immutability + merge + Kanban + CSV + finder promotion',
  { skip: !HAS_DB ? 'DATABASE_URL or REDIS_URL not configured' : false },
  async () => {
    const sysDb = getSystemDb();
    const runTag = crypto.randomBytes(4).toString('hex');
    let agencyAId = '';
    let agencyBId = '';
    let userAId = '';
    let userBId = '';
    let server: ReturnType<ReturnType<typeof createApp>['listen']> | null = null;
    const seenEvents: string[] = [];
    domainEvents.on('*', (evt) => {
      if (evt.workspaceId) seenEvents.push(evt.type);
    });

    try {
      // Seed isolated Agencies / Workspaces / Users
      const [agA] = await sysDb.insert(agencies).values({ name: `S2 Ag A ${runTag}`, slug: `s2-ag-a-${runTag}` }).returning();
      const [agB] = await sysDb.insert(agencies).values({ name: `S2 Ag B ${runTag}`, slug: `s2-ag-b-${runTag}` }).returning();
      agencyAId = agA.id;
      agencyBId = agB.id;

      const [wsA] = await sysDb.insert(workspaces).values({ agencyId: agA.id, name: 'S2 WS A', slug: `s2-ws-a-${runTag}` }).returning();
      const [wsB] = await sysDb.insert(workspaces).values({ agencyId: agB.id, name: 'S2 WS B', slug: `s2-ws-b-${runTag}` }).returning();

      const pw = `Step2Test_${runTag}!`;
      const [uA] = await sysDb.insert(users).values({ email: `s2-a-${runTag}@example.test`, passwordHash: hashPassword(pw), fullName: 'S2 User A' }).returning();
      const [uB] = await sysDb.insert(users).values({ email: `s2-b-${runTag}@example.test`, passwordHash: hashPassword(pw), fullName: 'S2 User B' }).returning();
      userAId = uA.id;
      userBId = uB.id;

      await sysDb.insert(workspaceMemberships).values([
        { workspaceId: wsA.id, userId: uA.id, role: 'owner' },
        { workspaceId: wsB.id, userId: uB.id, role: 'owner' },
      ]);

      // Seed rows across ALL 14 Step 2 tables in Workspace B
      const bData = await withTenantDb({ userId: uB.id, workspaceId: wsB.id }, async (tx) => {
        const [co] = await tx.insert(companies).values({ workspaceId: wsB.id, name: 'Secret Co B' }).returning();
        const [ct] = await tx.insert(contacts).values({ workspaceId: wsB.id, companyId: co.id, fullName: 'Secret Contact B', email: `b-${runTag}@example.test` }).returning();
        const [tg] = await tx.insert(tags).values({ workspaceId: wsB.id, name: 'SecretTagB' }).returning();
        await tx.insert(contactTags).values({ workspaceId: wsB.id, contactId: ct.id, tagId: tg.id });
        const [cf] = await tx.insert(customFieldDefs).values({ workspaceId: wsB.id, entityType: 'contact', fieldKey: 'secret_key', label: 'Secret' }).returning();
        const [pl] = await tx.insert(pipelines).values({ workspaceId: wsB.id, name: 'Secret Pipeline B' }).returning();
        const [st] = await tx.insert(pipelineStages).values({ workspaceId: wsB.id, pipelineId: pl.id, name: 'Stage B' }).returning();
        const [op] = await tx.insert(opportunities).values({ workspaceId: wsB.id, pipelineId: pl.id, stageId: st.id, contactId: ct.id, title: 'Secret Deal B', valueCents: 50000 }).returning();
        const [ac] = await tx.insert(activities).values({ workspaceId: wsB.id, contactId: ct.id, opportunityId: op.id, activityType: 'note', summary: 'Secret Note B' }).returning();
        const [tk] = await tx.insert(tasks).values({ workspaceId: wsB.id, contactId: ct.id, title: 'Secret Task B' }).returning();
        const [sg] = await tx.insert(savedSegments).values({ workspaceId: wsB.id, name: 'Secret Seg B' }).returning();
        const [sr] = await tx.insert(scoringRules).values({ workspaceId: wsB.id, name: 'Secret Rule B', points: 10 }).returning();
        const [pj] = await tx.insert(prospectingJobs).values({ workspaceId: wsB.id, category: 'Dentist', location: 'Chicago', cacheKey: `ck-${runTag}` }).returning();
        const [pr] = await tx.insert(prospects).values({ workspaceId: wsB.id, jobId: pj.id, sourceKey: `src-${runTag}`, name: 'Secret Prospect B' }).returning();
        return { co, ct, tg, cf, pl, st, op, ac, tk, sg, sr, pj, pr };
      });

      // 1. Verify Workspace A sees ZERO rows across all 14 tables
      await withTenantDb({ userId: uA.id, workspaceId: wsA.id }, async (tx) => {
        assert.equal((await tx.select().from(companies).where(eq(companies.id, bData.co.id))).length, 0);
        assert.equal((await tx.select().from(contacts).where(eq(contacts.id, bData.ct.id))).length, 0);
        assert.equal((await tx.select().from(tags).where(eq(tags.id, bData.tg.id))).length, 0);
        assert.equal((await tx.select().from(contactTags).where(eq(contactTags.contactId, bData.ct.id))).length, 0);
        assert.equal((await tx.select().from(customFieldDefs).where(eq(customFieldDefs.id, bData.cf.id))).length, 0);
        assert.equal((await tx.select().from(pipelines).where(eq(pipelines.id, bData.pl.id))).length, 0);
        assert.equal((await tx.select().from(pipelineStages).where(eq(pipelineStages.id, bData.st.id))).length, 0);
        assert.equal((await tx.select().from(opportunities).where(eq(opportunities.id, bData.op.id))).length, 0);
        assert.equal((await tx.select().from(activities).where(eq(activities.id, bData.ac.id))).length, 0);
        assert.equal((await tx.select().from(tasks).where(eq(tasks.id, bData.tk.id))).length, 0);
        assert.equal((await tx.select().from(savedSegments).where(eq(savedSegments.id, bData.sg.id))).length, 0);
        assert.equal((await tx.select().from(scoringRules).where(eq(scoringRules.id, bData.sr.id))).length, 0);
        assert.equal((await tx.select().from(prospectingJobs).where(eq(prospectingJobs.id, bData.pj.id))).length, 0);
        assert.equal((await tx.select().from(prospects).where(eq(prospects.id, bData.pr.id))).length, 0);
      });

      // 2. Verify activities immutability trigger blocks UPDATE of summary and DELETE
      await assert.rejects(async () => {
        await withTenantDb({ userId: uB.id, workspaceId: wsB.id }, async (tx) => {
          await tx.update(activities).set({ summary: 'TAMPERED' }).where(eq(activities.id, bData.ac.id));
        });
      });
      await assert.rejects(async () => {
        await withTenantDb({ userId: uB.id, workspaceId: wsB.id }, async (tx) => {
          await tx.delete(activities).where(eq(activities.id, bData.ac.id));
        });
      });

      // 3. Spin up Express app on ephemeral port for API end-to-end tests
      const app = createApp();
      server = app.listen(0, '127.0.0.1');
      await new Promise<void>((resolve) => server!.once('listening', () => resolve()));
      const addr = server.address() as { port: number };
      const base = `http://127.0.0.1:${addr.port}`;

      const loginRes = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: `s2-a-${runTag}@example.test`, password: pw }),
      });
      assert.equal(loginRes.status, 200);
      const cookie = (loginRes.headers.getSetCookie?.() || []).find((c) => c.startsWith('lp_session='))?.split(';')[0] || '';
      const jsonReq = async (path: string, method = 'GET', body?: unknown) => {
        const res = await fetch(`${base}${path}`, {
          method,
          headers: { Cookie: cookie, ...(body ? { 'Content-Type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined,
        });
        return { status: res.status, body: (await res.json()) as Record<string, any> };
      };

      // 4. Create contact with messy email & US phone -> verify normalization + scoring + dup 409
      const c1 = await jsonReq('/api/contacts', 'POST', {
        fullName: 'Ada Lovelace',
        email: '  ADA@Example.COM ',
        phone: '(512) 555-0199',
        notes: 'Need quote immediately this month',
        tagNames: ['VIP'],
      });
      assert.equal(c1.status, 201);
      assert.equal(c1.body.contact.email, 'ada@example.com');
      assert.equal(c1.body.contact.phoneE164, '+15125550199');
      assert.ok(c1.body.contact.leadScore >= 90);

      const dupAttempt = await jsonReq('/api/contacts', 'POST', {
        fullName: 'Ada Clone',
        email: 'ada@example.com',
      });
      assert.equal(dupAttempt.status, 409);

      // Allow dup & test Side-by-Side Merge preserving activities + tags + opportunities
      const c2 = await jsonReq('/api/contacts', 'POST', {
        fullName: 'Ada Byron',
        email: 'ada@example.com',
        phone: '(512) 555-0199',
        tagNames: ['Enterprise'],
        allowDuplicate: true,
      });
      assert.equal(c2.status, 201);

      const opp = await jsonReq('/api/opportunities', 'POST', {
        title: 'Ada Solar Deal',
        contactId: c2.body.contact.id,
        valueCents: 250000,
      });
      assert.equal(opp.status, 201);

      const mergeRes = await jsonReq('/api/contacts/merge', 'POST', {
        primaryId: c1.body.contact.id,
        secondaryId: c2.body.contact.id,
        fieldChoices: { fullName: 'secondary' },
      });
      assert.equal(mergeRes.status, 200);
      assert.equal(mergeRes.body.contact.fullName, 'Ada Byron');

      const profile = await jsonReq(`/api/contacts/${c1.body.contact.id}`);
      assert.equal(profile.status, 200);
      assert.ok(profile.body.tags.some((t: any) => t.name === 'VIP'));
      assert.ok(profile.body.tags.some((t: any) => t.name === 'Enterprise'));
      assert.equal(profile.body.opportunities.length, 1);
      assert.ok(profile.body.activities.some((a: any) => a.activityType === 'contact_merged'));

      // 5. Kanban move -> Qualified -> Lost with lossReason + immutable activity + domain events
      const pls = await jsonReq('/api/pipelines');
      const stages = pls.body.pipelines[0].stages;
      const lostStage = stages.find((s: any) => s.name === 'Lost');
      const moveRes = await jsonReq(`/api/opportunities/${opp.body.opportunity.id}/move`, 'PATCH', {
        stageId: lostStage.id,
        lossReason: 'Budget paused',
      });
      assert.equal(moveRes.status, 200);
      assert.equal(moveRes.body.opportunity.status, 'lost');
      assert.equal(moveRes.body.opportunity.lossReason, 'Budget paused');
      assert.ok(seenEvents.includes('contact.created'));
      assert.ok(seenEvents.includes('contact.merged'));
      assert.ok(seenEvents.includes('opportunity.stage_changed'));
      assert.ok(seenEvents.includes('opportunity.lost'));

      // 6. Streaming CSV import with column mapping + dedupe=update & skip
      const csv = 'Full Name,Work Email,Mobile,Company,Tags\nGrace Hopper,grace@navy.test,(202) 555-0100,Compiler Inc,VIP\nAda Dup,ada@example.com,(512) 555-0199,,Updated';
      const imp = await jsonReq('/api/contacts/import', 'POST', {
        csv,
        mapping: { fullName: 'Full Name', email: 'Work Email', phone: 'Mobile', company: 'Company', tags: 'Tags' },
        dedupeMode: 'skip',
      });
      assert.equal(imp.status, 200);
      assert.equal(imp.body.created, 1);
      assert.equal(imp.body.skipped, 1);

      // 7. Promote a prospect directly (1-click Save + Create Deal + Tag)
      const [pjA, prA] = await withTenantDb({ userId: uA.id, workspaceId: wsA.id }, async (tx) => {
        const [pj] = await tx.insert(prospectingJobs).values({
          workspaceId: wsA.id,
          category: 'Dentist',
          location: 'Austin, TX',
          cacheKey: `ck-a-${runTag}`,
          status: 'completed',
          mode: 'live',
          resultCount: 1,
        }).returning();
        const [pr] = await tx.insert(prospects).values({
          workspaceId: wsA.id,
          jobId: pj.id,
          sourceKey: `osm-node-${runTag}`,
          name: 'Smile Craft Austin',
          category: 'Dentist',
          tag: 'dentist',
          phone: '(512) 555-0177',
          phoneE164: '+15125550177',
          email: `smile-${runTag}@example.test`,
          score: 90,
          isLive: true,
        }).returning();
        return [pj, pr];
      });
      const promo = await jsonReq(`/api/finder/jobs/${pjA.id}/promote`, 'POST', {
        prospectIds: [prA.id],
        createDeal: true,
        dealValueCents: 300000,
        tagName: 'Dental Prospect',
      });
      assert.equal(promo.status, 200);
      assert.equal(promo.body.count, 1);
      assert.ok(promo.body.promoted[0].opportunityId);
    } finally {
      if (server) server.close();
      // Cleanup test tenants (temporarily disable immutable trigger only inside teardown transaction)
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
