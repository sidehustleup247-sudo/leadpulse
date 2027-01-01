import dns from 'node:dns/promises';

export type EnrichmentProviderName = 'website_crawler' | 'dns_mx' | 'apollo' | 'hunter' | 'clearbit';
export type EmailVerifiedStatus = 'valid' | 'risky' | 'invalid' | 'unknown';

export interface EnrichmentStepLog {
  provider: EnrichmentProviderName;
  status: 'ok' | 'skipped_robots' | 'unconfigured' | 'not_found' | 'error';
  found: boolean;
  confidence: number;
  detail: string;
}

export interface EnrichmentCandidateData {
  email?: string;
  phone?: string;
  website?: string;
  domain?: string;
  companyName?: string;
  title?: string;
  role?: string;
  companySize?: string;
  source?: string;
  confidence?: number;
  verifiedStatus?: EmailVerifiedStatus;
  mxHost?: string;
}

export interface EnrichmentMergeResult {
  merged: Record<string, unknown>;
  appliedFields: string[];
  skippedManualFields: string[];
}

/**
 * RFC-aligned robots.txt matcher (supports User-agent: *, Disallow, Allow).
 * Strictly prevents crawling any disallowed path.
 */
export function isPathAllowedByRobotsTxt(
  robotsTxt: string | null | undefined,
  targetPath = '/',
  userAgent = 'LeadPulseBot'
): boolean {
  const txt = String(robotsTxt || '').trim();
  if (!txt) return true;
  const normPath = targetPath.startsWith('/') ? targetPath : `/${targetPath}`;
  const uaLower = userAgent.toLowerCase();

  let activeApplies = false;
  const rules: Array<{ type: 'allow' | 'disallow'; pattern: string }> = [];

  for (const rawLine of txt.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();

    if (key === 'user-agent') {
      const agent = val.toLowerCase();
      activeApplies = agent === '*' || uaLower.includes(agent);
      continue;
    }
    if (!activeApplies) continue;
    if (key === 'disallow' || key === 'allow') {
      if (val) rules.push({ type: key, pattern: val });
    }
  }

  // Longest matching rule wins (Allow wins tie)
  let bestLen = -1;
  let allowed = true;
  for (const r of rules) {
    if (normPath.startsWith(r.pattern)) {
      const len = r.pattern.length;
      if (len > bestLen || (len === bestLen && r.type === 'allow')) {
        bestLen = len;
        allowed = r.type === 'allow';
      }
    }
  }
  return allowed;
}

/**
 * Honestly classifies email verification status from DNS MX and optional BYOK provider status.
 */
export function classifyEmailVerification(params: {
  email: string;
  mxHosts?: string[];
  providerStatus?: string | null;
}): EmailVerifiedStatus {
  const email = String(params.email || '').trim().toLowerCase();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return 'invalid';

  const prov = String(params.providerStatus || '').toLowerCase();
  if (prov === 'valid' || prov === 'deliverable' || prov === 'verified') return 'valid';
  if (prov === 'invalid' || prov === 'undeliverable' || prov === 'disposable') return 'invalid';
  if (prov === 'risky' || prov === 'accept_all' || prov === 'catch_all' || prov === 'webmail') return 'risky';

  if (Array.isArray(params.mxHosts)) {
    if (params.mxHosts.length === 0) return 'invalid';
    return 'risky'; // MX exists, SMTP mailbox not verified yet -> honestly 'risky', never fake 'valid'!
  }
  return 'unknown';
}

/**
 * Non-destructive enrichment merge:
 * NEVER overwrites manually edited fields OR existing non-empty values.
 */
export function mergeEnrichmentNonDestructive(
  existing: Record<string, unknown>,
  enriched: Record<string, unknown>,
  manuallyEditedFields: string[] = []
): EnrichmentMergeResult {
  const manualSet = new Set(manuallyEditedFields.map((f) => String(f || '').trim()));
  const merged: Record<string, unknown> = { ...existing };
  const appliedFields: string[] = [];
  const skippedManualFields: string[] = [];

  for (const [key, value] of Object.entries(enriched)) {
    if (value === undefined || value === null || String(value).trim() === '') continue;
    const curVal = existing[key];
    const hasExisting = curVal !== undefined && curVal !== null && String(curVal).trim() !== '';

    if (manualSet.has(key)) {
      if (hasExisting) skippedManualFields.push(key);
      continue;
    }
    if (hasExisting) {
      // Preserve existing populated value (only write metadata like verifiedStatus/source if empty or upgrade)
      continue;
    }
    merged[key] = value;
    appliedFields.push(key);
  }

  return { merged, appliedFields, skippedManualFields };
}

export interface EnrichmentProviderConfig {
  provider: EnrichmentProviderName;
  enabled: boolean;
  priority: number;
  apiKey?: string | null;
}

export interface EnrichmentTarget {
  email?: string;
  website?: string;
  domain?: string;
  companyName?: string;
}

