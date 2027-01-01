import dns from 'node:dns/promises';

export interface MailboxRecord {
  id: string;
  emailAddress: string;
  domain: string;
  status: 'active' | 'paused_circuit_breaker' | 'paused_manual' | 'needs_dns' | string;
  dailyCap: number;
  sentToday: number;
  sentTodayDate: string;
  sentTotal: number;
  bouncesCount: number;
  complaintsCount: number;
  bouncePauseThresholdPct: number | string;
  complaintPauseThresholdPct: number | string;
  lastUsedAt?: Date | string | null;
  warmupStartedAt?: Date | string | null;
  replyPausedEmailsJson?: string[];
}

export interface DnsHealthResult {
  spf: boolean;
  dkim: boolean;
  dmarc: boolean;
  mx: boolean;
  mxHosts: string[];
  checkedAt: string;
  error?: string;
}

/**
 * True round-robin sender selection honoring daily send caps, date rollover, and paused/circuit-broken states.
 * Never selects a paused, DNS-unverified, or daily-capped mailbox.
 */
export function selectNextSendingMailbox<T extends MailboxRecord>(
  mailboxes: T[],
  todayDate = new Date().toISOString().slice(0, 10)
): T | null {
  const eligible = mailboxes
    .filter((mb) => {
      if (mb.status !== 'active') return false;
      const usedToday = mb.sentTodayDate === todayDate ? Number(mb.sentToday || 0) : 0;
      return usedToday < Math.max(1, Number(mb.dailyCap || 1));
    })
    .sort((a, b) => {
      const aTime = a.lastUsedAt ? new Date(a.lastUsedAt).getTime() : 0;
      const bTime = b.lastUsedAt ? new Date(b.lastUsedAt).getTime() : 0;
      if (aTime !== bTime) return aTime - bTime;
      const aUsed = a.sentTodayDate === todayDate ? Number(a.sentToday || 0) : 0;
      const bUsed = b.sentTodayDate === todayDate ? Number(b.sentToday || 0) : 0;
      return aUsed - bUsed;
    });
  return eligible[0] ?? null;
}

/**
 * Evaluates bounce/complaint auto-pause circuit breaker honestly from real event counts.
 */
export function evaluateMailboxCircuitBreaker(params: {
  sentTotal: number;
  bouncesCount: number;
  complaintsCount: number;
  bounceThresholdPct?: number | string;
  complaintThresholdPct?: number | string;
  minSampleForBounce?: number;
}): { trip: boolean; reason: string; bounceRatePct: number; complaintRatePct: number } {
  const sent = Math.max(0, Number(params.sentTotal || 0));
  const bounces = Math.max(0, Number(params.bouncesCount || 0));
  const complaints = Math.max(0, Number(params.complaintsCount || 0));
  const bounceThresh = Math.max(0.1, Number(params.bounceThresholdPct ?? 5));
  const complaintThresh = Math.max(0.01, Number(params.complaintThresholdPct ?? 0.3));
  const minSample = Math.max(1, Number(params.minSampleForBounce ?? 10));

  const bounceRatePct = sent > 0 ? Number(((bounces / sent) * 100).toFixed(2)) : 0;
  const complaintRatePct = sent > 0 ? Number(((complaints / sent) * 100).toFixed(2)) : 0;

  // Immediate trip on spam complaint spike when threshold exceeded (any sample >= 1)
  if (complaints > 0 && (complaintRatePct >= complaintThresh || complaints >= 2)) {
    return {
      trip: true,
      reason: `Complaint circuit breaker tripped (${complaints} complaints, ${complaintRatePct}% >= ${complaintThresh}% limit).`,
      bounceRatePct,
      complaintRatePct,
    };
  }

  // Trip on bounce spike once minimum sample reached OR >= 3 hard bounces immediately
  if ((sent >= minSample && bounceRatePct >= bounceThresh) || bounces >= 3 && bounceRatePct >= bounceThresh) {
    return {
      trip: true,
      reason: `Bounce circuit breaker tripped (${bounces}/${sent} bounced, ${bounceRatePct}% >= ${bounceThresh}% limit).`,
      bounceRatePct,
      complaintRatePct,
    };
  }

  return { trip: false, reason: '', bounceRatePct, complaintRatePct };
}

/**
 * Honest warmup status derived strictly from real elapsed days and sent volume.
 * NEVER outputs fake deliverability percentages or invented inbox-placement scores.
 */
export function computeHonestWarmupStatus(mailbox: {
  warmupStartedAt?: Date | string | null;
  sentTotal: number;
  status: string;
}, now = new Date()): 'not_started' | 'in_progress' | 'graduated' | 'unknown' {
  if (!mailbox.warmupStartedAt) return 'not_started';
  const startMs = new Date(mailbox.warmupStartedAt).getTime();
  if (!Number.isFinite(startMs)) return 'unknown';
  const days = Math.max(0, Math.floor((now.getTime() - startMs) / 86_400_000));
  if (days >= 21 && mailbox.sentTotal >= 100 && mailbox.status === 'active') return 'graduated';
  return 'in_progress';
}

export interface DnsResolverAdapter {
  resolveTxt(hostname: string): Promise<string[][]>;
  resolveMx(hostname: string): Promise<Array<{ exchange: string; priority: number }>>;
}

const defaultDnsResolver: DnsResolverAdapter = {
  resolveTxt: (h) => dns.resolveTxt(h),
  resolveMx: (h) => dns.resolveMx(h),
};

export async function checkMailboxDnsRecords(
  domain: string,
  dkimSelector = 'lp1',
  resolver: DnsResolverAdapter = defaultDnsResolver
): Promise<DnsHealthResult> {
  const cleanDomain = String(domain || '').trim().toLowerCase();
  const safeTxt = async (host: string) => {
    try {
      const rows = await resolver.resolveTxt(host);
      return rows.map((r) => r.join('')).join(' ');
    } catch {
      return '';
    }
  };
  const safeMx = async (host: string) => {
    try {
      return await resolver.resolveMx(host);
    } catch {
      return [];
    }
  };

  const [spfTxt, dkimTxt, dmarcTxt, mxRows] = await Promise.all([
    safeTxt(cleanDomain),
    safeTxt(`${dkimSelector || 'lp1'}._domainkey.${cleanDomain}`),
    safeTxt(`_dmarc.${cleanDomain}`),
    safeMx(cleanDomain),
  ]);

  const spf = /v=spf1/i.test(spfTxt);
  const dkim = /v=DKIM1/i.test(dkimTxt);
  const dmarc = /v=DMARC1/i.test(dmarcTxt);
  const mxHosts = mxRows.sort((a, b) => a.priority - b.priority).map((r) => r.exchange);
  const mx = mxHosts.length > 0;
  const missing = [!spf && 'SPF', !dkim && 'DKIM', !dmarc && 'DMARC', !mx && 'MX'].filter(Boolean);

  return {
    spf,
    dkim,
    dmarc,
    mx,
    mxHosts,
    checkedAt: new Date().toISOString(),
    error: missing.length ? `Missing DNS records: ${missing.join(', ')}` : undefined,
  };
}
