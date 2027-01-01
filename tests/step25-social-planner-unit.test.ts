import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canScheduleOrPublishPost,
  getSocialPublishAdapter,
  parseSocialPostsCsv,
  resolveLocalDateTimeToUtc,
  setPlannerFetchForTests,
  setSocialPlannerAdapterForTests,
  SocialPublishNotConfiguredError,
  validateSocialPostForPlatforms,
} from '../server/src/social-planner/planner-service.js';

test('Step 9 Social Planner Unit: timezone scheduling, DST accuracy & CSV bulk import', () => {
  // Winter New York (EST UTC-5): 09:30 local == 14:30 UTC
  const est = resolveLocalDateTimeToUtc('2027-01-15', '09:30', 'America/New_York');
  assert.equal(est.toISOString(), '2027-01-15T14:30:00.000Z');

  // Summer New York (EDT UTC-4): 09:30 local == 13:30 UTC
  const edt = resolveLocalDateTimeToUtc('2027-07-15', '09:30', 'America/New_York');
  assert.equal(edt.toISOString(), '2027-07-15T13:30:00.000Z');

  // Asia/Kolkata (IST UTC+5:30): 15:00 local == 09:30 UTC
  const ist = resolveLocalDateTimeToUtc('2027-01-15', '15:00', 'Asia/Kolkata');
  assert.equal(ist.toISOString(), '2027-01-15T09:30:00.000Z');

  const csv = [
    'caption,platforms,scheduled_date,scheduled_time,timezone',
    '"Launch post #SaaS",linkedin|x,2027-01-15,09:30,America/New_York',
    '"Quick tip",facebook,2027-01-16,10:00,UTC',
  ].join('\n');
  const parsed = parseSocialPostsCsv(csv);
  assert.equal(parsed.length, 2);
  assert.deepEqual(parsed[0].platforms, ['linkedin', 'x']);
  assert.equal(parsed[0].scheduledAt?.toISOString(), '2027-01-15T14:30:00.000Z');
  assert.equal(parsed[1].platforms[0], 'facebook');
});

test('Step 9 Social Planner Unit: char limits, hashtag/aspect-ratio warnings & approval locking', () => {
  const longText = 'A'.repeat(300) + ' #one #two #three #four';
  const res = validateSocialPostForPlatforms({
    caption: longText,
    networkOverrides: { x: { caption: 'Short tweet!' } },
    platforms: ['x', 'instagram', 'youtube'],
    media: [{ mimeType: 'image/jpeg', width: 2400, height: 800 }], // 3:1 aspect ratio -> warn on IG
  });

  const xRes = res.find((r) => r.platform === 'x')!;
  assert.equal(xRes.overLimit, false); // override kept it under 280!
  assert.equal(xRes.effectiveCaption, 'Short tweet!');

  const xNoOverride = validateSocialPostForPlatforms({ caption: longText, platforms: ['x'] })[0];
  assert.equal(xNoOverride.overLimit, true);
  assert.ok(xNoOverride.warnings.some((w) => w.includes('hashtags')));

  const igRes = res.find((r) => r.platform === 'instagram')!;
  assert.ok(igRes.warnings.some((w) => w.includes('aspect ratio')));

  const ytRes = res.find((r) => r.platform === 'youtube')!;
  assert.ok(ytRes.errors.some((e) => e.includes('video file')));

  // Approval lock blocks needs_approval until signed off
  assert.equal(canScheduleOrPublishPost({ status: 'needs_approval', approvedAt: null, approvalBy: null }).allowed, false);
  assert.equal(canScheduleOrPublishPost({ status: 'needs_approval', approvedAt: new Date(), approvalBy: 'Jane Client' }).allowed, true);
  assert.equal(canScheduleOrPublishPost({ status: 'draft' }).allowed, true);
});

