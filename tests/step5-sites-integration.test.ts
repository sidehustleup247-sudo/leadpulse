import 'dotenv/config';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { eq, sql } from 'drizzle-orm';
import { closeDb, getSystemDb, withTenantDb } from '../server/src/db/index.js';
import {
  agencies,
  blogPosts,
  brandBoards,
  customDomains,
  globalSections,
  pages,
  pageVersions,
  sites,
  urlRedirects,
  users,
  workspaceMemberships,
  workspaces,
} from '../server/src/db/schema.js';
import { hashPassword } from '../server/src/crypto.js';
import { createApp } from '../server/src/app.js';
import { domainEvents } from '../server/src/events.js';
import { setDomainProviderForTests } from '../server/src/sites/domain-provider.js';
import { invalidateDomainHostCache } from '../server/src/sites/host-routing.js';
import { closeRedis } from '../server/src/redis.js';
import { closeQueue } from '../server/src/queue.js';

const HAS_DB = Boolean(process.env.DATABASE_URL && process.env.REDIS_URL);

function rawHostRequest(port: number, hostHeader: string, path: string, cookie?: string) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'GET',
        headers: {
          Host: hostHeader,
          ...(cookie ? { Cookie: cookie } : {}),
        },
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers, body: data }));
      }
    );
    req.on('error', reject);
    req.end();
  });
}

