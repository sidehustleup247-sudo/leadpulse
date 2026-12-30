import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

function esc(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function pdfSafe(s: string): string {
  return String(s ?? '').replace(/[^\x20-\x7E]/g, ' ');
}

export interface ExecutiveReportPayload {
  title: string;
  workspaceName: string;
  brandName: string;
  accentColor: string;
  dateRangeDays: number;
  attributionModel: string;
  kpis: Array<{ label: string; value: string; delta?: string }>;
  campaigns: Array<{ campaign: string; source: string; revenue: string; spend: string; roas: string }>;
}

function buildReportHtml(data: ExecutiveReportPayload): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"/><style>
  body{font-family:-apple-system,Segoe UI,Roboto,sans-serif;padding:36px;color:#0f172a;}
  .hdr{border-bottom:3px solid ${esc(data.accentColor || '#2563eb')};padding-bottom:14px;margin-bottom:22px;display:flex;justify-content:space-between;align-items:flex-end;}
  .kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-bottom:24px;}
  .kpi{border:1px solid #cbd5e1;border-radius:10px;padding:12px;background:#f8fafc;}
  .lbl{font-size:11px;text-transform:uppercase;color:#475569;font-weight:700;}
  .val{font-size:20px;font-weight:700;margin-top:4px;}
  table{width:100%;border-collapse:collapse;font-size:12px;}
  th,td{border-bottom:1px solid #e2e8f0;padding:8px 10px;text-align:left;}
  th{background:#f1f5f9;font-size:11px;text-transform:uppercase;}
</style></head><body>
  <div class="hdr">
    <div><div style="font-size:12px;font-weight:700;color:${esc(data.accentColor || '#2563eb')};">${esc(data.brandName)}</div><h1 style="margin:4px 0 0;font-size:22px;">${esc(data.title)}</h1></div>
    <div style="font-size:12px;color:#475569;">${esc(data.workspaceName)} · Last ${data.dateRangeDays} days (${esc(data.attributionModel)})</div>
  </div>
  <div class="kpis">${data.kpis.map((k) => `<div class="kpi"><div class="lbl">${esc(k.label)}</div><div class="val">${esc(k.value)}</div>${k.delta ? `<div style="font-size:11px;color:#059669;">${esc(k.delta)}</div>` : ''}</div>`).join('')}</div>
  <h2 style="font-size:15px;">Attribution Breakdown</h2>
  <table><thead><tr><th>Campaign</th><th>Source</th><th>Revenue</th><th>Spend</th><th>ROAS</th></tr></thead>
  <tbody>${data.campaigns.map((c) => `<tr><td>${esc(c.campaign)}</td><td>${esc(c.source)}</td><td>${esc(c.revenue)}</td><td>${esc(c.spend)}</td><td>${esc(c.roas)}</td></tr>`).join('') || '<tr><td colspan="5">No campaign rows yet.</td></tr>'}</tbody></table>
</body></html>`;
}

/**
 * Renders white-label executive PDF via Playwright/Chromium when available,
 * gracefully falling back to deterministic pdf-lib rendering in minimal environments.
 */
export async function generateExecutivePdfReport(
  data: ExecutiveReportPayload
): Promise<{ bytes: Buffer; sha256: string; renderer: 'playwright' | 'pdf_lib' }> {
  const chromePath = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
  const pwPkg = 'C:/Users/aaron/.gemini/antigravity/scratch/leadpulse-app/package.json';
  if (fs.existsSync(chromePath) && fs.existsSync(pwPkg)) {
    try {
      const req = createRequire(pwPkg);
      const { chromium } = req('playwright') as { chromium: any };
      const browser = await chromium.launch({ executablePath: chromePath, headless: true, args: ['--no-sandbox', '--disable-gpu'] });
      try {
        const page = await browser.newPage();
        await page.setContent(buildReportHtml(data), { waitUntil: 'load' });
        const pdfBuf = Buffer.from(await page.pdf({ format: 'A4', printBackground: true }));
        return { bytes: pdfBuf, sha256: crypto.createHash('sha256').update(pdfBuf).digest('hex'), renderer: 'playwright' };
      } finally {
        await browser.close().catch(() => undefined);
      }
    } catch {
      // Fall back to pdf-lib cleanly
    }
  }

  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  let y = 740;
  page.drawText(pdfSafe(`${data.brandName} — ${data.title}`), { x: 48, y, size: 17, font: bold, color: rgb(0.06, 0.09, 0.16) });
  y -= 20;
  page.drawText(pdfSafe(`${data.workspaceName} | Last ${data.dateRangeDays} days | Model: ${data.attributionModel}`), { x: 48, y, size: 10, font });
  y -= 26;
  for (const k of data.kpis) {
    page.drawText(pdfSafe(`${k.label}: ${k.value} ${k.delta || ''}`), { x: 52, y, size: 11, font: bold });
    y -= 17;
  }
  y -= 12;
  page.drawText('Attribution Breakdown', { x: 48, y, size: 13, font: bold });
  y -= 18;
  for (const c of data.campaigns.slice(0, 20)) {
    page.drawText(pdfSafe(`${c.campaign} (${c.source}) — Rev ${c.revenue} | Spend ${c.spend} | ROAS ${c.roas}`), { x: 52, y, size: 9, font });
    y -= 14;
  }
  const bytes = Buffer.from(await doc.save());
  return { bytes, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), renderer: 'pdf_lib' };
}
