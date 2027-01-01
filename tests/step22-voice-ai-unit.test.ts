import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildVoiceAiInboundTwiml,
  buildWarmTransferTwiml,
  calculateVoiceAiCostMicros,
  getVoiceAiConfigStatus,
  shouldTransferVoiceCaller,
  signVoiceStreamToken,
  validateVoiceSmsFollowupArgs,
  verifyVoiceStreamToken,
  VOICE_AI_REALTIME_TOOLS,
} from '../server/src/calls/voice-ai.js';

test('Step 6 Voice AI Unit: TwiML disclosure ordering, honest unconfigured fallback & max-duration cutoff', () => {
  const disclosure = 'This call is answered by an AI assistant and may be recorded.';

  // Configured -> disclosure MUST appear strictly BEFORE <Connect><Stream> and include fallback <Dial>
  const live = buildVoiceAiInboundTwiml({
    webhookBaseUrl: 'https://leadpulse.example',
    streamUrl: 'wss://leadpulse.example/ws/voice-stream?session=s1&token=t1',
    sessionId: 's1',
    callSid: 'CA_123',
    voiceAgentId: 'va_1',
    recordingDisclosureText: disclosure,
    fallbackTransferNumber: '+15125550199',
    maxCallSeconds: 9999, // clamped to 1800
    recordingEnabled: true,
    configured: true,
  });
  assert.equal(live.mode, 'stream');
  assert.equal(live.disclosurePlayed, true);
  const discIdx = live.xml.indexOf(disclosure);
  const streamIdx = live.xml.indexOf('<Connect><Stream');
  const dialIdx = live.xml.indexOf('<Dial');
  assert.ok(discIdx > 0, 'Disclosure missing');
  assert.ok(streamIdx > discIdx, 'Disclosure MUST precede <Connect><Stream>');
  assert.ok(dialIdx > streamIdx, 'Fallback transfer <Dial> MUST follow <Connect>');
  assert.ok(live.xml.includes('name="maxCallSeconds" value="1800"'), 'maxCallSeconds must be clamped to 1800');

  // Minimum clamp
  const short = buildVoiceAiInboundTwiml({
    webhookBaseUrl: 'https://leadpulse.example',
    streamUrl: 'wss://leadpulse.example/ws/voice-stream',
    sessionId: 's2',
    callSid: 'CA_2',
    voiceAgentId: 'va_1',
    recordingDisclosureText: disclosure,
    maxCallSeconds: 5,
    configured: true,
  });
  assert.ok(short.xml.includes('name="maxCallSeconds" value="30"'), 'maxCallSeconds must clamp min to 30');

  // Unconfigured with transfer number -> NEVER emits <Stream>, honestly falls back to human <Dial>
  const fbTransfer = buildVoiceAiInboundTwiml({
    webhookBaseUrl: 'https://leadpulse.example',
    streamUrl: 'wss://leadpulse.example/ws/voice-stream',
    sessionId: 's3',
    callSid: 'CA_3',
    voiceAgentId: 'va_1',
    recordingDisclosureText: disclosure,
    fallbackTransferNumber: '+15125550199',
    maxCallSeconds: 300,
    configured: false,
  });
  assert.equal(fbTransfer.mode, 'fallback_transfer');
  assert.ok(!fbTransfer.xml.includes('<Stream'), 'Unconfigured must NOT emit fake <Stream>');
  assert.ok(fbTransfer.xml.indexOf(disclosure) < fbTransfer.xml.indexOf('<Dial'));

  // Unconfigured without transfer number -> honestly falls back to voicemail <Record>
  const fbVm = buildVoiceAiInboundTwiml({
    webhookBaseUrl: 'https://leadpulse.example',
    streamUrl: 'wss://leadpulse.example/ws/voice-stream',
    sessionId: 's4',
    callSid: 'CA_4',
    voiceAgentId: 'va_1',
    recordingDisclosureText: disclosure,
    maxCallSeconds: 300,
    configured: false,
  });
  assert.equal(fbVm.mode, 'fallback_voicemail');
  assert.ok(!fbVm.xml.includes('<Stream'));
  assert.ok(fbVm.xml.includes('<Record'));
});

