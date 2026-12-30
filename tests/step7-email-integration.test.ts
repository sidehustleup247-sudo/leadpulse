import 'dotenv/config';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { closeDb, getSystemDb, withTenantDb } from '../server/src/db/index.js';
import {
  agencies,
  campaignRecipients,
  campaigns,
  contacts,
  conversations,
  emailDomains,
  emailTemplates,
  messages,
  suppressions,
  users,
  workspaceMemberships,
  workspaces,
} from '../server/src/db/schema.js';
import { hashPassword } from '../server/src/crypto.js';
import { createApp } from '../server/src/app.js';
import {
  clearDevSinkEmails,
  getDevSinkEmails,
  setEmailDnsVerifierForTests,
  signEmailWebhookPayload,
} from '../server/src/email/providers.js';
import { closeRedis } from '../server/src/redis.js';
import { closeQueue } from '../server/src/queue.js';

const HAS_DB = Boolean(process.env.DATABASE_URL && process.env.REDIS_URL);

test(
  'Step 7 Email Marketing: RLS (5 tables), domain gate, suppression skip, RFC 8058 unsubscribe, signed webhooks & 2-way Inbox reply sync',
  { skip: !HAS_DB ? 'DATABASE_URL or REDIS_URL not configured' : false },
  async () => {
    const sysDb = getSystemDb();
    const runTag = crypto.randomBytes(4).toString('hex');
    const whSecret = `emsec_${runTag}`;
    const prevSecret = process.env.EMAIL_WEBHOOK_SECRET;
    process.env.EMAIL_WEBHOOK_SECRET = whSecret;
    clearDevSinkEmails();

    setEmailDnsVerifierForTests(async () => ({
      verified: true,
      spfFound: true,
      dkimFound: true,
      dmarcFound: true,
    }));

    let agencyAId = '';
    let agencyBId = '';
    let userAId = '';
    let userBId = '';
    let server: ReturnType<ReturnType<typeof createApp>['listen']> | null = null;

    try {
      const [agA] = await sysDb.insert(agencies).values({ name: `S7 Ag A ${runTag}`, slug: `s7-ag-a-${runTag}` }).returning();
      const [agB] = await sysDb.insert(agencies).values({ name: `S7 Ag B ${runTag}`, slug: `s7-ag-b-${runTag}` }).returning();
      agencyAId = agA.id;
      agencyBId = agB.id;
      const [wsA] = await sysDb.insert(workspaces).values({ agencyId: agA.id, name: 'S7 WS A', slug: `s7-ws-a-${runTag}` }).returning();
      const [wsB] = await sysDb.insert(workspaces).values({ agencyId: agB.id, name: 'S7 WS B', slug: `s7-ws-b-${runTag}` }).returning();
      const pw = `Step7Test_${runTag}!`;
      const [uA] = await sysDb.insert(users).values({ email: `s7-a-${runTag}@example.test`, passwordHash: hashPassword(pw), fullName: 'S7 A' }).returning();
      const [uB] = await sysDb.insert(users).values({ email: `s7-b-${runTag}@example.test`, passwordHash: hashPassword(pw), fullName: 'S7 B' }).returning();
      userAId = uA.id;
      userBId = uB.id;
      await sysDb.insert(workspaceMemberships).values([
        { workspaceId: wsA.id, userId: uA.id, role: 'owner' },
        { workspaceId: wsB.id, userId: uB.id, role: 'owner' },
      ]);

      // Seed Workspace B rows across all 5 Step 7 tables & confirm RLS isolation from Workspace A
      const bIds = await withTenantDb({ userId: uB.id, workspaceId: wsB.id }, async (tx) => {
        const [ed] = await tx.insert(emailDomains).values({ workspaceId: wsB.id, domain: `b-${runTag}.example.test` }).returning();
        const [et] = await tx.insert(emailTemplates).values({ workspaceId: wsB.id, name: 'B Tpl', subject: 'Hi' }).returning();
        const [cp] = await tx.insert(campaigns).values({ workspaceId: wsB.id, name: 'B Camp', subject: 'Hi' }).returning();
        const [cr] = await tx.insert(campaignRecipients).values({ workspaceId: wsB.id, campaignId: cp.id, email: 'b@example.test' }).returning();
        const [sp] = await tx.insert(suppressions).values({ workspaceId: wsB.id, email: 'sup-b@example.test' }).returning();
        return { ed, et, cp, cr, sp };
      });
      await withTenantDb({ userId: uA.id, workspaceId: wsA.id }, async (tx) => {
        assert.equal((await tx.select().from(emailDomains).where(eq(emailDomains.id, bIds.ed.id))).length, 0);
        assert.equal((await tx.select().from(emailTemplates).where(eq(emailTemplates.id, bIds.et.id))).length, 0);
        assert.equal((await tx.select().from(campaigns).where(eq(campaigns.id, bIds.cp.id))).length, 0);
        assert.equal((await tx.select().from(campaignRecipients).where(eq(campaignRecipients.id, bIds.cr.id))).length, 0);
        assert.equal((await tx.select().from(suppressions).where(eq(suppressions.id, bIds.sp.id))).length, 0);
      });

      const app = createApp();
      server = app.listen(0, '127.0.0.1');
      await new Promise<void>((resolve) => server!.once('listening', () => resolve()));
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

      const loginRes = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: `s7-a-${runTag}@example.test`, password: pw }),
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

      // Seed 2 contacts in WS A: 1 active (no firstName -> tests merge fallback!), 1 suppressed!
      await withTenantDb({ userId: uA.id, workspaceId: wsA.id }, async (tx) => {
        await tx.insert(contacts).values([
          { workspaceId: wsA.id, fullName: '', email: `ok-${runTag}@example.test`, source: 'Test', status: 'New' },
          { workspaceId: wsA.id, fullName: 'Muted', email: `muted-${runTag}@example.test`, source: 'Test', status: 'New' },
        ]);
        await tx.insert(suppressions).values({ workspaceId: wsA.id, email: `muted-${runTag}@example.test`, reason: 'manual' });
      });

      // 1. Create domain (unverified) + template + campaign
      const dom = (await reqA('/api/email/domains', 'POST', { domain: `mail-${runTag}.example.test`, stream: 'marketing', provider: 'dev_sink' })).body.domain;
      const tpl = (await reqA('/api/email/templates', 'POST', {
        name: 'Welcome',
        subject: 'Hello {{first_name | default: "friend"}}',
        physicalAddress: '100 Main St, Austin, TX 78701',
        ast: { version: 1, accentColor: '#2563eb', backgroundColor: '#f8fafc', blocks: [{ id: 'b1', type: 'text', props: { text: 'Hi {{first_name | default: "there"}}!' } }] },
      })).body.template;
      const camp = (await reqA('/api/email/campaigns', 'POST', {
        name: 'Launch Blast',
        emailDomainId: dom.id,
        templateId: tpl.id,
        subject: 'Hello {{first_name | default: "friend"}}',
        physicalAddress: '100 Main St, Austin, TX 78701',
      })).body.campaign;

      // 2. Unverified domain MUST block bulk send (400)!
      const blocked = await reqA(`/api/email/campaigns/${camp.id}/send`, 'POST');
      assert.equal(blocked.status, 400);

      // 3. Verify DNS -> dispatch campaign -> confirm 1 sent (merge fallback!) + 1 skipped (suppressed!)
      const ver = await reqA(`/api/email/domains/${dom.id}/verify`, 'POST');
      assert.equal(ver.body.check.verified, true);
      const sent = await reqA(`/api/email/campaigns/${camp.id}/send`, 'POST');
      assert.equal(sent.status, 200);
      assert.equal(sent.body.stats.sent, 1);
      assert.equal(sent.body.stats.skipped, 1);

      const sink = getDevSinkEmails();
      assert.equal(sink.length, 1);
      assert.equal(sink[0].subject, 'Hello friend');
      assert.ok(sink[0].html.includes('Hi there!'));
      assert.equal(sink[0].headers?.['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');

      // 4. RFC 8058 One-Click POST unsubscribe -> adds suppression + sets contacts.dnd_email = true!
      const unsubHeader = sink[0].headers?.['List-Unsubscribe'] || '';
      const unsubUrl = unsubHeader.replace(/^<|>$/g, '');
      const unsubPath = new URL(unsubUrl).pathname;
      const unsubRes = await fetch(`${base}${unsubPath}`, { method: 'POST' });
      assert.equal(unsubRes.status, 200);
      const [cAfter] = await withTenantDb({ userId: uA.id, workspaceId: wsA.id }, (tx) =>
        tx.select().from(contacts).where(eq(contacts.email, `ok-${runTag}@example.test`)).limit(1)
      );
      assert.equal(cAfter.dndEmail, true);

      // 5. Signed Email Webhook: reject bad sig (400), accept valid bounce sig -> auto-suppresses email!
      const whPayload = JSON.stringify({ type: 'hard_bounce', workspaceId: wsA.id, email: `bounce-${runTag}@example.test`, providerMsgId: sink[0].providerMsgId });
      const badWh = await fetch(`${base}/api/webhooks/email`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-leadpulse-signature': 'sha256=deadbeef' },
        body: whPayload,
      });
      assert.equal(badWh.status, 400);
      const okWh = await fetch(`${base}/api/webhooks/email`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-leadpulse-signature': signEmailWebhookPayload(whPayload, whSecret) },
        body: whPayload,
      });
      assert.equal(okWh.status, 200);
      const supList = await reqA('/api/email/suppressions');
      assert.ok(supList.body.suppressions.some((s: any) => s.email === `bounce-${runTag}@example.test` && s.reason === 'hard_bounce'));

      // 6. Signed 2-Way Inbound Email Reply Webhook -> syncs straight into Step 6 Inbox!
      const inPayload = JSON.stringify({
        workspaceId: wsA.id,
        fromEmail: `ok-${runTag}@example.test`,
        fromName: 'Ada Reply',
        subject: 'Re: Hello friend',
        text: 'Yes, let us schedule a call Tuesday!',
      });
      const inRes = await fetch(`${base}/api/webhooks/email/inbound`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-leadpulse-signature': signEmailWebhookPayload(inPayload, whSecret) },
        body: inPayload,
      });
      assert.equal(inRes.status, 201);
      const [inboxConv] = await withTenantDb({ userId: uA.id, workspaceId: wsA.id }, (tx) =>
        tx.select().from(conversations).where(eq(conversations.channel, 'email')).limit(1)
      );
      assert.ok(inboxConv);
      const [inboxMsg] = await withTenantDb({ userId: uA.id, workspaceId: wsA.id }, (tx) =>
        tx.select().from(messages).where(eq(messages.conversationId, inboxConv.id)).limit(1)
      );
      assert.ok(inboxMsg.body.includes('schedule a call Tuesday'));
    } finally {
      setEmailDnsVerifierForTests(null);
      clearDevSinkEmails();
      if (prevSecret === undefined) delete process.env.EMAIL_WEBHOOK_SECRET;
      else process.env.EMAIL_WEBHOOK_SECRET = prevSecret;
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
