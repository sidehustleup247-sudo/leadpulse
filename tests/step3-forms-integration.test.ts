import 'dotenv/config';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { closeDb, getSystemDb, withTenantDb } from '../server/src/db/index.js';
import {
  activities,
  agencies,
  formPartialSessions,
  forms,
  formSubmissions,
  formVersions,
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
  'Step 3 Forms & Surveys: RLS isolation, /f/:slug, /embed.js, partial drop-off, Turnstile, UTM capture & CRM upsert',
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
    domainEvents.on('*', (evt) => seenEvents.push(evt.type));

    try {
      const [agA] = await sysDb.insert(agencies).values({ name: `S3 Ag A ${runTag}`, slug: `s3-ag-a-${runTag}` }).returning();
      const [agB] = await sysDb.insert(agencies).values({ name: `S3 Ag B ${runTag}`, slug: `s3-ag-b-${runTag}` }).returning();
      agencyAId = agA.id;
      agencyBId = agB.id;

      const [wsA] = await sysDb.insert(workspaces).values({ agencyId: agA.id, name: 'S3 WS A', slug: `s3-ws-a-${runTag}` }).returning();
      const [wsB] = await sysDb.insert(workspaces).values({ agencyId: agB.id, name: 'S3 WS B', slug: `s3-ws-b-${runTag}` }).returning();

      const pw = `Step3Test_${runTag}!`;
      const [uA] = await sysDb.insert(users).values({ email: `s3-a-${runTag}@example.test`, passwordHash: hashPassword(pw), fullName: 'S3 A' }).returning();
      const [uB] = await sysDb.insert(users).values({ email: `s3-b-${runTag}@example.test`, passwordHash: hashPassword(pw), fullName: 'S3 B' }).returning();
      userAId = uA.id;
      userBId = uB.id;

      await sysDb.insert(workspaceMemberships).values([
        { workspaceId: wsA.id, userId: uA.id, role: 'owner' },
        { workspaceId: wsB.id, userId: uB.id, role: 'owner' },
      ]);

      // Seed rows in Workspace B across all 4 Step 3 tables
      const bIds = await withTenantDb({ userId: uB.id, workspaceId: wsB.id }, async (tx) => {
        const [f] = await tx.insert(forms).values({ workspaceId: wsB.id, slug: `secret-b-${runTag}`, name: 'B Form', headline: 'B Secret' }).returning();
        const [v] = await tx.insert(formVersions).values({ workspaceId: wsB.id, formId: f.id, versionNumber: 1, mode: 'quiz' }).returning();
        const [p] = await tx.insert(formPartialSessions).values({ workspaceId: wsB.id, formId: f.id, sessionToken: `tok-b-${runTag}`, currentStepKey: 'q1' }).returning();
        const [s] = await tx.insert(formSubmissions).values({ workspaceId: wsB.id, formId: f.id, versionId: v.id, computedScore: 80 }).returning();
        return { f, v, p, s };
      });

      // Confirm Workspace A sees 0 rows in all 4 tables
      await withTenantDb({ userId: uA.id, workspaceId: wsA.id }, async (tx) => {
        assert.equal((await tx.select().from(forms).where(eq(forms.id, bIds.f.id))).length, 0);
        assert.equal((await tx.select().from(formVersions).where(eq(formVersions.id, bIds.v.id))).length, 0);
        assert.equal((await tx.select().from(formPartialSessions).where(eq(formPartialSessions.id, bIds.p.id))).length, 0);
        assert.equal((await tx.select().from(formSubmissions).where(eq(formSubmissions.id, bIds.s.id))).length, 0);
      });

      // Start Express server on ephemeral port
      const app = createApp();
      server = app.listen(0, '127.0.0.1');
      await new Promise<void>((resolve) => server!.once('listening', () => resolve()));
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

      const loginRes = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: `s3-a-${runTag}@example.test`, password: pw }),
      });
      const cookie = (loginRes.headers.getSetCookie?.() || []).find((c) => c.startsWith('lp_session='))?.split(';')[0] || '';
      const authed = async (path: string, method = 'GET', body?: unknown) => {
        const res = await fetch(`${base}${path}`, {
          method,
          headers: { Cookie: cookie, ...(body ? { 'Content-Type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined,
        });
        return { status: res.status, body: (await res.json()) as Record<string, any> };
      };

      // 1. Create & publish a multi-page survey with branching + Turnstile OFF first
      const created = await authed('/api/forms', 'POST', {
        name: 'Solar Survey',
        slug: `solar-s3-${runTag}`,
        category: 'Solar',
        brandName: 'SunPeak',
        headline: 'Get Your Solar Quote',
        mode: 'survey',
        publishNow: true,
        autoCreateDeal: true,
        dealValueCents: 450000,
        submitTags: ['Solar Lead'],
        schema: {
          fields: [
            { key: 'service', type: 'radio', label: 'Service?', page: 1, required: true, options: [{ label: 'Solar', value: 'Solar', score: 10 }, { label: 'Other', value: 'Other' }], crmMap: 'none' },
            { key: 'nps', type: 'nps', label: 'Interest 0-10?', page: 1, required: false, options: [], crmMap: 'none' },
            { key: 'full_name', type: 'short_text', label: 'Name', page: 2, required: true, options: [], crmMap: 'fullName' },
            { key: 'email', type: 'email', label: 'Email', page: 2, required: true, options: [], crmMap: 'email' },
            { key: 'phone', type: 'phone', label: 'Phone', page: 2, required: false, options: [], crmMap: 'phone' },
            { key: 'company', type: 'short_text', label: 'Company', page: 2, required: false, options: [], crmMap: 'company' },
          ],
          rules: [
            {
              id: 'r_solar',
              logic: 'AND',
              conditions: [{ fieldKey: 'service', op: 'eq', value: 'Solar' }],
              action: 'jump_to',
              target: 'full_name',
              addTags: ['Solar Qualified'],
            },
          ],
          outcomes: [
            { key: 'default', title: 'Thanks {{answer.full_name}}!', message: 'Confirmed.', disqualified: false },
            { key: 'disqualified', title: 'Saved', message: 'Saved for later.', disqualified: true },
          ],
        },
      });
      assert.equal(created.status, 201);
      const formId = created.body.form.id;
      const slug = created.body.form.slug;

      // 2. Hosted /f/:slug ships ZERO admin scripts & /embed.js has auto-resize
      const htmlRes = await fetch(`${base}/f/${slug}`);
      assert.equal(htmlRes.status, 200);
      const htmlText = await htmlRes.text();
      assert.ok(htmlText.includes('/form-renderer.js'));
      assert.ok(!htmlText.includes('/app.js'));
      assert.ok(!htmlText.includes('/crm.js'));
      assert.ok(!htmlText.includes('/forms-builder.js'));

      const embedRes = await fetch(`${base}/embed.js`);
      assert.equal(embedRes.status, 200);
      assert.ok((await embedRes.text()).includes('lp-form-resize'));

      // 3. Partial autosave drop-off tracking
      const abRes = await fetch(`${base}/api/public/forms/${slug}/partial`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionToken: `abandoned-${runTag}`,
          currentStepKey: 'service',
          currentStepIndex: 0,
          answers: { service: 'Solar' },
          hiddenFields: { utm_source: 'facebook' },
        }),
      });
      assert.equal(abRes.status, 200);

      // 4. Full submit with hidden UTM/click-IDs -> CRM upsert + deal + tags + activity + form.submitted
      const subRes = await fetch(`${base}/api/public/forms/${slug}/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionToken: `done-${runTag}`,
          answers: {
            service: 'Solar',
            nps: 9,
            full_name: 'Ada Solar',
            email: 'ADA.SOLAR@Example.COM',
            phone: '(512) 555-0188',
            company: 'Sun Home LLC',
          },
          hiddenFields: { utm_source: 'google', utm_campaign: 'austin_solar', gclid: 'gcl_999' },
        }),
      });
      assert.equal(subRes.status, 201);
      const subBody = (await subRes.json()) as Record<string, any>;
      assert.ok(subBody.contactId);
      assert.ok(subBody.opportunityId);
      assert.ok(seenEvents.includes('form.published'));
      assert.ok(seenEvents.includes('form.submitted'));

      // Verify Contact 360° has normalized email, E.164 phone, tags & UTM activity
      const prof = await authed(`/api/contacts/${subBody.contactId}`);
      assert.equal(prof.body.contact.email, 'ada.solar@example.com');
      assert.equal(prof.body.contact.phoneE164, '+15125550188');
      assert.ok(prof.body.tags.some((t: any) => t.name === 'Solar Lead'));
      assert.ok(prof.body.tags.some((t: any) => t.name === 'Solar Qualified'));
      assert.ok(prof.body.activities.some((a: any) => a.activityType === 'form_submit' && a.summary.includes('google')));

      // Verify analytics reports 1 abandoned on step 'service' + 1 completed + UTM source 'google'
      const an = await authed(`/api/forms/${formId}/analytics`);
      assert.equal(an.status, 200);
      assert.equal(an.body.abandonedCount, 1);
      assert.equal(an.body.completedCount, 1);
      assert.equal(an.body.dropOffByStep[0].stepKey, 'service');
      assert.equal(an.body.byUtmSource[0].source, 'google');

      // 5. Turnstile enforcement: turn ON turnstile -> empty token returns 403
      await authed(`/api/forms/${formId}`, 'PATCH', { turnstileEnabled: true });
      const blocked = await fetch(`${base}/api/public/forms/${slug}/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ answers: { full_name: 'Bot', email: 'bot@example.test' } }),
      });
      assert.equal(blocked.status, 403);
    } finally {
      if (server) server.close();
      await sysDb
        .transaction(async (tx) => {
          await tx.execute(sql`ALTER TABLE lp_v2.activities DISABLE TRIGGER activities_immutable_trg`);
          if (agencyAId) await tx.delete(agencies).where(eq(agencies.id, agencyAId));
          if (agencyBId) await tx.delete(agencies).where(eq(agencies.id, agencyBId));
          if (userAId) await tx.delete(users).where(eq(users.id, userAId));
          if (userBId) await tx.delete(users).where(eq(users.id, userBId));
          await tx.execute(sql`ALTER TABLE lp_v2.activities ENABLE TRIGGER activities_immutable_trg`);
        })
        .catch(() => undefined);
      await Promise.all([closeQueue(), closeRedis(), closeDb()]);
    }
  }
);
