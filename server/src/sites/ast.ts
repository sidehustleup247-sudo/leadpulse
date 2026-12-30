import { z } from 'zod';

/**
 * Unified JSON AST Schema extending Step 4's funnel page block engine
 * with ALL 15 Step 5 Website & Blog Builder block types + style controls + responsive overrides.
 * Never stores unsanitized raw user HTML as source of truth.
 */
export const BLOCK_TYPES = [
  'section',
  'container',
  'grid',
  'heading',
  'rich_text',
  'text',
  'image',
  'video',
  'button',
  'nav',
  'form_embed',
  'pricing_table',
  'faq',
  'testimonial',
  'countdown',
  'footer',
  // Step 4 funnel compatibility blocks
  'order_form',
  'order_bump',
  'upsell_offer',
  'divider',
] as const;

export type BlockType = (typeof BLOCK_TYPES)[number];

export const styleSubsetSchema = z
  .object({
    color: z.string().max(40).optional(),
    backgroundColor: z.string().max(40).optional(),
    fontSizePx: z.coerce.number().int().min(10).max(96).optional(),
    fontWeight: z.enum(['400', '500', '600', '700', '800']).optional(),
    textAlign: z.enum(['left', 'center', 'right']).optional(),
    paddingPx: z.coerce.number().int().min(0).max(160).optional(),
    paddingYPx: z.coerce.number().int().min(0).max(180).optional(),
    paddingXPx: z.coerce.number().int().min(0).max(160).optional(),
    marginBottomPx: z.coerce.number().int().min(0).max(160).optional(),
    borderRadiusPx: z.coerce.number().int().min(0).max(999).optional(),
    borderColor: z.string().max(40).optional(),
    borderWidthPx: z.coerce.number().int().min(0).max(12).optional(),
    maxWidthPx: z.coerce.number().int().min(200).max(1920).optional(),
    shadow: z.enum(['none', 'sm', 'md', 'lg']).optional(),
    gapPx: z.coerce.number().int().min(0).max(80).optional(),
    columns: z.coerce.number().int().min(1).max(4).optional(),
  })
  .strict()
  .partial();

export type StyleSubset = z.infer<typeof styleSubsetSchema>;

export const nodeStyleSchema = styleSubsetSchema.extend({
  responsive: z
    .object({
      tablet: styleSubsetSchema.optional(),
      mobile: styleSubsetSchema.optional(),
    })
    .optional(),
});

export interface AstNode {
  id: string;
  type: BlockType;
  props?: Record<string, unknown>;
  style?: z.infer<typeof nodeStyleSchema>;
  children?: AstNode[];
}

export const astNodeSchema: z.ZodType<AstNode> = z.lazy(() =>
  z.object({
    id: z.string().trim().min(1).max(64),
    type: z.enum(BLOCK_TYPES),
    props: z.record(z.unknown()).default({}),
    style: nodeStyleSchema.optional(),
    children: z.array(astNodeSchema).max(60).optional(),
  })
);

