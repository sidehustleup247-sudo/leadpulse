import { z } from 'zod';

/**
 * Shared JSON AST Page Schema (reused directly by Step 5 Website & Blog Builder!).
 * Never stores unsanitized raw user HTML as source of truth.
 */
export const pageAstNodeSchema = z.object({
  id: z.string().trim().min(1).max(64),
  type: z.enum([
    'section',
    'heading',
    'text',
    'video',
    'image',
    'button',
    'form_embed',
    'order_form',
    'order_bump',
    'upsell_offer',
    'divider',
    'testimonial',
    'faq',
  ]),
  props: z.record(z.unknown()).default({}),
});

export const pageAstSchema = z.object({
  version: z.literal(1).default(1),
  theme: z
    .object({
      accentColor: z.string().regex(/^#[0-9a-fA-F]{3,8}$/).optional(),
      background: z.string().max(40).optional(),
    })
    .optional(),
  nodes: z.array(pageAstNodeSchema).max(100).default([]),
});

export type PageAst = z.infer<typeof pageAstSchema>;

export interface CouponInput {
  discountType: 'percent' | 'fixed';
  percentOff?: number | null;
  amountOffCents?: number | null;
  active: boolean;
  expiresAt?: Date | string | null;
  maxRedemptions?: number | null;
  redeemedCount?: number;
}

export function calculateOrderTotals(params: {
  mainUnitCents: number;
  bumpUnitCents?: number;
  coupon?: CouponInput | null;
  taxRateBps?: number; // basis points (e.g. 825 = 8.25%)
  now?: Date;
}) {
  const main = Math.max(0, Math.round(params.mainUnitCents || 0));
  const bump = Math.max(0, Math.round(params.bumpUnitCents || 0));
  const subtotalCents = main + bump;
  let discountCents = 0;
  let couponApplied = false;

  if (params.coupon && params.coupon.active) {
    const now = params.now || new Date();
    const expired =
      params.coupon.expiresAt &&
      new Date(params.coupon.expiresAt).getTime() < now.getTime();
    const exhausted =
      params.coupon.maxRedemptions !== null &&
      params.coupon.maxRedemptions !== undefined &&
      (params.coupon.redeemedCount ?? 0) >= params.coupon.maxRedemptions;
    if (!expired && !exhausted) {
      if (params.coupon.discountType === 'percent' && params.coupon.percentOff) {
        discountCents = Math.round((subtotalCents * Math.min(100, Math.max(0, params.coupon.percentOff))) / 100);
        couponApplied = true;
      } else if (params.coupon.discountType === 'fixed' && params.coupon.amountOffCents) {
        discountCents = Math.min(subtotalCents, Math.max(0, params.coupon.amountOffCents));
        couponApplied = true;
      }
    }
  }

  const taxable = Math.max(0, subtotalCents - discountCents);
  const taxCents = params.taxRateBps && params.taxRateBps > 0 ? Math.round((taxable * params.taxRateBps) / 10000) : 0;
  const totalCents = taxable + taxCents;

  return { subtotalCents, discountCents, taxCents, totalCents, couponApplied };
}

export function buildDefaultFunnelStepsAst(params: {
  category: string;
  brandName: string;
  headline: string;
  subheadline: string;
  ctaText: string;
  accentColor: string;
}) {
  return [
    {
      slug: 'opt-in',
      name: 'Opt-In',
      stepType: 'opt_in' as const,
      pageAstJson: {
        version: 1,
        theme: { accentColor: params.accentColor },
        nodes: [
          { id: 'n1', type: 'heading', props: { text: params.headline, level: 1 } },
          { id: 'n2', type: 'text', props: { text: params.subheadline } },
          { id: 'n3', type: 'button', props: { label: params.ctaText, action: 'next' } },
        ],
      },
    },
    {
      slug: 'sales-vsl',
      name: 'Sales / VSL Page',
      stepType: 'sales_vsl' as const,
      pageAstJson: {
        version: 1,
        theme: { accentColor: params.accentColor },
        nodes: [
          { id: 'v1', type: 'heading', props: { text: `How ${params.brandName} Delivers Results`, level: 1 } },
          { id: 'v2', type: 'video', props: { url: '', caption: 'Watch the 2-minute overview video' } },
          { id: 'v3', type: 'button', props: { label: 'Continue to Assessment →', action: 'next' } },
        ],
      },
    },
    {
      slug: 'quiz',
      name: 'Qualification Quiz',
      stepType: 'quiz_form' as const,
      pageAstJson: {
        version: 1,
        theme: { accentColor: params.accentColor },
        nodes: [
          { id: 'q1', type: 'form_embed', props: { title: `${params.category} Qualification Quiz` } },
        ],
      },
    },
    {
      slug: 'order',
      name: 'Order Form + Bump',
      stepType: 'order_form' as const,
      pageAstJson: {
        version: 1,
        theme: { accentColor: params.accentColor },
        nodes: [
          { id: 'o1', type: 'heading', props: { text: `Reserve Your ${params.category} Package`, level: 1 } },
          { id: 'o2', type: 'order_form', props: { showBump: true, showCoupon: true } },
        ],
      },
    },
    {
      slug: 'oto-upsell',
      name: '1-Click Upsell (OTO)',
      stepType: 'upsell_oto' as const,
      pageAstJson: {
        version: 1,
        theme: { accentColor: params.accentColor },
        nodes: [
          { id: 'u1', type: 'heading', props: { text: 'Wait! Add Priority Onboarding (One-Time Offer)', level: 1 } },
          { id: 'u2', type: 'upsell_offer', props: { acceptLabel: 'Yes! Add to My Order (1 Click)', declineLabel: 'No thanks, continue' } },
        ],
      },
    },
    {
      slug: 'downsell',
      name: 'Downsell',
      stepType: 'downsell' as const,
      pageAstJson: {
        version: 1,
        theme: { accentColor: params.accentColor },
        nodes: [
          { id: 'd1', type: 'heading', props: { text: 'Prefer Our Starter Fast-Track?', level: 1 } },
          { id: 'd2', type: 'upsell_offer', props: { acceptLabel: 'Yes! Add Starter Fast-Track', declineLabel: 'Skip and go to confirmation' } },
        ],
      },
    },
    {
      slug: 'thank-you',
      name: 'Thank You',
      stepType: 'thank_you' as const,
      pageAstJson: {
        version: 1,
        theme: { accentColor: params.accentColor },
        nodes: [
          { id: 't1', type: 'heading', props: { text: `Thank You! Your ${params.category} Order Is Confirmed.`, level: 1 } },
          { id: 't2', type: 'text', props: { text: `Check your email for your receipt and next steps from ${params.brandName}.` } },
        ],
      },
    },
  ];
}
