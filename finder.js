// B2B Lead Finder (Step 2 upgrade):
// - When signed in: calls server-side cached async job API (POST /api/finder/jobs + GET /api/finder/jobs/:id)
//   so Nominatim/Overpass run server-side with a proper User-Agent header, Redis caching, and DB deduplication.
// - Supports 1-click "Save to CRM + Create Deal + Tag" via POST /api/finder/jobs/:id/promote.
// - When signed out: keeps clean local fallback sample results.

export async function runServerProspectingSearch(category, location, { forceRefresh = false } = {}) {
  const createRes = await fetch('/api/finder/jobs', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ category, location, forceRefresh }),
  });
  const createBody = await createRes.json().catch(() => ({}));
  if (!createRes.ok || !createBody.job?.id) {
    throw new Error(createBody.error || `Finder job creation failed (${createRes.status})`);
  }

  const jobId = createBody.job.id;
  for (let i = 0; i < 45; i++) {
    await new Promise((r) => setTimeout(r, 600));
    const pollRes = await fetch(`/api/finder/jobs/${encodeURIComponent(jobId)}`, {
      credentials: 'include',
      cache: 'no-store',
    });
    if (!pollRes.ok) continue;
    const pollBody = await pollRes.json();
    const status = pollBody.job?.status;
    if (status === 'completed') {
      return formatServerJobResponse(pollBody);
    }
    if (status === 'failed') {
      throw new Error(pollBody.job?.errorMessage || 'Prospecting job failed');
    }
  }
  throw new Error('Search timed out waiting for server prospecting job.');
}

export async function fetchRecentFinderJobs() {
  const res = await fetch('/api/finder/jobs', { credentials: 'include', cache: 'no-store' });
  if (!res.ok) return [];
  const data = await res.json();
  return Array.isArray(data.jobs) ? data.jobs : [];
}

export async function fetchFinderJobById(jobId) {
  const res = await fetch(`/api/finder/jobs/${encodeURIComponent(jobId)}`, {
    credentials: 'include',
    cache: 'no-store',
  });
  if (!res.ok) throw new Error('Could not load saved search job.');
  return formatServerJobResponse(await res.json());
}

export async function promoteProspectsToCrm({
  jobId,
  prospectIds,
  createDeal = true,
  dealValueCents = 150000,
  tagName = 'Outbound',
}) {
  const res = await fetch(`/api/finder/jobs/${encodeURIComponent(jobId)}/promote`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prospectIds, createDeal, dealValueCents, tagName }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Could not promote prospects to CRM.');
  return data;
}

function formatServerJobResponse(body) {
  const job = body.job;
  const rows = Array.isArray(body.prospects) ? body.prospects : [];
  return {
    jobId: job.id,
    mode: job.mode || 'live',
    fromCache: Boolean(job.fromCache),
    resolvedLocation: job.resolvedLocation || job.location,
    error: job.errorMessage || '',
    results: rows.map((p) => {
      const raw = p.rawJson && typeof p.rawJson === 'object' ? p.rawJson : {};
      const lat = typeof raw.lat === 'number' && Number.isFinite(raw.lat) ? raw.lat : null;
      const lng = typeof raw.lng === 'number' && Number.isFinite(raw.lng) ? raw.lng : null;
      const signalTags = Array.isArray(raw.signalTags) ? raw.signalTags : [];
      return {
        id: p.id,
        sourceKey: p.sourceKey,
        name: p.name,
        category: p.category || job.category,
        tag: p.tag || job.category,
        phone: p.phoneE164 || p.phone || '',
        website: p.website || '',
        email: p.email || '',
        address: p.address || '',
        score: p.score ?? 55,
        isLive: Boolean(p.isLive),
        lat,
        lng,
        signalTags,
        promotedContactId: p.promotedContactId || null,
        promotedOpportunityId: p.promotedOpportunityId || null,
      };
    }),
  };
}

// Offline preview fallback (used only when signed out)
export async function searchBusinesses(category, location) {
  const cleanCat = (category || '').trim();
  const cleanLoc = (location || '').trim();
  if (!cleanCat || !cleanLoc) {
    throw new Error('Please enter both a business category and a city/region.');
  }
  const capCat = cleanCat.replace(/\b\w/g, (c) => c.toUpperCase());
  const cityShort = cleanLoc.split(',')[0].trim();
  const slug = cleanCat.toLowerCase().replace(/[^a-z0-9]/g, '') || 'biz';
  return {
    jobId: null,
    mode: 'fallback',
    fromCache: false,
    error: 'Sign in for live server-cached OpenStreetMap prospecting',
    resolvedLocation: cleanLoc,
    results: [
      {
        id: `sample-1-${Date.now()}`,
        name: `${cityShort} Premier ${capCat}`,
        category: cleanCat,
        tag: `${cleanCat} (Sample)`,
        phone: '(555) 234-8910',
        website: `https://premier${slug}.example`,
        email: `hello@premier${slug}.example`,
        address: `120 Main St, ${cleanLoc}`,
        score: 95,
        isLive: false,
        lat: 41.8866,
        lng: -87.637,
        signalTags: ['Has Phone', 'Website', 'Email'],
      },
      {
        id: `sample-2-${Date.now()}`,
        name: `Apex ${capCat} Group`,
        category: cleanCat,
        tag: `${cleanCat} (Sample)`,
        phone: '(555) 892-4412',
        website: '',
        email: '',
        address: `445 Market Ave, ${cleanLoc}`,
        score: 75,
        isLive: false,
        lat: 41.8717,
        lng: -87.618,
        signalTags: ['Has Phone', 'Missing Website'],
      },
    ],
  };
}
