export const LEVEL_XP_THRESHOLDS = [0, 10, 30, 75, 150, 300, 600, 1200, 2500] as const;

export const DEFAULT_PROFANITY_WORDS = ['scamlink', 'spammer', 'badword'] as const;

/**
 * Skool-style Levels 1..9 progression curve.
 */
export function calculateLevelFromXp(xpTotal: number): number {
  const xp = Math.max(0, Math.floor(Number(xpTotal || 0)));
  let level = 1;
  for (let i = 0; i < LEVEL_XP_THRESHOLDS.length; i++) {
    if (xp >= LEVEL_XP_THRESHOLDS[i]) level = i + 1;
  }
  return Math.min(9, Math.max(1, level));
}

export function extractMentions(text: string): string[] {
  const matches = String(text || '').match(/@([a-zA-Z0-9_.-]{2,40})/g) || [];
  return [...new Set(matches.map((m) => m.slice(1).toLowerCase()))];
}

export function countUrls(text: string): number {
  const matches = String(text || '').match(/https?:\/\/[^\s]+/gi) || [];
  return matches.length;
}

export function checkContentSafety(params: {
  text: string;
  profanityWords?: string[];
  maxLinks?: number;
}): { ok: boolean; reason?: string } {
  const text = String(params.text || '');
  const maxLinks = params.maxLinks ?? 3;
  const linkCount = countUrls(text);
  if (linkCount > maxLinks) {
    return { ok: false, reason: `Too many links (${linkCount}/${maxLinks} max).` };
  }
  const blocklist = [...DEFAULT_PROFANITY_WORDS, ...(params.profanityWords || [])]
    .map((w) => w.trim().toLowerCase())
    .filter(Boolean);
  const lower = text.toLowerCase();
  for (const word of blocklist) {
    const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`\\b${escaped}\\b`, 'i').test(lower)) {
      return { ok: false, reason: `Message blocked by profanity filter.` };
    }
  }
  return { ok: true };
}

function icsEscape(s: string): string {
  return String(s ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\r?\n/g, '\\n')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;');
}

function toIcsUtc(date: Date): string {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Generates an RFC 5545 .ics calendar file for Community Events (compatible with Google/Apple/Outlook).
 */
export function buildEventIcs(params: {
  id: string;
  title: string;
  description: string;
  startsAt: Date;
  endsAt: Date;
  meetingUrl?: string;
  locationText?: string;
}): string {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//LeadPulse//Community Events//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${icsEscape(params.id)}@leadpulse.local`,
    `DTSTAMP:${toIcsUtc(new Date())}`,
    `DTSTART:${toIcsUtc(params.startsAt)}`,
    `DTEND:${toIcsUtc(params.endsAt)}`,
    `SUMMARY:${icsEscape(params.title)}`,
    `DESCRIPTION:${icsEscape([params.description, params.meetingUrl ? `Join: ${params.meetingUrl}` : ''].filter(Boolean).join('\n'))}`,
    ...(params.locationText || params.meetingUrl
      ? [`LOCATION:${icsEscape(params.locationText || params.meetingUrl || '')}`]
      : []),
    ...(params.meetingUrl ? [`URL:${params.meetingUrl}`] : []),
    'END:VEVENT',
    'END:VCALENDAR',
  ];
  return lines.join('\r\n') + '\r\n';
}

export interface CommentTreeNode {
  id: string;
  parentCommentId: string | null;
  authorUserId: string;
  authorName: string;
  bodyText: string;
  mentionsJson: string[];
  likesCount: number;
  status: string;
  createdAt: Date | string;
  replies: CommentTreeNode[];
}

export function buildNestedCommentTree(
  flat: Array<Omit<CommentTreeNode, 'replies'>>
): CommentTreeNode[] {
  const byId = new Map<string, CommentTreeNode>();
  const roots: CommentTreeNode[] = [];
  for (const row of flat) {
    byId.set(row.id, { ...row, replies: [] });
  }
  for (const row of flat) {
    const node = byId.get(row.id)!;
    if (row.parentCommentId && byId.has(row.parentCommentId)) {
      byId.get(row.parentCommentId)!.replies.push(node);
    } else {
      roots.push(node);
    }
  }
  return roots;
}
