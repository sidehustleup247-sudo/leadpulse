// Category presets and dynamic generator for any custom niche/category

export const DEFAULT_PRESETS = [
  {
    id: 'home-services',
    category: 'Home Services & Solar',
    slug: 'home-services',
    brandName: 'SunPeak Home Pros',
    accentColor: '#9A4320',
    headline: 'Cut Your Home Energy Bills Up to 60% This Year',
    subheadline: 'Answer 3 quick questions to get a custom installation estimate and vetted local specialist.',
    offerBadge: 'Free Custom Quote + Savings Report',
    ctaText: 'Get My Free Quote',
    webhookUrl: '',
    questions: [
      {
        id: 'q1',
        label: 'What service are you looking for?',
        type: 'choice',
        options: ['Solar Panel Installation', 'HVAC Upgrade', 'Roof Replacement', 'Battery Backup']
      },
      {
        id: 'q2',
        label: 'What is your average monthly utility bill?',
        type: 'choice',
        options: ['Under $150/mo', '$150 – $300/mo', '$300 – $500/mo', '$500+/mo']
      },
      {
        id: 'q3',
        label: 'How soon are you looking to start?',
        type: 'choice',
        options: ['Immediately (This month)', 'Within 1–3 months', 'Just researching']
      }
    ]
  },
  {
    id: 'b2b-saas',
    category: 'B2B SaaS & Software',
    slug: 'b2b-saas',
    brandName: 'ScaleFlow Cloud',
    accentColor: '#2D6A4F',
    headline: 'Automate Your Team Workflows in Under 15 Minutes',
    subheadline: 'See how much manual admin time your team can save with a personalized ROI breakdown.',
    offerBadge: 'Free 14-Day Trial + ROI Audit',
    ctaText: 'Unlock My ROI Plan',
    webhookUrl: '',
    questions: [
      {
        id: 'q1',
        label: 'What is your primary bottleneck right now?',
        type: 'choice',
        options: ['Lead follow-up speed', 'Manual data entry', 'Client onboarding', 'Reporting & analytics']
      },
      {
        id: 'q2',
        label: 'How large is your team?',
        type: 'choice',
        options: ['1–5 people', '6–25 people', '26–100 people', '100+ people']
      },
      {
        id: 'q3',
        label: 'Current monthly software budget?',
        type: 'choice',
        options: ['Under $200/mo', '$200 – $1,000/mo', '$1,000+/mo']
      }
    ]
  },
  {
    id: 'real-estate',
    category: 'Real Estate & Property',
    slug: 'real-estate',
    brandName: 'MetroKey Realty',
    accentColor: '#B45309',
    headline: 'Discover Your Property Value & Off-Market Buyers',
    subheadline: 'Get an instant neighborhood valuation and connect with top-rated local agents.',
    offerBadge: 'Free Market Valuation Report',
    ctaText: 'Get My Valuation',
    webhookUrl: '',
    questions: [
      {
        id: 'q1',
        label: 'Are you looking to buy, sell, or invest?',
        type: 'choice',
        options: ['Sell a property', 'Buy a home', 'Commercial / Investment', 'Property Management']
      },
      {
        id: 'q2',
        label: 'Target property price range?',
        type: 'choice',
        options: ['Under $350k', '$350k – $750k', '$750k – $1.5M', '$1.5M+']
      },
      {
        id: 'q3',
        label: 'Preferred timeline?',
        type: 'choice',
        options: ['Ready now', '1–3 months', '3–6 months', 'Just exploring']
      }
    ]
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
    webhookUrl: '',
    questions: [
      {
        id: 'q1',
        label: 'Which goal matters most to you right now?',
        type: 'choice',
        options: ['Preventive Checkup', 'Cosmetic / Aesthetic', 'Pain Relief & Recovery', 'Nutrition & Fitness']
      },
      {
        id: 'q2',
        label: 'Have you worked with a specialist in the past year?',
        type: 'choice',
        options: ['Yes, regularly', 'Once or twice', 'No, first time']
      },
      {
        id: 'q3',
        label: 'Preferred appointment format?',
        type: 'choice',
        options: ['In-person clinic visit', 'Virtual telehealth', 'Flexible / Either']
      }
    ]
  }
];

/**
 * Generates a ready-to-use high-converting funnel blueprint for ANY arbitrary category name.
 */
export function generateFunnelForCategory(rawCategory, options = {}) {
  const category = (rawCategory || 'Business Services').trim();
  const slug = category
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '') || 'custom-funnel';

  const brandName = (options.brandName || `${category} Pro`).trim();
  const offerBadge = (options.offerBadge || `Free ${category} Consultation & Quote`).trim();
  const accentColor = options.accentColor || pickAccentForCategory(category);

  const lower = category.toLowerCase();
  let q1Options = [
    `Full ${category} Package`,
    `One-Time ${category} Project`,
    `Ongoing Monthly Retainer`,
    `Audit / Second Opinion`
  ];
  let headline = `Get a Tailored ${category} Plan Built Around Your Goals`;
  let subheadline = `Answer 3 quick questions so we can match you with the right ${category.toLowerCase()} solution and pricing estimate.`;

  if (/(plumb|roof|hvac|clean|landscap|electric|repair|remodel|solar|pest)/.test(lower)) {
    headline = `Fast, Reliable ${category} — Free Local Estimate in 60 Seconds`;
    q1Options = ['Urgent Repair', 'New Installation', 'Routine Maintenance', 'Full Replacement'];
  } else if (/(agency|market|seo|ads|design|web|video|social|consult)/.test(lower)) {
    headline = `Scale Faster With Proven ${category} Strategies`;
    q1Options = ['Lead Generation & Ads', 'Brand & Website Overhaul', 'Content & SEO Growth', 'Full-Service Retainer'];
  } else if (/(legal|law|tax|account|finance|insur|wealth)/.test(lower)) {
    headline = `Protect & Grow What Matters With Expert ${category}`;
    q1Options = ['Personal / Individual', 'Small Business', 'Compliance & Audit', 'Urgent Case Review'];
  } else if (/(wedding|photo|event|cater|travel|auto|car|pet)/.test(lower)) {
    headline = `Unforgettable ${category} Tailored to Your Budget & Date`;
    q1Options = ['Essential Package', 'Signature Package', 'Custom / VIP Experience', 'Still Comparing Options'];
  }

  return {
    id: `funnel-${slug}-${Date.now().toString(36)}`,
    category,
    slug,
    brandName,
    accentColor,
    headline,
    subheadline,
    offerBadge,
    ctaText: `Get My Free ${category} Plan`,
    webhookUrl: options.webhookUrl || '',
    questions: [
      {
        id: 'q1',
        label: `What type of ${category.toLowerCase()} help do you need?`,
        type: 'choice',
        options: q1Options
      },
      {
        id: 'q2',
        label: 'What is your estimated budget range?',
        type: 'choice',
        options: ['Starter / Budget-Friendly', 'Standard / Mid-Tier', 'Premium / Full-Scope', 'Not sure yet']
      },
      {
        id: 'q3',
        label: 'How soon would you like to get started?',
        type: 'choice',
        options: ['As soon as possible', 'Within 2–4 weeks', '1–3 months', 'Just gathering quotes']
      }
    ]
  };
}

function pickAccentForCategory(category) {
  const palette = ['#9A4320', '#2D6A4F', '#B45309', '#7F3518', '#0369A1', '#1F4E3A', '#DF8A5B'];
  let hash = 0;
  for (let i = 0; i < category.length; i++) {
    hash = category.charCodeAt(i) + ((hash << 5) - hash);
  }
  return palette[Math.abs(hash) % palette.length];
}

