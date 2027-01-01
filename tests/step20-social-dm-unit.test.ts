import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractMetaSocialWebhookEvents,
  getSocialDmAdapter,
  isMeta24hWindowOpen,
  isMetaSocialChannel,
  isSocialMsgChannel,
  listSocialProviderStatuses,
  matchCommentKeyword,
  msgChannelToProvider,
  providerToMsgChannel,
  setSocialDmAdapterForTests,
  SocialNotConfiguredError,
  SocialPendingApprovalError,
  verifyMetaWebhookSignature,
} from '../server/src/social/service.js';
import {
  validateWorkflowGraph,
  WORKFLOW_NODE_TYPES,
  WORKFLOW_TRIGGER_TYPES,
} from '../server/src/workflows/engine.js';

test('Step 4 Social DM Unit: X-Hub-Signature-256 HMAC verification fails closed on bad/missing signatures', () => {
  const secret = 'meta-social-secret-test';
  const raw = JSON.stringify({ object: 'instagram', entry: [] });
  const goodSig = 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex');

  assert.equal(verifyMetaWebhookSignature(raw, goodSig, secret), true);
  assert.equal(verifyMetaWebhookSignature(Buffer.from(raw, 'utf8'), goodSig, secret), true);
  assert.equal(verifyMetaWebhookSignature(raw + ' ', goodSig, secret), false);
  assert.equal(verifyMetaWebhookSignature(raw, goodSig, 'wrong-secret'), false);
  assert.equal(verifyMetaWebhookSignature(raw, undefined, secret), false);
  assert.equal(verifyMetaWebhookSignature(raw, 'sha256=bad', secret), false);
  assert.equal(verifyMetaWebhookSignature(raw, goodSig, ''), false);
});

test('Step 4 Social DM Unit: Meta webhook parser handles IG/FB DMs, media, story replies, reactions, echoes, receipts & comments', () => {
  const igPayload = {
    object: 'instagram',
    entry: [
      {
        id: 'ig_biz_1',
        messaging: [
          {
            sender: { id: 'ig_user_42' },
            recipient: { id: 'ig_biz_1' },
            timestamp: 1767225600000,
            message: { mid: 'm_txt_1', text: 'Send me the GUIDE please' },
          },
          {
            sender: { id: 'ig_biz_1' },
            recipient: { id: 'ig_user_42' },
            timestamp: 1767225601000,
            message: { mid: 'm_echo_1', is_echo: true, text: 'echo skipped' },
          },
          {
            sender: { id: 'ig_user_42' },
            recipient: { id: 'ig_biz_1' },
            timestamp: 1767225602000,
            message: {
              mid: 'm_story_1',
              text: 'Love this!',
              reply_to: { story: { url: 'https://cdn.example/story.jpg' } },
            },
          },
          {
            sender: { id: 'ig_user_42' },
            recipient: { id: 'ig_biz_1' },
            timestamp: 1767225603000,
            message: {
              mid: 'm_media_1',
              attachments: [{ type: 'image', payload: { url: 'https://cdn.example/photo.png' } }],
            },
          },
          {
            sender: { id: 'ig_user_42' },
            recipient: { id: 'ig_biz_1' },
            timestamp: 1767225604000,
            reaction: { mid: 'm_out_1', action: 'react', emoji: '❤️' },
          },
          {
            sender: { id: 'ig_user_42' },
            recipient: { id: 'ig_biz_1' },
            timestamp: 1767225605000,
            delivery: { mids: ['m_out_1', 'm_out_2'], watermark: 1767225605000 },
          },
          {
            sender: { id: 'ig_user_42' },
            recipient: { id: 'ig_biz_1' },
            timestamp: 1767225606000,
            read: { watermark: 1767225606000 },
          },
        ],
        changes: [
          {
            field: 'comments',
            value: {
              id: 'ig_cmt_99',
              text: 'GUIDE!',
              media: { id: 'ig_post_7' },
              from: { id: 'ig_user_42', username: 'maya_p' },
            },
          },
        ],
      },
    ],
  };

  const ig = extractMetaSocialWebhookEvents(igPayload);
  assert.equal(ig.messages.length, 4); // echo excluded
  assert.equal(ig.messages[0].provider, 'instagram');
  assert.equal(ig.messages[0].body, 'Send me the GUIDE please');
  assert.equal(ig.messages[1].isStoryReply, true);
  assert.equal(ig.messages[1].storyUrl, 'https://cdn.example/story.jpg');
  assert.match(ig.messages[1].body, /^\[Story reply\] Love this!/);
  assert.equal(ig.messages[2].body, '[image attachment]');
  assert.equal(ig.messages[2].attachments[0]?.url, 'https://cdn.example/photo.png');
  assert.equal(ig.messages[3].metadata.socialType, 'reaction');

  assert.equal(ig.receipts.length, 2);
  assert.equal(ig.receipts[0].kind, 'delivery');
  assert.deepEqual(ig.receipts[0].providerMsgIds, ['m_out_1', 'm_out_2']);
  assert.equal(ig.receipts[1].kind, 'read');
  assert.equal(ig.receipts[1].watermarkMs, 1767225606000);

  assert.equal(ig.comments.length, 1);
  assert.equal(ig.comments[0].externalCommentId, 'ig_cmt_99');
  assert.equal(ig.comments[0].postId, 'ig_post_7');
  assert.equal(ig.comments[0].authorName, 'maya_p');

  const fbPayload = {
    object: 'page',
    entry: [
      {
        id: 'fb_page_1',
        messaging: [
          {
            sender: { id: 'fb_psid_8' },
            recipient: { id: 'fb_page_1' },
            timestamp: 1767225700000,
            message: { mid: 'fb_m_1', text: 'Hey Facebook team' },
          },
        ],
        changes: [
          {
            field: 'feed',
            value: {
              item: 'comment',
              verb: 'add',
              comment_id: 'fb_cmt_1',
              post_id: 'fb_post_5',
              message: 'guide please',
              from: { id: 'fb_psid_8', name: 'Alex' },
              created_time: 1767225710,
            },
          },
          {
            field: 'feed',
            value: { item: 'comment', verb: 'remove', comment_id: 'fb_cmt_2', message: 'guide' },
          },
        ],
      },
    ],
  };

  const fb = extractMetaSocialWebhookEvents(fbPayload);
  assert.equal(fb.messages.length, 1);
  assert.equal(fb.messages[0].provider, 'facebook');
  assert.equal(fb.messages[0].body, 'Hey Facebook team');
  assert.equal(fb.comments.length, 1); // verb=remove ignored
  assert.equal(fb.comments[0].externalCommentId, 'fb_cmt_1');
  assert.equal(fb.comments[0].postId, 'fb_post_5');

  const unknown = extractMetaSocialWebhookEvents({ object: 'other', entry: [{ id: '1' }] });
  assert.equal(unknown.messages.length, 0);
  assert.equal(unknown.comments.length, 0);
});