test('Step 9 Social Planner Unit: Meta/LinkedIn/X publishing adapters & YouTube/TikTok honest stubs', async () => {
  await assert.rejects(
    () => getSocialPublishAdapter('youtube').publish({ externalAccountId: 'yt1', accessToken: 'tok', caption: 'hi', mediaUrls: [] }),
    (e: unknown) => e instanceof SocialPublishNotConfiguredError
  );
  await assert.rejects(
    () => getSocialPublishAdapter('tiktok').publish({ externalAccountId: 'tt1', accessToken: 'tok', caption: 'hi', mediaUrls: [] }),
    (e: unknown) => e instanceof SocialPublishNotConfiguredError
  );

  try {
    let igContainerCreated = false;
    setPlannerFetchForTests((async (url) => {
      const u = String(url);
      if (u.includes('/media_publish')) return new Response(JSON.stringify({ id: 'ig_pub_1' }), { status: 200 });
      if (u.includes('/media')) { igContainerCreated = true; return new Response(JSON.stringify({ id: 'ig_cnt_1' }), { status: 200 }); }
      if (u.includes('/feed')) return new Response(JSON.stringify({ id: 'fb_post_1' }), { status: 200 });
      if (u.includes('api.linkedin.com/rest/posts')) return new Response('', { status: 201, headers: { 'x-restli-id': 'urn:li:share:99' } });
      if (u.includes('api.twitter.com/2/tweets')) return new Response(JSON.stringify({ data: { id: 'tw_123' } }), { status: 201 });
      return new Response('{}', { status: 200 });
    }) as typeof fetch);

    const fb = await getSocialPublishAdapter('facebook').publish({ externalAccountId: 'pg_1', accessToken: 't', caption: 'Hi FB', mediaUrls: [] });
    assert.equal(fb.externalPostId, 'fb_post_1');

    const ig = await getSocialPublishAdapter('instagram').publish({ externalAccountId: 'ig_1', accessToken: 't', caption: 'Hi IG', mediaUrls: ['https://cdn.example/a.jpg'] });
    assert.equal(igContainerCreated, true);
    assert.equal(ig.externalPostId, 'ig_pub_1');

    const li = await getSocialPublishAdapter('linkedin').publish({ externalAccountId: 'urn:li:organization:1', accessToken: 't', caption: 'Hi LI', mediaUrls: [] });
    assert.equal(li.externalPostId, 'urn:li:share:99');

    const tw = await getSocialPublishAdapter('x').publish({ externalAccountId: 'x1', accessToken: 't', caption: 'Hi X', mediaUrls: [] });
    assert.equal(tw.externalPostId, 'tw_123');

    setSocialPlannerAdapterForTests('x', { platform: 'x', publish: async () => ({ externalPostId: 'mock_x' }) });
    assert.equal((await getSocialPublishAdapter('x').publish({ externalAccountId: 'a', accessToken: 'b', caption: 'c', mediaUrls: [] })).externalPostId, 'mock_x');
    setSocialPlannerAdapterForTests('x', null);
  } finally {
    setPlannerFetchForTests(null);
  }
});

test('Step 9 Social Planner Unit: migration FORCE RLS, idempotent publish guard, BullMQ worker & SW v20', () => {
  const root = process.cwd();
  const sql = fs.readFileSync(path.join(root, 'server/migrations/0025_social_media_planner.sql'), 'utf8');
  for (const tbl of ['social_accounts', 'social_queues', 'social_posts']) {
    assert.ok(sql.includes(`lp_v2.${tbl}`), `Missing table ${tbl}`);
    assert.ok(sql.includes(`'${tbl}'`), `Missing RLS table ${tbl}`);
  }
  assert.ok(sql.includes('ENABLE ROW LEVEL SECURITY'));
  assert.ok(sql.includes('FORCE ROW LEVEL SECURITY'));
  assert.ok(sql.includes('REVOKE ALL ON'));

  const svc = fs.readFileSync(path.join(root, 'server/src/social-planner/planner-service.ts'), 'utf8');
  assert.ok(svc.includes('if (externalIds[platform]) continue;'), 'Idempotent publish must skip already-published platforms');
  assert.ok(svc.includes('canScheduleOrPublishPost'));

  const qSrc = fs.readFileSync(path.join(root, 'server/src/queue.ts'), 'utf8');
  assert.ok(qSrc.includes("jobType === 'social.post.publish'"));
  assert.ok(qSrc.includes('delayMs'));

  const swText = fs.readFileSync(path.join(root, 'sw.js'), 'utf8');
  const swMatch = swText.match(/leadpulse-pwa-v(\d+)/);
  assert.ok(swMatch && Number(swMatch[1]) >= 20, 'Expected sw.js cache version >= v20');
  assert.ok(swText.includes('/social-planner-ui.js'));

  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  for (const id of ['view-social-planner', 'sp-post-form', 'sp-calendar-mount', 'sp-csv-form', 'sp-queue-form']) {
    const matches = html.match(new RegExp(`id="${id}"`, 'g')) || [];
    assert.equal(matches.length, 1, `Expected unique id="${id}" in index.html`);
  }
});