export const sitePageAstSchema = z.object({
  version: z.literal(1).default(1),
  theme: z
    .object({
      accentColor: z.string().regex(/^#[0-9a-fA-F]{3,8}$/).optional(),
      background: z.string().max(40).optional(),
    })
    .optional(),
  nodes: z.array(astNodeSchema).max(120).default([]),
});

export type SitePageAst = z.infer<typeof sitePageAstSchema>;

export const brandBoardSchema = z.object({
  name: z.string().trim().min(1).max(100).default('Default Brand'),
  primaryColor: z.string().trim().regex(/^#[0-9a-fA-F]{3,8}$/).default('#2563eb'),
  secondaryColor: z.string().trim().regex(/^#[0-9a-fA-F]{3,8}$/).default('#0f172a'),
  accentColor: z.string().trim().regex(/^#[0-9a-fA-F]{3,8}$/).default('#7c3aed'),
  backgroundColor: z.string().trim().regex(/^#[0-9a-fA-F]{3,8}$/).default('#f8fafc'),
  surfaceColor: z.string().trim().regex(/^#[0-9a-fA-F]{3,8}$/).default('#ffffff'),
  textColor: z.string().trim().regex(/^#[0-9a-fA-F]{3,8}$/).default('#0f172a'),
  mutedColor: z.string().trim().regex(/^#[0-9a-fA-F]{3,8}$/).default('#475569'),
  headingFont: z.string().trim().min(1).max(80).default('Inter'),
  bodyFont: z.string().trim().min(1).max(80).default('Inter'),
  logoUrl: z.string().trim().max(400).default(''),
  faviconUrl: z.string().trim().max(400).default(''),
  buttonRadiusPx: z.coerce.number().int().min(0).max(999).default(10),
  buttonStyle: z.enum(['solid', 'outline']).default('solid'),
});

export type BrandBoardInput = z.infer<typeof brandBoardSchema>;

export function buildDefaultHomePageAst(siteName: string): SitePageAst {
  return {
    version: 1,
    nodes: [
      {
        id: 'nav-1',
        type: 'nav',
        props: {
          brandText: siteName,
          links: [
            { label: 'Features', href: '#features' },
            { label: 'Pricing', href: '#pricing' },
            { label: 'FAQ', href: '#faq' },
            { label: 'Blog', href: './blog' },
          ],
          ctaLabel: 'Get Started',
          ctaHref: '#pricing',
        },
      },
      {
        id: 'hero-sec',
        type: 'section',
        style: { paddingYPx: 64, paddingXPx: 24, textAlign: 'center' },
        props: { anchorId: 'top' },
        children: [
          {
            id: 'hero-ctr',
            type: 'container',
            style: { maxWidthPx: 820 },
            props: {},
            children: [
              {
                id: 'hero-h1',
                type: 'heading',
                style: { fontSizePx: 44, fontWeight: '800', marginBottomPx: 14 },
                props: { text: `Grow Faster With ${siteName}`, level: 1 },
              },
              {
                id: 'hero-txt',
                type: 'rich_text',
                style: { fontSizePx: 18, marginBottomPx: 24 },
                props: {
                  markdown:
                    'Convert visitors into qualified leads with **fast, mobile-first pages**, built-in forms, and instant CRM follow-up.',
                },
              },
              {
                id: 'hero-btn',
                type: 'button',
                props: { label: 'Book Your Free Strategy Call →', href: '#pricing', variant: 'primary', align: 'center' },
              },
            ],
          },
        ],
      },
      {
        id: 'grid-1',
        type: 'grid',
        style: { columns: 3, gapPx: 20, paddingYPx: 24, paddingXPx: 24 },
        props: { layout: 'grid', anchorId: 'features' },
        children: [
          {
            id: 't-1',
            type: 'testimonial',
            props: {
              items: [{ quote: 'Doubled our inbound bookings in 30 days.', author: 'Maya Patel', role: 'Founder, Peak Dental', rating: 5 }],
            },
          },
          {
            id: 't-2',
            type: 'testimonial',
            props: {
              items: [{ quote: 'Clean pages, zero bloat, instant CRM sync.', author: 'Chris Brooks', role: 'Ops Lead, SunVolt', rating: 5 }],
            },
          },
          {
            id: 't-3',
            type: 'testimonial',
            props: {
              items: [{ quote: 'Rollback history saved us during a big launch.', author: 'Dana Lin', role: 'CMO, Harbor Real Estate', rating: 5 }],
            },
          },
        ],
      },
      {
        id: 'pricing-1',
        type: 'pricing_table',
        style: { paddingYPx: 40, paddingXPx: 24 },
        props: {
          anchorId: 'pricing',
          heading: 'Simple, Transparent Pricing',
          plans: [
            { name: 'Starter', price: '$97', interval: '/mo', features: ['Custom domain', 'Lead forms', 'CRM sync'], ctaLabel: 'Choose Starter', ctaHref: '#contact', highlighted: false },
            { name: 'Growth', price: '$297', interval: '/mo', features: ['Unlimited pages & blog', 'A/B testing', 'Priority support'], ctaLabel: 'Start Growth', ctaHref: '#contact', highlighted: true },
          ],
        },
      },
      {
        id: 'faq-1',
        type: 'faq',
        style: { paddingYPx: 32, paddingXPx: 24 },
        props: {
          anchorId: 'faq',
          heading: 'Frequently Asked Questions',
          items: [
            { q: 'Can I connect my own domain?', a: 'Yes — connect any custom domain with TXT verification and automated SSL adapter support.' },
            { q: 'Are published pages versioned?', a: 'Every publish creates an immutable snapshot with 1-click rollback anytime.' },
          ],
        },
      },
      {
        id: 'footer-1',
        type: 'footer',
        props: {
          copyright: `© ${new Date().getUTCFullYear()} ${siteName}. All rights reserved.`,
          links: [
            { label: 'Home', href: './' },
            { label: 'Blog', href: './blog' },
          ],
          note: 'Powered by LeadPulse Sites',
        },
      },
    ],
  };
}
