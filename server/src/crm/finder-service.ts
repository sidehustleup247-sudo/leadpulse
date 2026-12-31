import crypto from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { withTenantDb } from '../db/index.js';
import { prospectingJobs, prospects } from '../db/schema.js';
import { getRedis } from '../redis.js';
import { extractDomain, normalizeEmail, normalizePhoneE164, normalizeWebsite } from './normalize.js';

const USER_AGENT = 'LeadPulseCRM/2.0 (multi-tenant lead finder; contact: support@leadpulse.local)';
const CACHE_TTL_SECONDS = 6 * 60 * 60; // 6 hours

const CATEGORY_OSM_MAP: Array<{ match: RegExp; clauses: string[] }> = [
  { match: /dentist|dental/, clauses: ['["amenity"="dentist"]', '["healthcare"="dentist"]'] },
  { match: /doctor|clinic|medical|health/, clauses: ['["amenity"~"clinic|doctors"]', '["healthcare"~"doctor|clinic"]'] },
  { match: /plumb/, clauses: ['["craft"="plumber"]', '["name"~"plumb",i]'] },
  { match: /electric/, clauses: ['["craft"="electrician"]', '["name"~"electric",i]'] },
  { match: /roof/, clauses: ['["craft"="roofer"]', '["name"~"roof",i]'] },
  { match: /hvac|heating|cooling|air cond/, clauses: ['["craft"="hvac"]', '["name"~"hvac|heating|cooling",i]'] },
  { match: /solar/, clauses: ['["name"~"solar",i]', '["craft"~"solar|electrician",i]'] },
  { match: /coffee|cafe|espresso/, clauses: ['["amenity"="cafe"]', '["shop"="coffee"]'] },
  { match: /restaurant|food|bistro|pizza|burger/, clauses: ['["amenity"="restaurant"]'] },
  { match: /bakery|pastry/, clauses: ['["shop"="bakery"]'] },
  { match: /gym|fitness|yoga|crossfit|pilates/, clauses: ['["leisure"~"fitness_centre|sports_centre"]', '["sport"~"fitness|yoga"]'] },
  { match: /salon|barber|hair|spa|beauty/, clauses: ['["shop"~"hairdresser|beauty"]', '["leisure"="spa"]'] },
  { match: /real estate|realtor|property/, clauses: ['["office"="estate_agent"]'] },
  { match: /law|legal|attorney|lawyer/, clauses: ['["office"="lawyer"]'] },
  { match: /account|tax|cpa|bookkeep/, clauses: ['["office"="accountant"]'] },
  { match: /market|agency|seo|digital|software|it |tech/, clauses: ['["office"~"company|it|advertising_agency|consulting"]'] },
  { match: /auto|car|mechanic|garage/, clauses: ['["shop"="car_repair"]', '["amenity"="car_wash"]'] },
  { match: /hotel|lodging|resort/, clauses: ['["tourism"~"hotel|motel|guest_house"]'] },
  { match: /vet|pet/, clauses: ['["amenity"="veterinary"]', '["shop"="pet"]'] },
];

export interface FinderResultItem {
  sourceKey: string;
  name: string;
  category: string;
  tag: string;
  phone: string;
  phoneE164: string | null;
  website: string;
  domain: string;
  email: string;
  address: string;
  score: number;
  isLive: boolean;
  lat?: number | null;
  lng?: number | null;
  signalTags?: string[];
}

interface CachedFinderPayload {
  mode: 'live' | 'empty-live' | 'fallback';
  resolvedLocation: string;
  error?: string;
  results: FinderResultItem[];
}

export function buildFinderCacheKey(category: string, location: string): string {
  const norm = `${category.trim().toLowerCase()}|${location.trim().toLowerCase()}`;
  return crypto.createHash('sha256').update(norm).digest('hex').slice(0, 24);
}

function escapeOverpassRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildOverpassQuery(category: string, bbox: string[]): string {
  const [south, north, west, east] = bbox.map(Number);
  const midLat = (south + north) / 2;
  const midLon = (west + east) / 2;
  const halfLat = Math.min(0.18, Math.max(0.04, (north - south) / 2));
  const halfLon = Math.min(0.22, Math.max(0.04, (east - west) / 2));
  const box = `${(midLat - halfLat).toFixed(4)},${(midLon - halfLon).toFixed(4)},${(midLat + halfLat).toFixed(4)},${(midLon + halfLon).toFixed(4)}`;

  const lower = category.toLowerCase().trim();
  const matched = CATEGORY_OSM_MAP.find((e) => e.match.test(lower));
  let selectors: string[] = [];
  if (matched) {
    for (const clause of matched.clauses) {
      selectors.push(`node${clause}(${box});`);
      selectors.push(`way${clause}(${box});`);
    }
  } else {
    const safeKeyword = escapeOverpassRegex(lower.split(/\s+/)[0] || lower);
    selectors = [
      `node["name"~"${safeKeyword}",i]["amenity"](${box});`,
      `node["name"~"${safeKeyword}",i]["shop"](${box});`,
      `node["name"~"${safeKeyword}",i]["office"](${box});`,
      `node["office"~"${safeKeyword}",i](${box});`,
      `node["shop"~"${safeKeyword}",i](${box});`,
      `node["craft"~"${safeKeyword}",i](${box});`,
      `way["name"~"${safeKeyword}",i]["office"](${box});`,
      `way["name"~"${safeKeyword}",i]["shop"](${box});`,
    ];
  }
  return `[out:json][timeout:12];(${selectors.join('')});out center 50;`;
}

function formatAddress(tags: Record<string, string>, fallbackCity: string): string {
  const parts: string[] = [];
  if (tags['addr:housenumber'] && tags['addr:street']) {
    parts.push(`${tags['addr:housenumber']} ${tags['addr:street']}`);
  } else if (tags['addr:street']) {
    parts.push(tags['addr:street']);
  }
  if (tags['addr:city']) parts.push(tags['addr:city']);
  if (tags['addr:state']) parts.push(tags['addr:state']);
  if (tags['addr:postcode']) parts.push(tags['addr:postcode']);
  return parts.length > 0 ? parts.join(', ') : fallbackCity;
}

function generateSampleProspects(
  category: string,
  location: string,
  center: { lat: number; lng: number } = { lat: 41.8781, lng: -87.6298 }
): FinderResultItem[] {
  const capCat = category.replace(/\b\w/g, (c) => c.toUpperCase());
  const cityShort = location.split(',')[0].trim();
  const slug = category.toLowerCase().replace(/[^a-z0-9]/g, '') || 'biz';
  const locSlug = cityShort.toLowerCase().replace(/[^a-z0-9]/g, '') || 'city';
  const items = [
    {
      idx: 1,
      name: `${cityShort} Premier ${capCat}`,
      phone: '(555) 234-8910',
      website: `https://premier${slug}.example`,
      email: `hello@premier${slug}.example`,
      address: `120 Main St, ${location}`,
      score: 95,
      dLat: 0.0085,
      dLng: -0.0072,
      signalTags: ['Has Phone', 'Verified Website', 'Email Listed'],
    },
    {
      idx: 2,
      name: `Apex ${capCat} Group`,
      phone: '(555) 892-4412',
      website: '',
      email: '',
      address: `445 Market Ave, ${location}`,
      score: 75,
      dLat: -0.0064,
      dLng: 0.0118,
      signalTags: ['Missing Website', 'Has Phone'],
    },
    {
      idx: 3,
      name: `Northside ${capCat} Specialists`,
      phone: '(555) 641-3098',
      website: `https://northside${slug}.example`,
      email: `info@northside${slug}.example`,
      address: `88 Oak Blvd, ${location}`,
      score: 90,
      dLat: 0.0142,
      dLng: 0.0054,
      signalTags: ['Has Phone', 'Verified Website'],
    },
    {
      idx: 4,
      name: `${cityShort} Local ${capCat} Co.`,
      phone: '',
      website: '',
      email: `contact@${slug}local.example`,
      address: `310 Elm St, ${location}`,
      score: 65,
      dLat: -0.0115,
      dLng: -0.0094,
      signalTags: ['Missing Website', 'Email Listed'],
    },
  ];
  return items.map((i) => ({
    sourceKey: `sample-${slug}-${locSlug}-${i.idx}`,
    name: i.name,
    category,
    tag: `${category} (Sample)`,
    phone: i.phone,
    phoneE164: normalizePhoneE164(i.phone),
    website: i.website,
    domain: extractDomain(i.website || i.email),
    email: normalizeEmail(i.email),
    address: i.address,
    score: i.score,
    isLive: false,
    lat: Number((center.lat + i.dLat).toFixed(6)),
    lng: Number((center.lng + i.dLng).toFixed(6)),
    signalTags: i.signalTags,
  }));
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { ...init, signal: controller.signal }).finally(() => clearTimeout(timer));
}

