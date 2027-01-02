import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  HOST: z.string().default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  APP_ORIGIN: z.string().url().default('http://127.0.0.1:8080'),
  COOKIE_SECURE: z
    .string()
    .default('false')
    .transform((v) => v === 'true' || v === '1'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  DATABASE_MIGRATION_URL: z.string().optional().default(''),
  SESSION_SECRET: z.string().min(32, 'SESSION_SECRET must be at least 32 characters'),
  ENCRYPTION_MASTER_KEY: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, 'ENCRYPTION_MASTER_KEY must be 64 hex chars (32 bytes)'),
  REDIS_URL: z.string().min(1, 'REDIS_URL is required for rate limiting and BullMQ queue'),
  STORAGE_PROVIDER: z.enum(['s3', 'r2', 'supabase']).default('r2'),
  STORAGE_BUCKET: z.string().default('leadpulse-private'),
  STORAGE_REGION: z.string().default('auto'),
  STORAGE_ENDPOINT: z.string().optional().default(''),
  STORAGE_ACCESS_KEY_ID: z.string().optional().default(''),
  STORAGE_SECRET_ACCESS_KEY: z.string().optional().default(''),
  SUPABASE_URL: z.string().optional().default(''),
  SUPABASE_SERVICE_ROLE_KEY: z.string().optional().default(''),
  PUBLIC_SITES_HOST_SUFFIX: z.string().optional().default('sites.localhost'),
  ADMIN_HOSTS: z.string().optional().default(''),
  DOMAIN_PROVIDER: z.enum(['manual', 'vercel', 'cloudflare']).optional().default('manual'),
  VERCEL_API_TOKEN: z.string().optional().default(''),
  VERCEL_PROJECT_ID: z.string().optional().default(''),
  CLOUDFLARE_API_TOKEN: z.string().optional().default(''),
  CLOUDFLARE_ZONE_ID: z.string().optional().default(''),
  EMAIL_WEBHOOK_SECRET: z.string().optional().default(''),
  RESEND_API_KEY: z.string().optional().default(''),
  POSTMARK_SERVER_TOKEN: z.string().optional().default(''),
  AWS_SES_REGION: z.string().optional().default(''),
  TWILIO_ACCOUNT_SID: z.string().optional().default(''),
  TWILIO_AUTH_TOKEN: z.string().optional().default(''),
  TWILIO_WEBHOOK_BASE_URL: z.string().optional().default(''),
  TWILIO_API_KEY: z.string().optional().default(''),
  TWILIO_API_SECRET: z.string().optional().default(''),
  TWILIO_TWIML_APP_SID: z.string().optional().default(''),
  TELNYX_API_KEY: z.string().optional().default(''),
  OPENAI_API_KEY: z.string().optional().default(''),
  OPENAI_REALTIME_MODEL: z.string().optional().default('gpt-4o-realtime-preview'),
  DEEPGRAM_API_KEY: z.string().optional().default(''),
  ELEVENLABS_API_KEY: z.string().optional().default(''),
  GEMINI_API_KEY: z.string().optional().default(''),
  ANTHROPIC_API_KEY: z.string().optional().default(''),
  GOOGLE_ADS_DEVELOPER_TOKEN: z.string().optional().default(''),
  GOOGLE_ADS_CUSTOMER_ID: z.string().optional().default(''),
  GOOGLE_ADS_LOGIN_CUSTOMER_ID: z.string().optional().default(''),
  GOOGLE_ADS_API_VERSION: z.string().optional().default('v18'),
  GOOGLE_ADS_CONVERSION_ACTION_ID: z.string().optional().default(''),
  GOOGLE_CLIENT_ID: z.string().optional().default(''),
  GOOGLE_CLIENT_SECRET: z.string().optional().default(''),
  META_GRAPH_API_VERSION: z.string().optional().default('v21.0'),
  META_APP_ID: z.string().optional().default(''),
  META_APP_SECRET: z.string().optional().default(''),
  META_SOCIAL_VERIFY_TOKEN: z.string().optional().default(''),
  TIKTOK_CLIENT_KEY: z.string().optional().default(''),
  TIKTOK_CLIENT_SECRET: z.string().optional().default(''),
  LINKEDIN_CLIENT_ID: z.string().optional().default(''),
  LINKEDIN_CLIENT_SECRET: z.string().optional().default(''),
  STRIPE_SECRET_KEY: z.string().optional().default(''),
  MICROSOFT_CLIENT_ID: z.string().optional().default(''),
  MICROSOFT_CLIENT_SECRET: z.string().optional().default(''),
  DOCUMENSO_API_URL: z.string().optional().default(''),
  DOCUMENSO_API_KEY: z.string().optional().default(''),
  DOCUMENSO_WEBHOOK_SECRET: z.string().optional().default(''),
  DOCUMENSO_EMBED_ORIGIN: z.string().optional().default(''),
  LMS_VIDEO_PROVIDER: z.enum(['mux', 'cloudflare_stream', 'bunny_stream']).optional().default('mux'),
  LMS_PLAYBACK_TTL_SECONDS: z.coerce.number().int().min(10).max(3600).optional().default(300),
  LMS_PLAYBACK_SIGNING_SECRET: z.string().optional().default(''),
  MUX_TOKEN_ID: z.string().optional().default(''),
  MUX_TOKEN_SECRET: z.string().optional().default(''),
  MUX_SIGNING_KEY_ID: z.string().optional().default(''),
  MUX_SIGNING_PRIVATE_KEY: z.string().optional().default(''),
  CLOUDFLARE_STREAM_ACCOUNT_ID: z.string().optional().default(''),
  CLOUDFLARE_STREAM_API_TOKEN: z.string().optional().default(''),
  CLOUDFLARE_STREAM_SIGNING_KEY_ID: z.string().optional().default(''),
  CLOUDFLARE_STREAM_SIGNING_KEY_JWK: z.string().optional().default(''),
  BUNNY_STREAM_LIBRARY_ID: z.string().optional().default(''),
  BUNNY_STREAM_API_KEY: z.string().optional().default(''),
  BUNNY_STREAM_TOKEN_KEY: z.string().optional().default(''),
  BUNNY_STREAM_CDN_HOST: z.string().optional().default(''),
  FCM_SERVICE_ACCOUNT_JSON: z.string().optional().default(''),
  APNS_KEY_ID: z.string().optional().default(''),
  APNS_TEAM_ID: z.string().optional().default(''),
  APNS_AUTH_KEY: z.string().optional().default(''),
  APNS_BUNDLE_ID: z.string().optional().default(''),
  APNS_USE_SANDBOX: z
    .string()
    .optional()
    .default('false')
    .transform((v) => v === 'true' || v === '1'),
  VAPID_PUBLIC_KEY: z.string().optional().default(''),
  VAPID_PRIVATE_KEY: z.string().optional().default(''),
  VAPID_SUBJECT: z.string().optional().default(''),
  // Optional legal social discovery API credentials (never fabricated when missing)
  META_AD_LIBRARY_ACCESS_TOKEN: z.string().optional().default(''),
  BRAVE_SEARCH_API_KEY: z.string().optional().default(''),
  TAVILY_API_KEY: z.string().optional().default(''),
  SERPAPI_API_KEY: z.string().optional().default(''),
  YOUTUBE_API_KEY: z.string().optional().default(''),
  REDDIT_CLIENT_ID: z.string().optional().default(''),
  REDDIT_CLIENT_SECRET: z.string().optional().default(''),
  REDDIT_USER_AGENT: z.string().optional().default('LeadPulseDiscovery/1.0 (+https://leadpulse-web.onrender.com)'),
  X_BEARER_TOKEN: z.string().optional().default(''),
  THREADS_ACCESS_TOKEN: z.string().optional().default(''),
  PDL_API_KEY: z.string().optional().default(''),
});

export type AppEnv = z.infer<typeof envSchema>;

let cachedEnv: AppEnv | null = null;

export function getEnv(): AppEnv {
  if (cachedEnv) return cachedEnv;
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid or missing LeadPulse environment variables:\n${issues}\nCopy .env.example to .env and fill in the required values.`);
  }
  cachedEnv = parsed.data;
  return cachedEnv;
}
