import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyWhatsAppKeyword,
  extractInboundWhatsAppEvents,
  extractTemplateBodyText,
  getWhatsAppTransport,
  isWhatsApp24hWindowOpen,
  renderWhatsAppTemplate,
  setWhatsAppTransportForTests,
  verifyMetaWebhookSignature,
  WhatsAppNotConfiguredError,
} from '../server/src/whatsapp/service.js';
import {
  validateWorkflowGraph,
  WORKFLOW_NODE_TYPES,
  WORKFLOW_TRIGGER_TYPES,
} from '../server/src/workflows/engine.js';

test('Step 3 WhatsApp Unit: X-Hub-Signature-256 HMAC verification rejects tampered/missing signatures', () => {
  const secret = 'meta-app-secret-test';
  const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [] });
  const goodSig = 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex');

  assert.equal(verifyMetaWebhookSignature(raw, goodSig, secret), true);
  assert.equal(verifyMetaWebhookSignature(Buffer.from(raw, 'utf8'), goodSig, secret), true);
  assert.equal(verifyMetaWebhookSignature(raw + ' ', goodSig, secret), false);
  assert.equal(verifyMetaWebhookSignature(raw, goodSig, 'wrong-secret'), false);
  assert.equal(verifyMetaWebhookSignature(raw, undefined, secret), false);
  assert.equal(verifyMetaWebhookSignature(raw, 'sha256=nothex', secret), false);
  assert.equal(verifyMetaWebhookSignature(raw, goodSig, ''), false);
});

test('Step 3 WhatsApp Unit: 24-hour customer service window, opt-out keywords & template rendering', () => {
  const now = Date.parse('2027-01-01T12:00:00Z');
  const openWin = isWhatsApp24hWindowOpen(new Date(now - 23 * 3_600_000), now);
  assert.equal(openWin.open, true);
  assert.equal(openWin.remainingMs, 3_600_000);

  const closedExact = isWhatsApp24hWindowOpen(new Date(now - 24 * 3_600_000), now);
  assert.equal(closedExact.open, false);
  assert.equal(closedExact.remainingMs, 0);

  const closedOld = isWhatsApp24hWindowOpen(new Date(now - 36 * 3_600_000), now);
  assert.equal(closedOld.open, false);
  assert.equal(isWhatsApp24hWindowOpen(null, now).open, false);

  // Opt-out / Opt-in keywords
  assert.equal(classifyWhatsAppKeyword('STOP'), 'opt_out');
  assert.equal(classifyWhatsAppKeyword('  unsubscribe! '), 'opt_out');
  assert.equal(classifyWhatsAppKeyword('opt out'), 'opt_out');
  assert.equal(classifyWhatsAppKeyword('cancel'), 'opt_out');
  assert.equal(classifyWhatsAppKeyword('START'), 'opt_in');
  assert.equal(classifyWhatsAppKeyword('unstop'), 'opt_in');
  assert.equal(classifyWhatsAppKeyword('Please stop by tomorrow'), null);

  // Template extraction & rendering
  const bodyText = extractTemplateBodyText([
    { type: 'HEADER', text: 'Booking' },
    { type: 'BODY', text: 'Hi {{1}}, your appointment is confirmed for {{2}}.' },
  ]);
  assert.equal(bodyText, 'Hi {{1}}, your appointment is confirmed for {{2}}.');
  const rArr = renderWhatsAppTemplate(bodyText, ['Maya', 'Fri 3pm']);
  assert.equal(rArr.renderedText, 'Hi Maya, your appointment is confirmed for Fri 3pm.');
  assert.deepEqual(rArr.bodyParams, ['Maya', 'Fri 3pm']);

  const rObj = renderWhatsAppTemplate(bodyText, { '1': 'Alex', '2': 'Mon 10am' });
  assert.equal(rObj.renderedText, 'Hi Alex, your appointment is confirmed for Mon 10am.');
  assert.deepEqual(rObj.bodyParams, ['Alex', 'Mon 10am']);
});

test('Step 3 WhatsApp Unit: inbound parser covers text, image, audio, document, location, reaction & read receipts', () => {
  const payload = {
    entry: [
      {
        id: 'waba_99',
        changes: [
          {
            value: {
              metadata: { phone_number_id: 'pn_12345' },
              contacts: [{ wa_id: '15551234567', profile: { name: 'Maya Patel' } }],
              messages: [
                { id: 'wamid.1', from: '15551234567', timestamp: '1767225600', type: 'text', text: { body: 'Hello!' } },
                { id: 'wamid.2', from: '15551234567', timestamp: '1767225601', type: 'image', image: { id: 'img_1', mime_type: 'image/jpeg', caption: 'Roof photo' } },
                { id: 'wamid.3', from: '15551234567', timestamp: '1767225602', type: 'audio', audio: { id: 'aud_1', mime_type: 'audio/ogg', voice: true } },
                { id: 'wamid.4', from: '15551234567', timestamp: '1767225603', type: 'document', document: { id: 'doc_1', mime_type: 'application/pdf', filename: 'quote.pdf' } },
                { id: 'wamid.5', from: '15551234567', timestamp: '1767225604', type: 'location', location: { latitude: 30.2672, longitude: -97.7431, name: 'HQ', address: 'Austin TX' } },
                { id: 'wamid.6', from: '15551234567', timestamp: '1767225605', type: 'reaction', reaction: { message_id: 'wamid.out1', emoji: '👍' } },
              ],
              statuses: [
                { id: 'wamid.out1', status: 'read', recipient_id: '15551234567', timestamp: '1767225610' },
                { id: 'wamid.out2', status: 'failed', recipient_id: '15551234567', timestamp: '1767225611', errors: [{ code: 131047, title: 'Re-engagement message' }] },
              ],
            },
          },
        ],
      },
    ],
  };

  const parsed = extractInboundWhatsAppEvents(payload);
  assert.equal(parsed.messages.length, 6);
  assert.equal(parsed.messages[0].fromPhoneE164, '+15551234567');
  assert.equal(parsed.messages[0].profileName, 'Maya Patel');
  assert.equal(parsed.messages[1].body, 'Roof photo');
  assert.equal(parsed.messages[1].metadata.mediaId, 'img_1');
  assert.equal(parsed.messages[2].body, '[Audio message]');
  assert.equal(parsed.messages[3].metadata.filename, 'quote.pdf');
  assert.match(parsed.messages[4].body, /30\.2672/);
  assert.equal(parsed.messages[5].metadata.reactionEmoji, '👍');
  assert.equal(parsed.messages[5].metadata.reactedToProviderMsgId, 'wamid.out1');

  assert.equal(parsed.statuses.length, 2);
  assert.equal(parsed.statuses[0].status, 'read');
  assert.equal(parsed.statuses[1].status, 'failed');
  assert.equal(parsed.statuses[1].errorText, 'Re-engagement message');
});