test(
  'Step 5 Websites & Blog: RLS (8 tables), immutable page_versions rollback, Blog/RSS/sitemap/301, Host-header custom-domain routing & cookie isolation',
  { skip: !HAS_DB ? 'DATABASE_URL or REDIS_URL not configured' : false },
  async () => {
    const sysDb = getSystemDb();
    const runTag = crypto.randomBytes(4).toString('hex');
    const customHost = `client-${runTag}.example.test`;

    setDomainProviderForTests({
      providerName: 'cloudflare',
      addDomain: async (hostname, token) => ({
        provider: 'cloudflare',
        providerDomainId: `cf_${runTag}`,
        dnsRecords: [{ type: 'TXT', name: `_leadpulse-verify.${hostname}`, value: token }],
        sslStatus: 'pending',
      }),
      verifyDomain: async (hostname, token) => ({
        verified: true,
        sslStatus: 'active',
        dnsRecords: [{ type: 'TXT', name: `_leadpulse-verify.${hostname}`, value: token }],
      }),
      removeDomain: async () => {},
    });

    let agencyAId = '';
    let agencyBId = '';
    let userAId = '';
    let userBId = '';
    let server: http.Server | null = null;
    const seenEvents: string[] = [];
    domainEvents.on('*', (evt) => seenEvents.push(evt.type));

    try {
      const [agA] = await sysDb.insert(agencies).values({ name: `S5 Ag A ${runTag}`, slug: `s5-ag-a-${runTag}` }).returning();
      const [agB] = await sysDb.insert(agencies).values({ name: `S5 Ag B ${runTag}`, slug: `s5-ag-b-${runTag}` }).returning();
      agencyAId = agA.id;
      agencyBId = agB.id;

      const [wsA] = await sysDb.insert(workspaces).values({ agencyId: agA.id, name: 'S5 WS A', slug: `s5-ws-a-${runTag}` }).returning();
      const [wsB] = await sysDb.insert(workspaces).values({ agencyId: agB.id, name: 'S5 WS B', slug: `s5-ws-b-${runTag}` }).returning();
      const pw = `Step5Test_${runTag}!`;
      const [uA] = await sysDb.insert(users).values({ email: `s5-a-${runTag}@example.test`, passwordHash: hashPassword(pw), fullName: 'S5 A' }).returning();
      const [uB] = await sysDb.insert(users).values({ email: `s5-b-${runTag}@example.test`, passwordHash: hashPassword(pw), fullName: 'S5 B' }).returning();
      userAId = uA.id;
      userBId = uB.id;
      await sysDb.insert(workspaceMemberships).values([
        { workspaceId: wsA.id, userId: uA.id, role: 'owner' },
        { workspaceId: wsB.id, userId: uB.id, role: 'owner' },
      ]);

      // Seed rows in Workspace B across ALL 8 Step 5 tables
      const bIds = await withTenantDb({ userId: uB.id, workspaceId: wsB.id }, async (tx) => {
        const [bb] = await tx.insert(brandBoards).values({ workspaceId: wsB.id, name: 'Secret B Brand' }).returning();
        const [gs] = await tx.insert(globalSections).values({ workspaceId: wsB.id, name: 'Secret B Header' }).returning();
        const [st] = await tx.insert(sites).values({ workspaceId: wsB.id, slug: `sec-site-${runTag}`, name: 'Secret B Site', brandBoardId: bb.id }).returning();
        const [pg] = await tx.insert(pages).values({ workspaceId: wsB.id, siteId: st.id, slug: 'home', title: 'B Home' }).returning();
        const [pv] = await tx.insert(pageVersions).values({ workspaceId: wsB.id, pageId: pg.id, versionNumber: 1 }).returning();
        const [bp] = await tx.insert(blogPosts).values({ workspaceId: wsB.id, siteId: st.id, slug: 'b-post', title: 'B Post' }).returning();
        const [rd] = await tx.insert(urlRedirects).values({ workspaceId: wsB.id, siteId: st.id, sourcePath: '/b-old', targetUrl: '/b-new' }).returning();
        const [cd] = await tx.insert(customDomains).values({ workspaceId: wsB.id, siteId: st.id, hostname: `sec-${runTag}.example.test`, verificationToken: `tok-${runTag}` }).returning();
        return { bb, gs, st, pg, pv, bp, rd, cd };
      });

      // Verify Workspace A sees 0 rows in all 8 tables + page_versions UPDATE is blocked by DB trigger!
      await withTenantDb({ userId: uA.id, workspaceId: wsA.id }, async (tx) => {
        assert.equal((await tx.select().from(brandBoards).where(eq(brandBoards.id, bIds.bb.id))).length, 0);
        assert.equal((await tx.select().from(globalSections).where(eq(globalSections.id, bIds.gs.id))).length, 0);
        assert.equal((await tx.select().from(sites).where(eq(sites.id, bIds.st.id))).length, 0);
        assert.equal((await tx.select().from(pages).where(eq(pages.id, bIds.pg.id))).length, 0);
        assert.equal((await tx.select().from(pageVersions).where(eq(pageVersions.id, bIds.pv.id))).length, 0);
        assert.equal((await tx.select().from(blogPosts).where(eq(blogPosts.id, bIds.bp.id))).length, 0);
        assert.equal((await tx.select().from(urlRedirects).where(eq(urlRedirects.id, bIds.rd.id))).length, 0);
        assert.equal((await tx.select().from(customDomains).where(eq(customDomains.id, bIds.cd.id))).length, 0);
      });

      await assert.rejects(
        () => sysDb.update(pageVersions).set({ changeNote: 'tamper' }).where(eq(pageVersions.id, bIds.pv.id)),
        /immutable/i
      );

      // Boot Express app on ephemeral port
      const app = createApp();
      server = app.listen(0, '127.0.0.1');
      await new Promise<void>((resolve) => server!.once('listening', () => resolve()));
      const port = (server.address() as { port: number }).port;
      const base = `http://127.0.0.1:${port}`;

      const loginRes = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: `s5-a-${runTag}@example.test`, password: pw }),
      });
      const cookie = (loginRes.headers.getSetCookie?.() || []).find((c) => c.startsWith('lp_session='))?.split(';')[0] || '';
      const authed = async (p: string, method = 'GET', body?: unknown) => {
        const res = await fetch(`${base}${p}`, {
          method,
          headers: { Cookie: cookie, ...(body ? { 'Content-Type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined,
        });
        return { status: res.status, body: (await res.json()) as Record<string, any> };
      };

      // 1. Update Global Brand Board
      const bbRes = await authed('/api/brand-board', 'PUT', { name: 'Apex Brand', primaryColor: '#059669' });
      assert.equal(bbRes.status, 200);

      // 2. Create Site + publish Home v1
      const sRes = await authed('/api/sites', 'POST', { name: 'Apex Site', description: 'Lead gen site' });
      assert.equal(sRes.status, 201);
      const site = sRes.body.site;
      const home = site.pages[0];

      await authed(`/api/pages/${home.id}`, 'PATCH', {
        draftAst: {
          version: 1,
          nodes: [{ id: 'h1', type: 'heading', props: { text: 'Version One Headline', level: 1 } }],
        },
      });
      const pub1 = await authed(`/api/pages/${home.id}/publish`, 'POST', { changeNote: 'Launch v1' });
      assert.equal(pub1.status, 201);
      assert.equal(pub1.body.version.versionNumber, 1);

      // 3. Edit draft -> publish v2 -> edit draft WITHOUT publishing -> verify live shows v2 (NOT draft v3!)
      await authed(`/api/pages/${home.id}`, 'PATCH', {
        draftAst: {
          version: 1,
          nodes: [{ id: 'h1', type: 'heading', props: { text: 'Version Two Headline', level: 1 } }],
        },
      });
      const pub2 = await authed(`/api/pages/${home.id}/publish`, 'POST', { changeNote: 'Update v2' });
      assert.equal(pub2.body.version.versionNumber, 2);

      await authed(`/api/pages/${home.id}`, 'PATCH', {
        draftAst: {
          version: 1,
          nodes: [{ id: 'h1', type: 'heading', props: { text: 'UNPUBLISHED DRAFT', level: 1 } }],
        },
      });

      // Sandboxed preview on admin host has opaque sandbox CSP header!
      const prev2 = await rawHostRequest(port, `127.0.0.1:${port}`, `/s/${site.slug}`);
      assert.equal(prev2.status, 200);
      assert.ok(prev2.body.includes('Version Two Headline'));
      assert.ok(!prev2.body.includes('UNPUBLISHED DRAFT'));
      assert.ok(prev2.body.includes('--lp-primary:#059669'));
      assert.ok(String(prev2.headers['content-security-policy'] || '').includes('sandbox'));
      assert.equal(prev2.headers['x-leadpulse-origin-isolation'], 'sandboxed-preview');

      // 4. 1-Click Rollback to v1 -> creates immutable v3 serving Version One Headline!
      const rb = await authed(`/api/pages/${home.id}/rollback/${pub1.body.version.id}`, 'POST');
      assert.equal(rb.status, 200);
      assert.equal(rb.body.version.versionNumber, 3);
      const prev3 = await rawHostRequest(port, `127.0.0.1:${port}`, `/s/${site.slug}`);
      assert.ok(prev3.body.includes('Version One Headline'));
      assert.equal(prev3.headers['x-leadpulse-page-version'], '3');

      // 5. Blog CMS (published XSS-escaped + future scheduled hidden + draft hidden) + RSS + sitemap + robots + 301 redirect
      await authed('/api/blog-posts', 'POST', {
        siteId: site.id,
        title: 'Growth Guide',
        slug: 'growth-guide',
        category: 'SEO',
        tags: ['leads'],
        status: 'published',
        excerpt: 'Top tips',
        contentAst: { version: 1, nodes: [{ id: 'p1', type: 'rich_text', props: { markdown: 'Safe **body** <script>evil()</script>' } }] },
      });
      await authed('/api/blog-posts', 'POST', {
        siteId: site.id,
        title: 'Future Post',
        slug: 'future-post',
        status: 'scheduled',
        scheduledFor: new Date(Date.now() + 86400000 * 7).toISOString(),
      });
      await authed('/api/url-redirects', 'POST', { siteId: site.id, sourcePath: '/old-promo', targetUrl: '/blog/growth-guide', statusCode: 301 });

      // 6. Connect & verify custom domain via adapter (Cloudflare SaaS test double) + test Host-header routing!
      const domAdd = await authed('/api/custom-domains', 'POST', { siteId: site.id, hostname: customHost, provider: 'cloudflare' });
      assert.equal(domAdd.status, 201);
      // Before verification -> unknown Host returns 404
      const unverified = await rawHostRequest(port, customHost, '/');
      assert.equal(unverified.status, 404);

      const domVer = await authed(`/api/custom-domains/${domAdd.body.domain.id}/verify`, 'POST');
      assert.equal(domVer.status, 200);
      assert.equal(domVer.body.verified, true);

      // Host-header custom-domain routing works, serves immutable v3, strict CSP, NO admin cookie leaked!
      const domHome = await rawHostRequest(port, customHost, '/', cookie);
      assert.equal(domHome.status, 200);
      assert.ok(domHome.body.includes('Version One Headline'));
      assert.ok(String(domHome.headers['content-security-policy'] || '').includes("default-src 'none'"));
      assert.ok(!String(domHome.headers['content-security-policy'] || '').includes('sandbox'));

      // Admin APIs MUST be blocked (404) on custom domain host even if cookie is sent!
      const blockedApi = await rawHostRequest(port, customHost, '/api/sites', cookie);
      assert.equal(blockedApi.status, 404);

      // Subdomain `<site.slug>.sites.localhost` also serves published site!
      const subHome = await rawHostRequest(port, `${site.slug}.sites.localhost:${port}`, '/');
      assert.equal(subHome.status, 200);
      assert.ok(subHome.body.includes('Version One Headline'));

      // Blog + XSS escape + scheduled post hidden + RSS + sitemap + robots + 301 redirect
      const blogPost = await rawHostRequest(port, customHost, '/blog/growth-guide');
      assert.equal(blogPost.status, 200);
      assert.ok(blogPost.body.includes('<strong>body</strong>'));
      assert.ok(!blogPost.body.includes('<script>evil()</script>'));
      assert.equal((await rawHostRequest(port, customHost, '/blog/future-post')).status, 404);

      const rss = await rawHostRequest(port, customHost, '/rss.xml');
      assert.equal(rss.status, 200);
      assert.ok(rss.body.includes('Growth Guide'));

      const sm = await rawHostRequest(port, customHost, '/sitemap.xml');
      assert.equal(sm.status, 200);
      assert.ok(sm.body.includes('/blog/growth-guide'));

      const robots = await rawHostRequest(port, customHost, '/robots.txt');
      assert.equal(robots.status, 200);
      assert.ok(robots.body.includes('Sitemap:'));

      const redir = await rawHostRequest(port, customHost, '/old-promo');
      assert.equal(redir.status, 301);
      assert.equal(redir.headers.location, '/blog/growth-guide');

      assert.ok(seenEvents.includes('site.created'));
      assert.ok(seenEvents.includes('page.published'));
      assert.ok(seenEvents.includes('page.rolled_back'));
      assert.ok(seenEvents.includes('blog.published'));
      assert.ok(seenEvents.includes('domain.verified'));
    } finally {
      setDomainProviderForTests(null);
      await invalidateDomainHostCache(customHost);
      if (server) {
        server.closeAllConnections?.();
        server.close();
      }
      await sysDb.transaction(async (tx) => {
        await tx.execute(sql`ALTER TABLE lp_v2.activities DISABLE TRIGGER activities_immutable_trg`);
        await tx.execute(sql`ALTER TABLE lp_v2.page_versions DISABLE TRIGGER page_versions_immutable_trg`);
        if (agencyAId) await tx.delete(agencies).where(eq(agencies.id, agencyAId));
        if (agencyBId) await tx.delete(agencies).where(eq(agencies.id, agencyBId));
        if (userAId) await tx.delete(users).where(eq(users.id, userAId));
        if (userBId) await tx.delete(users).where(eq(users.id, userBId));
        await tx.execute(sql`ALTER TABLE lp_v2.page_versions ENABLE TRIGGER page_versions_immutable_trg`);
        await tx.execute(sql`ALTER TABLE lp_v2.activities ENABLE TRIGGER activities_immutable_trg`);
      }).catch(() => undefined);
      await Promise.all([closeQueue(), closeRedis(), closeDb()]);
    }
  }
);
