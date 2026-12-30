// Storage layer: uses local server REST API when available, with automatic localStorage fallback

import { DEFAULT_PRESETS } from './presets.js';

const STORAGE_KEY = 'leadpulse_state_v1';

const INITIAL_LEADS = [
  {
    id: 'lead-demo-1',
    source: 'Inbound Funnel',
    category: 'Home Services & Solar',
    name: 'Maya Patel',
    email: 'maya.patel@example.com',
    phone: '(512) 555-0148',
    company: 'Homeowner — Austin, TX',
    website: '',
    address: 'Austin, TX',
    status: 'Qualified',
    score: 92,
    notes: 'Solar Panel Installation • $300–$500/mo • Immediately (This month)',
    createdAt: new Date(Date.now() - 86400000 * 2).toISOString()
  },
  {
    id: 'lead-demo-2',
    source: 'Outbound Finder',
    category: 'Dentist',
    name: 'BrightSmile Dental Studio',
    email: 'frontdesk@brightsmilestudio.example',
    phone: '(312) 555-0192',
    company: 'BrightSmile Dental Studio',
    website: 'https://brightsmilestudio.example',
    address: '410 N Michigan Ave, Chicago, IL',
    status: 'New',
    score: 78,
    notes: 'Found via B2B Directory • Has phone & website',
    createdAt: new Date(Date.now() - 86400000).toISOString()
  }
];

class LeadStore {
  constructor() {
    this.state = {
      funnels: [...DEFAULT_PRESETS],
      leads: [...INITIAL_LEADS],
      activeFunnelId: DEFAULT_PRESETS[0].id
    };
    this.serverAvailable = false;
    this.session = null;
  }

  async fetchSession() {
    if (!window.location.protocol.startsWith('http')) return null;
    try {
      const res = await fetch('/api/auth/me', {
        cache: 'no-store',
        credentials: 'include',
      });
      if (res.ok) {
        this.session = await res.json();
        this.serverAvailable = true;
        return this.session;
      }
      if (res.status === 401) {
        this.session = null;
        this.serverAvailable = false;
      }
    } catch {
      this.session = null;
      this.serverAvailable = false;
    }
    return null;
  }

