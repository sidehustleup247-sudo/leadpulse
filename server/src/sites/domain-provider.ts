import dns from 'node:dns/promises';
import { getEnv } from '../env.js';

export interface DnsRecordSpec {
  type: 'TXT' | 'CNAME' | 'A';
  name: string;
  value: string;
  purpose?: string;
}

export interface DomainAddResult {
  provider: 'manual' | 'vercel' | 'cloudflare';
  providerDomainId: string | null;
  dnsRecords: DnsRecordSpec[];
  sslStatus: 'pending' | 'active' | 'error';
  error?: string;
}

export interface DomainVerifyResult {
  verified: boolean;
  sslStatus: 'pending' | 'active' | 'error';
  dnsRecords: DnsRecordSpec[];
  error?: string;
}

export interface CustomDomainProviderAdapter {
  readonly providerName: 'manual' | 'vercel' | 'cloudflare';
  addDomain(hostname: string, verificationToken: string): Promise<DomainAddResult>;
  verifyDomain(hostname: string, verificationToken: string, providerDomainId?: string | null): Promise<DomainVerifyResult>;
  removeDomain(hostname: string, providerDomainId?: string | null): Promise<void>;
}

function defaultDnsRecords(hostname: string, token: string): DnsRecordSpec[] {
  const env = getEnv();
  const target = (env.PUBLIC_SITES_HOST_SUFFIX || 'sites.leadpulse.example').trim();
  return [
    { type: 'TXT', name: `_leadpulse-verify.${hostname}`, value: token, purpose: 'Ownership verification' },
    { type: 'CNAME', name: hostname, value: `cname.${target}`, purpose: 'Traffic routing & SSL' },
  ];
}

class ManualDnsAdapter implements CustomDomainProviderAdapter {
  readonly providerName = 'manual' as const;

  async addDomain(hostname: string, verificationToken: string): Promise<DomainAddResult> {
    return {
      provider: 'manual',
      providerDomainId: null,
      dnsRecords: defaultDnsRecords(hostname, verificationToken),
      sslStatus: 'pending',
    };
  }

  async verifyDomain(hostname: string, verificationToken: string): Promise<DomainVerifyResult> {
    const dnsRecords = defaultDnsRecords(hostname, verificationToken);
    try {
      const records = await dns.resolveTxt(`_leadpulse-verify.${hostname}`);
      const flat = records.flat().map((s) => s.trim());
      if (flat.includes(verificationToken)) {
        return { verified: true, sslStatus: 'active', dnsRecords };
      }
      return { verified: false, sslStatus: 'pending', dnsRecords, error: 'TXT record found, but verification token did not match.' };
    } catch {
      return { verified: false, sslStatus: 'pending', dnsRecords, error: 'TXT verification record not found in DNS yet.' };
    }
  }

  async removeDomain(): Promise<void> {}
}

class VercelDomainsAdapter implements CustomDomainProviderAdapter {
  readonly providerName = 'vercel' as const;
  private token: string;
  private projectId: string;

  constructor(token: string, projectId: string) {
    this.token = token;
    this.projectId = projectId;
  }

  async addDomain(hostname: string, verificationToken: string): Promise<DomainAddResult> {
    const res = await fetch(`https://api.vercel.com/v10/projects/${encodeURIComponent(this.projectId)}/domains`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: hostname }),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok) {
      return { provider: 'vercel', providerDomainId: null, dnsRecords: defaultDnsRecords(hostname, verificationToken), sslStatus: 'error', error: json.error?.message || `Vercel API ${res.status}` };
    }
    const ver = Array.isArray(json.verification) ? json.verification : [];
    const recs: DnsRecordSpec[] = [
      ...defaultDnsRecords(hostname, verificationToken),
      ...ver.map((v: any) => ({ type: (v.type || 'TXT') as 'TXT' | 'CNAME', name: String(v.domain || hostname), value: String(v.value || ''), purpose: 'Vercel verification' })),
    ];
    return { provider: 'vercel', providerDomainId: String(json.name || hostname), dnsRecords: recs, sslStatus: json.verified ? 'active' : 'pending' };
  }

  async verifyDomain(hostname: string, verificationToken: string): Promise<DomainVerifyResult> {
    const res = await fetch(`https://api.vercel.com/v10/projects/${encodeURIComponent(this.projectId)}/domains/${encodeURIComponent(hostname)}/verify`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.token}` },
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    const verified = Boolean(res.ok && json.verified);
    return { verified, sslStatus: verified ? 'active' : 'pending', dnsRecords: defaultDnsRecords(hostname, verificationToken), error: verified ? undefined : json.error?.message || 'Domain not yet verified by Vercel.' };
  }

  async removeDomain(hostname: string): Promise<void> {
    await fetch(`https://api.vercel.com/v10/projects/${encodeURIComponent(this.projectId)}/domains/${encodeURIComponent(hostname)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${this.token}` },
    }).catch(() => undefined);
  }
}

