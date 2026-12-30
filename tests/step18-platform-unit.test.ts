import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateMarkedUpCharge, DEFAULT_SAAS_PLANS } from '../server/src/platform/rebilling.js';
import { buildZipBuffer } from '../server/src/platform/gdpr.js';
import { hashSnapshotBundle } from '../server/src/platform/snapshots.js';

test('Step 18 Unit: SaaS rebilling markup calculation & default $97/$297/$497 tiers', () => {
  assert.deepEqual(DEFAULT_SAAS_PLANS.map((p) => p.monthlyPriceCents), [9700, 29700, 49700]);
  const c = calculateMarkedUpCharge({
    wholesaleMicros: 10000,
    unit: 'sms_segment',
    markupRules: { sms_segment: 30 },
  });
  assert.equal(c.markupMicros, 3000);
  assert.equal(c.billedMicros, 13000);
});

test('Step 18 Unit: buildZipBuffer emits valid PK ZIP archive & hashSnapshotBundle is deterministic', () => {
  const zip = buildZipBuffer([
    { name: 'manifest.json', content: '{"ok":true}' },
    { name: 'contacts.json', content: '[]' },
  ]);
  // Local file header signature PK\x03\x04
  assert.equal(zip.readUInt32LE(0), 0x04034b50);
  // Contains EOCD signature PK\x05\x06 at tail
  assert.equal(zip.readUInt32LE(zip.length - 22), 0x06054b50);

  const b = {
    schemaVersion: 1,
    exportedAt: '2026-12-31T00:00:00.000Z',
    niche: 'Dental',
    funnels: [], funnelSteps: [], pages: [], forms: [], pipelines: [], pipelineStages: [],
    tags: [], customFieldDefs: [], emailTemplates: [], smsSnippets: [], workflows: [], calendars: [],
  };
  assert.equal(hashSnapshotBundle(b).length, 64);
  assert.equal(hashSnapshotBundle(b), hashSnapshotBundle(b));
});