  async init() {
    // Check if running against the Node.js + PostgreSQL API server with an active session
    if (window.location.protocol.startsWith('http')) {
      try {
        await this.fetchSession();
        const res = await fetch('/api/state', {
          cache: 'no-store',
          credentials: 'include',
        });
        if (res.ok) {
          const data = await res.json();
          if (data && Array.isArray(data.funnels) && Array.isArray(data.leads)) {
            this.state = data;
            this.serverAvailable = true;
            this._saveLocal();
            return this.state;
          }
        } else if (res.status === 404 && this.session) {
          // Authenticated workspace has no saved rows yet — seed defaults into DB on first save
          this.serverAvailable = true;
          this.state = {
            funnels: [...DEFAULT_PRESETS],
            leads: [...INITIAL_LEADS],
            activeFunnelId: DEFAULT_PRESETS[0].id,
          };
          await this.persist();
          return this.state;
        }
      } catch {
        // Fall back to localStorage cleanly when offline
      }
    }

    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed.funnels) && Array.isArray(parsed.leads)) {
          this.state = parsed;
        }
      } catch {
        this._saveLocal();
      }
    } else {
      this._saveLocal();
    }
    return this.state;
  }

  _saveLocal() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.state));
    } catch {
      // Ignore quota errors
    }
  }

  async persist() {
    this._saveLocal();
    if (this.serverAvailable) {
      try {
        await fetch('/api/state', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify(this.state)
        });
      } catch {
        // Local copy already saved
      }
    }
  }

  getFunnels() {
    return this.state.funnels;
  }

  getFunnelById(id) {
    return this.state.funnels.find((f) => f.id === id) || this.state.funnels[0];
  }

  getFunnelBySlug(slug) {
    return this.state.funnels.find((f) => f.slug === slug || f.id === slug);
  }

  async saveFunnel(funnel) {
    const idx = this.state.funnels.findIndex((f) => f.id === funnel.id);
    if (idx >= 0) {
      this.state.funnels[idx] = funnel;
    } else {
      this.state.funnels.unshift(funnel);
    }
    this.state.activeFunnelId = funnel.id;
    await this.persist();
    return funnel;
  }

  async deleteFunnel(id) {
    if (this.state.funnels.length <= 1) return false;
    this.state.funnels = this.state.funnels.filter((f) => f.id !== id);
    if (this.state.activeFunnelId === id) {
      this.state.activeFunnelId = this.state.funnels[0].id;
    }
    await this.persist();
    return true;
  }

  getLeads() {
    return this.state.leads;
  }

  async addLead(lead) {
    const record = {
      id: `lead-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      source: lead.source || 'Inbound Funnel',
      category: lead.category || 'General',
      name: lead.name || 'Unknown',
      email: lead.email || '',
      phone: lead.phone || '',
      company: lead.company || '',
      website: lead.website || '',
      address: lead.address || '',
      status: lead.status || 'New',
      score: typeof lead.score === 'number' ? lead.score : 75,
      notes: lead.notes || '',
      createdAt: new Date().toISOString()
    };
    this.state.leads.unshift(record);
    await this.persist();

    // Step 2: when signed in, also create/score normalized CRM contact via rule-based server engine
    if (this.session && lead.syncToCrm !== false) {
      try {
        const res = await fetch('/api/contacts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({
            fullName: record.name,
            email: record.email,
            phone: record.phone,
            companyName: record.company,
            website: record.website,
            address: record.address,
            source: record.source,
            category: record.category,
            status: record.status,
            notes: record.notes,
            tagNames: record.source === 'Inbound Funnel' ? ['Inbound'] : ['Outbound'],
            allowDuplicate: true,
          }),
        });
        if (res.ok) {
          const data = await res.json();
          if (data.contact && typeof data.contact.leadScore === 'number') {
            record.score = data.contact.leadScore;
            this._saveLocal();
          }
        }
      } catch {
        // Non-blocking CRM sync
      }
    }

    // Fire webhook if configured
    if (lead.webhookUrl) {
      this.dispatchWebhook(lead.webhookUrl, record);
    }
    return record;
  }

  async updateLeadStatus(id, status) {
    const lead = this.state.leads.find((l) => l.id === id);
    if (!lead) return null;
    lead.status = status;
    await this.persist();
    return lead;
  }

  async deleteLead(id) {
    this.state.leads = this.state.leads.filter((l) => l.id !== id);
    await this.persist();
  }

  async dispatchWebhook(url, payload) {
    try {
      await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        mode: 'no-cors',
        body: JSON.stringify(payload)
      });
    } catch {
      // Non-blocking webhook best-effort
    }
  }
}

export const store = new LeadStore();

export function calculateLeadScore({ email, phone, website, answers = [] }) {
  let score = 50;
  if (email && email.includes('@')) score += 15;
  if (phone && phone.replace(/\D/g, '').length >= 7) score += 15;
  if (website) score += 5;

  const joined = answers.join(' ').toLowerCase();
  if (/(immediate|as soon as possible|ready now|this month|\$500\+|\$1,000\+|premium|full-scope)/.test(joined)) {
    score += 15;
  } else if (/(1–3 months|2–4 weeks|standard|mid-tier)/.test(joined)) {
    score += 10;
  } else if (answers.length > 0) {
    score += 5;
  }
  return Math.min(100, score);
}

export function exportRowsToCsv(filename, rows) {
  if (!rows || rows.length === 0) return;
  const headers = ['Name', 'Category', 'Source', 'Status', 'Score', 'Email', 'Phone', 'Company', 'Website', 'Address', 'Notes', 'Created At'];
  const escape = (val) => {
    const str = String(val ?? '').replace(/"/g, '""');
    return `"${str}"`;
  };
  const lines = [
    headers.map(escape).join(','),
    ...rows.map((r) =>
      [
        r.name,
        r.category,
        r.source,
        r.status,
        r.score,
        r.email,
        r.phone,
        r.company,
        r.website,
        r.address,
        r.notes,
        r.createdAt
      ]
        .map(escape)
        .join(',')
    )
  ];

  const blob = new Blob([lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

