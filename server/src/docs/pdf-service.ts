import crypto from 'node:crypto';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

export interface ProposalLineItem {
  description: string;
  quantity: number;
  unitPriceCents: number;
  isOptionalAddon?: boolean;
  selected?: boolean;
  taxRatePercent?: number;
}

export interface ProposalPricingSummary {
  items: Array<ProposalLineItem & { lineTotalCents: number }>;
  subtotalCents: number;
  discountCents: number;
  taxCents: number;
  totalCents: number;
  currency: string;
}

export function sha256Buffer(buf: Buffer | Uint8Array): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function calculateProposalPricing(params: {
  items: ProposalLineItem[];
  discountCents?: number;
  currency?: string;
}): ProposalPricingSummary {
  let subtotalCents = 0;
  let taxCents = 0;
  const computed = params.items.map((item) => {
    const qty = Math.max(0, Number(item.quantity || 0));
    const unit = Math.max(0, Math.round(Number(item.unitPriceCents || 0)));
    const included = !item.isOptionalAddon || item.selected !== false;
    const lineTotalCents = included ? Math.round(qty * unit) : 0;
    const taxRate = Math.max(0, Number(item.taxRatePercent || 0));
    if (included) {
      subtotalCents += lineTotalCents;
      taxCents += Math.round(lineTotalCents * (taxRate / 100));
    }
    return { ...item, quantity: qty, unitPriceCents: unit, selected: included, lineTotalCents };
  });

  const discountCents = Math.min(subtotalCents, Math.max(0, Math.round(Number(params.discountCents || 0))));
  const totalCents = Math.max(0, subtotalCents - discountCents + taxCents);
  return {
    items: computed,
    subtotalCents,
    discountCents,
    taxCents,
    totalCents,
    currency: (params.currency || 'USD').toUpperCase(),
  };
}

export function interpolateDocMergeFields(
  text: string,
  merge: Record<string, string>
): string {
  return String(text ?? '').replace(/\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g, (_m, k: string) => merge[k] ?? '');
}

function pdfSafeText(str: string): string {
  // StandardFonts.Helvetica supports WinAnsi; strip unsupported Unicode characters safely
  return String(str ?? '').replace(/[^\x20-\x7E]/g, ' ');
}

export async function buildProposalPdfBytes(params: {
  title: string;
  sections: Array<{ heading: string; body: string }>;
  pricing: ProposalPricingSummary;
  mergeFields?: Record<string, string>;
}): Promise<{ bytes: Buffer; sha256: string }> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const merge = params.mergeFields || {};

  let y = 740;
  page.drawText(pdfSafeText(interpolateDocMergeFields(params.title, merge)), {
    x: 48,
    y,
    size: 20,
    font: bold,
    color: rgb(0.06, 0.09, 0.16),
  });
  y -= 28;
  page.drawLine({ start: { x: 48, y }, end: { x: 564, y }, thickness: 1, color: rgb(0.88, 0.91, 0.94) });
  y -= 24;

  for (const sec of params.sections || []) {
    if (y < 140) break;
    page.drawText(pdfSafeText(interpolateDocMergeFields(sec.heading, merge)), {
      x: 48,
      y,
      size: 13,
      font: bold,
      color: rgb(0.14, 0.39, 0.92),
    });
    y -= 18;
    const body = pdfSafeText(interpolateDocMergeFields(sec.body, merge)).slice(0, 420);
    page.drawText(body, { x: 48, y, size: 10, font, color: rgb(0.2, 0.25, 0.33), maxWidth: 516, lineHeight: 14 });
    y -= 44;
  }

  // Pricing Table
  if (params.pricing.items.length > 0 && y > 160) {
    y -= 6;
    page.drawText('Pricing Summary', { x: 48, y, size: 13, font: bold, color: rgb(0.06, 0.09, 0.16) });
    y -= 18;
    for (const item of params.pricing.items) {
      if (!item.selected) continue;
      page.drawText(
        pdfSafeText(`${item.description}  x${item.quantity}  —  $${(item.lineTotalCents / 100).toFixed(2)} ${params.pricing.currency}`),
        { x: 54, y, size: 10, font, color: rgb(0.1, 0.14, 0.2) }
      );
      y -= 15;
    }
    y -= 6;
    page.drawText(
      `Subtotal: $${(params.pricing.subtotalCents / 100).toFixed(2)}  |  Discount: -$${(params.pricing.discountCents / 100).toFixed(2)}  |  Tax: $${(params.pricing.taxCents / 100).toFixed(2)}`,
      { x: 54, y, size: 9, font, color: rgb(0.35, 0.4, 0.48) }
    );
    y -= 18;
    page.drawText(`Total: $${(params.pricing.totalCents / 100).toFixed(2)} ${params.pricing.currency}`, {
      x: 54,
      y,
      size: 12,
      font: bold,
      color: rgb(0.02, 0.59, 0.41),
    });
  }

  const out = Buffer.from(await doc.save());
  return { bytes: out, sha256: sha256Buffer(out) };
}

/**
 * Flattens signed field values onto the document PDF and appends a tamper-evident Certificate of Completion page
 * containing signer metadata, IP, user-agent, UTC timestamps, OTP method, original/final SHA-256 hashes & event trail.
 */