test('Step 3 WhatsApp Unit: transport mocks, missing-creds honesty, Workflows integration & RLS migration checks', async () => {
  const transport = getWhatsAppTransport();
  await assert.rejects(
    () => transport.sendText({ phoneNumberId: '', accessToken: '', toPhoneE164: '+15551234567', body: 'hi' }),
    (err: unknown) => err instanceof WhatsAppNotConfiguredError
  );

  let sentBody: Record<string, any> | null = null;
  const tplRes = await transport.sendTemplate({
    phoneNumberId: 'pn_1',
    accessToken: 'meta_tok',
    toPhoneE164: '+1 (555) 222-3333',
    templateName: 'appt_reminder',
    language: 'en_US',
    bodyParams: ['Maya', 'Tomorrow 10am'],
    fetchFn: (async (_url, init) => {
      sentBody = JSON.parse(String(init?.body || '{}'));
      return new Response(JSON.stringify({ messages: [{ id: 'wamid.sent.1' }] }), { status: 200 });
    }) as typeof fetch,
  });
  assert.equal(tplRes.providerMsgId, 'wamid.sent.1');
  assert.equal((sentBody as any)?.to, '15552223333');
  assert.equal((sentBody as any)?.type, 'template');
  assert.equal((sentBody as any)?.template?.components?.[0]?.parameters?.[0]?.text, 'Maya');

  // Test hook override + restore
  setWhatsAppTransportForTests({
    sendText: async () => ({ providerMsgId: 'mock_txt' }),
    sendTemplate: async () => ({ providerMsgId: 'mock_tpl' }),
    syncTemplates: async () => [],
  });
  assert.equal((await getWhatsAppTransport().sendText({ phoneNumberId: 'x', accessToken: 'y', toPhoneE164: '+1', body: 'a' })).providerMsgId, 'mock_txt');
  setWhatsAppTransportForTests(null);

  // Workflows trigger & action registered + DAG validates
  assert.ok(WORKFLOW_TRIGGER_TYPES.includes('whatsapp.received'));
  assert.ok(WORKFLOW_NODE_TYPES.includes('send_whatsapp_template'));
  const dag = validateWorkflowGraph({
    nodes: [
      { id: 't1', type: 'trigger', label: 'WA Inbound', x: 0, y: 0, config: { eventType: 'whatsapp.received' } },
      { id: 'a1', type: 'send_whatsapp_template', label: 'Send Template', x: 200, y: 0, config: { templateName: 'welcome', templateLanguage: 'en_US' } },
    ],
    edges: [{ id: 'e1', source: 't1', target: 'a1', branch: 'default', label: '' }],
  });
  assert.equal(dag.valid, true, dag.errors.join('; '));

  // Verify RLS migration defines all 3 tables, FORCE RLS, and strict cross-tenant policies
  const root = process.cwd();
  const sql = fs.readFileSync(path.join(root, 'server/migrations/0019_whatsapp_cloud_api.sql'), 'utf8');
  for (const tbl of ['whatsapp_accounts', 'whatsapp_templates', 'whatsapp_consent_logs']) {
    assert.ok(sql.includes(`lp_v2.${tbl}`), `Missing table ${tbl}`);
    assert.ok(sql.includes(`'${tbl}'`), `Missing RLS array entry for ${tbl}`);
  }
  assert.ok(sql.includes("ADD VALUE IF NOT EXISTS 'whatsapp'"));
  assert.ok(sql.includes('dnd_whatsapp'));
  assert.ok(sql.includes('ENABLE ROW LEVEL SECURITY'));
  assert.ok(sql.includes('FORCE ROW LEVEL SECURITY'));
  assert.ok(sql.includes('lp_current_workspace_id()'));
  assert.ok(sql.includes('lp_is_workspace_member(workspace_id)'));
  assert.ok(sql.includes('REVOKE ALL ON'));

  const swText = fs.readFileSync(path.join(root, 'sw.js'), 'utf8');
  const swMatch = swText.match(/leadpulse-pwa-v(\d+)/);
  assert.ok(swMatch && Number(swMatch[1]) >= 14, 'Expected sw.js cache version >= v14');
});