test('Step 4 Social DM Unit: keyword matching, 24-hour Meta window & channel helpers', () => {
  assert.equal(providerToMsgChannel('instagram'), 'instagram_dm');
  assert.equal(providerToMsgChannel('facebook'), 'facebook_messenger');
  assert.equal(providerToMsgChannel('tiktok'), 'tiktok_dm');
  assert.equal(providerToMsgChannel('linkedin'), 'linkedin_dm');
  assert.equal(msgChannelToProvider('instagram_dm'), 'instagram');
  assert.equal(msgChannelToProvider('sms'), null);
  assert.equal(isSocialMsgChannel('linkedin_dm'), true);
  assert.equal(isSocialMsgChannel('whatsapp'), false);
  assert.equal(isMetaSocialChannel('instagram_dm'), true);
  assert.equal(isMetaSocialChannel('facebook_messenger'), true);
  assert.equal(isMetaSocialChannel('tiktok_dm'), false);

  assert.equal(matchCommentKeyword('Can I get the GUIDE?', { keyword: 'GUIDE', matchMode: 'contains' }, 'p1'), true);
  assert.equal(matchCommentKeyword('guide!', { keyword: 'GUIDE', matchMode: 'exact' }, 'p1'), true);
  assert.equal(matchCommentKeyword('send guide now', { keyword: 'GUIDE', matchMode: 'exact' }, 'p1'), false);
  assert.equal(matchCommentKeyword('GUIDE please', { keyword: 'GUIDE', matchMode: 'starts_with' }, 'p1'), true);
  assert.equal(matchCommentKeyword('Please GUIDE', { keyword: 'GUIDE', matchMode: 'starts_with' }, 'p1'), false);
  assert.equal(matchCommentKeyword('GUIDE', { keyword: 'GUIDE', matchMode: 'contains', postId: 'p1' }, 'p2'), false);
  assert.equal(matchCommentKeyword('GUIDE', { keyword: 'GUIDE', matchMode: 'contains', postId: 'p1' }, 'p1'), true);

  const now = Date.parse('2027-01-01T12:00:00Z');
  assert.equal(isMeta24hWindowOpen(new Date(now - 23 * 3_600_000), now).open, true);
  assert.equal(isMeta24hWindowOpen(new Date(now - 24 * 3_600_000), now).open, false);
  assert.equal(isMeta24hWindowOpen(new Date(now - 48 * 3_600_000), now).open, false);
  assert.equal(isMeta24hWindowOpen(null, now).open, false);
});

