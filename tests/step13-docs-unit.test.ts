import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildInvoiceReceiptPdfBytes,
  buildProposalPdfBytes,
  buildSealedPdfAndCertificate,
  calculateProposalPricing,
  interpolateDocMergeFields,
  sha256Buffer,
} from '../server/src/docs/pdf-service.js';
import { verifyDocumensoWebhookSecret } from '../server/src/docs/documenso.js';

test('Step 13 Unit: calculateProposalPricing handles optional add-ons, capped discounts, and tax', () => {
  const res = calculateProposalPricing({
    currency: 'usd',
    discountCents: 2000,
    items: [
      { description: 'Core Retainer', quantity: 2, unitPriceCents: 10000, taxRatePercent: 10 },
      { description: 'Optional Audit', quantity: 1, unitPriceCents: 5000, isOptionalAddon: true, selected: false, taxRatePercent: 10 },
      { description: 'Selected Rush Setup', quantity: 1, unitPriceCents: 3000, isOptionalAddon: true, selected: true, taxRatePercent: 0 },
    ],
  });
  assert.equal(res.currency, 'USD');
  assert.equal(res.subtotalCents, 23000);
  assert.equal(res.discountCents, 2000);
  assert.equal(res.taxCents, 2000);
  assert.equal(res.totalCents, 23000);
  assert.equal(res.items[1].lineTotalCents, 0);

  const capped = calculateProposalPricing({
    items: [{ description: 'Item', quantity: 1, unitPriceCents: 500 }],
    discountCents: 99999,
  });
  assert.equal(capped.discountCents, 500);
  assert.equal(capped.totalCents, 0);
});

test('Step 13 Unit: interpolateDocMergeFields replaces known keys and strips missing ones', () => {
  const out = interpolateDocMergeFields(
    'Prepared for {{contact.full_name}} ({{contact.email}}) — {{ missing.field }}',
    { 'contact.full_name': 'Ada Lovelace', 'contact.email': 'ada@example.com' }
  );
  assert.equal(out, 'Prepared for Ada Lovelace (ada@example.com) — ');
});

test('Step 13 Unit: pdf-lib builds proposal PDF, sealed PDF + Certificate of Completion, and receipt PDF with valid SHA-256', async () => {
  const pricing = calculateProposalPricing({
    items: [{ description: 'Growth Plan', quantity: 1, unitPriceCents: 150000, taxRatePercent: 5 }],
    discountCents: 10000,
    currency: 'USD',
  });
  const prop = await buildProposalPdfBytes({
    title: 'Proposal for {{contact.full_name}}',
    sections: [{ heading: 'Deliverables', body: 'Onboarding and funnel setup.' }],
    pricing,
    mergeFields: { 'contact.full_name': 'Acme Corp' },
  });
  assert.ok(prop.bytes.subarray(0, 5).toString('ascii').startsWith('%PDF-'));
  assert.equal(prop.sha256, sha256Buffer(prop.bytes));

  const now = new Date('2026-12-30T12:00:00.000Z');
  const sealed = await buildSealedPdfAndCertificate({
    sourcePdfBytes: prop.bytes,
    title: 'Proposal for Acme Corp',
    originalSha256: prop.sha256,
    signingEngine: 'self_hosted_documenso',
    padesSealRef: 'seal_test123',
    signers: [
      {
        fullName: 'Jane Client',
        email: 'jane@acme.test',
        roleName: 'Client',
        status: 'signed',
        otpMethodUsed: 'email',
        signerIp: '127.0.0.1',
        signerUserAgent: 'node-test',
        consentAcceptedAt: now,
        signedAt: now,
        signatureData: 'Jane Client',
      },
    ],
    fields: [
      { fieldType: 'signature', label: 'Client Sig', pageNumber: 1, x: 48, y: 520, value: 'Jane Client' },
    ],
    events: [{ eventType: 'signer.signed', actorEmail: 'jane@acme.test', ipAddress: '127.0.0.1', occurredAt: now }],
  });
  assert.ok(sealed.finalPdfBytes.subarray(0, 5).toString('ascii').startsWith('%PDF-'));
  assert.ok(sealed.certificatePdfBytes.subarray(0, 5).toString('ascii').startsWith('%PDF-'));
  assert.ok(sealed.finalPdfBytes.length > prop.bytes.length);
  assert.equal(sealed.finalSha256, sha256Buffer(sealed.finalPdfBytes));
  assert.equal(sealed.certificateSha256, sha256Buffer(sealed.certificatePdfBytes));
  assert.notEqual(sealed.finalSha256, prop.sha256);

  const rcpt = await buildInvoiceReceiptPdfBytes({
    invoiceNumber: 'INV-TEST1',
    currency: 'USD',
    subtotalCents: 150000,
    discountCents: 10000,
    taxCents: 7500,
    totalCents: 147500,
    amountPaidCents: 147500,
    items: [{ description: 'Growth Plan', quantity: '1', lineTotalCents: 150000 }],
    paidAt: now,
  });
  assert.ok(rcpt.bytes.subarray(0, 5).toString('ascii').startsWith('%PDF-'));
  assert.equal(rcpt.sha256, sha256Buffer(rcpt.bytes));
});

test('Step 13 Unit: verifyDocumensoWebhookSecret uses timing-safe exact check', () => {
  assert.equal(verifyDocumensoWebhookSecret('sec_123456', 'sec_123456'), true);
  assert.equal(verifyDocumensoWebhookSecret('sec_123457', 'sec_123456'), false);
  assert.equal(verifyDocumensoWebhookSecret('short', 'sec_123456'), false);
  assert.equal(verifyDocumensoWebhookSecret('', 'sec_123456'), false);
  assert.equal(verifyDocumensoWebhookSecret('sec_123456', ''), false);
});
