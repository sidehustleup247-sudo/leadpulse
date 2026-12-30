// Migrated server-side copy of presets.js DEFAULT_PRESETS & generateFunnelForCategory()
// Used to seed the searchable Postgres template library (lp_v2.funnels where is_template = true).

export interface FunnelPresetTemplate {
  id: string;
  category: string;
  slug: string;
  brandName: string;
  accentColor: string;
  headline: string;
  subheadline: string;
  offerBadge: string;
  ctaText: string;
  tags: string[];
}

export const MIGRATED_PRESET_TEMPLATES: FunnelPresetTemplate[] = [
  {
    id: 'home-services',
    category: 'Home Services & Solar',
    slug: 'home-services',
    brandName: 'SunPeak Home Pros',
    accentColor: '#2563eb',
    headline: 'Cut Your Home Energy Bills Up to 60% This Year',
    subheadline: 'Answer 3 quick questions to get a custom installation estimate and vetted local specialist.',
    offerBadge: 'Free Custom Quote + Savings Report',
    ctaText: 'Get My Free Quote',
    tags: ['home services', 'solar', 'hvac', 'roofing', 'local'],
  },
  {
    id: 'b2b-saas',
    category: 'B2B SaaS & Software',
    slug: 'b2b-saas',
    brandName: 'ScaleFlow Cloud',
    accentColor: '#7c3aed',
    headline: 'Automate Your Team Workflows in Under 15 Minutes',
    subheadline: 'See how much manual admin time your team can save with a personalized ROI breakdown.',
    offerBadge: 'Free 14-Day Trial + ROI Audit',
    ctaText: 'Unlock My ROI Plan',
    tags: ['saas', 'b2b', 'software', 'trial', 'roi'],
  },
  {
    id: 'real-estate',
    category: 'Real Estate & Property',
    slug: 'real-estate',
    brandName: 'MetroKey Realty',
    accentColor: '#059669',
    headline: 'Discover Your Property Value & Off-Market Buyers',
    subheadline: 'Get an instant neighborhood valuation and connect with top-rated local agents.',
    offerBadge: 'Free Market Valuation Report',
    ctaText: 'Get My Valuation',
    tags: ['real estate', 'property', 'valuation', 'realtor'],
  },
  {
    id: 'health-fitness',
    category: 'Health, Dental & Wellness',
    slug: 'health-fitness',
    brandName: 'Vitality Clinic & Coaching',
    accentColor: '#db2777',
    headline: 'Get a Personalized Wellness & Treatment Plan',
    subheadline: 'Take our 60-second assessment to receive tailored options and priority booking.',
    offerBadge: 'Complimentary 1-on-1 Consultation',
    ctaText: 'Claim Free Consultation',
    tags: ['health', 'dental', 'wellness', 'clinic', 'booking'],
  },
];

function pickAccentForCategory(category: string): string {
  const palette = ['#2563eb', '#7c3aed', '#059669', '#d97706', '#dc2626', '#0891b2', '#db2777'];
  let hash = 0;
  for (let i = 0; i < category.length; i++) {
    hash = category.charCodeAt(i) + ((hash << 5) - hash);
  }
  return palette[Math.abs(hash) % palette.length];
}

export function generateFunnelBlueprint(rawCategory: string, brandName?: string) {
  const category = (rawCategory || 'Business Services').trim();
  const lower = category.toLowerCase();
  let headline = `Get a Tailored ${category} Plan Built Around Your Goals`;
  if (/(plumb|roof|hvac|clean|landscap|electric|repair|remodel|solar|pest)/.test(lower)) {
    headline = `Fast, Reliable ${category} — Free Local Estimate in 60 Seconds`;
  } else if (/(agency|market|seo|ads|design|web|video|social|consult)/.test(lower)) {
    headline = `Scale Faster With Proven ${category} Strategies`;
  } else if (/(legal|law|tax|account|finance|insur|wealth)/.test(lower)) {
    headline = `Protect & Grow What Matters With Expert ${category}`;
  } else if (/(wedding|photo|event|cater|travel|auto|car|pet)/.test(lower)) {
    headline = `Unforgettable ${category} Tailored to Your Budget & Date`;
  }
  return {
    category,
    brandName: (brandName || `${category} Pro`).trim(),
    accentColor: pickAccentForCategory(category),
    headline,
    subheadline: `Answer 3 quick questions so we can match you with the right ${lower} solution and pricing estimate.`,
    ctaText: `Get My Free ${category} Plan`,
  };
}