test('Step 6 Voice AI Unit: HMAC stream tokens, warm transfer, escalation rules, SMS tool guard & pricing', () => {
  const secret = 'test-session-secret-0123456789abcdef';
  const tok = signVoiceStreamToken('sess_1', 'CA_99', secret);
  assert.deepEqual(verifyVoiceStreamToken(tok, 'sess_1', secret), { callSid: 'CA_99' });
  assert.equal(verifyVoiceStreamToken(tok, 'sess_other', secret), null);
  assert.equal(verifyVoiceStreamToken(tok, 'sess_1', 'wrong-secret'), null);
  assert.equal(verifyVoiceStreamToken('bad.token', 'sess_1', secret), null);

  const txXml = buildWarmTransferTwiml({
    transferTo: '+15125550199',
    reason: 'Caller asked for billing help',
    webhookBaseUrl: 'https://leadpulse.example',
    recordingEnabled: true,
  });
  assert.ok(txXml.includes('<Say>'));
  assert.ok(txXml.includes('<Number>+15125550199</Number>'));
  assert.ok(txXml.includes('record-from-answer-dual'));

  assert.equal(shouldTransferVoiceCaller('Please let me speak to a human manager').transfer, true);
  assert.equal(shouldTransferVoiceCaller('Just checking your hours', true).transfer, true);
  assert.equal(shouldTransferVoiceCaller('What time do you close on Tuesday?').transfer, false);

  assert.deepEqual(validateVoiceSmsFollowupArgs({ toPhone: '+1 (512) 555-0100', message: 'Book here: https://example.com/book' }), {
    toPhone: '+15125550100',
    message: 'Book here: https://example.com/book',
  });
  assert.throws(() => validateVoiceSmsFollowupArgs({ toPhone: '+15125550100', message: '<script>alert(1)</script>' }), /Unsafe content/);
  assert.throws(() => validateVoiceSmsFollowupArgs({ toPhone: '+15125550100', message: 'hi', extra: 1 }), /Invalid send_followup_sms/);

  assert.equal(calculateVoiceAiCostMicros(60, 'openai_realtime'), 300_000);
  assert.equal(calculateVoiceAiCostMicros(60, 'modular_stt_llm_tts'), 120_000);
  assert.equal(calculateVoiceAiCostMicros(0, 'openai_realtime'), 0);

  const cfg = getVoiceAiConfigStatus({});
  assert.equal(cfg.ready, false);
  assert.ok(cfg.missing.length >= 1);
  assert.match(cfg.reason || '', /fall back cleanly/i);

  const names = VOICE_AI_REALTIME_TOOLS.map((t) => t.name);
  for (const reqTool of ['check_calendar_availability', 'book_appointment', 'capture_lead_info', 'send_followup_sms', 'transfer_to_human']) {
    assert.ok(names.includes(reqTool), `Missing realtime tool ${reqTool}`);
  }
});

test('Step 6 Voice AI Unit: migration FORCE RLS, barge-in, ws-hub routing, usage_ledger & SW cache v17', () => {
  const root = process.cwd();
  const sql = fs.readFileSync(path.join(root, 'server/migrations/0022_voice_ai_receptionist.sql'), 'utf8');
  for (const tbl of ['voice_ai_agents', 'voice_ai_sessions']) {
    assert.ok(sql.includes(`lp_v2.${tbl}`), `Missing table ${tbl}`);
    assert.ok(sql.includes(`'${tbl}'`), `Missing RLS array entry ${tbl}`);
  }
  assert.ok(sql.includes('ENABLE ROW LEVEL SECURITY'));
  assert.ok(sql.includes('FORCE ROW LEVEL SECURITY'));
  assert.ok(sql.includes('REVOKE ALL ON'));
  assert.ok(sql.includes('lp_current_workspace_id()'));
  assert.ok(sql.includes('lp_is_workspace_member(workspace_id)'));

  const voiceSrc = fs.readFileSync(path.join(root, 'server/src/calls/voice-ai.ts'), 'utf8');
  assert.ok(voiceSrc.includes("event: 'clear'"), 'Must send Twilio clear event on barge-in speech_started');
  assert.ok(voiceSrc.includes("unit: 'voice_ai_minute'"), 'Must debit usage_ledger with voice_ai_minute');
  assert.ok(voiceSrc.includes('triggerTwilioCallRedirect'), 'Must support warm transfer & max-duration redirect');
  assert.ok(voiceSrc.includes('setTimeout'), 'Must enforce server-side max_call_seconds cutoff timer');

  const wsHub = fs.readFileSync(path.join(root, 'server/src/inbox/ws-hub.ts'), 'utf8');
  assert.ok(wsHub.includes("url.pathname === '/ws/voice-stream'"));

  const swText = fs.readFileSync(path.join(root, 'sw.js'), 'utf8');
  const swMatch = swText.match(/leadpulse-pwa-v(\d+)/);
  assert.ok(swMatch && Number(swMatch[1]) >= 17, 'Expected sw.js cache version >= v17');

  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  for (const id of ['call-pane-voice-ai', 'voice-ai-agent-form', 'voice-ai-config-banner', 'voice-ai-sessions-tbody']) {
    const matches = html.match(new RegExp(`id="${id}"`, 'g')) || [];
    assert.equal(matches.length, 1, `Expected unique id="${id}" in index.html`);
  }
});