async function queryOpenStreetMap(category: string, location: string): Promise<CachedFinderPayload> {
  try {
    const nomUrl = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=${encodeURIComponent(location)}`;
    const nomRes = await fetchWithTimeout(
      nomUrl,
      { headers: { Accept: 'application/json', 'User-Agent': USER_AGENT } },
      9000
    );
    if (!nomRes.ok) throw new Error(`Nominatim HTTP ${nomRes.status}`);
    const places = (await nomRes.json()) as Array<{ display_name: string; boundingbox: string[]; lat?: string; lon?: string }>;
    if (!Array.isArray(places) || places.length === 0) {
      throw new Error(`Could not locate "${location}"`);
    }

    const place = places[0];
    const centerLat = Number(place.lat) || (Number(place.boundingbox[0]) + Number(place.boundingbox[1])) / 2;
    const centerLng = Number(place.lon) || (Number(place.boundingbox[2]) + Number(place.boundingbox[3])) / 2;
    const query = buildOverpassQuery(category, place.boundingbox);
    const overRes = await fetchWithTimeout(
      'https://overpass-api.de/api/interpreter',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
          'User-Agent': USER_AGENT,
        },
        body: `data=${encodeURIComponent(query)}`,
      },
      15000
    );
    if (!overRes.ok) throw new Error(`Overpass HTTP ${overRes.status}`);
    const overJson = (await overRes.json()) as {
      elements?: Array<{ type: string; id: number; lat?: number; lon?: number; center?: { lat: number; lon: number }; tags?: Record<string, string> }>;
    };
    const elements = Array.isArray(overJson.elements) ? overJson.elements : [];

    const seenKeys = new Set<string>();
    const results: FinderResultItem[] = [];

    for (const el of elements) {
      const tags = el.tags || {};
      const name = (tags.name || tags.brand || '').trim();
      if (!name) continue;
      const nameKey = name.toLowerCase();
      if (seenKeys.has(nameKey)) continue;
      seenKeys.add(nameKey);

      const phone = (tags.phone || tags['contact:phone'] || tags.mobile || '').trim();
      const website = normalizeWebsite(tags.website || tags['contact:website'] || tags.url || '');
      const email = normalizeEmail(tags.email || tags['contact:email'] || '');
      const domain = extractDomain(website || email);
      const address = formatAddress(tags, place.display_name.split(',').slice(0, 2).join(','));
      const lat = typeof el.lat === 'number' ? el.lat : typeof el.center?.lat === 'number' ? el.center.lat : null;
      const lng = typeof el.lon === 'number' ? el.lon : typeof el.center?.lon === 'number' ? el.center.lon : null;

      let score = 55;
      const signalTags: string[] = [];
      if (phone) { score += 20; signalTags.push('Has Phone'); }
      if (website) { score += 15; signalTags.push('Website'); } else { signalTags.push('Missing Website'); }
      if (email) { score += 10; signalTags.push('Email'); }

      results.push({
        sourceKey: `osm-${el.type}-${el.id}`,
        name,
        category,
        tag: tags.amenity || tags.shop || tags.office || tags.craft || tags.healthcare || tags.leisure || category,
        phone,
        phoneE164: normalizePhoneE164(phone),
        website,
        domain,
        email,
        address,
        score,
        isLive: true,
        lat,
        lng,
        signalTags,
      });
    }

    if (results.length > 0) {
      return {
        mode: 'live',
        resolvedLocation: place.display_name,
        results: results.sort((a, b) => b.score - a.score),
      };
    }

    return {
      mode: 'empty-live',
      resolvedLocation: place.display_name,
      results: generateSampleProspects(category, location, { lat: centerLat, lng: centerLng }),
    };
  } catch (err) {
    return {
      mode: 'fallback',
      resolvedLocation: location,
      error: err instanceof Error ? err.message : 'Live directory unavailable',
      results: generateSampleProspects(category, location),
    };
  }
}

/**
 * Executes a prospecting job at-most-once using a Postgres status lock, caches OSM responses in Redis,
 * and deduplicates prospects into lp_v2.prospects under RLS.
 */
export async function executeProspectingJob(params: {
  jobId: string;
  workspaceId: string;
  actorUserId: string;
}): Promise<void> {
  const claimed = await withTenantDb(
    { userId: params.actorUserId, workspaceId: params.workspaceId },
    async (tx) => {
      const [row] = await tx
        .update(prospectingJobs)
        .set({ status: 'running', updatedAt: new Date() })
        .where(
          and(
            eq(prospectingJobs.id, params.jobId),
            eq(prospectingJobs.workspaceId, params.workspaceId),
            eq(prospectingJobs.status, 'queued')
          )
        )
        .returning();
      return row ?? null;
    }
  );
  if (!claimed) return;

  try {
    const redisKey = `lp:finder:cache:${claimed.cacheKey}`;
    let payload: CachedFinderPayload | null = null;
    let fromCache = false;

    try {
      const cached = await getRedis().get(redisKey);
      if (cached) {
        payload = JSON.parse(cached) as CachedFinderPayload;
        fromCache = true;
      }
    } catch {
      // Cache read miss; proceed to live query
    }

    if (!payload) {
      payload = await queryOpenStreetMap(claimed.category, claimed.location);
      if (payload.mode === 'live') {
        await getRedis()
          .set(redisKey, JSON.stringify(payload), 'EX', CACHE_TTL_SECONDS)
          .catch(() => undefined);
      }
    }

    await withTenantDb(
      { userId: params.actorUserId, workspaceId: params.workspaceId },
      async (tx) => {
        for (const item of payload!.results) {
          await tx
            .insert(prospects)
            .values({
              workspaceId: params.workspaceId,
              jobId: claimed.id,
              sourceKey: item.sourceKey,
              name: item.name,
              category: item.category,
              tag: item.tag,
              phone: item.phone,
              phoneE164: item.phoneE164,
              website: item.website,
              domain: item.domain,
              email: item.email,
              address: item.address,
              score: item.score,
              isLive: item.isLive,
              rawJson: item as unknown as Record<string, unknown>,
              updatedAt: new Date(),
            })
            .onConflictDoUpdate({
              target: [prospects.workspaceId, prospects.sourceKey],
              set: {
                jobId: claimed.id,
                name: item.name,
                category: item.category,
                tag: item.tag,
                phone: item.phone,
                phoneE164: item.phoneE164,
                website: item.website,
                domain: item.domain,
                email: item.email,
                address: item.address,
                score: item.score,
                isLive: item.isLive,
                rawJson: item as unknown as Record<string, unknown>,
                updatedAt: new Date(),
              },
            });
        }

        await tx
          .update(prospectingJobs)
          .set({
            status: 'completed',
            mode: payload!.mode,
            resolvedLocation: payload!.resolvedLocation,
            fromCache,
            resultCount: payload!.results.length,
            errorMessage: payload!.error ?? null,
            completedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(prospectingJobs.id, claimed.id));
      }
    );
  } catch (err) {
    await withTenantDb(
      { userId: params.actorUserId, workspaceId: params.workspaceId },
      async (tx) => {
        await tx
          .update(prospectingJobs)
          .set({
            status: 'failed',
            errorMessage: err instanceof Error ? err.message : 'Prospecting job failed',
            updatedAt: new Date(),
          })
          .where(eq(prospectingJobs.id, claimed.id));
      }
    ).catch(() => undefined);
  }
}
