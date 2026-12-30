export function extractMentions(body: string): string[] {
  const matches = String(body || '').match(/@([a-zA-Z0-9._-]{2,40})/g) || [];
  const unique = new Set<string>();
  for (const m of matches) unique.add(m.slice(1).toLowerCase());
  return [...unique].slice(0, 20);
}

export function interpolateSnippet(
  template: string,
  vars: Record<string, string | number | null | undefined>
): string {
  return String(template || '').replace(/\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g, (_m, key: string) => {
    const val = vars[key];
    return val === undefined || val === null || val === '' ? '' : String(val);
  });
}

export function computeSlaState(params: {
  slaDueAt?: Date | string | null;
  firstResponseAt?: Date | string | null;
  now?: Date;
}): { state: 'none' | 'responded' | 'ok' | 'warning' | 'overdue'; remainingMs: number } {
  if (params.firstResponseAt) return { state: 'responded', remainingMs: 0 };
  if (!params.slaDueAt) return { state: 'none', remainingMs: 0 };
  const dueMs = new Date(params.slaDueAt).getTime();
  if (!Number.isFinite(dueMs)) return { state: 'none', remainingMs: 0 };
  const nowMs = (params.now || new Date()).getTime();
  const remainingMs = dueMs - nowMs;
  if (remainingMs <= 0) return { state: 'overdue', remainingMs };
  if (remainingMs <= 5 * 60 * 1000) return { state: 'warning', remainingMs };
  return { state: 'ok', remainingMs };
}

/**
 * Single privacy gate preventing internal team notes from EVER leaking to visitors.
 */
export function isMessagePublicForVisitor(msg: {
  isInternal?: boolean | null;
  direction?: string | null;
  channel?: string | null;
}): boolean {
  if (msg.isInternal) return false;
  if (msg.direction === 'internal') return false;
  if (msg.channel === 'internal_note') return false;
  return true;
}

export function sanitizeWidgetColor(raw: unknown): string {
  const s = String(raw || '').trim();
  return /^#[0-9a-fA-F]{3,8}$/.test(s) ? s : '#2563eb';
}