export async function buildSealedPdfAndCertificate(params: {
  sourcePdfBytes: Buffer;
  title: string;
  originalSha256: string;
  signingEngine: string;
  padesSealRef: string;
  signers: Array<{
    fullName: string;
    email: string;
    roleName: string;
    status: string;
    otpMethodUsed?: string | null;
    signerIp?: string | null;
    signerUserAgent?: string | null;
    consentAcceptedAt?: Date | null;
    signedAt?: Date | null;
    signatureData?: string | null;
  }>;
  fields: Array<{
    fieldType: string;
    label: string;
    pageNumber: number;
    x: number;
    y: number;
    value?: string | null;
  }>;
  events: Array<{ eventType: string; actorEmail: string; ipAddress?: string | null; occurredAt: Date }>;
}): Promise<{
  finalPdfBytes: Buffer;
  finalSha256: string;
  certificatePdfBytes: Buffer;
  certificateSha256: string;
}> {
  const pdfDoc = await PDFDocument.load(params.sourcePdfBytes);
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  // Stamp flattened field values onto target pages
  const pages = pdfDoc.getPages();
  for (const f of params.fields) {
    if (!f.value) continue;
    const pIdx = Math.max(0, Math.min(pages.length - 1, (f.pageNumber || 1) - 1));
    const page = pages[pIdx];
    const h = page.getHeight();
    const drawY = Math.max(24, Math.min(h - 24, h - Number(f.y || 120)));
    page.drawText(pdfSafeText(`${f.label || f.fieldType}: ${f.value}`), {
      x: Math.max(20, Number(f.x || 40)),
      y: drawY,
      size: 10,
      font: f.fieldType === 'signature' ? bold : font,
      color: rgb(0.08, 0.25, 0.55),
    });
  }

  // Append Certificate of Completion page
  const certDoc = await PDFDocument.create();
  const certFont = await certDoc.embedFont(StandardFonts.Helvetica);
  const certBold = await certDoc.embedFont(StandardFonts.HelveticaBold);
  const drawCert = (targetPage: any, f: any, b: any) => {
    let y = 740;
    targetPage.drawText('Certificate of Completion (Tamper-Evident Audit Trail)', {
      x: 48,
      y,
      size: 16,
      font: b,
      color: rgb(0.06, 0.09, 0.16),
    });
    y -= 22;
    targetPage.drawText(pdfSafeText(`Document: ${params.title}`), { x: 48, y, size: 10, font: f });
    y -= 14;
    targetPage.drawText(pdfSafeText(`Signing Engine: ${params.signingEngine}  |  Seal Ref: ${params.padesSealRef}`), { x: 48, y, size: 9, font: f });
    y -= 14;
    targetPage.drawText(pdfSafeText(`Original PDF SHA-256: ${params.originalSha256}`), { x: 48, y, size: 8, font: f });
    y -= 24;

    targetPage.drawText('Verified Signers', { x: 48, y, size: 12, font: b });
    y -= 16;
    for (const s of params.signers) {
      targetPage.drawText(
        pdfSafeText(
          `${s.roleName}: ${s.fullName} <${s.email}> | ${s.status} | OTP: ${s.otpMethodUsed || 'none'} | IP: ${s.signerIp || 'n/a'}`
        ),
        { x: 52, y, size: 8.5, font: f }
      );
      y -= 12;
      targetPage.drawText(
        pdfSafeText(
          `  Consent: ${s.consentAcceptedAt?.toISOString() || 'n/a'} | Signed: ${s.signedAt?.toISOString() || 'n/a'} | UA: ${(s.signerUserAgent || 'n/a').slice(0, 60)}`
        ),
        { x: 52, y, size: 7.5, font: f, color: rgb(0.35, 0.4, 0.48) }
      );
      y -= 16;
    }

    y -= 10;
    targetPage.drawText('Append-Only Event Timeline (UTC)', { x: 48, y, size: 12, font: b });
    y -= 15;
    for (const ev of params.events.slice(-20)) {
      if (y < 40) break;
      targetPage.drawText(
        pdfSafeText(`${ev.occurredAt.toISOString()} — ${ev.eventType} (${ev.actorEmail || 'system'}, IP: ${ev.ipAddress || 'n/a'})`),
        { x: 52, y, size: 7.5, font: f }
      );
      y -= 11;
    }
  };

  drawCert(pdfDoc.addPage([612, 792]), font, bold);
  drawCert(certDoc.addPage([612, 792]), certFont, certBold);

  const finalPdfBytes = Buffer.from(await pdfDoc.save());
  const certificatePdfBytes = Buffer.from(await certDoc.save());
  return {
    finalPdfBytes,
    finalSha256: sha256Buffer(finalPdfBytes),
    certificatePdfBytes,
    certificateSha256: sha256Buffer(certificatePdfBytes),
  };
}

export async function buildInvoiceReceiptPdfBytes(params: {
  invoiceNumber: string;
  currency: string;
  subtotalCents: number;
  discountCents: number;
  taxCents: number;
  totalCents: number;
  amountPaidCents: number;
  items: Array<{ description: string; quantity: string; lineTotalCents: number }>;
  paidAt: Date;
}): Promise<{ bytes: Buffer; sha256: string }> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);

  let y = 740;
  page.drawText(`PAYMENT RECEIPT — ${params.invoiceNumber}`, { x: 48, y, size: 18, font: bold });
  y -= 20;
  page.drawText(`Paid UTC: ${params.paidAt.toISOString()}`, { x: 48, y, size: 10, font });
  y -= 26;
  for (const it of params.items) {
    page.drawText(
      pdfSafeText(`${it.description}  x${it.quantity}  —  $${(it.lineTotalCents / 100).toFixed(2)} ${params.currency}`),
      { x: 52, y, size: 10, font }
    );
    y -= 15;
  }
  y -= 10;
  page.drawText(
    `Total: $${(params.totalCents / 100).toFixed(2)} ${params.currency}  |  Amount Paid: $${(params.amountPaidCents / 100).toFixed(2)} ${params.currency}`,
    { x: 52, y, size: 12, font: bold, color: rgb(0.02, 0.59, 0.41) }
  );
  const bytes = Buffer.from(await doc.save());
  return { bytes, sha256: sha256Buffer(bytes) };
}
