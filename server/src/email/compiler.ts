import { z } from 'zod';

export const EMAIL_BLOCK_TYPES = [
  'header',
  'heading',
  'text',
  'button',
  'image',
  'divider',
  'spacer',
] as const;

export const emailBlockSchema = z.object({
  id: z.string().trim().min(1).max(64),
  type: z.enum(EMAIL_BLOCK_TYPES),
  props: z.record(z.unknown()).default({}),
});

export const emailTemplateAstSchema = z.object({
  version: z.literal(1).default(1),
  accentColor: z.string().trim().regex(/^#[0-9a-fA-F]{3,8}$/).default('#2563eb'),
  backgroundColor: z.string().trim().regex(/^#[0-9a-fA-F]{3,8}$/).default('#f1f5f9'),
  blocks: z.array(emailBlockSchema).max(60).default([]),
});

export type EmailTemplateAst = z.infer<typeof emailTemplateAstSchema>;

export function escHtml(str: unknown): string {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeHttpsUrl(raw: unknown, fallback = '#'): string {
  const s = String(raw ?? '').trim();
  if (!s) return fallback;
  if (s.startsWith('{{') && s.endsWith('}}')) return s; // merge token placeholder
  try {
    const u = new URL(s);
    if (u.protocol === 'https:' || u.protocol === 'http:' || u.protocol === 'mailto:') return u.toString();
    return fallback;
  } catch {
    return fallback;
  }
}

/**
 * Renders safe Liquid/Handlebars merge fields with optional fallback:
 * e.g. `{{first_name | default: "there"}}` or `{{first_name}}`
 */
export function renderMergeFields(
  template: string,
  vars: Record<string, string | number | null | undefined>,
  opts?: { escapeHtmlValues?: boolean }
): string {
  const esc = opts?.escapeHtmlValues ?? false;
  return String(template ?? '').replace(
    /\{\{\s*([a-zA-Z0-9_.]+)(?:\s*\|\s*default\s*:\s*(?:"([^"]*)"|'([^']*)'))?\s*\}\}/g,
    (_m, key: string, dblDefault?: string, sglDefault?: string) => {
      const raw = vars[key];
      const val =
        raw !== undefined && raw !== null && String(raw).trim() !== ''
          ? String(raw)
          : (dblDefault ?? sglDefault ?? '');
      return esc ? escHtml(val) : val;
    }
  );
}

/**
 * Pure TypeScript MJML-format generator + responsive email-safe table HTML + plain-text fallback.
 * Strictly escapes untrusted text/URLs and enforces CAN-SPAM physical address + unsubscribe footer.
 */
export function compileEmailAstToMjmlHtml(
  astInput: EmailTemplateAst,
  meta: {
    subject: string;
    preheader?: string;
    physicalAddress: string;
    unsubscribeUrl: string;
    preferencesUrl?: string;
    mergeVars?: Record<string, string | number | null | undefined>;
  }
): { mjmlSource: string; html: string; text: string } {
  const ast = emailTemplateAstSchema.parse(astInput);
  const accent = ast.accentColor || '#2563eb';
  const bg = ast.backgroundColor || '#f1f5f9';
  const vars = meta.mergeVars || {};
  const hasVars = Object.keys(vars).length > 0;

  const resolveText = (raw: unknown, htmlMode: boolean) => {
    const s = String(raw ?? '');
    if (hasVars) return renderMergeFields(s, vars, { escapeHtmlValues: htmlMode });
    return htmlMode ? escHtml(s) : s;
  };

  const mjmlParts: string[] = [];
  const htmlRows: string[] = [];
  const textLines: string[] = [];

  for (const b of ast.blocks) {
    const p = b.props || {};
    if (b.type === 'header') {
      const label = resolveText(p.title || 'LeadPulse', true);
      const labelTxt = resolveText(p.title || 'LeadPulse', false);
      mjmlParts.push(`<mj-section background-color="${escHtml(accent)}" padding="20px"><mj-column><mj-text color="#ffffff" font-size="20px" font-weight="bold">${label}</mj-text></mj-column></mj-section>`);
      htmlRows.push(`<tr><td style="background:${escHtml(accent)};padding:20px 28px;color:#ffffff;font-size:20px;font-weight:700;font-family:Arial,sans-serif;border-radius:10px 10px 0 0;">${label}</td></tr>`);
      textLines.push(labelTxt.toUpperCase(), '');
    } else if (b.type === 'heading') {
      const txt = resolveText(p.text || 'Heading', true);
      const rawTxt = resolveText(p.text || 'Heading', false);
      mjmlParts.push(`<mj-section><mj-column><mj-text font-size="24px" font-weight="bold">${txt}</mj-text></mj-column></mj-section>`);
      htmlRows.push(`<tr><td style="padding:18px 28px 6px;font-size:24px;line-height:1.25;font-weight:800;color:#0f172a;font-family:Arial,sans-serif;">${txt}</td></tr>`);
      textLines.push(rawTxt, '');
    } else if (b.type === 'text') {
      const txt = resolveText(p.text || '', true).replace(/\n/g, '<br/>');
      const rawTxt = resolveText(p.text || '', false);
      mjmlParts.push(`<mj-section><mj-column><mj-text font-size="15px" line-height="1.6">${txt}</mj-text></mj-column></mj-section>`);
      htmlRows.push(`<tr><td style="padding:8px 28px;font-size:15px;line-height:1.6;color:#334155;font-family:Arial,sans-serif;">${txt}</td></tr>`);
      textLines.push(rawTxt, '');
    } else if (b.type === 'button') {
      const label = resolveText(p.label || 'Learn More', true);
      const rawLabel = resolveText(p.label || 'Learn More', false);
      const url = safeHttpsUrl(p.url, '#');
      mjmlParts.push(`<mj-section><mj-column><mj-button background-color="${escHtml(accent)}" href="${escHtml(url)}">${label}</mj-button></mj-column></mj-section>`);
      htmlRows.push(`<tr><td style="padding:18px 28px;" align="center"><a href="${escHtml(url)}" style="display:inline-block;background:${escHtml(accent)};color:#ffffff;text-decoration:none;font-weight:700;font-size:15px;font-family:Arial,sans-serif;padding:12px 24px;border-radius:8px;">${label}</a></td></tr>`);
      textLines.push(`${rawLabel}: ${url}`, '');
    } else if (b.type === 'image') {
      const url = safeHttpsUrl(p.url, '');
      const alt = resolveText(p.alt || '', true);
      if (url) {
        mjmlParts.push(`<mj-section><mj-column><mj-image src="${escHtml(url)}" alt="${alt}" /></mj-column></mj-section>`);
        htmlRows.push(`<tr><td style="padding:10px 28px;"><img src="${escHtml(url)}" alt="${alt}" style="max-width:100%;height:auto;border-radius:8px;display:block;border:0;" /></td></tr>`);
      }
    } else if (b.type === 'divider') {
      mjmlParts.push(`<mj-section><mj-column><mj-divider border-color="#e2e8f0" /></mj-column></mj-section>`);
      htmlRows.push(`<tr><td style="padding:12px 28px;"><hr style="border:0;border-top:1px solid #e2e8f0;margin:0;" /></td></tr>`);
      textLines.push('---', '');
    } else if (b.type === 'spacer') {
      const px = Math.min(80, Math.max(8, Number(p.heightPx || 16)));
      mjmlParts.push(`<mj-section padding="${px}px 0"><mj-column><mj-spacer height="${px}px" /></mj-column></mj-section>`);
      htmlRows.push(`<tr><td style="height:${px}px;font-size:0;line-height:0;">&nbsp;</td></tr>`);
    }
  }

  const addr = escHtml(meta.physicalAddress || 'Mailing address required — update in campaign settings');
  const unsub = safeHttpsUrl(meta.unsubscribeUrl, '#');
  const prefs = meta.preferencesUrl ? safeHttpsUrl(meta.preferencesUrl, unsub) : unsub;

  mjmlParts.push(
    `<mj-section><mj-column><mj-text font-size="12px" color="#64748b" align="center">${addr}<br/><a href="${escHtml(unsub)}">Unsubscribe</a> | <a href="${escHtml(prefs)}">Email Preferences</a></mj-text></mj-column></mj-section>`
  );

  const preheaderHtml = meta.preheader
    ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${resolveText(meta.preheader, true)}</div>`
    : '';

  const mjmlSource = `<mjml>\n  <mj-head><mj-title>${escHtml(meta.subject)}</mj-title>${meta.preheader ? `<mj-preview>${escHtml(meta.preheader)}</mj-preview>` : ''}</mj-head>\n  <mj-body background-color="${escHtml(bg)}">\n    ${mjmlParts.join('\n    ')}\n  </mj-body>\n</mjml>`;

  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width,initial-scale=1.0" /><title>${resolveText(meta.subject, true)}</title></head>
<body style="margin:0;padding:0;background:${escHtml(bg)};font-family:Arial,sans-serif;">
  ${preheaderHtml}
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:${escHtml(bg)};padding:24px 12px;">
    <tr><td align="center">
      <table role="presentation" width="600" cellspacing="0" cellpadding="0" border="0" style="width:100%;max-width:600px;background:#ffffff;border-radius:10px;border:1px solid #e2e8f0;overflow:hidden;">
        ${htmlRows.join('\n        ')}
        <tr><td style="padding:18px 28px 24px;border-top:1px solid #e2e8f0;font-size:12px;line-height:1.5;color:#64748b;text-align:center;font-family:Arial,sans-serif;">
          <div>${addr}</div>
          <div style="margin-top:6px;">
            <a href="${escHtml(unsub)}" style="color:#475569;text-decoration:underline;">One-click Unsubscribe</a>
            &nbsp;&middot;&nbsp;
            <a href="${escHtml(prefs)}" style="color:#475569;text-decoration:underline;">Manage Preferences</a>
          </div>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;

  textLines.push(
    '---',
    meta.physicalAddress || 'Mailing address required',
    `Unsubscribe: ${unsub}`,
    `Preferences: ${prefs}`
  );
  return { mjmlSource, html, text: textLines.join('\n') };
}

export interface SpamLintWarning {
  severity: 'warn' | 'error';
  code: string;
  message: string;
}

const SPAM_PHRASES = [
  'free money',
  '100% free',
  'act now',
  'click here',
  'guaranteed winner',
  'no catch',
  'urgent action required',
  'buy now',
  'risk-free',
  'double your income',
];

export function lintSpamTriggers(params: {
  subject: string;
  text: string;
  physicalAddress?: string;
  hasUnsubscribeLink?: boolean;
}): SpamLintWarning[] {
  const warnings: SpamLintWarning[] = [];
  const subj = String(params.subject || '');
  const body = String(params.text || '');
  const combined = `${subj}\n${body}`.toLowerCase();

  if (subj.length > 0 && subj === subj.toUpperCase() && /[A-Z]{5,}/.test(subj)) {
    warnings.push({ severity: 'warn', code: 'ALL_CAPS_SUBJECT', message: 'Subject line is ALL CAPS (may trigger spam filters).' });
  }
  if ((subj.match(/!/g) || []).length >= 2 || /!!!/.test(body)) {
    warnings.push({ severity: 'warn', code: 'EXCESSIVE_EXCLAMATION', message: 'Too many exclamation marks detected.' });
  }
  for (const phrase of SPAM_PHRASES) {
    if (combined.includes(phrase)) {
      warnings.push({ severity: 'warn', code: 'SPAM_PHRASE', message: `Spam-trigger phrase detected: "${phrase}".` });
    }
  }
  if (!params.physicalAddress || params.physicalAddress.trim().length < 8) {
    warnings.push({ severity: 'error', code: 'MISSING_ADDRESS', message: 'Physical mailing address is required for CAN-SPAM compliance.' });
  }
  if (params.hasUnsubscribeLink === false) {
    warnings.push({ severity: 'error', code: 'MISSING_UNSUBSCRIBE', message: 'One-click unsubscribe link is required for marketing email.' });
  }
  return warnings;
}

export function buildEmailDnsRecords(params: {
  domain: string;
  dkimSelector: string;
  stream: 'transactional' | 'marketing';
  provider: 'dev_sink' | 'resend' | 'postmark' | 'ses';
}) {
  const d = params.domain.toLowerCase();
  const sel = params.dkimSelector || 'lp1';
  const trackSub = params.stream === 'marketing' ? `track.${d}` : `mail.${d}`;
  const includeHost =
    params.provider === 'resend'
      ? 'include:amazonses.com'
      : params.provider === 'postmark'
      ? 'include:spf.mtasv.net'
      : params.provider === 'ses'
      ? 'include:amazonses.com'
      : 'include:_spf.leadpulse.local';
  return [
    { type: 'TXT', name: d, value: `v=spf1 ${includeHost} ~all`, purpose: `SPF (${params.stream})` },
    { type: 'TXT', name: `${sel}._domainkey.${d}`, value: `v=DKIM1; k=rsa; p=REPLACE_WITH_${params.provider.toUpperCase()}_PUBLIC_KEY`, purpose: 'DKIM Signing' },
    { type: 'TXT', name: `_dmarc.${d}`, value: `v=DMARC1; p=quarantine; rua=mailto:dmarc@${d}`, purpose: 'DMARC Policy' },
    { type: 'CNAME', name: trackSub, value: `click.${params.provider === 'postmark' ? 'mtasv.net' : 'leadpulse.example'}`, purpose: 'Click/Open Tracking CNAME' },
  ];
}
