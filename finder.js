// B2B Lead Finder powered by OpenStreetMap (Nominatim + Overpass API)
// Supports any category and location, with clean fallback when offline or rate-limited.

const CATEGORY_OSM_MAP = [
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
  { match: /vet|pet/, clauses: ['["amenity"="veterinary"]', '["shop"="pet"]'] }
];

function escapeOverpassRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildOverpassQuery(category, bbox) {
  const [south, north, west, east] = bbox.map(Number);
  // Clamp bounding box span to max ~0.35 deg so queries stay fast
  const midLat = (south + north) / 2;
  const midLon = (west + east) / 2;
  const halfLat = Math.min(0.18, Math.max(0.04, (north - south) / 2));
  const halfLon = Math.min(0.22, Math.max(0.04, (east - west) / 2));
  const box = `${(midLat - halfLat).toFixed(4)},${(midLon - halfLon).toFixed(4)},${(midLat + halfLat).toFixed(4)},${(midLon + halfLon).toFixed(4)}`;

  const lower = category.toLowerCase().trim();
  const matched = CATEGORY_OSM_MAP.find((entry) => entry.match.test(lower));

  let selectors = [];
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
      `way["name"~"${safeKeyword}",i]["shop"](${box});`
    ];
  }

  return `[out:json][timeout:12];(${selectors.join('')});out center 40;`;
}

function formatAddress(tags, fallbackCity) {
  const parts = [];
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

function normalizeWebsite(raw) {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

function fetchWithTimeout(url, options = {}, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { ...options, signal: controller.signal }).finally(() => clearTimeout(timer));
}

export async function searchBusinesses(category, location) {
  const cleanCat = (category || '').trim();
  const cleanLoc = (location || '').trim();
  if (!cleanCat || !cleanLoc) {
    throw new Error('Please enter both a business category and a city/region.');
  }

  try {
    // 1. Geocode location via Nominatim
    const nomUrl = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=${encodeURIComponent(cleanLoc)}`;
    const nomRes = await fetchWithTimeout(nomUrl, { headers: { Accept: 'application/json' } }, 8000);
    if (!nomRes.ok) throw new Error('Geocoding failed');
    const places = await nomRes.json();
    if (!Array.isArray(places) || places.length === 0) {
      throw new Error(`Could not locate "${cleanLoc}"`);
    }

    const place = places[0];
    const query = buildOverpassQuery(cleanCat, place.boundingbox);

    // 2. Query Overpass API for businesses
    const overRes = await fetchWithTimeout(
      'https://overpass-api.de/api/interpreter',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body: `data=${encodeURIComponent(query)}`
      },
      13000
    );

    if (!overRes.ok) throw new Error('Overpass API error');
    const overJson = await overRes.json();
    const elements = Array.isArray(overJson.elements) ? overJson.elements : [];

    const seenNames = new Set();
    const results = [];

    for (const el of elements) {
      const tags = el.tags || {};
      const name = tags.name || tags.brand;
      if (!name) continue;
      const key = name.toLowerCase();
      if (seenNames.has(key)) continue;
      seenNames.add(key);

      const phone = tags.phone || tags['contact:phone'] || tags['mobile'] || '';
      const website = normalizeWebsite(tags.website || tags['contact:website'] || tags.url || '');
      const email = tags.email || tags['contact:email'] || '';
      const address = formatAddress(tags, place.display_name.split(',').slice(0, 2).join(','));

      let score = 55;
      if (phone) score += 20;
      if (website) score += 15;
      if (email) score += 10;

      results.push({
        id: `osm-${el.type}-${el.id}`,
        name,
        category: cleanCat,
        tag: tags.amenity || tags.shop || tags.office || tags.craft || tags.healthcare || tags.leisure || cleanCat,
        phone,
        website,
        email,
        address,
        score,
        isLive: true
      });
    }

    if (results.length > 0) {
      return {
        mode: 'live',
        resolvedLocation: place.display_name,
        results: results.sort((a, b) => b.score - a.score)
      };
    }

    return {
      mode: 'empty-live',
      resolvedLocation: place.display_name,
      results: generateSampleProspects(cleanCat, cleanLoc)
    };
  } catch (err) {
    return {
      mode: 'fallback',
      error: err.message || 'Live directory unavailable',
      resolvedLocation: cleanLoc,
      results: generateSampleProspects(cleanCat, cleanLoc)
    };
  }
}

function generateSampleProspects(category, location) {
  const capCat = category.replace(/\b\w/g, (c) => c.toUpperCase());
  const cityShort = location.split(',')[0].trim();
  const slug = category.toLowerCase().replace(/[^a-z0-9]/g, '') || 'biz';

  return [
    {
      id: `sample-1-${Date.now()}`,
      name: `${cityShort} Premier ${capCat}`,
      category,
      tag: `${category} (Sample)`,
      phone: '(555) 234-8910',
      website: `https://premier${slug}.example`,
      email: `hello@premier${slug}.example`,
      address: `120 Main St, ${location}`,
      score: 95,
      isLive: false
    },
    {
      id: `sample-2-${Date.now()}`,
      name: `Apex ${capCat} Group`,
      category,
      tag: `${category} (Sample)`,
      phone: '(555) 892-4412',
      website: '',
      email: '',
      address: `445 Market Ave, ${location}`,
      score: 75,
      isLive: false
    },
    {
      id: `sample-3-${Date.now()}`,
      name: `Northside ${capCat} Specialists`,
      category,
      tag: `${category} (Sample)`,
      phone: '(555) 641-3098',
      website: `https://northside${slug}.example`,
      email: `info@northside${slug}.example`,
      address: `88 Oak Blvd, ${location}`,
      score: 90,
      isLive: false
    },
    {
      id: `sample-4-${Date.now()}`,
      name: `${cityShort} Local ${capCat} Co.`,
      category,
      tag: `${category} (Sample)`,
      phone: '',
      website: '',
      email: `contact@${slug}local.example`,
      address: `310 Elm St, ${location}`,
      score: 65,
      isLive: false
    }
  ];
}

