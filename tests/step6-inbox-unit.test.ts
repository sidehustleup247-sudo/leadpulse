import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  computeSlaState,
  extractMentions,
  interpolateSnippet,
  isMessagePublicForVisitor,
} from '../server/src/inbox/helpers.js';

test('Step 6 helpers extract @mentions, interpolate snippets, compute SLA, and gate internal notes', () => {
  assert.deepEqual(extractMentions('Looping @Alex and @sarah.chen plus @alex'), ['alex', 'sarah.chen']);
  assert.equal(
    interpolateSnippet('Hi {{first_name}}, welcome to {{workspace.name}}!', {
      first_name: 'Ada',
      'workspace.name': 'Apex Dental',
    }),
    'Hi Ada, welcome to Apex Dental!'
  );

  const now = new Date('2026-12-30T10:00:00Z');
  assert.equal(computeSlaState({ slaDueAt: '2026-12-30T10:20:00Z', now }).state, 'ok');
  assert.equal(computeSlaState({ slaDueAt: '2026-12-30T10:03:00Z', now }).state, 'warning');
  assert.equal(computeSlaState({ slaDueAt: '2026-12-30T09:55:00Z', now }).state, 'overdue');
  assert.equal(computeSlaState({ slaDueAt: '2026-12-30T09:55:00Z', firstResponseAt: '2026-12-30T09:58:00Z', now }).state, 'responded');

  assert.equal(isMessagePublicForVisitor({ isInternal: true, direction: 'outbound', channel: 'web_chat' }), false);
  assert.equal(isMessagePublicForVisitor({ isInternal: false, direction: 'internal', channel: 'web_chat' }), false);
  assert.equal(isMessagePublicForVisitor({ isInternal: false, direction: 'outbound', channel: 'internal_note' }), false);
  assert.equal(isMessagePublicForVisitor({ isInternal: false, direction: 'outbound', channel: 'web_chat' }), true);
});

test('chat-widget.js embeddable bundle is strictly under 25 KB gzipped', () => {
  const widgetPath = path.resolve(process.cwd(), 'chat-widget.js');
  const raw = fs.readFileSync(widgetPath);
  const gz = zlib.gzipSync(raw);
  assert.ok(gz.byteLength < 25 * 1024, `Expected < 25 KB gzipped, got ${gz.byteLength} bytes`);
});