test('Step 4 Social DM Unit: Meta Graph sendDm payloads, TikTok/LinkedIn pending-approval honesty & test override', async () => {
  const savedEnv = {
    TIKTOK_CLIENT_KEY: process.env.TIKTOK_CLIENT_KEY,
    TIKTOK_CLIENT_SECRET: process.env.TIKTOK_CLIENT_SECRET,
    LINKEDIN_CLIENT_ID: process.env.LINKEDIN_CLIENT_ID,
    LINKEDIN_CLIENT_SECRET: process.env.LINKEDIN_CLIENT_SECRET,
  };
  delete process.env.TIKTOK_CLIENT_KEY;
  delete process.env.TIKTOK_CLIENT_SECRET;
  delete process.env.LINKEDIN_CLIENT_ID;
  delete process.env.LINKEDIN_CLIENT_SECRET;

  try {
    const statuses = listSocialProviderStatuses({});
    const tt = statuses.find((s) => s.provider === 'tiktok')!;
    const li = statuses.find((s) => s.provider === 'linkedin')!;
    assert.equal(tt.available, false);
    assert.equal(tt.status, 'pending_approval');
    assert.match(tt.reason || '', /Pending Partner API Approval/i);
    assert.equal(li.available, false);
    assert.equal(li.status, 'pending_approval');
    assert.match(li.reason || '', /Pending Partner API Approval/i);

    await assert.rejects(
      () => getSocialDmAdapter('tiktok').sendDm({ pageOrIgId: 'x', accessToken: 'y', recipientId: 'z', text: 'hi' }),
      (err: unknown) => err instanceof SocialPendingApprovalError
    );
    await assert.rejects(
      () => getSocialDmAdapter('linkedin').sendDm({ pageOrIgId: 'x', accessToken: 'y', recipientId: 'z', text: 'hi' }),
      (err: unknown) => err instanceof SocialPendingApprovalError
    );

    // Unconfigured IG/FB fails honestly
    await assert.rejects(
      () => getSocialDmAdapter('instagram').sendDm({ pageOrIgId: '', accessToken: '', recipientId: 'u1', text: 'hi' }),
      (err: unknown) => err instanceof SocialNotConfiguredError
    );

    // Mocked FB normal DM -> includes messaging_type: RESPONSE & recipient.id
    let capturedFb: { url: string; body: Record<string, any> } | null = null;
    const fbRes = await getSocialDmAdapter('facebook').sendDm({
      pageOrIgId: 'pg_10',
      accessToken: 'tok_fb',
      recipientId: 'psid_99',
      text: 'Hello from LeadPulse',
      fetchFn: (async (url, init) => {
        capturedFb = { url: String(url), body: JSON.parse(String(init?.body || '{}')) };
        return new Response(JSON.stringify({ message_id: 'fb_mid_123' }), { status: 200 });
      }) as typeof fetch,
    });
    assert.equal(fbRes.providerMsgId, 'fb_mid_123');
    assert.equal((capturedFb as any)?.body?.messaging_type, 'RESPONSE');
    assert.equal((capturedFb as any)?.body?.recipient?.id, 'psid_99');
    assert.equal((capturedFb as any)?.body?.message?.text, 'Hello from LeadPulse');

    // Mocked IG private comment reply -> uses recipient.comment_id (Meta exception outside 24h DM window)
    let capturedIg: { body: Record<string, any> } | null = null;
    const igRes = await getSocialDmAdapter('instagram').sendDm({
      pageOrIgId: 'ig_20',
      accessToken: 'tok_ig',
      recipientId: '',
      replyToCommentId: 'ig_cmt_99',
      text: 'Here is your guide!',
      fetchFn: (async (_url, init) => {
        capturedIg = { body: JSON.parse(String(init?.body || '{}')) };
        return new Response(JSON.stringify({ message_id: 'ig_mid_456' }), { status: 200 });
      }) as typeof fetch,
    });
    assert.equal(igRes.providerMsgId, 'ig_mid_456');
    assert.deepEqual((capturedIg as any)?.body?.recipient, { comment_id: 'ig_cmt_99' });
    assert.equal((capturedIg as any)?.body?.messaging_type, undefined);

    // Override & restore test hook
    setSocialDmAdapterForTests('instagram', {
      provider: 'instagram',
      isAvailable: () => ({ available: true }),
      sendDm: async () => ({ providerMsgId: 'mock_ig_1' }),
    });
    assert.equal(
      (await getSocialDmAdapter('instagram').sendDm({ pageOrIgId: 'a', accessToken: 'b', recipientId: 'c', text: 'd' })).providerMsgId,
      'mock_ig_1'
    );
    setSocialDmAdapterForTests('instagram', null);
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('Step 4 Social DM Unit: Workflows trigger/node, migration RLS & dedupe constraints, routes rate limit & SW cache', () => {
  assert.ok(WORKFLOW_TRIGGER_TYPES.includes('social.comment_matched'));
  assert.ok(WORKFLOW_NODE_TYPES.includes('send_social_dm'));
  const dag = validateWorkflowGraph({
    nodes: [
      { id: 't1', type: 'trigger', label: 'IG Comment Match', x: 0, y: 0, config: { eventType: 'social.comment_matched' } },
      { id: 'a1', type: 'send_social_dm', label: 'Send Guide DM', x: 220, y: 0, config: { provider: 'instagram', message: 'Here is the link!' } },
    ],
    edges: [{ id: 'e1', source: 't1', target: 'a1', branch: 'default', label: '' }],
  });
  assert.equal(dag.valid, true, dag.errors.join('; '));

  const root = process.cwd();
  const sql = fs.readFileSync(path.join(root, 'server/migrations/0020_social_dm_channels.sql'), 'utf8');
  for (const ch of ['instagram_dm', 'facebook_messenger', 'tiktok_dm', 'linkedin_dm']) {
    assert.ok(sql.includes(`ADD VALUE IF NOT EXISTS '${ch}'`), `Missing enum ${ch}`);
  }
  for (const tbl of ['social_dm_connections', 'social_comment_rules', 'social_comment_events']) {
    assert.ok(sql.includes(`lp_v2.${tbl}`), `Missing table ${tbl}`);
    assert.ok(sql.includes(`'${tbl}'`), `Missing RLS table entry ${tbl}`);
  }
  assert.ok(sql.includes('social_comment_events_ws_prov_cid_uniq UNIQUE (workspace_id, provider, external_comment_id)'));
  assert.ok(sql.includes('ENABLE ROW LEVEL SECURITY'));
  assert.ok(sql.includes('FORCE ROW LEVEL SECURITY'));
  assert.ok(sql.includes('REVOKE ALL ON'));
  assert.ok(sql.includes('lp_current_workspace_id()'));
  assert.ok(sql.includes('lp_is_workspace_member(workspace_id)'));

  const routesSrc = fs.readFileSync(path.join(root, 'server/src/routes/social.ts'), 'utf8');
  assert.ok(routesSrc.includes('onConflictDoNothing'), 'Duplicate comment dedupe must use onConflictDoNothing');
  assert.ok(routesSrc.includes('rateLimitPerHour'), 'Comment-to-DM must enforce hourly rate limit');
  assert.ok(routesSrc.includes('verifyMetaWebhookSignature'), 'Webhook route must verify X-Hub-Signature-256');

  const swText = fs.readFileSync(path.join(root, 'sw.js'), 'utf8');
  const swMatch = swText.match(/leadpulse-pwa-v(\d+)/);
  assert.ok(swMatch && Number(swMatch[1]) >= 15, 'Expected sw.js cache version >= v15');

  // Confirm Inbox channel badges contain zero emojis (inline SVG icons only)
  const inboxJs = fs.readFileSync(path.join(root, 'inbox-ui.js'), 'utf8');
  assert.ok(inboxJs.includes('channelIconSvg'));
  assert.ok(inboxJs.includes('channelBadgeHtml'));
  assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(inboxJs.slice(0, 6000)), 'Channel badge helpers should use inline SVG icons, not emojis');
});