class CloudflareSaasAdapter implements CustomDomainProviderAdapter {
  readonly providerName = 'cloudflare' as const;
  private token: string;
  private zoneId: string;

  constructor(token: string, zoneId: string) {
    this.token = token;
    this.zoneId = zoneId;
  }

  async addDomain(hostname: string, verificationToken: string): Promise<DomainAddResult> {
    const res = await fetch(`https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(this.zoneId)}/custom_hostnames`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ hostname, ssl: { method: 'http', type: 'dv' } }),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok || !json.success) {
      return { provider: 'cloudflare', providerDomainId: null, dnsRecords: defaultDnsRecords(hostname, verificationToken), sslStatus: 'error', error: json.errors?.[0]?.message || `Cloudflare API ${res.status}` };
    }
    const r = json.result || {};
    const recs = defaultDnsRecords(hostname, verificationToken);
    if (r.ownership_verification?.name && r.ownership_verification?.value) {
      recs.push({ type: 'TXT', name: r.ownership_verification.name, value: r.ownership_verification.value, purpose: 'Cloudflare SaaS ownership' });
    }
    return { provider: 'cloudflare', providerDomainId: String(r.id || ''), dnsRecords: recs, sslStatus: r.ssl?.status === 'active' ? 'active' : 'pending' };
  }

  async verifyDomain(hostname: string, verificationToken: string, providerDomainId?: string | null): Promise<DomainVerifyResult> {
    if (!providerDomainId) {
      return { verified: false, sslStatus: 'error', dnsRecords: defaultDnsRecords(hostname, verificationToken), error: 'Missing Cloudflare custom hostname ID.' };
    }
    const res = await fetch(`https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(this.zoneId)}/custom_hostnames/${encodeURIComponent(providerDomainId)}`, {
      headers: { Authorization: `Bearer ${this.token}` },
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    const status = json.result?.status;
    const ssl = json.result?.ssl?.status;
    const verified = Boolean(res.ok && json.success && status === 'active');
    return { verified, sslStatus: ssl === 'active' ? 'active' : 'pending', dnsRecords: defaultDnsRecords(hostname, verificationToken), error: verified ? undefined : `Cloudflare status: ${status || 'pending'}` };
  }

  async removeDomain(_hostname: string, providerDomainId?: string | null): Promise<void> {
    if (!providerDomainId) return;
    await fetch(`https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(this.zoneId)}/custom_hostnames/${encodeURIComponent(providerDomainId)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${this.token}` },
    }).catch(() => undefined);
  }
}

let testOverride: CustomDomainProviderAdapter | null = null;
export function setDomainProviderForTests(adapter: CustomDomainProviderAdapter | null) {
  testOverride = adapter;
}

export function getDomainProviderAdapter(override?: 'manual' | 'vercel' | 'cloudflare'): CustomDomainProviderAdapter {
  if (testOverride) return testOverride;
  const env = getEnv();
  const mode = override || env.DOMAIN_PROVIDER || 'manual';
  if (mode === 'vercel' && env.VERCEL_API_TOKEN && env.VERCEL_PROJECT_ID) {
    return new VercelDomainsAdapter(env.VERCEL_API_TOKEN, env.VERCEL_PROJECT_ID);
  }
  if (mode === 'cloudflare' && env.CLOUDFLARE_API_TOKEN && env.CLOUDFLARE_ZONE_ID) {
    return new CloudflareSaasAdapter(env.CLOUDFLARE_API_TOKEN, env.CLOUDFLARE_ZONE_ID);
  }
  return new ManualDnsAdapter();
}