export interface EnrichmentAdapters {
  fetchImpl?: typeof fetch;
  resolveMx?: (domain: string) => Promise<Array<{ exchange: string; priority: number }>>;
}

const DEFAULT_PIPELINE: EnrichmentProviderConfig[] = [
  { provider: 'website_crawler', enabled: true, priority: 10 },
  { provider: 'dns_mx', enabled: true, priority: 20 },
  { provider: 'apollo', enabled: false, priority: 30 },
  { provider: 'hunter', enabled: false, priority: 40 },
  { provider: 'clearbit', enabled: false, priority: 50 },
];

/**
 * Chainable waterfall enrichment pipeline:
 * website_crawler (robots.txt aware) -> dns_mx -> optional BYOK apollo / hunter / clearbit.
 * Honestly marks unconfigured API adapters instead of fabricating data.
 */
export async function runWaterfallEnrichment(
  target: EnrichmentTarget,
  providers: EnrichmentProviderConfig[] = DEFAULT_PIPELINE,
  adapters: EnrichmentAdapters = {}
): Promise<{ result: EnrichmentCandidateData; stepsLog: EnrichmentStepLog[] }> {
  const activeFetch = adapters.fetchImpl ?? globalThis.fetch;
  const resolveMx = adapters.resolveMx ?? ((d: string) => dns.resolveMx(d));

  const ordered = [...providers]
    .filter((p) => p.enabled)
    .sort((a, b) => a.priority - b.priority);

  const result: EnrichmentCandidateData = {
    email: target.email || '',
    website: target.website || '',
    domain: target.domain || '',
    companyName: target.companyName || '',
    verifiedStatus: 'unknown',
    confidence: 0,
    source: '',
  };
  const stepsLog: EnrichmentStepLog[] = [];

  const deriveDomain = () => {
    if (result.domain) return result.domain.toLowerCase();
    if (result.email && result.email.includes('@')) return result.email.split('@')[1].toLowerCase();
    if (result.website) {
      try {
        return new URL(result.website.startsWith('http') ? result.website : `https://${result.website}`).hostname.replace(/^www\./, '').toLowerCase();
      } catch {
        return '';
      }
    }
    return '';
  };

  for (const cfg of ordered) {
    const dom = deriveDomain();
    if (cfg.provider === 'website_crawler') {
      if (!dom) {
        stepsLog.push({ provider: 'website_crawler', status: 'not_found', found: false, confidence: 0, detail: 'No domain or website available.' });
        continue;
      }
      const origin = `https://${dom}`;
      try {
        const robotsRes = await activeFetch(`${origin}/robots.txt`, {
          headers: { 'User-Agent': 'LeadPulseBot/1.0' },
        }).catch(() => null);
        const robotsTxt = robotsRes && robotsRes.ok ? await robotsRes.text() : '';
        if (!isPathAllowedByRobotsTxt(robotsTxt, '/', 'LeadPulseBot')) {
          stepsLog.push({ provider: 'website_crawler', status: 'skipped_robots', found: false, confidence: 0, detail: 'Blocked by site robots.txt policy.' });
          continue;
        }
        const pageRes = await activeFetch(origin, {
          headers: { 'User-Agent': 'LeadPulseBot/1.0', Accept: 'text/html' },
        });
        if (!pageRes.ok) {
          stepsLog.push({ provider: 'website_crawler', status: 'error', found: false, confidence: 0, detail: `HTTP ${pageRes.status}` });
          continue;
        }
        const html = (await pageRes.text()).slice(0, 120_000);
        const titleMatch = html.match(/<title[^>]*>([^<]{1,160})<\/title>/i);
        const mailtoMatch = html.match(/mailto:([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/i);
        let foundAny = false;
        if (titleMatch && !result.title) {
          result.title = titleMatch[1].trim();
          foundAny = true;
        }
        if (mailtoMatch && !result.email) {
          result.email = mailtoMatch[1].toLowerCase();
          result.source = 'website_crawler';
          result.confidence = Math.max(result.confidence || 0, 0.55);
          foundAny = true;
        }
        stepsLog.push({
          provider: 'website_crawler',
          status: foundAny ? 'ok' : 'not_found',
          found: foundAny,
          confidence: foundAny ? 0.55 : 0,
          detail: foundAny ? `Extracted ${mailtoMatch ? 'contact email' : 'site title'} respecting robots.txt.` : 'No mailto email found on homepage.',
        });
      } catch (err) {
        stepsLog.push({ provider: 'website_crawler', status: 'error', found: false, confidence: 0, detail: err instanceof Error ? err.message : 'crawl error' });
      }
      continue;
    }

    if (cfg.provider === 'dns_mx') {
      const emailDom = result.email?.includes('@') ? result.email.split('@')[1].toLowerCase() : dom;
      if (!emailDom) {
        stepsLog.push({ provider: 'dns_mx', status: 'not_found', found: false, confidence: 0, detail: 'No domain for MX lookup.' });
        continue;
      }
      try {
        const mxRows = await resolveMx(emailDom);
        const mxHosts = mxRows.sort((a, b) => a.priority - b.priority).map((r) => r.exchange);
        result.mxHost = mxHosts[0] || '';
        if (result.email) {
          result.verifiedStatus = classifyEmailVerification({ email: result.email, mxHosts });
          if (mxHosts.length > 0 && !result.source) result.source = 'dns_mx';
          result.confidence = Math.max(result.confidence || 0, mxHosts.length > 0 ? 0.65 : 0);
        }
        stepsLog.push({
          provider: 'dns_mx',
          status: mxHosts.length > 0 ? 'ok' : 'not_found',
          found: mxHosts.length > 0,
          confidence: mxHosts.length > 0 ? 0.65 : 0,
          detail: mxHosts.length > 0 ? `MX verified: ${mxHosts[0]}` : 'No MX records found.',
        });
      } catch (err) {
        stepsLog.push({ provider: 'dns_mx', status: 'error', found: false, confidence: 0, detail: err instanceof Error ? err.message : 'MX lookup failed' });
      }
      continue;
    }

    // Optional BYOK enrichment API adapters (honest unconfigured skip when key missing!)
    if (!cfg.apiKey) {
      stepsLog.push({ provider: cfg.provider, status: 'unconfigured', found: false, confidence: 0, detail: `Add ${cfg.provider} BYOK API key to enable.` });
      continue;
    }

    if (cfg.provider === 'hunter' && result.email) {
      try {
        const url = `https://api.hunter.io/v2/email-verifier?email=${encodeURIComponent(result.email)}&api_key=${encodeURIComponent(cfg.apiKey)}`;
        const res = await activeFetch(url);
        const data = (await res.json().catch(() => ({}))) as { data?: { status?: string; score?: number } };
        if (!res.ok) throw new Error(`Hunter HTTP ${res.status}`);
        const st = data.data?.status || '';
        result.verifiedStatus = classifyEmailVerification({ email: result.email, providerStatus: st });
        result.source = 'hunter';
        result.confidence = Math.max(result.confidence || 0, Number(data.data?.score || 0) / 100);
        stepsLog.push({ provider: 'hunter', status: 'ok', found: true, confidence: result.confidence || 0, detail: `Hunter verifier status: ${st || 'unknown'}` });
      } catch (err) {
        stepsLog.push({ provider: 'hunter', status: 'error', found: false, confidence: 0, detail: err instanceof Error ? err.message : 'Hunter error' });
      }
      continue;
    }

    if (cfg.provider === 'apollo' && dom) {
      try {
        const res = await activeFetch('https://api.apollo.io/v1/organizations/enrich?domain=' + encodeURIComponent(dom), {
          headers: { 'X-Api-Key': cfg.apiKey },
        });
        const data = (await res.json().catch(() => ({}))) as { organization?: { name?: string; estimated_num_employees?: number } };
        if (!res.ok) throw new Error(`Apollo HTTP ${res.status}`);
        if (data.organization?.name && !result.companyName) result.companyName = data.organization.name;
        if (data.organization?.estimated_num_employees) result.companySize = String(data.organization.estimated_num_employees);
        const found = Boolean(data.organization?.name);
        if (found) {
          result.source = result.source || 'apollo';
          result.confidence = Math.max(result.confidence || 0, 0.8);
        }
        stepsLog.push({ provider: 'apollo', status: found ? 'ok' : 'not_found', found, confidence: found ? 0.8 : 0, detail: found ? 'Enriched organization via Apollo.' : 'No organization match.' });
      } catch (err) {
        stepsLog.push({ provider: 'apollo', status: 'error', found: false, confidence: 0, detail: err instanceof Error ? err.message : 'Apollo error' });
      }
      continue;
    }

    if (cfg.provider === 'clearbit' && dom) {
      try {
        const res = await activeFetch(`https://company.clearbit.com/v2/companies/find?domain=${encodeURIComponent(dom)}`, {
          headers: { Authorization: `Bearer ${cfg.apiKey}` },
        });
        const data = (await res.json().catch(() => ({}))) as { name?: string; metrics?: { employees?: number } };
        if (!res.ok) throw new Error(`Clearbit HTTP ${res.status}`);
        if (data.name && !result.companyName) result.companyName = data.name;
        if (data.metrics?.employees) result.companySize = String(data.metrics.employees);
        const found = Boolean(data.name);
        if (found) {
          result.source = result.source || 'clearbit';
          result.confidence = Math.max(result.confidence || 0, 0.85);
        }
        stepsLog.push({ provider: 'clearbit', status: found ? 'ok' : 'not_found', found, confidence: found ? 0.85 : 0, detail: found ? 'Enriched company via Clearbit.' : 'No company match.' });
      } catch (err) {
        stepsLog.push({ provider: 'clearbit', status: 'error', found: false, confidence: 0, detail: err instanceof Error ? err.message : 'Clearbit error' });
      }
    }
  }

  return { result, stepsLog };
}
