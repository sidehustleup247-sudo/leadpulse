import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildEmailDnsRecords,
  compileEmailAstToMjmlHtml,
  lintSpamTriggers,
  renderMergeFields,
} from '../server/src/email/compiler.js';
import {
  signEmailWebhookPayload,
  verifyEmailWebhookSignature,
} from '../server/src/email/providers.js';
import { computeRecipientSendTime } from '../server/src/email/dispatch.js';

test('merge fields honor | default fallbacks and escape HTML values safely', () => {
  assert.equal(renderMergeFields('Hi {{first_name | default: "there"}}!', { first_name: '' }), 'Hi there!');
  assert.equal(renderMergeFields('Hi {{first_name | default: "there"}}!', { first_name: 'Ada' }), 'Hi Ada!');
  assert.equal(
    renderMergeFields('Hello {{first_name}}', { first_name: '<script>x</script>' }, { escapeHtmlValues: true }),
    'Hello &lt;script&gt;x&lt;/script&gt;'
  );
});

test('email AST compiler outputs MJML, responsive HTML, plain-text, address & unsubscribe link', () => {
  const out = compileEmailAstToMjmlHtml(
    {
      version: 1,
      accentColor: '#059669',
      backgroundColor: '#f8fafc',
      blocks: [
        { id: 'h1', type: 'header', props: { title: 'Apex Updates' } },
        { id: 't1', type: 'text', props: { text: 'Welcome {{first_name | default: "friend"}}!' } },
        { id: 'b1', type: 'button', props: { label: 'Book Now', url: 'https://apex.example/book' } },
      ],
    },
    {
      subject: 'Hello {{first_name | default: "friend"}}',
      physicalAddress: '500 Congress Ave, Austin, TX 78701',
      unsubscribeUrl: 'https://app.example/unsub/tok1',
      mergeVars: { first_name: '' },
    }
  );
  assert.ok(out.mjmlSource.includes('<mjml>'));
  assert.ok(out.html.includes('Welcome friend!'));
  assert.ok(out.html.includes('500 Congress Ave, Austin, TX 78701'));
  assert.ok(out.html.includes('https://app.example/unsub/tok1'));
  assert.ok(out.text.includes('Welcome friend!'));
  assert.ok(out.text.includes('Unsubscribe: https://app.example/unsub/tok1'));
});

test('spam linter, DNS record generator, timezone scheduler & HMAC webhook verifier', () => {
  const warns = lintSpamTriggers({
    subject: 'ACT NOW FOR FREE MONEY!!!',
    text: 'Click here — 100% free!',
    physicalAddress: '',
    hasUnsubscribeLink: false,
  });
  assert.ok(warns.some((w) => w.code === 'ALL_CAPS_SUBJECT'));
  assert.ok(warns.some((w) => w.code === 'SPAM_PHRASE'));
  assert.ok(warns.some((w) => w.code === 'MISSING_ADDRESS'));
  assert.ok(warns.some((w) => w.code === 'MISSING_UNSUBSCRIBE'));

  const dns = buildEmailDnsRecords({ domain: 'mail.acme.com', dkimSelector: 'lp1', stream: 'marketing', provider: 'postmark' });
  assert.ok(dns.some((r) => r.purpose?.includes('SPF')));
  assert.ok(dns.some((r) => r.name === 'lp1._domainkey.mail.acme.com'));
  assert.ok(dns.some((r) => r.name === '_dmarc.mail.acme.com'));
  assert.ok(dns.some((r) => r.type === 'CNAME'));

  const t = computeRecipientSendTime('America/New_York', 9, new Date('2026-12-30T10:00:00Z'));
  assert.ok(t.getTime() > Date.parse('2026-12-30T10:00:00Z'));

  const body = Buffer.from(JSON.stringify({ type: 'bounced', email: 'x@y.com' }));
  const sig = signEmailWebhookPayload(body, 'whsec_email_123');
  assert.equal(verifyEmailWebhookSignature(body, sig, 'whsec_email_123'), true);
  assert.equal(verifyEmailWebhookSignature(body, sig, 'wrong_secret'), false);
  assert.equal(verifyEmailWebhookSignature(body, 'sha256=deadbeef', 'whsec_email_123'), false);
});
