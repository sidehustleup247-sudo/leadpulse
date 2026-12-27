import { z } from 'zod';

export function slugify(raw: string, fallback = 'workspace'): string {
  const clean = raw
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return clean || fallback;
}

export function isPublicHttpsUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
      /^169\.254\./.test(host)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export const signupSchema = z.object({
  email: z.string().trim().email().max(180).transform((v) => v.toLowerCase()),
  password: z.string().min(8, 'Password must be at least 8 characters').max(128),
  fullName: z.string().trim().min(1).max(120),
  workspaceName: z.string().trim().min(2).max(120),
  agencyName: z.string().trim().min(2).max(120).optional(),
});

export const loginSchema = z.object({
  email: z.string().trim().email().max(180).transform((v) => v.toLowerCase()),
  password: z.string().min(1).max(128),
});

export const createWorkspaceSchema = z.object({
  name: z.string().trim().min(2).max(120),
  timezone: z.string().trim().min(1).max(64).default('UTC'),
});

export const switchWorkspaceSchema = z.object({
  workspaceId: z.string().uuid(),
});

export const createApiKeySchema = z.object({
  name: z.string().trim().min(2).max(80),
  scopes: z.array(z.enum(['read', 'write', 'admin'])).min(1).default(['read', 'write']),
});

export const createWebhookSchema = z.object({
  name: z.string().trim().min(2).max(80),
  url: z
    .string()
    .trim()
    .url()
    .refine(isPublicHttpsUrl, 'Webhook URL must be a valid public https:// URL'),
  events: z.array(z.string().trim().min(1).max(64)).min(1).default(['lead.created']),
  signingSecret: z.string().trim().min(12).max(256).optional(),
});

export const ALLOWED_MEDIA_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'application/pdf',
  'text/csv',
] as const;

export const MAX_MEDIA_BYTES = 10 * 1024 * 1024; // 10 MB

export const mediaUploadRequestSchema = z.object({
  filename: z.string().trim().min(1).max(160),
  mimeType: z.enum(ALLOWED_MEDIA_MIME_TYPES),
  sizeBytes: z.number().int().min(1).max(MAX_MEDIA_BYTES),
});

export const enqueueJobSchema = z.object({
  jobType: z.string().trim().min(2).max(80).default('system.ping'),
  idempotencyKey: z.string().trim().min(4).max(120).optional(),
  payload: z.record(z.unknown()).default({}),
});

export const legacyQuestionSchema = z.object({
  id: z.string().trim().min(1).max(64),
  label: z.string().trim().min(1).max(300),
  type: z.string().trim().default('choice'),
  options: z.array(z.string().trim().min(1).max(160)).min(1).max(20),
});

export const legacyFunnelSchema = z.object({
  id: z.string().trim().min(1).max(120),
  category: z.string().trim().min(1).max(120),
  slug: z.string().trim().min(1).max(120),
  brandName: z.string().trim().min(1).max(120),
  accentColor: z.string().trim().regex(/^#[0-9a-fA-F]{3,8}$/).default('#2563eb'),
  headline: z.string().trim().min(1).max(300),
  subheadline: z.string().trim().max(600).default(''),
  offerBadge: z.string().trim().max(200).default(''),
  ctaText: z.string().trim().max(120).default('Submit Request'),
  webhookUrl: z.string().trim().max(500).default(''),
  questions: z.array(legacyQuestionSchema).default([]),
});

export const legacyLeadSchema = z.object({
  id: z.string().trim().min(1).max(120),
  source: z.string().trim().max(80).default('Inbound Funnel'),
  category: z.string().trim().max(120).default('General'),
  name: z.string().trim().max(200).default('Unknown'),
  email: z.string().trim().max(200).default(''),
  phone: z.string().trim().max(60).default(''),
  company: z.string().trim().max(200).default(''),
  website: z.string().trim().max(500).default(''),
  address: z.string().trim().max(400).default(''),
  status: z.string().trim().max(40).default('New'),
  score: z.coerce.number().int().min(0).max(100).default(75),
  notes: z.string().trim().max(2000).default(''),
  createdAt: z.string().optional(),
});

export const legacyStateSchema = z.object({
  funnels: z.array(legacyFunnelSchema).max(200),
  leads: z.array(legacyLeadSchema).max(5000),
  activeFunnelId: z.string().trim().max(120).optional(),
});
