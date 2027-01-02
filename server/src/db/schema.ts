import {
  boolean,
  date,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

// Isolated Postgres schema `lp_v2` so existing Supabase `public` tables (leadpulse-app) are never touched.
export const lpV2 = pgSchema('lp_v2');

export const workspaceRoleEnum = lpV2.enum('workspace_role', [
  'owner',
  'admin',
  'manager',
  'agent',
  'read_only',
  'portal_member',
]);

export const jobStatusEnum = lpV2.enum('job_status', [
  'queued',
  'running',
  'completed',
  'failed',
  'dead_letter',
]);

export const agencies = lpV2.table('agencies', {
  id: uuid('id').defaultRandom().primaryKey(),
  name: text('name').notNull(),
  slug: text('slug').notNull().unique(),
  brandName: text('brand_name'),
  brandLogoUrl: text('brand_logo_url'),
  brandAccentColor: text('brand_accent_color').default('#2563eb'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const workspaces = lpV2.table('workspaces', {
  id: uuid('id').defaultRandom().primaryKey(),
  agencyId: uuid('agency_id')
    .notNull()
    .references(() => agencies.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  slug: text('slug').notNull().unique(),
  timezone: text('timezone').default('UTC').notNull(),
  activeLegacyFunnelId: text('active_legacy_funnel_id'),
  workflowsPaused: boolean('workflows_paused').default(false).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const users = lpV2.table('users', {
  id: uuid('id').defaultRandom().primaryKey(),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  fullName: text('full_name').default('').notNull(),
  isActive: boolean('is_active').default(true).notNull(),
  lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const workspaceMemberships = lpV2.table(
  'workspace_memberships',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: workspaceRoleEnum('role').default('agent').notNull(),
    invitedByUserId: uuid('invited_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('workspace_memberships_ws_user_uniq').on(t.workspaceId, t.userId)]
);

export const sessions = lpV2.table('sessions', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  activeWorkspaceId: uuid('active_workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull().unique(),
  ipAddress: text('ip_address'),
  userAgent: text('user_agent'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const customDomains = lpV2.table('custom_domains', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  siteId: uuid('site_id'),
  hostname: text('hostname').notNull().unique(),
  verificationToken: text('verification_token').notNull(),
  verifiedAt: timestamp('verified_at', { withTimezone: true }),
  sslStatus: text('ssl_status').default('pending').notNull(),
  provider: text('provider').default('manual').notNull(),
  providerDomainId: text('provider_domain_id'),
  dnsRecordsJson: jsonb('dns_records_json')
    .$type<Array<{ type: string; name: string; value: string; purpose?: string }>>()
    .default([])
    .notNull(),
  lastCheckedAt: timestamp('last_checked_at', { withTimezone: true }),
  lastError: text('last_error'),
  isPrimary: boolean('is_primary').default(false).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const apiKeys = lpV2.table('api_keys', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  createdByUserId: uuid('created_by_user_id').references(() => users.id, {
    onDelete: 'set null',
  }),
  name: text('name').notNull(),
  keyPrefix: text('key_prefix').notNull(),
  keyHash: text('key_hash').notNull().unique(),
  scopes: jsonb('scopes').$type<string[]>().default(['read', 'write']).notNull(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const mediaAssets = lpV2.table('media_assets', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  uploadedByUserId: uuid('uploaded_by_user_id').references(() => users.id, {
    onDelete: 'set null',
  }),
  storageProvider: text('storage_provider').notNull(),
  bucket: text('bucket').notNull(),
  objectKey: text('object_key').notNull().unique(),
  originalFilename: text('original_filename').notNull(),
  mimeType: text('mime_type').notNull(),
  sizeBytes: integer('size_bytes').notNull(),
  sha256: text('sha256'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const webhookEndpoints = lpV2.table('webhook_endpoints', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  url: text('url').notNull(),
  signingSecretEncrypted: text('signing_secret_encrypted').notNull(),
  events: jsonb('events').$type<string[]>().default(['lead.created']).notNull(),
  isActive: boolean('is_active').default(true).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const auditLogs = lpV2.table('audit_logs', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  actorUserId: uuid('actor_user_id').references(() => users.id, {
    onDelete: 'set null',
  }),
  action: text('action').notNull(),
  entityType: text('entity_type').notNull(),
  entityId: text('entity_id'),
  metadataJson: jsonb('metadata_json').$type<Record<string, unknown>>().default({}).notNull(),
  ipAddress: text('ip_address'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const jobs = lpV2.table(
  'jobs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    queueName: text('queue_name').default('leadpulse-jobs').notNull(),
    jobType: text('job_type').notNull(),
    idempotencyKey: text('idempotency_key'),
    payloadJson: jsonb('payload_json').$type<Record<string, unknown>>().default({}).notNull(),
    status: jobStatusEnum('status').default('queued').notNull(),
    attempts: integer('attempts').default(0).notNull(),
    maxAttempts: integer('max_attempts').default(5).notNull(),
    lastError: text('last_error'),
    scheduledFor: timestamp('scheduled_for', { withTimezone: true }).defaultNow().notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('jobs_ws_idempotency_uniq').on(t.workspaceId, t.idempotencyKey)]
);

export const legacyFunnels = lpV2.table(
  'legacy_funnels',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    legacyId: text('legacy_id').notNull(),
    slug: text('slug').notNull(),
    category: text('category').notNull(),
    brandName: text('brand_name').notNull(),
    accentColor: text('accent_color').default('#2563eb').notNull(),
    headline: text('headline').notNull(),
    subheadline: text('subheadline').default('').notNull(),
    offerBadge: text('offer_badge').default('').notNull(),
    ctaText: text('cta_text').default('Submit Request').notNull(),
    webhookUrl: text('webhook_url').default('').notNull(),
    questionsJson: jsonb('questions_json')
      .$type<Array<{ id: string; label: string; type: string; options: string[] }>>()
      .default([])
      .notNull(),
    sortOrder: integer('sort_order').default(0).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (t) => [uniqueIndex('legacy_funnels_ws_legacy_uniq').on(t.workspaceId, t.legacyId)]
);

export const legacyLeads = lpV2.table(
  'legacy_leads',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    legacyId: text('legacy_id').notNull(),
    source: text('source').default('Inbound Funnel').notNull(),
    category: text('category').default('General').notNull(),
    name: text('name').default('Unknown').notNull(),
    email: text('email').default('').notNull(),
    phone: text('phone').default('').notNull(),
    company: text('company').default('').notNull(),
    website: text('website').default('').notNull(),
    address: text('address').default('').notNull(),
    status: text('status').default('New').notNull(),
    score: integer('score').default(75).notNull(),
    notes: text('notes').default('').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (t) => [uniqueIndex('legacy_leads_ws_legacy_uniq').on(t.workspaceId, t.legacyId)]
);

export type WorkspaceRole = (typeof workspaceRoleEnum.enumValues)[number];

// ==========================================
// STEP 3 OF 18 (Phase 2A): Dynamic Forms & Surveys Engine Tables
// ==========================================

export const formModeEnum = lpV2.enum('form_mode', ['classic', 'quiz', 'survey']);
export const formStatusEnum = lpV2.enum('form_status', ['draft', 'published']);
export const webhookDeliveryStatusEnum = lpV2.enum('webhook_delivery_status', [
  'none',
  'delivered',
  'failed',
]);

export const forms = lpV2.table('forms', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  slug: text('slug').notNull(),
  name: text('name').notNull(),
  category: text('category').default('General').notNull(),
  brandName: text('brand_name').default('LeadPulse').notNull(),
  accentColor: text('accent_color').default('#2563eb').notNull(),
  headline: text('headline').notNull(),
  subheadline: text('subheadline').default('').notNull(),
  offerBadge: text('offer_badge').default('').notNull(),
  ctaText: text('cta_text').default('Submit Request').notNull(),
  mode: formModeEnum('mode').default('quiz').notNull(),
  status: formStatusEnum('status').default('draft').notNull(),
  activeVersionId: uuid('active_version_id'),
  webhookUrl: text('webhook_url').default('').notNull(),
  webhookSecretEncrypted: text('webhook_secret_encrypted'),
  turnstileEnabled: boolean('turnstile_enabled').default(false).notNull(),
  autoCreateDeal: boolean('auto_create_deal').default(false).notNull(),
  dealValueCents: integer('deal_value_cents').default(150000).notNull(),
  pipelineId: uuid('pipeline_id').references(() => pipelines.id, { onDelete: 'set null' }),
  stageId: uuid('stage_id').references(() => pipelineStages.id, { onDelete: 'set null' }),
  submitTagsJson: jsonb('submit_tags_json').$type<string[]>().default(['Inbound']).notNull(),
  draftSchemaJson: jsonb('draft_schema_json').$type<Record<string, unknown>>().default({}).notNull(),
  legacyFunnelId: text('legacy_funnel_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const formVersions = lpV2.table(
  'form_versions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    formId: uuid('form_id')
      .notNull()
      .references(() => forms.id, { onDelete: 'cascade' }),
    versionNumber: integer('version_number').notNull(),
    mode: formModeEnum('mode').default('quiz').notNull(),
    schemaJson: jsonb('schema_json').$type<Record<string, unknown>>().default({}).notNull(),
    brandingJson: jsonb('branding_json').$type<Record<string, unknown>>().default({}).notNull(),
    publishedByUserId: uuid('published_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('form_versions_form_num_uniq').on(t.formId, t.versionNumber)]
);

export const formPartialSessions = lpV2.table(
  'form_partial_sessions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    formId: uuid('form_id')
      .notNull()
      .references(() => forms.id, { onDelete: 'cascade' }),
    versionId: uuid('version_id').references(() => formVersions.id, { onDelete: 'set null' }),
    sessionToken: text('session_token').notNull(),
    currentStepKey: text('current_step_key').default('').notNull(),
    currentStepIndex: integer('current_step_index').default(0).notNull(),
    answersJson: jsonb('answers_json').$type<Record<string, unknown>>().default({}).notNull(),
    hiddenFieldsJson: jsonb('hidden_fields_json').$type<Record<string, string>>().default({}).notNull(),
    isCompleted: boolean('is_completed').default(false).notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).defaultNow().notNull(),
    lastSavedAt: timestamp('last_saved_at', { withTimezone: true }).defaultNow().notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (t) => [uniqueIndex('form_partial_sessions_form_tok_uniq').on(t.formId, t.sessionToken)]
);

export const formSubmissions = lpV2.table('form_submissions', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  formId: uuid('form_id')
    .notNull()
    .references(() => forms.id, { onDelete: 'cascade' }),
  versionId: uuid('version_id').references(() => formVersions.id, { onDelete: 'set null' }),
  sessionToken: text('session_token'),
  contactId: uuid('contact_id').references(() => contacts.id, { onDelete: 'set null' }),
  opportunityId: uuid('opportunity_id').references(() => opportunities.id, { onDelete: 'set null' }),
  answersJson: jsonb('answers_json').$type<Record<string, unknown>>().default({}).notNull(),
  hiddenFieldsJson: jsonb('hidden_fields_json').$type<Record<string, string>>().default({}).notNull(),
  computedScore: integer('computed_score').default(50).notNull(),
  outcomeKey: text('outcome_key').default('default').notNull(),
  turnstileStatus: text('turnstile_status').default('skipped').notNull(),
  ipAddress: text('ip_address'),
  userAgent: text('user_agent'),
  webhookStatus: webhookDeliveryStatusEnum('webhook_status').default('none').notNull(),
  webhookAttempts: integer('webhook_attempts').default(0).notNull(),
  webhookLastError: text('webhook_last_error'),
  webhookDeliveryLogJson: jsonb('webhook_delivery_log_json')
    .$type<Array<Record<string, unknown>>>()
    .default([])
    .notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// ==========================================
// STEP 4 OF 18 (Phase 2B): Multi-Step Sales Funnels, Stripe Connect & A/B Split Testing
// ==========================================

export const productTypeEnum = lpV2.enum('product_type', ['main', 'order_bump', 'upsell', 'downsell']);
export const billingIntervalEnum = lpV2.enum('billing_interval', ['one_time', 'month', 'year']);
export const taxBehaviorEnum = lpV2.enum('tax_behavior', ['exclusive', 'inclusive', 'unspecified']);
export const discountTypeEnum = lpV2.enum('discount_type', ['percent', 'fixed']);
export const funnelStatusEnum = lpV2.enum('funnel_status', ['draft', 'published']);
export const funnelStepTypeEnum = lpV2.enum('funnel_step_type', [
  'opt_in',
  'sales_vsl',
  'quiz_form',
  'order_form',
  'order_bump',
  'upsell_oto',
  'downsell',
  'thank_you',
]);
export const abStatusEnum = lpV2.enum('ab_status', ['running', 'paused', 'completed']);
export const orderKindEnum = lpV2.enum('order_kind', ['initial', 'upsell', 'downsell']);
export const orderStatusEnum = lpV2.enum('order_status', ['pending', 'paid', 'refunded', 'failed']);

export const stripeAccounts = lpV2.table('stripe_accounts', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .unique()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  stripeAccountId: text('stripe_account_id').notNull(),
  accessTokenEncrypted: text('access_token_encrypted'),
  refreshTokenEncrypted: text('refresh_token_encrypted'),
  publishableKey: text('publishable_key').default('').notNull(),
  scope: text('scope').default('read_write').notNull(),
  chargesEnabled: boolean('charges_enabled').default(false).notNull(),
  payoutsEnabled: boolean('payouts_enabled').default(false).notNull(),
  livemode: boolean('livemode').default(false).notNull(),
  connectedAt: timestamp('connected_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const products = lpV2.table('products', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  description: text('description').default('').notNull(),
  productType: productTypeEnum('product_type').default('main').notNull(),
  active: boolean('active').default(true).notNull(),
  stripeProductId: text('stripe_product_id'),
  taxCode: text('tax_code').default('txcd_10000000').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const prices = lpV2.table('prices', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  productId: uuid('product_id')
    .notNull()
    .references(() => products.id, { onDelete: 'cascade' }),
  unitAmountCents: integer('unit_amount_cents').notNull(),
  currency: text('currency').default('USD').notNull(),
  billingInterval: billingIntervalEnum('billing_interval').default('one_time').notNull(),
  trialDays: integer('trial_days').default(0).notNull(),
  taxBehavior: taxBehaviorEnum('tax_behavior').default('exclusive').notNull(),
  stripePriceId: text('stripe_price_id'),
  active: boolean('active').default(true).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const coupons = lpV2.table('coupons', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  code: text('code').notNull(),
  discountType: discountTypeEnum('discount_type').default('percent').notNull(),
  percentOff: integer('percent_off'),
  amountOffCents: integer('amount_off_cents'),
  currency: text('currency').default('USD').notNull(),
  maxRedemptions: integer('max_redemptions'),
  redeemedCount: integer('redeemed_count').default(0).notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  active: boolean('active').default(true).notNull(),
  stripeCouponId: text('stripe_coupon_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const funnels = lpV2.table('funnels', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  slug: text('slug').notNull(),
  name: text('name').notNull(),
  category: text('category').default('General').notNull(),
  description: text('description').default('').notNull(),
  accentColor: text('accent_color').default('#2563eb').notNull(),
  status: funnelStatusEnum('status').default('draft').notNull(),
  isTemplate: boolean('is_template').default(false).notNull(),
  templateTagsJson: jsonb('template_tags_json').$type<string[]>().default([]).notNull(),
  stripeTaxEnabled: boolean('stripe_tax_enabled').default(false).notNull(),
  legacyPresetId: text('legacy_preset_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const funnelSteps = lpV2.table(
  'funnel_steps',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    funnelId: uuid('funnel_id')
      .notNull()
      .references(() => funnels.id, { onDelete: 'cascade' }),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    stepType: funnelStepTypeEnum('step_type').default('opt_in').notNull(),
    position: integer('position').default(0).notNull(),
    pageAstJson: jsonb('page_ast_json').$type<Record<string, unknown>>().default({ version: 1, nodes: [] }).notNull(),
    formId: uuid('form_id').references(() => forms.id, { onDelete: 'set null' }),
    mainProductId: uuid('main_product_id').references(() => products.id, { onDelete: 'set null' }),
    mainPriceId: uuid('main_price_id').references(() => prices.id, { onDelete: 'set null' }),
    bumpProductId: uuid('bump_product_id').references(() => products.id, { onDelete: 'set null' }),
    bumpPriceId: uuid('bump_price_id').references(() => prices.id, { onDelete: 'set null' }),
    nextStepId: uuid('next_step_id'),
    acceptStepId: uuid('accept_step_id'),
    declineStepId: uuid('decline_step_id'),
    viewsCount: integer('views_count').default(0).notNull(),
    conversionsCount: integer('conversions_count').default(0).notNull(),
    revenueCents: integer('revenue_cents').default(0).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (t) => [uniqueIndex('funnel_steps_funnel_slug_uniq').on(t.funnelId, t.slug)]
);

export const abExperiments = lpV2.table('ab_experiments', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  funnelId: uuid('funnel_id')
    .notNull()
    .references(() => funnels.id, { onDelete: 'cascade' }),
  funnelStepId: uuid('funnel_step_id')
    .notNull()
    .references(() => funnelSteps.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  status: abStatusEnum('status').default('running').notNull(),
  winnerVariantId: uuid('winner_variant_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const abVariants = lpV2.table('ab_variants', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  experimentId: uuid('experiment_id')
    .notNull()
    .references(() => abExperiments.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  weight: integer('weight').default(50).notNull(),
  pageAstJson: jsonb('page_ast_json').$type<Record<string, unknown>>().default({ version: 1, nodes: [] }).notNull(),
  isControl: boolean('is_control').default(false).notNull(),
  impressionsCount: integer('impressions_count').default(0).notNull(),
  conversionsCount: integer('conversions_count').default(0).notNull(),
  revenueCents: integer('revenue_cents').default(0).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const orders = lpV2.table('orders', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  funnelId: uuid('funnel_id').references(() => funnels.id, { onDelete: 'set null' }),
  funnelStepId: uuid('funnel_step_id').references(() => funnelSteps.id, { onDelete: 'set null' }),
  abVariantId: uuid('ab_variant_id').references(() => abVariants.id, { onDelete: 'set null' }),
  contactId: uuid('contact_id').references(() => contacts.id, { onDelete: 'set null' }),
  opportunityId: uuid('opportunity_id').references(() => opportunities.id, { onDelete: 'set null' }),
  parentOrderId: uuid('parent_order_id'),
  couponId: uuid('coupon_id').references(() => coupons.id, { onDelete: 'set null' }),
  orderKind: orderKindEnum('order_kind').default('initial').notNull(),
  status: orderStatusEnum('status').default('pending').notNull(),
  subtotalCents: integer('subtotal_cents').default(0).notNull(),
  discountCents: integer('discount_cents').default(0).notNull(),
  taxCents: integer('tax_cents').default(0).notNull(),
  totalCents: integer('total_cents').default(0).notNull(),
  currency: text('currency').default('USD').notNull(),
  stripeCustomerId: text('stripe_customer_id'),
  stripePaymentMethodId: text('stripe_payment_method_id'),
  stripePaymentIntentId: text('stripe_payment_intent_id'),
  stripeSubscriptionId: text('stripe_subscription_id'),
  stripeLastEventId: text('stripe_last_event_id'),
  processedEventIdsJson: jsonb('processed_event_ids_json').$type<string[]>().default([]).notNull(),
  idempotencyKey: text('idempotency_key'),
  hiddenFieldsJson: jsonb('hidden_fields_json').$type<Record<string, string>>().default({}).notNull(),
  refundedAt: timestamp('refunded_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const orderItems = lpV2.table('order_items', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  orderId: uuid('order_id')
    .notNull()
    .references(() => orders.id, { onDelete: 'cascade' }),
  productId: uuid('product_id').references(() => products.id, { onDelete: 'set null' }),
  priceId: uuid('price_id').references(() => prices.id, { onDelete: 'set null' }),
  itemRole: productTypeEnum('item_role').default('main').notNull(),
  description: text('description').notNull(),
  quantity: integer('quantity').default(1).notNull(),
  unitAmountCents: integer('unit_amount_cents').notNull(),
  totalCents: integer('total_cents').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// ==========================================
// STEP 2 OF 18: Full CRM, Pipelines, Scoring & Lead Finder Tables
// ==========================================

export const customFieldEntityEnum = lpV2.enum('custom_field_entity', [
  'contact',
  'company',
  'opportunity',
]);

export const customFieldTypeEnum = lpV2.enum('custom_field_type', [
  'text',
  'number',
  'date',
  'select',
  'multiselect',
  'bool',
  'file',
]);

export const opportunityStatusEnum = lpV2.enum('opportunity_status', [
  'open',
  'won',
  'lost',
  'abandoned',
]);

export const taskPriorityEnum = lpV2.enum('task_priority', ['low', 'medium', 'high']);

export const scoringRuleKindEnum = lpV2.enum('scoring_rule_kind', [
  'attribute',
  'event',
  'decay',
]);

export const prospectingStatusEnum = lpV2.enum('prospecting_status', [
  'queued',
  'running',
  'completed',
  'failed',
]);

export const companies = lpV2.table('companies', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  domain: text('domain').default('').notNull(),
  website: text('website').default('').notNull(),
  phone: text('phone').default('').notNull(),
  industry: text('industry').default('').notNull(),
  address: text('address').default('').notNull(),
  size: text('size').default('').notNull(),
  enrichmentJson: jsonb('enrichment_json').$type<Record<string, unknown>>().default({}).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const contacts = lpV2.table('contacts', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  companyId: uuid('company_id').references(() => companies.id, { onDelete: 'set null' }),
  firstName: text('first_name').default('').notNull(),
  lastName: text('last_name').default('').notNull(),
  fullName: text('full_name').default('Unknown').notNull(),
  email: text('email').default('').notNull(),
  phoneRaw: text('phone_raw').default('').notNull(),
  phoneE164: text('phone_e164'),
  timezone: text('timezone').default('UTC').notNull(),
  source: text('source').default('Inbound Funnel').notNull(),
  category: text('category').default('General').notNull(),
  status: text('status').default('New').notNull(),
  ownerId: uuid('owner_id').references(() => users.id, { onDelete: 'set null' }),
  leadScore: integer('lead_score').default(50).notNull(),
  dndEmail: boolean('dnd_email').default(false).notNull(),
  dndSms: boolean('dnd_sms').default(false).notNull(),
  dndWhatsapp: boolean('dnd_whatsapp').default(false).notNull(),
  notes: text('notes').default('').notNull(),
  customFieldsJson: jsonb('custom_fields_json').$type<Record<string, unknown>>().default({}).notNull(),
  mergedIntoId: uuid('merged_into_id'),
  lastActivityAt: timestamp('last_activity_at', { withTimezone: true }).defaultNow().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const tags = lpV2.table('tags', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  color: text('color').default('#2563eb').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const contactTags = lpV2.table(
  'contact_tags',
  {
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    contactId: uuid('contact_id')
      .notNull()
      .references(() => contacts.id, { onDelete: 'cascade' }),
    tagId: uuid('tag_id')
      .notNull()
      .references(() => tags.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.contactId, t.tagId] })]
);

export const customFieldDefs = lpV2.table(
  'custom_field_defs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    entityType: customFieldEntityEnum('entity_type').default('contact').notNull(),
    fieldKey: text('field_key').notNull(),
    label: text('label').notNull(),
    fieldType: customFieldTypeEnum('field_type').default('text').notNull(),
    optionsJson: jsonb('options_json').$type<string[]>().default([]).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('custom_field_defs_ws_entity_key_uniq').on(t.workspaceId, t.entityType, t.fieldKey)]
);

export const pipelines = lpV2.table('pipelines', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  isDefault: boolean('is_default').default(false).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const pipelineStages = lpV2.table('pipeline_stages', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  pipelineId: uuid('pipeline_id')
    .notNull()
    .references(() => pipelines.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  position: integer('position').default(0).notNull(),
  winProbability: integer('win_probability').default(10).notNull(),
  rottenAfterDays: integer('rotten_after_days').default(14).notNull(),
  color: text('color').default('#2563eb').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const opportunities = lpV2.table('opportunities', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  contactId: uuid('contact_id').references(() => contacts.id, { onDelete: 'set null' }),
  companyId: uuid('company_id').references(() => companies.id, { onDelete: 'set null' }),
  pipelineId: uuid('pipeline_id')
    .notNull()
    .references(() => pipelines.id, { onDelete: 'cascade' }),
  stageId: uuid('stage_id')
    .notNull()
    .references(() => pipelineStages.id, { onDelete: 'restrict' }),
  title: text('title').notNull(),
  valueCents: integer('value_cents').default(0).notNull(),
  currency: text('currency').default('USD').notNull(),
  status: opportunityStatusEnum('status').default('open').notNull(),
  lossReason: text('loss_reason').default('').notNull(),
  expectedCloseDate: date('expected_close_date'),
  ownerId: uuid('owner_id').references(() => users.id, { onDelete: 'set null' }),
  stageEnteredAt: timestamp('stage_entered_at', { withTimezone: true }).defaultNow().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const activities = lpV2.table('activities', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  contactId: uuid('contact_id').references(() => contacts.id, { onDelete: 'set null' }),
  companyId: uuid('company_id').references(() => companies.id, { onDelete: 'set null' }),
  opportunityId: uuid('opportunity_id').references(() => opportunities.id, { onDelete: 'set null' }),
  actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
  activityType: text('activity_type').notNull(),
  summary: text('summary').notNull(),
  payloadJson: jsonb('payload_json').$type<Record<string, unknown>>().default({}).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const tasks = lpV2.table('tasks', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  contactId: uuid('contact_id').references(() => contacts.id, { onDelete: 'cascade' }),
  opportunityId: uuid('opportunity_id').references(() => opportunities.id, { onDelete: 'set null' }),
  assigneeId: uuid('assignee_id').references(() => users.id, { onDelete: 'set null' }),
  title: text('title').notNull(),
  dueAt: timestamp('due_at', { withTimezone: true }),
  priority: taskPriorityEnum('priority').default('medium').notNull(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const savedSegments = lpV2.table('saved_segments', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  createdByUserId: uuid('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
  name: text('name').notNull(),
  filterAstJson: jsonb('filter_ast_json')
    .$type<{ logic: 'AND' | 'OR'; rules: Array<{ field: string; op: string; value: unknown }> }>()
    .default({ logic: 'AND', rules: [] })
    .notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const scoringRules = lpV2.table('scoring_rules', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  ruleKind: scoringRuleKindEnum('rule_kind').default('attribute').notNull(),
  conditionJson: jsonb('condition_json').$type<Record<string, unknown>>().default({}).notNull(),
  points: integer('points').default(10).notNull(),
  isActive: boolean('is_active').default(true).notNull(),
  priority: integer('priority').default(0).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const prospectingJobs = lpV2.table('prospecting_jobs', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  createdByUserId: uuid('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
  category: text('category').notNull(),
  location: text('location').notNull(),
  resolvedLocation: text('resolved_location').default('').notNull(),
  mode: text('mode').default('pending').notNull(),
  cacheKey: text('cache_key').notNull(),
  fromCache: boolean('from_cache').default(false).notNull(),
  status: prospectingStatusEnum('status').default('queued').notNull(),
  resultCount: integer('result_count').default(0).notNull(),
  errorMessage: text('error_message'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const prospects = lpV2.table(
  'prospects',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    jobId: uuid('job_id')
      .notNull()
      .references(() => prospectingJobs.id, { onDelete: 'cascade' }),
    sourceKey: text('source_key').notNull(),
    name: text('name').notNull(),
    category: text('category').default('').notNull(),
    tag: text('tag').default('').notNull(),
    phone: text('phone').default('').notNull(),
    phoneE164: text('phone_e164'),
    website: text('website').default('').notNull(),
    domain: text('domain').default('').notNull(),
    email: text('email').default('').notNull(),
    address: text('address').default('').notNull(),
    score: integer('score').default(55).notNull(),
    isLive: boolean('is_live').default(false).notNull(),
    promotedContactId: uuid('promoted_contact_id').references(() => contacts.id, { onDelete: 'set null' }),
    promotedOpportunityId: uuid('promoted_opportunity_id').references(() => opportunities.id, { onDelete: 'set null' }),
    rawJson: jsonb('raw_json').$type<Record<string, unknown>>().default({}).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('prospects_ws_source_key_uniq').on(t.workspaceId, t.sourceKey)]
);

// ==========================================
// STEP 5 OF 18 (Phase 2C): Websites & Blog Builder, Brand Boards, Immutable Versions & Redirects
// ==========================================

export const pageStatusEnum = lpV2.enum('page_status', ['draft', 'published']);
export const blogStatusEnum = lpV2.enum('blog_status', ['draft', 'scheduled', 'published']);
export const domainProviderEnum = lpV2.enum('domain_provider', ['manual', 'vercel', 'cloudflare']);

export const brandBoards = lpV2.table('brand_boards', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .unique()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  name: text('name').default('Default Brand').notNull(),
  primaryColor: text('primary_color').default('#2563eb').notNull(),
  secondaryColor: text('secondary_color').default('#0f172a').notNull(),
  accentColor: text('accent_color').default('#7c3aed').notNull(),
  backgroundColor: text('background_color').default('#f8fafc').notNull(),
  surfaceColor: text('surface_color').default('#ffffff').notNull(),
  textColor: text('text_color').default('#0f172a').notNull(),
  mutedColor: text('muted_color').default('#475569').notNull(),
  headingFont: text('heading_font').default('Inter').notNull(),
  bodyFont: text('body_font').default('Inter').notNull(),
  logoUrl: text('logo_url').default('').notNull(),
  faviconUrl: text('favicon_url').default('').notNull(),
  buttonRadiusPx: integer('button_radius_px').default(10).notNull(),
  buttonStyle: text('button_style').default('solid').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const globalSections = lpV2.table('global_sections', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  sectionType: text('section_type').default('custom').notNull(),
  astJson: jsonb('ast_json')
    .$type<Record<string, unknown>>()
    .default({ version: 1, nodes: [] })
    .notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const sites = lpV2.table('sites', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  slug: text('slug').notNull(),
  name: text('name').notNull(),
  description: text('description').default('').notNull(),
  status: pageStatusEnum('status').default('draft').notNull(),
  brandBoardId: uuid('brand_board_id').references(() => brandBoards.id, { onDelete: 'set null' }),
  defaultHeaderSectionId: uuid('default_header_section_id').references(() => globalSections.id, {
    onDelete: 'set null',
  }),
  defaultFooterSectionId: uuid('default_footer_section_id').references(() => globalSections.id, {
    onDelete: 'set null',
  }),
  seoTitle: text('seo_title').default('').notNull(),
  seoDescription: text('seo_description').default('').notNull(),
  ogImageUrl: text('og_image_url').default('').notNull(),
  robotsTxt: text('robots_txt').default('User-agent: *\nAllow: /\n').notNull(),
  rssEnabled: boolean('rss_enabled').default(true).notNull(),
  sitemapEnabled: boolean('sitemap_enabled').default(true).notNull(),
  publishedAt: timestamp('published_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const pages = lpV2.table('pages', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  siteId: uuid('site_id')
    .notNull()
    .references(() => sites.id, { onDelete: 'cascade' }),
  slug: text('slug').notNull(),
  title: text('title').notNull(),
  isHomepage: boolean('is_homepage').default(false).notNull(),
  status: pageStatusEnum('status').default('draft').notNull(),
  draftAstJson: jsonb('draft_ast_json')
    .$type<Record<string, unknown>>()
    .default({ version: 1, nodes: [] })
    .notNull(),
  publishedVersionId: uuid('published_version_id'),
  seoTitle: text('seo_title').default('').notNull(),
  seoDescription: text('seo_description').default('').notNull(),
  canonicalUrl: text('canonical_url').default('').notNull(),
  ogImageUrl: text('og_image_url').default('').notNull(),
  noindex: boolean('noindex').default(false).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const pageVersions = lpV2.table(
  'page_versions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    pageId: uuid('page_id')
      .notNull()
      .references(() => pages.id, { onDelete: 'cascade' }),
    versionNumber: integer('version_number').notNull(),
    astSnapshotJson: jsonb('ast_snapshot_json')
      .$type<Record<string, unknown>>()
      .default({ version: 1, nodes: [] })
      .notNull(),
    brandSnapshotJson: jsonb('brand_snapshot_json')
      .$type<Record<string, unknown>>()
      .default({})
      .notNull(),
    seoSnapshotJson: jsonb('seo_snapshot_json')
      .$type<Record<string, unknown>>()
      .default({})
      .notNull(),
    changeNote: text('change_note').default('').notNull(),
    publishedByUserId: uuid('published_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    publishedAt: timestamp('published_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('page_versions_page_ver_uniq').on(t.pageId, t.versionNumber)]
);

export const blogPosts = lpV2.table('blog_posts', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  siteId: uuid('site_id')
    .notNull()
    .references(() => sites.id, { onDelete: 'cascade' }),
  slug: text('slug').notNull(),
  title: text('title').notNull(),
  excerpt: text('excerpt').default('').notNull(),
  contentAstJson: jsonb('content_ast_json')
    .$type<Record<string, unknown>>()
    .default({ version: 1, nodes: [] })
    .notNull(),
  coverImageUrl: text('cover_image_url').default('').notNull(),
  authorName: text('author_name').default('').notNull(),
  category: text('category').default('General').notNull(),
  tagsJson: jsonb('tags_json').$type<string[]>().default([]).notNull(),
  status: blogStatusEnum('status').default('draft').notNull(),
  scheduledFor: timestamp('scheduled_for', { withTimezone: true }),
  publishedAt: timestamp('published_at', { withTimezone: true }),
  seoTitle: text('seo_title').default('').notNull(),
  seoDescription: text('seo_description').default('').notNull(),
  ogImageUrl: text('og_image_url').default('').notNull(),
  canonicalUrl: text('canonical_url').default('').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const urlRedirects = lpV2.table('url_redirects', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  siteId: uuid('site_id')
    .notNull()
    .references(() => sites.id, { onDelete: 'cascade' }),
  sourcePath: text('source_path').notNull(),
  targetUrl: text('target_url').notNull(),
  statusCode: integer('status_code').default(301).notNull(),
  hitsCount: integer('hits_count').default(0).notNull(),
  isActive: boolean('is_active').default(true).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

// ==========================================
// STEP 6 OF 18 (Phase 3A): Unified Conversations Inbox, Snippets & Embeddable Web Chat Widget
// ==========================================

export const msgChannelEnum = lpV2.enum('msg_channel', [
  'web_chat',
  'email',
  'sms',
  'mms',
  'whatsapp',
  'instagram_dm',
  'facebook_messenger',
  'tiktok_dm',
  'linkedin_dm',
  'call',
  'review',
  'internal_note',
]);
export const msgDirectionEnum = lpV2.enum('msg_direction', ['inbound', 'outbound', 'internal']);
export const msgStatusEnum = lpV2.enum('msg_status', ['queued', 'sent', 'delivered', 'read', 'failed']);
export const convStatusEnum = lpV2.enum('conv_status', ['open', 'pending', 'snoozed', 'closed']);

export const chatWidgets = lpV2.table('chat_widgets', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  widgetKey: text('widget_key').notNull().unique(),
  name: text('name').default('Website Chat').notNull(),
  brandColor: text('brand_color').default('#2563eb').notNull(),
  greetingTitle: text('greeting_title').default('Questions? Chat with us!').notNull(),
  greetingSubtitle: text('greeting_subtitle').default('We usually reply in under 5 minutes.').notNull(),
  offlineModeEnabled: boolean('offline_mode_enabled').default(true).notNull(),
  offlinePrompt: text('offline_prompt').default('Leave your phone number and we will text you right back.').notNull(),
  isOnline: boolean('is_online').default(true).notNull(),
  allowedOriginsJson: jsonb('allowed_origins_json').$type<string[]>().default([]).notNull(),
  slaMinutes: integer('sla_minutes').default(15).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const conversations = lpV2.table('conversations', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  contactId: uuid('contact_id').references(() => contacts.id, { onDelete: 'set null' }),
  widgetId: uuid('widget_id').references(() => chatWidgets.id, { onDelete: 'set null' }),
  visitorTokenHash: text('visitor_token_hash'),
  channel: msgChannelEnum('channel').default('web_chat').notNull(),
  status: convStatusEnum('status').default('open').notNull(),
  subject: text('subject').default('').notNull(),
  assignedToUserId: uuid('assigned_to_user_id').references(() => users.id, { onDelete: 'set null' }),
  isStarred: boolean('is_starred').default(false).notNull(),
  unreadCount: integer('unread_count').default(0).notNull(),
  lastMessagePreview: text('last_message_preview').default('').notNull(),
  lastMessageAt: timestamp('last_message_at', { withTimezone: true }).defaultNow().notNull(),
  lastInboundAt: timestamp('last_inbound_at', { withTimezone: true }),
  firstResponseAt: timestamp('first_response_at', { withTimezone: true }),
  slaDueAt: timestamp('sla_due_at', { withTimezone: true }),
  snoozedUntil: timestamp('snoozed_until', { withTimezone: true }),
  aiPaused: boolean('ai_paused').default(false).notNull(),
  aiPausedReason: text('ai_paused_reason'),
  aiPausedAt: timestamp('ai_paused_at', { withTimezone: true }),
  aiTurnsCount: integer('ai_turns_count').default(0).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const messages = lpV2.table('messages', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  conversationId: uuid('conversation_id')
    .notNull()
    .references(() => conversations.id, { onDelete: 'cascade' }),
  contactId: uuid('contact_id').references(() => contacts.id, { onDelete: 'set null' }),
  senderUserId: uuid('sender_user_id').references(() => users.id, { onDelete: 'set null' }),
  channel: msgChannelEnum('channel').default('web_chat').notNull(),
  direction: msgDirectionEnum('direction').default('inbound').notNull(),
  status: msgStatusEnum('status').default('sent').notNull(),
  body: text('body').default('').notNull(),
  isInternal: boolean('is_internal').default(false).notNull(),
  mentionsJson: jsonb('mentions_json').$type<string[]>().default([]).notNull(),
  providerMsgId: text('provider_msg_id'),
  attachmentsJson: jsonb('attachments_json')
    .$type<Array<{ assetId: string; filename: string; mimeType: string; sizeBytes: number }>>()
    .default([])
    .notNull(),
  metadataJson: jsonb('metadata_json').$type<Record<string, unknown>>().default({}).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const snippets = lpV2.table('snippets', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  shortcut: text('shortcut').notNull(),
  title: text('title').notNull(),
  body: text('body').notNull(),
  createdByUserId: uuid('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

// ==========================================
// STEP 7 OF 18 (Phase 3B): Email Marketing Engine, Domains, Templates, Campaigns & Suppressions
// ==========================================

export const emailStreamEnum = lpV2.enum('email_stream', ['transactional', 'marketing']);
export const emailDomainStatusEnum = lpV2.enum('email_domain_status', ['pending', 'verified', 'failed']);
export const emailProviderEnum = lpV2.enum('email_provider', ['dev_sink', 'resend', 'postmark', 'ses']);
export const campaignStatusEnum = lpV2.enum('campaign_status', [
  'draft',
  'scheduled',
  'sending',
  'sent',
  'paused',
  'cancelled',
]);
export const recipientStatusEnum = lpV2.enum('recipient_status', [
  'queued',
  'sent',
  'delivered',
  'opened',
  'clicked',
  'replied',
  'bounced',
  'complained',
  'unsubscribed',
  'skipped_suppressed',
  'failed',
]);
export const suppressionReasonEnum = lpV2.enum('suppression_reason', [
  'unsubscribe',
  'hard_bounce',
  'complaint',
  'manual',
  'double_opt_in_pending',
]);

export const emailDomains = lpV2.table('email_domains', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  domain: text('domain').notNull(),
  stream: emailStreamEnum('stream').default('marketing').notNull(),
  provider: emailProviderEnum('provider').default('dev_sink').notNull(),
  dkimSelector: text('dkim_selector').default('lp1').notNull(),
  trackingSubdomain: text('tracking_subdomain').default('').notNull(),
  dnsRecordsJson: jsonb('dns_records_json')
    .$type<Array<{ type: string; name: string; value: string; purpose?: string }>>()
    .default([])
    .notNull(),
  status: emailDomainStatusEnum('status').default('pending').notNull(),
  verifiedAt: timestamp('verified_at', { withTimezone: true }),
  warmupEnabled: boolean('warmup_enabled').default(true).notNull(),
  dailyCap: integer('daily_cap').default(250).notNull(),
  sentToday: integer('sent_today').default(0).notNull(),
  sentTodayDate: date('sent_today_date').defaultNow().notNull(),
  lastError: text('last_error'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const emailTemplates = lpV2.table('email_templates', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  subject: text('subject').notNull(),
  preheader: text('preheader').default('').notNull(),
  astJson: jsonb('ast_json')
    .$type<Record<string, unknown>>()
    .default({ version: 1, blocks: [] })
    .notNull(),
  mjmlSource: text('mjml_source').default('').notNull(),
  compiledHtml: text('compiled_html').default('').notNull(),
  compiledText: text('compiled_text').default('').notNull(),
  physicalAddress: text('physical_address').default('').notNull(),
  createdByUserId: uuid('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const campaigns = lpV2.table('campaigns', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  stream: emailStreamEnum('stream').default('marketing').notNull(),
  emailDomainId: uuid('email_domain_id').references(() => emailDomains.id, { onDelete: 'set null' }),
  templateId: uuid('template_id').references(() => emailTemplates.id, { onDelete: 'set null' }),
  segmentId: uuid('segment_id').references(() => savedSegments.id, { onDelete: 'set null' }),
  fromName: text('from_name').default('').notNull(),
  fromEmail: text('from_email').default('').notNull(),
  replyTo: text('reply_to').default('').notNull(),
  subject: text('subject').notNull(),
  preheader: text('preheader').default('').notNull(),
  physicalAddress: text('physical_address').default('').notNull(),
  status: campaignStatusEnum('status').default('draft').notNull(),
  sendInRecipientTz: boolean('send_in_recipient_tz').default(false).notNull(),
  throttlePerMinute: integer('throttle_per_minute').default(60).notNull(),
  doubleOptIn: boolean('double_opt_in').default(false).notNull(),
  scheduledFor: timestamp('scheduled_for', { withTimezone: true }),
  startedAt: timestamp('started_at', { withTimezone: true }),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  statsJson: jsonb('stats_json')
    .$type<Record<string, number>>()
    .default({
      queued: 0,
      sent: 0,
      delivered: 0,
      opened: 0,
      clicked: 0,
      replied: 0,
      bounced: 0,
      complained: 0,
      unsubscribed: 0,
      skipped: 0,
      failed: 0,
    })
    .notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const campaignRecipients = lpV2.table('campaign_recipients', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  campaignId: uuid('campaign_id')
    .notNull()
    .references(() => campaigns.id, { onDelete: 'cascade' }),
  contactId: uuid('contact_id').references(() => contacts.id, { onDelete: 'set null' }),
  email: text('email').notNull(),
  status: recipientStatusEnum('status').default('queued').notNull(),
  providerMsgId: text('provider_msg_id'),
  unsubscribeTokenHash: text('unsubscribe_token_hash'),
  doubleOptInTokenHash: text('double_opt_in_token_hash'),
  confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
  scheduledFor: timestamp('scheduled_for', { withTimezone: true }),
  sentAt: timestamp('sent_at', { withTimezone: true }),
  deliveredAt: timestamp('delivered_at', { withTimezone: true }),
  openedAt: timestamp('opened_at', { withTimezone: true }),
  clickedAt: timestamp('clicked_at', { withTimezone: true }),
  bouncedAt: timestamp('bounced_at', { withTimezone: true }),
  errorMessage: text('error_message'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const suppressions = lpV2.table('suppressions', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  email: text('email').notNull(),
  reason: suppressionReasonEnum('reason').default('unsubscribe').notNull(),
  source: text('source').default('manual').notNull(),
  metadataJson: jsonb('metadata_json').$type<Record<string, unknown>>().default({}).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// ==========================================
// STEP 8 OF 18 (Phase 3C): 2-Way SMS/MMS, A2P 10DLC / TRAI DLT, Consents & Append-Only Wallet
// ==========================================

export const smsNumberTypeEnum = lpV2.enum('sms_number_type', ['local', 'toll_free']);
export const a2pStatusEnum = lpV2.enum('a2p_status', [
  'draft',
  'brand_pending',
  'brand_approved',
  'campaign_pending',
  'approved',
  'rejected',
]);
export const ledgerEntryTypeEnum = lpV2.enum('ledger_entry_type', ['credit', 'debit', 'refund']);

export const smsNumbers = lpV2.table('sms_numbers', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  phoneE164: text('phone_e164').notNull().unique(),
  numberType: smsNumberTypeEnum('number_type').default('local').notNull(),
  friendlyName: text('friendly_name').default('').notNull(),
  provider: text('provider').default('dev_sink').notNull(),
  providerSid: text('provider_sid'),
  capabilitiesJson: jsonb('capabilities_json')
    .$type<{ sms: boolean; mms: boolean; voice: boolean }>()
    .default({ sms: true, mms: true, voice: false })
    .notNull(),
  monthlyCostMicros: integer('monthly_cost_micros').default(1150000).notNull(),
  isDefault: boolean('is_default').default(false).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const a2pRegistrations = lpV2.table('a2p_registrations', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  region: text('region').default('US').notNull(),
  brandName: text('brand_name').notNull(),
  einOrEntityId: text('ein_or_entity_id').default('').notNull(),
  campaignUseCase: text('campaign_use_case').default('CUSTOMER_CARE').notNull(),
  sampleMessagesJson: jsonb('sample_messages_json').$type<string[]>().default([]).notNull(),
  optInDescription: text('opt_in_description').default('').notNull(),
  optInCtaUrl: text('opt_in_cta_url').default('').notNull(),
  status: a2pStatusEnum('status').default('draft').notNull(),
  tcrBrandId: text('tcr_brand_id'),
  tcrCampaignId: text('tcr_campaign_id'),
  dltEntityId: text('dlt_entity_id'),
  dltHeaderId: text('dlt_header_id'),
  dltTemplateId: text('dlt_template_id'),
  notes: text('notes').default('').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const smsKeywords = lpV2.table('sms_keywords', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  keyword: text('keyword').notNull(),
  action: text('action').notNull(),
  replyBody: text('reply_body').notNull(),
  isSystem: boolean('is_system').default(false).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const consentRecords = lpV2.table('consent_records', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  contactId: uuid('contact_id').references(() => contacts.id, { onDelete: 'set null' }),
  phoneE164: text('phone_e164').notNull(),
  channel: text('channel').default('sms').notNull(),
  consentStatus: text('consent_status').notNull(),
  consentSource: text('consent_source').default('').notNull(),
  consentIp: text('consent_ip'),
  optInCopy: text('opt_in_copy').default('').notNull(),
  consentedAt: timestamp('consented_at', { withTimezone: true }).defaultNow().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const usageLedger = lpV2.table('usage_ledger', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  entryType: ledgerEntryTypeEnum('entry_type').notNull(),
  amountMicros: integer('amount_micros').notNull(),
  balanceAfterMicros: integer('balance_after_micros').notNull(),
  unit: text('unit').default('sms_segment').notNull(),
  unitsCount: integer('units_count').default(1).notNull(),
  referenceId: text('reference_id'),
  idempotencyKey: text('idempotency_key'),
  description: text('description').default('').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// ==========================================
// STEP 9 OF 18 (Phase 4A): Calendars, Availability Rules, OAuth Sync & Anti-Double-Booking
// ==========================================

export const calendarTypeEnum = lpV2.enum('calendar_type', [
  'personal',
  'round_robin',
  'collective',
  'class_group',
  'service_menu',
]);
export const roundRobinModeEnum = lpV2.enum('round_robin_mode', ['equal', 'max_availability']);
export const bookingStatusEnum = lpV2.enum('booking_status', [
  'confirmed',
  'rescheduled',
  'cancelled',
  'no_show',
]);

export const calendars = lpV2.table('calendars', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  slug: text('slug').notNull(),
  name: text('name').notNull(),
  description: text('description').default('').notNull(),
  calendarType: calendarTypeEnum('calendar_type').default('personal').notNull(),
  roundRobinMode: roundRobinModeEnum('round_robin_mode').default('equal').notNull(),
  timezone: text('timezone').default('UTC').notNull(),
  durationMinutes: integer('duration_minutes').default(30).notNull(),
  slotIncrementMinutes: integer('slot_increment_minutes').default(30).notNull(),
  bufferBeforeMinutes: integer('buffer_before_minutes').default(0).notNull(),
  bufferAfterMinutes: integer('buffer_after_minutes').default(0).notNull(),
  minNoticeMinutes: integer('min_notice_minutes').default(120).notNull(),
  bookingHorizonDays: integer('booking_horizon_days').default(60).notNull(),
  dailyCap: integer('daily_cap'),
  capacity: integer('capacity').default(1).notNull(),
  serviceMenuJson: jsonb('service_menu_json')
    .$type<Array<{ id: string; name: string; durationMinutes: number; priceCents: number }>>()
    .default([])
    .notNull(),
  intakeFormId: uuid('intake_form_id').references(() => forms.id, { onDelete: 'set null' }),
  depositAmountCents: integer('deposit_amount_cents').default(0).notNull(),
  depositCurrency: text('deposit_currency').default('USD').notNull(),
  autoConference: text('auto_conference').default('none').notNull(),
  color: text('color').default('#2563eb').notNull(),
  isActive: boolean('is_active').default(true).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const calendarHosts = lpV2.table('calendar_hosts', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  calendarId: uuid('calendar_id')
    .notNull()
    .references(() => calendars.id, { onDelete: 'cascade' }),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  displayName: text('display_name').default('').notNull(),
  weight: integer('weight').default(1).notNull(),
  priority: integer('priority').default(0).notNull(),
  lastAssignedAt: timestamp('last_assigned_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const availabilityRules = lpV2.table('availability_rules', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  calendarId: uuid('calendar_id')
    .notNull()
    .references(() => calendars.id, { onDelete: 'cascade' }),
  hostUserId: uuid('host_user_id').references(() => users.id, { onDelete: 'cascade' }),
  dayOfWeek: integer('day_of_week').notNull(),
  startTime: text('start_time').notNull(),
  endTime: text('end_time').notNull(),
  isActive: boolean('is_active').default(true).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const dateOverrides = lpV2.table('date_overrides', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  calendarId: uuid('calendar_id')
    .notNull()
    .references(() => calendars.id, { onDelete: 'cascade' }),
  hostUserId: uuid('host_user_id').references(() => users.id, { onDelete: 'cascade' }),
  overrideDate: date('override_date').notNull(),
  isUnavailable: boolean('is_unavailable').default(true).notNull(),
  startTime: text('start_time'),
  endTime: text('end_time'),
  reason: text('reason').default('').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const calendarConnections = lpV2.table('calendar_connections', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  provider: text('provider').notNull(),
  accountEmail: text('account_email').default('').notNull(),
  accessTokenEncrypted: text('access_token_encrypted'),
  refreshTokenEncrypted: text('refresh_token_encrypted'),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  externalCalendarId: text('external_calendar_id').default('primary').notNull(),
  webhookChannelId: text('webhook_channel_id'),
  webhookExpiresAt: timestamp('webhook_expires_at', { withTimezone: true }),
  status: text('status').default('active').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const bookings = lpV2.table('bookings', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  calendarId: uuid('calendar_id')
    .notNull()
    .references(() => calendars.id, { onDelete: 'cascade' }),
  hostUserId: uuid('host_user_id').references(() => users.id, { onDelete: 'set null' }),
  contactId: uuid('contact_id').references(() => contacts.id, { onDelete: 'set null' }),
  serviceId: text('service_id'),
  startsAt: timestamp('starts_at', { withTimezone: true }).notNull(),
  endsAt: timestamp('ends_at', { withTimezone: true }).notNull(),
  visitorTimezone: text('visitor_timezone').default('UTC').notNull(),
  visitorName: text('visitor_name').notNull(),
  visitorEmail: text('visitor_email').notNull(),
  visitorPhone: text('visitor_phone').default('').notNull(),
  intakeAnswersJson: jsonb('intake_answers_json').$type<Record<string, unknown>>().default({}).notNull(),
  status: bookingStatusEnum('status').default('confirmed').notNull(),
  enforceExclusive: boolean('enforce_exclusive').default(true).notNull(),
  manageTokenHash: text('manage_token_hash').notNull(),
  conferenceUrl: text('conference_url'),
  externalEventId: text('external_event_id'),
  depositStatus: text('deposit_status').default('none').notNull(),
  depositPaymentIntentId: text('deposit_payment_intent_id'),
  notes: text('notes').default('').notNull(),
  cancelledReason: text('cancelled_reason'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

// ==========================================
// STEP 10 OF 18 (Phase 4B): Visual Workflow Automation Engine
// ==========================================

export const workflowStatusEnum = lpV2.enum('workflow_status', ['draft', 'published', 'paused']);
export const enrollmentStatusEnum = lpV2.enum('enrollment_status', [
  'active',
  'waiting',
  'completed',
  'goal_exited',
  'paused',
  'failed',
  'cancelled',
]);
export const stepLogStatusEnum = lpV2.enum('step_log_status', [
  'succeeded',
  'waiting',
  'skipped',
  'failed',
  'dead_letter',
]);

export const workflows = lpV2.table('workflows', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  description: text('description').default('').notNull(),
  status: workflowStatusEnum('status').default('draft').notNull(),
  activeVersionId: uuid('active_version_id'),
  draftGraphJson: jsonb('draft_graph_json')
    .$type<{ nodes: Array<Record<string, unknown>>; edges: Array<Record<string, unknown>> }>()
    .default({ nodes: [], edges: [] })
    .notNull(),
  triggerTypesJson: jsonb('trigger_types_json').$type<string[]>().default([]).notNull(),
  webhookSecretHash: text('webhook_secret_hash'),
  allowReEnrollment: boolean('allow_re_enrollment').default(true).notNull(),
  reEnrollCooldownSeconds: integer('re_enroll_cooldown_seconds').default(0).notNull(),
  maxStepsPerRun: integer('max_steps_per_run').default(50).notNull(),
  createdByUserId: uuid('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const workflowVersions = lpV2.table('workflow_versions', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  workflowId: uuid('workflow_id')
    .notNull()
    .references(() => workflows.id, { onDelete: 'cascade' }),
  versionNumber: integer('version_number').notNull(),
  graphJson: jsonb('graph_json')
    .$type<{ nodes: Array<Record<string, unknown>>; edges: Array<Record<string, unknown>> }>()
    .default({ nodes: [], edges: [] })
    .notNull(),
  triggerTypesJson: jsonb('trigger_types_json').$type<string[]>().default([]).notNull(),
  changeNote: text('change_note').default('').notNull(),
  publishedByUserId: uuid('published_by_user_id').references(() => users.id, { onDelete: 'set null' }),
  publishedAt: timestamp('published_at', { withTimezone: true }).defaultNow().notNull(),
});

export const workflowEnrollments = lpV2.table('workflow_enrollments', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  workflowId: uuid('workflow_id')
    .notNull()
    .references(() => workflows.id, { onDelete: 'cascade' }),
  versionId: uuid('version_id')
    .notNull()
    .references(() => workflowVersions.id, { onDelete: 'restrict' }),
  contactId: uuid('contact_id').references(() => contacts.id, { onDelete: 'set null' }),
  triggerEventType: text('trigger_event_type').default('manual').notNull(),
  status: enrollmentStatusEnum('status').default('active').notNull(),
  currentNodeId: text('current_node_id'),
  stepsExecuted: integer('steps_executed').default(0).notNull(),
  contextJson: jsonb('context_json').$type<Record<string, unknown>>().default({}).notNull(),
  waitUntil: timestamp('wait_until', { withTimezone: true }),
  waitEventType: text('wait_event_type'),
  lastError: text('last_error'),
  idempotencyKey: text('idempotency_key'),
  startedAt: timestamp('started_at', { withTimezone: true }).defaultNow().notNull(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const workflowStepLogs = lpV2.table('workflow_step_logs', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  enrollmentId: uuid('enrollment_id')
    .notNull()
    .references(() => workflowEnrollments.id, { onDelete: 'cascade' }),
  nodeId: text('node_id').notNull(),
  nodeType: text('node_type').notNull(),
  nodeLabel: text('node_label').default('').notNull(),
  idempotencyKey: text('idempotency_key').notNull(),
  status: stepLogStatusEnum('status').default('succeeded').notNull(),
  inputJson: jsonb('input_json').$type<Record<string, unknown>>().default({}).notNull(),
  outputJson: jsonb('output_json').$type<Record<string, unknown>>().default({}).notNull(),
  errorMessage: text('error_message'),
  attempt: integer('attempt').default(1).notNull(),
  durationMs: integer('duration_ms').default(0).notNull(),
  executedAt: timestamp('executed_at', { withTimezone: true }).defaultNow().notNull(),
});

// ==========================================
// STEP 11 OF 18 (Phase 5A): Call Tracking, DNI Pools, IVR, Recordings & AI Transcripts
// ==========================================

export const poolTypeEnum = lpV2.enum('pool_type', ['static', 'dynamic']);
export const callDirectionEnum = lpV2.enum('call_direction', ['inbound', 'outbound']);
export const callStatusEnum = lpV2.enum('call_status', [
  'ringing',
  'in_progress',
  'completed',
  'no_answer',
  'busy',
  'voicemail',
  'failed',
  'cancelled',
]);
export const disclosureJurisdictionEnum = lpV2.enum('disclosure_jurisdiction', [
  'one_party',
  'two_party',
  'all_party',
]);

export const ivrFlows = lpV2.table('ivr_flows', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  greetingText: text('greeting_text').default('Thank you for calling. Press 1 for Sales, or 2 to leave a message.').notNull(),
  menuOptionsJson: jsonb('menu_options_json')
    .$type<Array<{ digit: string; label: string; action: 'forward' | 'ring_group' | 'voicemail' | 'hangup'; target: string }>>()
    .default([])
    .notNull(),
  timeoutSeconds: integer('timeout_seconds').default(8).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const numberPools = lpV2.table('number_pools', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  poolKey: text('pool_key').notNull().unique(),
  poolType: poolTypeEnum('pool_type').default('dynamic').notNull(),
  sourceLabel: text('source_label').default('').notNull(),
  swapTargetNumber: text('swap_target_number').default('').notNull(),
  forwardToNumber: text('forward_to_number').default('').notNull(),
  whisperMessage: text('whisper_message').default('').notNull(),
  ringGroupJson: jsonb('ring_group_json')
    .$type<Array<{ name: string; phoneE164: string; timeoutSeconds?: number }>>()
    .default([])
    .notNull(),
  businessHoursJson: jsonb('business_hours_json')
    .$type<{
      enabled: boolean;
      timezone: string;
      openTime: string;
      closeTime: string;
      days: number[];
      afterHoursAction: 'voicemail' | 'forward';
      afterHoursForward: string;
    }>()
    .default({
      enabled: false,
      timezone: 'America/New_York',
      openTime: '09:00',
      closeTime: '17:00',
      days: [1, 2, 3, 4, 5],
      afterHoursAction: 'voicemail',
      afterHoursForward: '',
    })
    .notNull(),
  ivrFlowId: uuid('ivr_flow_id').references(() => ivrFlows.id, { onDelete: 'set null' }),
  voicemailGreeting: text('voicemail_greeting').default('Sorry we missed your call. Please leave a message after the tone.').notNull(),
  recordingEnabled: boolean('recording_enabled').default(true).notNull(),
  recordingDisclosureEnabled: boolean('recording_disclosure_enabled').default(true).notNull(),
  recordingDisclosureText: text('recording_disclosure_text').default('This call may be recorded for quality and training purposes.').notNull(),
  disclosureJurisdiction: disclosureJurisdictionEnum('disclosure_jurisdiction').default('all_party').notNull(),
  missedCallSmsEnabled: boolean('missed_call_sms_enabled').default(true).notNull(),
  missedCallSmsTemplate: text('missed_call_sms_template').default('Sorry we missed your call! How can we help you today?').notNull(),
  leaseTtlSeconds: integer('lease_ttl_seconds').default(1800).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const phoneNumbers = lpV2.table('phone_numbers', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  poolId: uuid('pool_id').references(() => numberPools.id, { onDelete: 'set null' }),
  phoneE164: text('phone_e164').notNull().unique(),
  friendlyName: text('friendly_name').default('').notNull(),
  numberType: text('number_type').default('local').notNull(),
  provider: text('provider').default('dev_sink').notNull(),
  providerSid: text('provider_sid'),
  staticSourceLabel: text('static_source_label').default('').notNull(),
  isActive: boolean('is_active').default(true).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const dniSessions = lpV2.table('dni_sessions', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  poolId: uuid('pool_id')
    .notNull()
    .references(() => numberPools.id, { onDelete: 'cascade' }),
  phoneNumberId: uuid('phone_number_id')
    .notNull()
    .references(() => phoneNumbers.id, { onDelete: 'cascade' }),
  sessionTokenHash: text('session_token_hash').notNull().unique(),
  assignedPhoneE164: text('assigned_phone_e164').notNull(),
  visitorId: text('visitor_id').default('').notNull(),
  utmSource: text('utm_source').default('').notNull(),
  utmMedium: text('utm_medium').default('').notNull(),
  utmCampaign: text('utm_campaign').default('').notNull(),
  utmTerm: text('utm_term').default('').notNull(),
  utmContent: text('utm_content').default('').notNull(),
  gclid: text('gclid').default('').notNull(),
  fbclid: text('fbclid').default('').notNull(),
  referrer: text('referrer').default('').notNull(),
  landingUrl: text('landing_url').default('').notNull(),
  leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }).notNull(),
  lastHeartbeatAt: timestamp('last_heartbeat_at', { withTimezone: true }).defaultNow().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const calls = lpV2.table('calls', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  poolId: uuid('pool_id').references(() => numberPools.id, { onDelete: 'set null' }),
  phoneNumberId: uuid('phone_number_id').references(() => phoneNumbers.id, { onDelete: 'set null' }),
  dniSessionId: uuid('dni_session_id').references(() => dniSessions.id, { onDelete: 'set null' }),
  contactId: uuid('contact_id').references(() => contacts.id, { onDelete: 'set null' }),
  provider: text('provider').default('dev_sink').notNull(),
  providerCallSid: text('provider_call_sid').notNull().unique(),
  direction: callDirectionEnum('direction').default('inbound').notNull(),
  fromE164: text('from_e164').notNull(),
  toE164: text('to_e164').notNull(),
  forwardedToE164: text('forwarded_to_e164'),
  status: callStatusEnum('status').default('ringing').notNull(),
  durationSeconds: integer('duration_seconds').default(0).notNull(),
  whisperPlayed: boolean('whisper_played').default(false).notNull(),
  disclosurePlayed: boolean('disclosure_played').default(false).notNull(),
  attributionJson: jsonb('attribution_json').$type<Record<string, unknown>>().default({}).notNull(),
  googleAdsUploadedAt: timestamp('google_ads_uploaded_at', { withTimezone: true }),
  googleAdsConversionStatus: text('google_ads_conversion_status'),
  notes: text('notes').default('').notNull(),
  startedAt: timestamp('started_at', { withTimezone: true }).defaultNow().notNull(),
  endedAt: timestamp('ended_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const callRecordings = lpV2.table('call_recordings', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  callId: uuid('call_id')
    .notNull()
    .references(() => calls.id, { onDelete: 'cascade' }),
  providerRecordingSid: text('provider_recording_sid'),
  channels: text('channels').default('dual').notNull(),
  durationSeconds: integer('duration_seconds').default(0).notNull(),
  storageProvider: text('storage_provider').default('supabase').notNull(),
  bucket: text('bucket').default('leadpulse-v2-private').notNull(),
  objectKey: text('object_key').notNull(),
  mimeType: text('mime_type').default('audio/mpeg').notNull(),
  disclosureConfirmed: boolean('disclosure_confirmed').default(false).notNull(),
  retentionDays: integer('retention_days').default(90).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const callTranscripts = lpV2.table('call_transcripts', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  callId: uuid('call_id')
    .notNull()
    .unique()
    .references(() => calls.id, { onDelete: 'cascade' }),
  provider: text('provider').default('local_heuristic').notNull(),
  transcriptText: text('transcript_text').default('').notNull(),
  summary: text('summary').default('').notNull(),
  sentiment: text('sentiment').default('unknown').notNull(),
  actionItemsJson: jsonb('action_items_json').$type<string[]>().default([]).notNull(),
  keywordsJson: jsonb('keywords_json').$type<string[]>().default([]).notNull(),
  status: text('status').default('pending').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

// ==========================================
// STEP 12 OF 18 (Phase 5B): Reputation Management, Reviews, Requests, Widgets & Templates
// ==========================================

export const reviewPlatformEnum = lpV2.enum('review_platform', [
  'google',
  'meta',
  'yelp',
  'trustpilot',
  'g2',
  'tripadvisor',
  'custom',
]);
export const reviewReplyStatusEnum = lpV2.enum('review_reply_status', [
  'unreplied',
  'drafted',
  'published',
]);

export const reviewConnections = lpV2.table('review_connections', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  platform: reviewPlatformEnum('platform').default('google').notNull(),
  accountName: text('account_name').notNull(),
  locationId: text('location_id').default('').notNull(),
  reviewUrl: text('review_url').default('').notNull(),
  accessTokenEncrypted: text('access_token_encrypted'),
  refreshTokenEncrypted: text('refresh_token_encrypted'),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  autoReply5Star: boolean('auto_reply_5_star').default(false).notNull(),
  autoReplyTemplate: text('auto_reply_template')
    .default('Thank you so much for the 5-star review! We truly appreciate your support.')
    .notNull(),
  status: text('status').default('active').notNull(),
  lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const reviews = lpV2.table('reviews', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  connectionId: uuid('connection_id').references(() => reviewConnections.id, { onDelete: 'set null' }),
  platform: reviewPlatformEnum('platform').default('google').notNull(),
  externalReviewId: text('external_review_id').notNull(),
  reviewerName: text('reviewer_name').default('Anonymous').notNull(),
  rating: integer('rating').notNull(),
  comment: text('comment').default('').notNull(),
  replyText: text('reply_text'),
  aiDraftReply: text('ai_draft_reply'),
  replyStatus: reviewReplyStatusEnum('reply_status').default('unreplied').notNull(),
  isNegativeAlert: boolean('is_negative_alert').default(false).notNull(),
  repliedAt: timestamp('replied_at', { withTimezone: true }),
  reviewDate: timestamp('review_date', { withTimezone: true }).defaultNow().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const reviewRequests = lpV2.table('review_requests', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  contactId: uuid('contact_id').references(() => contacts.id, { onDelete: 'set null' }),
  connectionId: uuid('connection_id').references(() => reviewConnections.id, { onDelete: 'set null' }),
  trackingTokenHash: text('tracking_token_hash').notNull().unique(),
  channel: text('channel').default('sms').notNull(),
  recipient: text('recipient').default('').notNull(),
  businessName: text('business_name').default('').notNull(),
  reviewUrl: text('review_url').default('').notNull(),
  status: text('status').default('sent').notNull(),
  clickedAt: timestamp('clicked_at', { withTimezone: true }),
  privateFeedbackRating: integer('private_feedback_rating'),
  privateFeedbackText: text('private_feedback_text'),
  reminderSentAt: timestamp('reminder_sent_at', { withTimezone: true }),
  sentAt: timestamp('sent_at', { withTimezone: true }).defaultNow().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const reviewWidgets = lpV2.table('review_widgets', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  widgetKey: text('widget_key').notNull().unique(),
  name: text('name').default('Google Reviews Carousel').notNull(),
  theme: text('theme').default('light').notNull(),
  minRating: integer('min_rating').default(4).notNull(),
  maxItems: integer('max_items').default(10).notNull(),
  showAggregateSchema: boolean('show_aggregate_schema').default(true).notNull(),
  isActive: boolean('is_active').default(true).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const reviewReplyTemplates = lpV2.table('review_reply_templates', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  title: text('title').notNull(),
  ratingScope: text('rating_scope').default('all').notNull(),
  body: text('body').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

// ==========================================
// STEP 13 OF 18 (Phase 6): Document Signing (Embedded Documenso + pdf-lib) & Invoicing Bridge
// ==========================================

export const docStatusEnum = lpV2.enum('doc_status', [
  'draft',
  'sent',
  'viewed',
  'partially_signed',
  'completed',
  'declined',
  'voided',
  'expired',
]);
export const signerStatusEnum = lpV2.enum('signer_status', [
  'pending',
  'notified',
  'viewed',
  'signed',
  'declined',
]);
export const invoiceStatusEnum = lpV2.enum('invoice_status', [
  'draft',
  'sent',
  'partial',
  'paid',
  'overdue',
  'void',
]);

export const docTemplates = lpV2.table('doc_templates', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  category: text('category').default('Proposal').notNull(),
  mode: text('mode').default('composer').notNull(),
  composerJson: jsonb('composer_json').$type<Record<string, unknown>>().default({ sections: [], items: [] }).notNull(),
  sourcePdfObjectKey: text('source_pdf_object_key'),
  sourcePdfSha256: text('source_pdf_sha256'),
  defaultSignersJson: jsonb('default_signers_json').$type<Array<Record<string, unknown>>>().default([]).notNull(),
  defaultFieldsJson: jsonb('default_fields_json').$type<Array<Record<string, unknown>>>().default([]).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const documents = lpV2.table('documents', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  templateId: uuid('template_id').references(() => docTemplates.id, { onDelete: 'set null' }),
  contactId: uuid('contact_id').references(() => contacts.id, { onDelete: 'set null' }),
  opportunityId: uuid('opportunity_id').references(() => opportunities.id, { onDelete: 'set null' }),
  title: text('title').notNull(),
  mode: text('mode').default('composer').notNull(),
  signingOrder: text('signing_order').default('sequential').notNull(),
  status: docStatusEnum('status').default('draft').notNull(),
  composerJson: jsonb('composer_json').$type<Record<string, unknown>>().default({ sections: [] }).notNull(),
  pricingJson: jsonb('pricing_json').$type<Record<string, unknown>>().default({}).notNull(),
  documensoDocumentId: text('documenso_document_id'),
  documensoEmbedUrl: text('documenso_embed_url'),
  originalPdfObjectKey: text('original_pdf_object_key'),
  originalPdfSha256: text('original_pdf_sha256'),
  finalPdfObjectKey: text('final_pdf_object_key'),
  finalPdfSha256: text('final_pdf_sha256'),
  certificatePdfObjectKey: text('certificate_pdf_object_key'),
  padesSealInfoJson: jsonb('pades_seal_info_json').$type<Record<string, unknown>>().default({}).notNull(),
  isWormLocked: boolean('is_worm_locked').default(false).notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  sentAt: timestamp('sent_at', { withTimezone: true }),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  declinedReason: text('declined_reason'),
  voidedReason: text('voided_reason'),
  createdByUserId: uuid('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const documentSigners = lpV2.table('document_signers', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  documentId: uuid('document_id')
    .notNull()
    .references(() => documents.id, { onDelete: 'cascade' }),
  roleName: text('role_name').default('Client').notNull(),
  fullName: text('full_name').notNull(),
  email: text('email').notNull(),
  phoneE164: text('phone_e164'),
  signingOrder: integer('signing_order').default(1).notNull(),
  signingTokenHash: text('signing_token_hash').notNull().unique(),
  requireOtpChannel: text('require_otp_channel').default('none').notNull(),
  otpCodeHash: text('otp_code_hash'),
  otpExpiresAt: timestamp('otp_expires_at', { withTimezone: true }),
  otpVerifiedAt: timestamp('otp_verified_at', { withTimezone: true }),
  otpMethodUsed: text('otp_method_used'),
  consentAcceptedAt: timestamp('consent_accepted_at', { withTimezone: true }),
  consentCopy: text('consent_copy'),
  signerIp: text('signer_ip'),
  signerUserAgent: text('signer_user_agent'),
  signatureType: text('signature_type'),
  signatureData: text('signature_data'),
  status: signerStatusEnum('status').default('pending').notNull(),
  documensoRecipientId: text('documenso_recipient_id'),
  documensoSigningUrl: text('documenso_signing_url'),
  signedAt: timestamp('signed_at', { withTimezone: true }),
  declinedReason: text('declined_reason'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const documentFields = lpV2.table('document_fields', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  documentId: uuid('document_id')
    .notNull()
    .references(() => documents.id, { onDelete: 'cascade' }),
  signerId: uuid('signer_id')
    .notNull()
    .references(() => documentSigners.id, { onDelete: 'cascade' }),
  fieldType: text('field_type').notNull(),
  label: text('label').default('').notNull(),
  pageNumber: integer('page_number').default(1).notNull(),
  x: text('x').default('40').notNull(),
  y: text('y').default('120').notNull(),
  width: text('width').default('180').notNull(),
  height: text('height').default('42').notNull(),
  required: boolean('required').default(true).notNull(),
  optionsJson: jsonb('options_json').$type<string[]>().default([]).notNull(),
  value: text('value'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const documentEvents = lpV2.table('document_events', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  documentId: uuid('document_id')
    .notNull()
    .references(() => documents.id, { onDelete: 'cascade' }),
  signerId: uuid('signer_id').references(() => documentSigners.id, { onDelete: 'set null' }),
  eventType: text('event_type').notNull(),
  actorEmail: text('actor_email').default('').notNull(),
  ipAddress: text('ip_address'),
  userAgent: text('user_agent'),
  metadataJson: jsonb('metadata_json').$type<Record<string, unknown>>().default({}).notNull(),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).defaultNow().notNull(),
});

export const invoices = lpV2.table('invoices', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  documentId: uuid('document_id').references(() => documents.id, { onDelete: 'set null' }),
  contactId: uuid('contact_id').references(() => contacts.id, { onDelete: 'set null' }),
  opportunityId: uuid('opportunity_id').references(() => opportunities.id, { onDelete: 'set null' }),
  invoiceNumber: text('invoice_number').notNull(),
  status: invoiceStatusEnum('status').default('draft').notNull(),
  currency: text('currency').default('USD').notNull(),
  subtotalCents: integer('subtotal_cents').default(0).notNull(),
  discountCents: integer('discount_cents').default(0).notNull(),
  taxCents: integer('tax_cents').default(0).notNull(),
  depositCents: integer('deposit_cents').default(0).notNull(),
  totalCents: integer('total_cents').default(0).notNull(),
  amountPaidCents: integer('amount_paid_cents').default(0).notNull(),
  isRecurring: boolean('is_recurring').default(false).notNull(),
  billingInterval: text('billing_interval'),
  dueDate: date('due_date'),
  stripePaymentLinkUrl: text('stripe_payment_link_url'),
  stripePaymentIntentId: text('stripe_payment_intent_id'),
  receiptPdfObjectKey: text('receipt_pdf_object_key'),
  receiptPdfSha256: text('receipt_pdf_sha256'),
  lastReminderAt: timestamp('last_reminder_at', { withTimezone: true }),
  paidAt: timestamp('paid_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const invoiceItems = lpV2.table('invoice_items', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  invoiceId: uuid('invoice_id')
    .notNull()
    .references(() => invoices.id, { onDelete: 'cascade' }),
  description: text('description').notNull(),
  quantity: text('quantity').default('1').notNull(),
  unitPriceCents: integer('unit_price_cents').default(0).notNull(),
  isOptionalAddon: boolean('is_optional_addon').default(false).notNull(),
  selected: boolean('selected').default(true).notNull(),
  taxRatePercent: text('tax_rate_percent').default('0').notNull(),
  lineTotalCents: integer('line_total_cents').default(0).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const payments = lpV2.table('payments', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  invoiceId: uuid('invoice_id')
    .notNull()
    .references(() => invoices.id, { onDelete: 'cascade' }),
  amountCents: integer('amount_cents').notNull(),
  currency: text('currency').default('USD').notNull(),
  paymentType: text('payment_type').default('full').notNull(),
  method: text('method').default('stripe').notNull(),
  stripePaymentIntentId: text('stripe_payment_intent_id'),
  status: text('status').default('succeeded').notNull(),
  receiptNumber: text('receipt_number').default('').notNull(),
  paidAt: timestamp('paid_at', { withTimezone: true }).defaultNow().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// ==========================================
// STEP 14 OF 18 (Phase 7A): Courses, Digital Products (LMS), Offers & Member Portal
// ==========================================

export const lmsProductTypeEnum = lpV2.enum('lms_product_type', [
  'course',
  'coaching',
  'audio_series',
  'digital_download',
]);
export const lmsLessonTypeEnum = lpV2.enum('lms_lesson_type', [
  'video',
  'audio',
  'text',
  'pdf',
  'quiz',
  'homework',
]);
export const lmsDripModeEnum = lpV2.enum('lms_drip_mode', [
  'immediate',
  'days_after_enroll',
  'specific_date',
  'prereq_quiz',
]);
export const lmsOfferBillingEnum = lpV2.enum('lms_offer_billing', [
  'one_time',
  'subscription',
  'payment_plan',
]);
export const lmsEnrollmentStatusEnum = lpV2.enum('lms_enrollment_status', [
  'active',
  'paused',
  'revoked',
  'expired',
]);

export const lmsProducts = lpV2.table(
  'lms_products',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    slug: text('slug').notNull(),
    title: text('title').notNull(),
    description: text('description').default('').notNull(),
    productType: lmsProductTypeEnum('product_type').default('course').notNull(),
    thumbnailUrl: text('thumbnail_url').default('').notNull(),
    isPublished: boolean('is_published').default(false).notNull(),
    minCommunityLevel: integer('min_community_level').default(0).notNull(),
    createdByUserId: uuid('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (t) => [uniqueIndex('lms_products_ws_slug_uniq').on(t.workspaceId, t.slug)]
);

export const lmsModules = lpV2.table('lms_modules', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  productId: uuid('product_id')
    .notNull()
    .references(() => lmsProducts.id, { onDelete: 'cascade' }),
  title: text('title').notNull(),
  description: text('description').default('').notNull(),
  position: integer('position').default(0).notNull(),
  dripMode: lmsDripModeEnum('drip_mode').default('immediate').notNull(),
  dripDays: integer('drip_days').default(0).notNull(),
  dripAt: timestamp('drip_at', { withTimezone: true }),
  prereqQuizId: uuid('prereq_quiz_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const lmsLessons = lpV2.table('lms_lessons', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  productId: uuid('product_id')
    .notNull()
    .references(() => lmsProducts.id, { onDelete: 'cascade' }),
  moduleId: uuid('module_id')
    .notNull()
    .references(() => lmsModules.id, { onDelete: 'cascade' }),
  title: text('title').notNull(),
  lessonType: lmsLessonTypeEnum('lesson_type').default('video').notNull(),
  position: integer('position').default(0).notNull(),
  contentText: text('content_text').default('').notNull(),
  audioUrl: text('audio_url').default('').notNull(),
  attachmentObjectKey: text('attachment_object_key'),
  attachmentFilename: text('attachment_filename'),
  videoProvider: text('video_provider'),
  videoAssetId: text('video_asset_id'),
  videoPlaybackId: text('video_playback_id'),
  videoDurationSec: integer('video_duration_sec').default(0).notNull(),
  videoUploadStatus: text('video_upload_status').default('none').notNull(),
  dripMode: lmsDripModeEnum('drip_mode').default('immediate').notNull(),
  dripDays: integer('drip_days').default(0).notNull(),
  dripAt: timestamp('drip_at', { withTimezone: true }),
  prereqQuizId: uuid('prereq_quiz_id'),
  homeworkPrompt: text('homework_prompt').default('').notNull(),
  isPreview: boolean('is_preview').default(false).notNull(),
  commentsJson: jsonb('comments_json')
    .$type<Array<{ id: string; userId: string; authorName: string; body: string; createdAt: string }>>()
    .default([])
    .notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const lmsQuizzes = lpV2.table('lms_quizzes', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  productId: uuid('product_id')
    .notNull()
    .references(() => lmsProducts.id, { onDelete: 'cascade' }),
  lessonId: uuid('lesson_id')
    .notNull()
    .unique()
    .references(() => lmsLessons.id, { onDelete: 'cascade' }),
  title: text('title').notNull(),
  passPercent: integer('pass_percent').default(70).notNull(),
  maxAttempts: integer('max_attempts').default(3).notNull(),
  questionsJson: jsonb('questions_json')
    .$type<Array<{ id: string; prompt: string; options: string[]; correctIndex: number }>>()
    .default([])
    .notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const lmsOffers = lpV2.table(
  'lms_offers',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    slug: text('slug').notNull(),
    title: text('title').notNull(),
    description: text('description').default('').notNull(),
    billingType: lmsOfferBillingEnum('billing_type').default('one_time').notNull(),
    priceCents: integer('price_cents').default(0).notNull(),
    currency: text('currency').default('USD').notNull(),
    billingInterval: text('billing_interval'),
    installmentCount: integer('installment_count').default(1).notNull(),
    couponCode: text('coupon_code'),
    step4ProductId: uuid('step4_product_id').references(() => products.id, { onDelete: 'set null' }),
    step4PriceId: uuid('step4_price_id').references(() => prices.id, { onDelete: 'set null' }),
    isPublished: boolean('is_published').default(true).notNull(),
    crossSellHeadline: text('cross_sell_headline').default('').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (t) => [uniqueIndex('lms_offers_ws_slug_uniq').on(t.workspaceId, t.slug)]
);

export const offerProducts = lpV2.table(
  'offer_products',
  {
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    offerId: uuid('offer_id')
      .notNull()
      .references(() => lmsOffers.id, { onDelete: 'cascade' }),
    lmsProductId: uuid('lms_product_id')
      .notNull()
      .references(() => lmsProducts.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.offerId, t.lmsProductId] })]
);

export const enrollments = lpV2.table(
  'enrollments',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    contactId: uuid('contact_id').references(() => contacts.id, { onDelete: 'set null' }),
    offerId: uuid('offer_id').references(() => lmsOffers.id, { onDelete: 'set null' }),
    lmsProductId: uuid('lms_product_id')
      .notNull()
      .references(() => lmsProducts.id, { onDelete: 'cascade' }),
    orderId: uuid('order_id').references(() => orders.id, { onDelete: 'set null' }),
    stripeSubscriptionId: text('stripe_subscription_id'),
    status: lmsEnrollmentStatusEnum('status').default('active').notNull(),
    statusReason: text('status_reason').default('').notNull(),
    source: text('source').default('manual').notNull(),
    enrolledAt: timestamp('enrolled_at', { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('enrollments_ws_user_prod_uniq').on(t.workspaceId, t.userId, t.lmsProductId)]
);

export const lessonProgress = lpV2.table(
  'lesson_progress',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    enrollmentId: uuid('enrollment_id')
      .notNull()
      .references(() => enrollments.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    lessonId: uuid('lesson_id')
      .notNull()
      .references(() => lmsLessons.id, { onDelete: 'cascade' }),
    completed: boolean('completed').default(false).notNull(),
    watchedSec: integer('watched_sec').default(0).notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    quizScorePercent: integer('quiz_score_percent'),
    quizPassed: boolean('quiz_passed').default(false).notNull(),
    quizAttemptsCount: integer('quiz_attempts_count').default(0).notNull(),
    quizAnswersJson: jsonb('quiz_answers_json').$type<Record<string, number>>().default({}).notNull(),
    homeworkText: text('homework_text').default('').notNull(),
    homeworkSubmittedAt: timestamp('homework_submitted_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('lesson_progress_enr_lesson_uniq').on(t.enrollmentId, t.lessonId)]
);

export const certificates = lpV2.table('certificates', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  enrollmentId: uuid('enrollment_id')
    .notNull()
    .unique()
    .references(() => enrollments.id, { onDelete: 'cascade' }),
  lmsProductId: uuid('lms_product_id')
    .notNull()
    .references(() => lmsProducts.id, { onDelete: 'cascade' }),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  recipientName: text('recipient_name').notNull(),
  recipientEmail: text('recipient_email').notNull(),
  courseTitle: text('course_title').notNull(),
  verificationCode: text('verification_code').notNull().unique(),
  pdfSha256: text('pdf_sha256').notNull(),
  issuedAt: timestamp('issued_at', { withTimezone: true }).defaultNow().notNull(),
});

// ==========================================
// STEP 15 OF 18 (Phase 7B): Communities, Gamification, Events & Moderation
// ==========================================

export const communitySpaceVisibilityEnum = lpV2.enum('community_space_visibility', [
  'public',
  'private',
  'offer_gated',
  'read_only',
]);
export const communityMemberStatusEnum = lpV2.enum('community_member_status', [
  'active',
  'muted',
  'suspended',
  'banned',
]);
export const communityMemberRoleEnum = lpV2.enum('community_member_role', [
  'member',
  'moderator',
  'admin',
]);
export const digestFrequencyEnum = lpV2.enum('digest_frequency', ['instant', 'daily', 'off']);

export const communities = lpV2.table(
  'communities',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    description: text('description').default('').notNull(),
    accentColor: text('accent_color').default('#2563eb').notNull(),
    xpPerLike: integer('xp_per_like').default(5).notNull(),
    xpPerPost: integer('xp_per_post').default(10).notNull(),
    xpPerComment: integer('xp_per_comment').default(2).notNull(),
    profanityWordsJson: jsonb('profanity_words_json').$type<string[]>().default([]).notNull(),
    spamRatePerMin: integer('spam_rate_per_min').default(5).notNull(),
    maxLinksPerPost: integer('max_links_per_post').default(3).notNull(),
    isPublished: boolean('is_published').default(true).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (t) => [uniqueIndex('communities_ws_slug_uniq').on(t.workspaceId, t.slug)]
);

export const communitySpaces = lpV2.table(
  'community_spaces',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    communityId: uuid('community_id')
      .notNull()
      .references(() => communities.id, { onDelete: 'cascade' }),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    description: text('description').default('').notNull(),
    icon: text('icon').default('💬').notNull(),
    visibility: communitySpaceVisibilityEnum('visibility').default('public').notNull(),
    requiredOfferId: uuid('required_offer_id').references(() => lmsOffers.id, { onDelete: 'set null' }),
    position: integer('position').default(0).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('community_spaces_comm_slug_uniq').on(t.communityId, t.slug)]
);

export const communityMembers = lpV2.table(
  'community_members',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    communityId: uuid('community_id')
      .notNull()
      .references(() => communities.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: communityMemberRoleEnum('role').default('member').notNull(),
    displayName: text('display_name').default('').notNull(),
    bio: text('bio').default('').notNull(),
    location: text('location').default('').notNull(),
    badgesJson: jsonb('badges_json').$type<string[]>().default([]).notNull(),
    socialLinksJson: jsonb('social_links_json').$type<Record<string, string>>().default({}).notNull(),
    dmOptIn: boolean('dm_opt_in').default(false).notNull(),
    xpTotal: integer('xp_total').default(0).notNull(),
    level: integer('level').default(1).notNull(),
    status: communityMemberStatusEnum('status').default('active').notNull(),
    mutedUntil: timestamp('muted_until', { withTimezone: true }),
    joinedAt: timestamp('joined_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('community_members_comm_user_uniq').on(t.communityId, t.userId)]
);

export const posts = lpV2.table('posts', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  communityId: uuid('community_id')
    .notNull()
    .references(() => communities.id, { onDelete: 'cascade' }),
  spaceId: uuid('space_id')
    .notNull()
    .references(() => communitySpaces.id, { onDelete: 'cascade' }),
  authorUserId: uuid('author_user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  authorName: text('author_name').default('').notNull(),
  title: text('title').default('').notNull(),
  bodyText: text('body_text').notNull(),
  mediaUrlsJson: jsonb('media_urls_json').$type<string[]>().default([]).notNull(),
  pollJson: jsonb('poll_json').$type<{
    question: string;
    options: Array<{ id: string; label: string; voterIds: string[] }>;
  } | null>(),
  isPinned: boolean('is_pinned').default(false).notNull(),
  status: text('status').default('published').notNull(),
  mentionsJson: jsonb('mentions_json').$type<string[]>().default([]).notNull(),
  likesCount: integer('likes_count').default(0).notNull(),
  commentsCount: integer('comments_count').default(0).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const comments = lpV2.table('comments', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  communityId: uuid('community_id')
    .notNull()
    .references(() => communities.id, { onDelete: 'cascade' }),
  postId: uuid('post_id')
    .notNull()
    .references(() => posts.id, { onDelete: 'cascade' }),
  parentCommentId: uuid('parent_comment_id'),
  authorUserId: uuid('author_user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  authorName: text('author_name').default('').notNull(),
  bodyText: text('body_text').notNull(),
  mentionsJson: jsonb('mentions_json').$type<string[]>().default([]).notNull(),
  likesCount: integer('likes_count').default(0).notNull(),
  status: text('status').default('published').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const reactions = lpV2.table(
  'reactions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    communityId: uuid('community_id')
      .notNull()
      .references(() => communities.id, { onDelete: 'cascade' }),
    targetType: text('target_type').notNull(),
    targetId: uuid('target_id').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    emoji: text('emoji').default('👍').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('reactions_unique_target_user_emoji').on(t.targetType, t.targetId, t.userId, t.emoji)]
);

export const xpEvents = lpV2.table('xp_events', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  communityId: uuid('community_id')
    .notNull()
    .references(() => communities.id, { onDelete: 'cascade' }),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  points: integer('points').notNull(),
  reason: text('reason').notNull(),
  sourceType: text('source_type').default('engagement').notNull(),
  sourceId: text('source_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const communityEvents = lpV2.table('community_events', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  communityId: uuid('community_id')
    .notNull()
    .references(() => communities.id, { onDelete: 'cascade' }),
  spaceId: uuid('space_id').references(() => communitySpaces.id, { onDelete: 'set null' }),
  title: text('title').notNull(),
  description: text('description').default('').notNull(),
  startsAt: timestamp('starts_at', { withTimezone: true }).notNull(),
  endsAt: timestamp('ends_at', { withTimezone: true }).notNull(),
  timezone: text('timezone').default('UTC').notNull(),
  meetingUrl: text('meeting_url').default('').notNull(),
  locationText: text('location_text').default('').notNull(),
  maxAttendees: integer('max_attendees'),
  createdByUserId: uuid('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const eventRsvps = lpV2.table(
  'event_rsvps',
  {
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    eventId: uuid('event_id')
      .notNull()
      .references(() => communityEvents.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    status: text('status').default('going').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.eventId, t.userId] })]
);

export const moderationReports = lpV2.table('moderation_reports', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  communityId: uuid('community_id')
    .notNull()
    .references(() => communities.id, { onDelete: 'cascade' }),
  reporterUserId: uuid('reporter_user_id').references(() => users.id, { onDelete: 'set null' }),
  targetType: text('target_type').notNull(),
  targetId: uuid('target_id').notNull(),
  reason: text('reason').notNull(),
  status: text('status').default('open').notNull(),
  actionTaken: text('action_taken').default('').notNull(),
  resolvedByUserId: uuid('resolved_by_user_id').references(() => users.id, { onDelete: 'set null' }),
  resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const notificationPrefs = lpV2.table(
  'notification_prefs',
  {
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    communityId: uuid('community_id')
      .notNull()
      .references(() => communities.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    emailDigest: digestFrequencyEnum('email_digest').default('daily').notNull(),
    notifyReplies: boolean('notify_replies').default(true).notNull(),
    notifyMentions: boolean('notify_mentions').default(true).notNull(),
    notifyEvents: boolean('notify_events').default(true).notNull(),
    notifyLikes: boolean('notify_likes').default(false).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.communityId, t.userId] })]
);

// ==========================================
// STEP 16 OF 18 (Phase 8A): First-Party Tracking, Attribution, ETL Connectors & White-Label Reports
// ==========================================

export const trackingEvents = lpV2.table(
  'tracking_events',
  {
    id: uuid('id').defaultRandom().notNull(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    visitorId: text('visitor_id').notNull(),
    sessionId: text('session_id').default('').notNull(),
    contactId: uuid('contact_id').references(() => contacts.id, { onDelete: 'set null' }),
    eventType: text('event_type').default('pageview').notNull(),
    pageUrl: text('page_url').default('').notNull(),
    referrer: text('referrer').default('').notNull(),
    ctaLabel: text('cta_label').default('').notNull(),
    utmSource: text('utm_source').default('').notNull(),
    utmMedium: text('utm_medium').default('').notNull(),
    utmCampaign: text('utm_campaign').default('').notNull(),
    utmTerm: text('utm_term').default('').notNull(),
    utmContent: text('utm_content').default('').notNull(),
    gclid: text('gclid').default('').notNull(),
    fbclid: text('fbclid').default('').notNull(),
    msclkid: text('msclkid').default('').notNull(),
    ttclid: text('ttclid').default('').notNull(),
    metadataJson: jsonb('metadata_json').$type<Record<string, unknown>>().default({}).notNull(),
    consentGranted: boolean('consent_granted').default(true).notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.id, t.occurredAt] })]
);

export const adConnections = lpV2.table(
  'ad_connections',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    accountName: text('account_name').default('').notNull(),
    externalAccountId: text('external_account_id').notNull(),
    accessTokenEncrypted: text('access_token_encrypted'),
    refreshTokenEncrypted: text('refresh_token_encrypted'),
    status: text('status').default('connected').notNull(),
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('ad_connections_ws_prov_ext_uniq').on(t.workspaceId, t.provider, t.externalAccountId)]
);

export const dailyMetrics = lpV2.table(
  'daily_metrics',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    metricDate: date('metric_date').notNull(),
    source: text('source').notNull(),
    campaign: text('campaign').default('all').notNull(),
    impressions: integer('impressions').default(0).notNull(),
    clicks: integer('clicks').default(0).notNull(),
    spendCents: integer('spend_cents').default(0).notNull(),
    leadsCount: integer('leads_count').default(0).notNull(),
    conversionsCount: integer('conversions_count').default(0).notNull(),
    revenueCents: integer('revenue_cents').default(0).notNull(),
    metadataJson: jsonb('metadata_json').$type<Record<string, unknown>>().default({}).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('daily_metrics_ws_date_src_camp_uniq').on(t.workspaceId, t.metricDate, t.source, t.campaign)]
);

export const dashboards = lpV2.table('dashboards', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  description: text('description').default('').notNull(),
  isDefault: boolean('is_default').default(false).notNull(),
  shareTokenHash: text('share_token_hash').unique(),
  sharePasswordHash: text('share_password_hash'),
  shareEnabled: boolean('share_enabled').default(false).notNull(),
  shareExpiresAt: timestamp('share_expires_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const dashboardWidgets = lpV2.table('dashboard_widgets', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  dashboardId: uuid('dashboard_id')
    .notNull()
    .references(() => dashboards.id, { onDelete: 'cascade' }),
  widgetType: text('widget_type').notNull(),
  title: text('title').notNull(),
  metricKey: text('metric_key').notNull(),
  gridX: integer('grid_x').default(0).notNull(),
  gridY: integer('grid_y').default(0).notNull(),
  gridW: integer('grid_w').default(3).notNull(),
  gridH: integer('grid_h').default(2).notNull(),
  position: integer('position').default(0).notNull(),
  configJson: jsonb('config_json').$type<Record<string, unknown>>().default({}).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const reportSchedules = lpV2.table('report_schedules', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  dashboardId: uuid('dashboard_id').references(() => dashboards.id, { onDelete: 'set null' }),
  name: text('name').notNull(),
  cadence: text('cadence').default('weekly').notNull(),
  recipientsJson: jsonb('recipients_json').$type<string[]>().default([]).notNull(),
  brandingJson: jsonb('branding_json').$type<Record<string, string>>().default({}).notNull(),
  dateRangeDays: integer('date_range_days').default(30).notNull(),
  isActive: boolean('is_active').default(true).notNull(),
  lastRunAt: timestamp('last_run_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const reportRuns = lpV2.table('report_runs', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  scheduleId: uuid('schedule_id').references(() => reportSchedules.id, { onDelete: 'set null' }),
  dashboardId: uuid('dashboard_id').references(() => dashboards.id, { onDelete: 'set null' }),
  status: text('status').default('completed').notNull(),
  pdfObjectKey: text('pdf_object_key'),
  pdfSha256: text('pdf_sha256'),
  emailedToJson: jsonb('emailed_to_json').$type<string[]>().default([]).notNull(),
  errorText: text('error_text'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// ==========================================
// STEP 17 OF 18 (Phase 8B): Installable PWA & Gray-Labeled Native Expo Mobile App
// ==========================================

export const workspaceBranding = lpV2.table('workspace_branding', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .unique()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  appName: text('app_name').default('LeadPulse').notNull(),
  logoUrl: text('logo_url').default('').notNull(),
  icon192Url: text('icon_192_url').default('/icon-192.svg').notNull(),
  icon512Url: text('icon_512_url').default('/icon-512.svg').notNull(),
  primaryColor: text('primary_color').default('#2563eb').notNull(),
  accentColor: text('accent_color').default('#059669').notNull(),
  bgColor: text('bg_color').default('#f8fafc').notNull(),
  enabledTabsJson: jsonb('enabled_tabs_json')
    .$type<string[]>()
    .default(['inbox', 'pipelines', 'contacts', 'calendar', 'dashboard'])
    .notNull(),
  terminologyJson: jsonb('terminology_json')
    .$type<Record<string, string>>()
    .default({
      lead: 'Lead',
      deal: 'Deal',
      contact: 'Contact',
      inbox: 'Inbox',
      calendar: 'Calendar',
      pipeline: 'Pipeline',
    })
    .notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const mobileDevices = lpV2.table(
  'mobile_devices',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    deviceName: text('device_name').default('Mobile Device').notNull(),
    platform: text('platform').notNull(),
    appVersion: text('app_version').default('1.0.0').notNull(),
    biometricEnabled: boolean('biometric_enabled').default(false).notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).defaultNow().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('mobile_devices_ws_user_name_uniq').on(t.workspaceId, t.userId, t.deviceName)]
);

export const pushTokens = lpV2.table('push_tokens', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  deviceId: uuid('device_id').references(() => mobileDevices.id, { onDelete: 'cascade' }),
  provider: text('provider').notNull(),
  token: text('token').notNull().unique(),
  subscriptionJson: jsonb('subscription_json').$type<Record<string, unknown>>().default({}).notNull(),
  isActive: boolean('is_active').default(true).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

// ==========================================
// STEP 18 OF 18 (Phase 8C): Sub-Account Snapshots, SaaS Rebilling & Privacy Hardening
// ==========================================

export const snapshots = lpV2.table('snapshots', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  agencyId: uuid('agency_id')
    .notNull()
    .references(() => agencies.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  niche: text('niche').default('General').notNull(),
  versionNumber: integer('version_number').default(1).notNull(),
  description: text('description').default('').notNull(),
  bundleJson: jsonb('bundle_json').$type<Record<string, unknown>>().default({}).notNull(),
  sha256Hash: text('sha256_hash').notNull(),
  createdByUserId: uuid('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const snapshotImports = lpV2.table('snapshot_imports', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  snapshotId: uuid('snapshot_id').references(() => snapshots.id, { onDelete: 'set null' }),
  conflictStrategy: text('conflict_strategy').default('duplicate').notNull(),
  idMapJson: jsonb('id_map_json').$type<Record<string, string>>().default({}).notNull(),
  summaryJson: jsonb('summary_json').$type<Record<string, number>>().default({}).notNull(),
  status: text('status').default('completed').notNull(),
  importedByUserId: uuid('imported_by_user_id').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const saasPlans = lpV2.table(
  'saas_plans',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    agencyId: uuid('agency_id')
      .notNull()
      .references(() => agencies.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    slug: text('slug').notNull(),
    monthlyPriceCents: integer('monthly_price_cents').notNull(),
    currency: text('currency').default('USD').notNull(),
    includedCreditsMicros: integer('included_credits_micros').default(0).notNull(),
    markupRulesJson: jsonb('markup_rules_json')
      .$type<Record<string, number>>()
      .default({
        sms_segment: 25,
        voice_minute: 30,
        email_send: 20,
        ai_token: 40,
        domain_purchase: 15,
      })
      .notNull(),
    autoTopupThresholdMicros: integer('auto_topup_threshold_micros').default(5000000).notNull(),
    autoTopupAmountMicros: integer('auto_topup_amount_micros').default(20000000).notNull(),
    overageAlertMicros: integer('overage_alert_micros').default(2000000).notNull(),
    stripeProductId: text('stripe_product_id'),
    stripePriceId: text('stripe_price_id'),
    isActive: boolean('is_active').default(true).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('saas_plans_agency_slug_uniq').on(t.agencyId, t.slug)]
);

export const tenantSubscriptions = lpV2.table('tenant_subscriptions', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .unique()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  planId: uuid('plan_id').references(() => saasPlans.id, { onDelete: 'set null' }),
  stripeSubscriptionId: text('stripe_subscription_id'),
  stripeCustomerId: text('stripe_customer_id'),
  status: text('status').default('active').notNull(),
  customMarkupOverridesJson: jsonb('custom_markup_overrides_json')
    .$type<Record<string, number>>()
    .default({})
    .notNull(),
  autoTopupEnabled: boolean('auto_topup_enabled').default(false).notNull(),
  overageAlertSentAt: timestamp('overage_alert_sent_at', { withTimezone: true }),
  currentPeriodEnd: timestamp('current_period_end', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const dataExportJobs = lpV2.table('data_export_jobs', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  requestedByUserId: uuid('requested_by_user_id').references(() => users.id, { onDelete: 'set null' }),
  scope: text('scope').default('workspace').notNull(),
  subjectContactId: uuid('subject_contact_id'),
  regulation: text('regulation').default('GDPR').notNull(),
  status: text('status').default('completed').notNull(),
  zipObjectKey: text('zip_object_key'),
  zipSha256: text('zip_sha256'),
  byteSize: integer('byte_size').default(0).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const deletionRequests = lpV2.table('deletion_requests', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  requestedByUserId: uuid('requested_by_user_id').references(() => users.id, { onDelete: 'set null' }),
  subjectEmail: text('subject_email').default('').notNull(),
  subjectContactId: uuid('subject_contact_id'),
  regulation: text('regulation').default('GDPR').notNull(),
  status: text('status').default('pending').notNull(),
  cascadeSummaryJson: jsonb('cascade_summary_json').$type<Record<string, unknown>>().default({}).notNull(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// ==========================================
// STEP 3 OF 14: Meta WhatsApp Business Cloud API
// ==========================================

export const whatsappAccounts = lpV2.table('whatsapp_accounts', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  displayName: text('display_name').default('WhatsApp Business').notNull(),
  phoneNumberId: text('phone_number_id').notNull().unique(),
  wabaId: text('waba_id').default('').notNull(),
  displayPhoneNumber: text('display_phone_number').default('').notNull(),
  verifyToken: text('verify_token').notNull(),
  accessTokenEncrypted: text('access_token_encrypted'),
  appSecretEncrypted: text('app_secret_encrypted'),
  status: text('status').default('unconfigured').notNull(),
  lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }),
  lastError: text('last_error'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const whatsappTemplates = lpV2.table(
  'whatsapp_templates',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    accountId: uuid('account_id')
      .notNull()
      .references(() => whatsappAccounts.id, { onDelete: 'cascade' }),
    metaTemplateId: text('meta_template_id').default('').notNull(),
    name: text('name').notNull(),
    language: text('language').default('en_US').notNull(),
    category: text('category').default('UTILITY').notNull(),
    status: text('status').default('PENDING').notNull(),
    bodyText: text('body_text').default('').notNull(),
    componentsJson: jsonb('components_json').$type<Array<Record<string, unknown>>>().default([]).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('wa_templates_ws_acct_name_lang_uniq').on(t.workspaceId, t.accountId, t.name, t.language)]
);

export const whatsappConsentLogs = lpV2.table('whatsapp_consent_logs', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  contactId: uuid('contact_id').references(() => contacts.id, { onDelete: 'set null' }),
  phoneE164: text('phone_e164').default('').notNull(),
  action: text('action').notNull(), // 'opt_in' | 'opt_out'
  keyword: text('keyword').default('').notNull(),
  source: text('source').default('webhook').notNull(), // 'webhook' | 'manual' | 'api'
  metadataJson: jsonb('metadata_json').$type<Record<string, unknown>>().default({}).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// ==========================================
// STEP 4 OF 14: Social DM Channels (Instagram DM, Facebook Messenger, TikTok & LinkedIn)
// ==========================================

export const socialDmConnections = lpV2.table(
  'social_dm_connections',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(), // 'instagram' | 'facebook' | 'tiktok' | 'linkedin'
    accountName: text('account_name').default('').notNull(),
    externalPageId: text('external_page_id').notNull(),
    igBusinessId: text('ig_business_id').default('').notNull(),
    accessTokenEncrypted: text('access_token_encrypted'),
    refreshTokenEncrypted: text('refresh_token_encrypted'),
    appSecretEncrypted: text('app_secret_encrypted'),
    verifyToken: text('verify_token').default('').notNull(),
    status: text('status').default('unconfigured').notNull(),
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }),
    lastError: text('last_error'),
    metadataJson: jsonb('metadata_json').$type<Record<string, unknown>>().default({}).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('social_dm_conn_ws_prov_page_uniq').on(t.workspaceId, t.provider, t.externalPageId)]
);

export const socialCommentRules = lpV2.table('social_comment_rules', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  connectionId: uuid('connection_id')
    .notNull()
    .references(() => socialDmConnections.id, { onDelete: 'cascade' }),
  provider: text('provider').notNull(), // 'instagram' | 'facebook'
  name: text('name').default('Comment Keyword Rule').notNull(),
  postId: text('post_id').default('').notNull(),
  keyword: text('keyword').notNull(),
  matchMode: text('match_mode').default('contains').notNull(),
  dmReplyText: text('dm_reply_text').default('').notNull(),
  publicReplyText: text('public_reply_text').default('').notNull(),
  rateLimitPerHour: integer('rate_limit_per_hour').default(30).notNull(),
  isActive: boolean('is_active').default(true).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const socialCommentEvents = lpV2.table(
  'social_comment_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    connectionId: uuid('connection_id')
      .notNull()
      .references(() => socialDmConnections.id, { onDelete: 'cascade' }),
    ruleId: uuid('rule_id').references(() => socialCommentRules.id, { onDelete: 'set null' }),
    provider: text('provider').notNull(), // 'instagram' | 'facebook'
    externalCommentId: text('external_comment_id').notNull(),
    postId: text('post_id').default('').notNull(),
    authorId: text('author_id').default('').notNull(),
    authorName: text('author_name').default('').notNull(),
    commentText: text('comment_text').default('').notNull(),
    matchedKeyword: text('matched_keyword').default('').notNull(),
    status: text('status').default('matched').notNull(),
    errorText: text('error_text'),
    metadataJson: jsonb('metadata_json').$type<Record<string, unknown>>().default({}).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('social_comment_events_ws_prov_cid_uniq').on(t.workspaceId, t.provider, t.externalCommentId)]
);

// ==========================================
// STEP 5 OF 14: 24/7 AI Conversation Agent ("AI Employee")
// ==========================================

export const aiAgents = lpV2.table('ai_agents', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  name: text('name').default('LeadPulse AI Assistant').notNull(),
  systemInstructions: text('system_instructions').default('').notNull(),
  tone: text('tone').default('friendly').notNull(), // 'friendly' | 'professional' | 'concise' | 'consultative' | 'enthusiastic'
  provider: text('provider').default('openai').notNull(), // 'openai' | 'gemini' | 'anthropic'
  model: text('model').default('gpt-4o-mini').notNull(),
  apiKeyEncrypted: text('api_key_encrypted'),
  enabledChannelsJson: jsonb('enabled_channels_json')
    .$type<string[]>()
    .default(['web_chat', 'sms', 'email', 'whatsapp', 'instagram_dm', 'facebook_messenger'])
    .notNull(),
  businessHoursJson: jsonb('business_hours_json')
    .$type<{ enabled: boolean; timezone: string; openTime: string; closeTime: string; days: number[] }>()
    .default({ enabled: false, timezone: 'UTC', openTime: '09:00', closeTime: '17:00', days: [1, 2, 3, 4, 5] })
    .notNull(),
  autoReplyMode: text('auto_reply_mode').default('suggest').notNull(), // 'off' | 'suggest' | 'auto'
  maxTurnsPerThread: integer('max_turns_per_thread').default(6).notNull(),
  confidenceThreshold: integer('confidence_threshold').default(65).notNull(),
  allowCalendarTools: boolean('allow_calendar_tools').default(true).notNull(),
  allowCrmTools: boolean('allow_crm_tools').default(true).notNull(),
  defaultCalendarId: uuid('default_calendar_id').references(() => calendars.id, { onDelete: 'set null' }),
  dailyCostCapMicros: integer('daily_cost_cap_micros').default(5_000_000).notNull(),
  maxDailyRuns: integer('max_daily_runs').default(500).notNull(),
  escalationMessage: text('escalation_message').default('I am looping in a team member to help you right away.').notNull(),
  isActive: boolean('is_active').default(true).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const aiKnowledgeSources = lpV2.table('ai_knowledge_sources', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  agentId: uuid('agent_id').references(() => aiAgents.id, { onDelete: 'cascade' }),
  sourceType: text('source_type').notNull(), // 'faq' | 'text' | 'pdf' | 'url'
  title: text('title').notNull(),
  sourceUrl: text('source_url').default('').notNull(),
  rawContent: text('raw_content').default('').notNull(),
  status: text('status').default('ready').notNull(), // 'ready' | 'error'
  chunkCount: integer('chunk_count').default(0).notNull(),
  lastError: text('last_error'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const aiKnowledgeChunks = lpV2.table('ai_knowledge_chunks', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  sourceId: uuid('source_id')
    .notNull()
    .references(() => aiKnowledgeSources.id, { onDelete: 'cascade' }),
  chunkIndex: integer('chunk_index').default(0).notNull(),
  content: text('content').notNull(),
  tokenEstimate: integer('token_estimate').default(0).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const aiRuns = lpV2.table('ai_runs', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  agentId: uuid('agent_id').references(() => aiAgents.id, { onDelete: 'set null' }),
  conversationId: uuid('conversation_id').references(() => conversations.id, { onDelete: 'set null' }),
  contactId: uuid('contact_id').references(() => contacts.id, { onDelete: 'set null' }),
  channel: text('channel').default('web_chat').notNull(),
  mode: text('mode').notNull(), // 'suggest' | 'auto' | 'tool'
  provider: text('provider').notNull(),
  model: text('model').notNull(),
  billingSource: text('billing_source').default('env').notNull(), // 'env' | 'byok'
  inputTokens: integer('input_tokens').default(0).notNull(),
  outputTokens: integer('output_tokens').default(0).notNull(),
  totalTokens: integer('total_tokens').default(0).notNull(),
  costMicros: integer('cost_micros').default(0).notNull(),
  confidence: integer('confidence').default(0).notNull(),
  escalated: boolean('escalated').default(false).notNull(),
  escalationReason: text('escalation_reason'),
  toolCallsJson: jsonb('tool_calls_json').$type<Array<Record<string, unknown>>>().default([]).notNull(),
  retrievedChunkIdsJson: jsonb('retrieved_chunk_ids_json').$type<string[]>().default([]).notNull(),
  promptPreview: text('prompt_preview').default('').notNull(),
  responseText: text('response_text').default('').notNull(),
  status: text('status').default('completed').notNull(), // 'completed' | 'escalated' | 'blocked_cap' | 'paused' | 'error'
  errorText: text('error_text'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// ==========================================
// STEP 6 OF 14: Optional 24/7 Voice AI Receptionist
// ==========================================

export const voiceAiAgents = lpV2.table('voice_ai_agents', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  aiAgentId: uuid('ai_agent_id').references(() => aiAgents.id, { onDelete: 'set null' }),
  name: text('name').default('AI Phone Receptionist').notNull(),
  pipelineMode: text('pipeline_mode').default('openai_realtime').notNull(), // 'openai_realtime' | 'modular_stt_llm_tts'
  voiceId: text('voice_id').default('alloy').notNull(),
  greeting: text('greeting').default('Hi! Thanks for calling. How can I help you today?').notNull(),
  recordingDisclosureText: text('recording_disclosure_text')
    .default('This call is answered by an AI assistant and may be recorded for quality and training purposes.')
    .notNull(),
  fallbackTransferNumber: text('fallback_transfer_number').default('').notNull(),
  maxCallSeconds: integer('max_call_seconds').default(300).notNull(),
  enabledNumbersJson: jsonb('enabled_numbers_json').$type<string[]>().default([]).notNull(),
  defaultCalendarId: uuid('default_calendar_id').references(() => calendars.id, { onDelete: 'set null' }),
  smsFollowupEnabled: boolean('sms_followup_enabled').default(true).notNull(),
  isActive: boolean('is_active').default(true).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const voiceAiSessions = lpV2.table('voice_ai_sessions', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  voiceAgentId: uuid('voice_agent_id').references(() => voiceAiAgents.id, { onDelete: 'set null' }),
  callId: uuid('call_id').references(() => calls.id, { onDelete: 'set null' }),
  contactId: uuid('contact_id').references(() => contacts.id, { onDelete: 'set null' }),
  callSid: text('call_sid').notNull().unique(),
  fromE164: text('from_e164').default('').notNull(),
  toE164: text('to_e164').default('').notNull(),
  status: text('status').default('active').notNull(), // 'active' | 'completed' | 'transferred' | 'max_duration' | 'failed' | 'unconfigured'
  disclosurePlayed: boolean('disclosure_played').default(false).notNull(),
  transcript: text('transcript').default('').notNull(),
  summary: text('summary').default('').notNull(),
  sentiment: text('sentiment').default('unknown').notNull(),
  outcome: text('outcome').default('in_progress').notNull(),
  bookedBookingId: uuid('booked_booking_id').references(() => bookings.id, { onDelete: 'set null' }),
  transferredTo: text('transferred_to'),
  durationSeconds: integer('duration_seconds').default(0).notNull(),
  costMicros: integer('cost_micros').default(0).notNull(),
  toolCallsJson: jsonb('tool_calls_json').$type<Array<Record<string, unknown>>>().default([]).notNull(),
  recordingUrl: text('recording_url'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  endedAt: timestamp('ended_at', { withTimezone: true }),
});

// ==========================================
// STEP 7 OF 14: Instant Lead Ads Sync & Basic Ad Manager Controls
// ==========================================

export const adAccounts = lpV2.table(
  'ad_accounts',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(), // 'meta_ads' | 'google_ads'
    accountName: text('account_name').default('Ad Account').notNull(),
    externalAccountId: text('external_account_id').notNull(),
    accessTokenEncrypted: text('access_token_encrypted'),
    refreshTokenEncrypted: text('refresh_token_encrypted'),
    appSecretEncrypted: text('app_secret_encrypted'),
    verifyToken: text('verify_token').default('').notNull(),
    googleWebhookKeyHash: text('google_webhook_key_hash'),
    status: text('status').default('unconfigured').notNull(), // 'connected' | 'unconfigured' | 'error'
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('ad_accounts_ws_prov_ext_uniq').on(t.workspaceId, t.provider, t.externalAccountId)]
);

export const leadAdMappings = lpV2.table(
  'lead_ad_mappings',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    adAccountId: uuid('ad_account_id').references(() => adAccounts.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    externalFormId: text('external_form_id').notNull(),
    name: text('name').default('Lead Ad Form Mapping').notNull(),
    pipelineId: uuid('pipeline_id').references(() => pipelines.id, { onDelete: 'set null' }),
    stageId: uuid('stage_id').references(() => pipelineStages.id, { onDelete: 'set null' }),
    tagsJson: jsonb('tags_json').$type<string[]>().default([]).notNull(),
    fieldMapJson: jsonb('field_map_json').$type<Record<string, string>>().default({}).notNull(),
    workflowTriggerEvent: text('workflow_trigger_event').default('ad_lead.received').notNull(),
    isActive: boolean('is_active').default(true).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('lead_ad_mappings_ws_prov_form_uniq').on(t.workspaceId, t.provider, t.externalFormId)]
);

export const adCampaigns = lpV2.table('ad_campaigns', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  adAccountId: uuid('ad_account_id').references(() => adAccounts.id, { onDelete: 'set null' }),
  provider: text('provider').notNull(),
  externalCampaignId: text('external_campaign_id'),
  name: text('name').notNull(),
  objective: text('objective').default('leads').notNull(),
  status: text('status').default('draft').notNull(), // 'draft' | 'active' | 'paused' | 'archived'
  dailyBudgetCents: integer('daily_budget_cents').default(2000).notNull(),
  lifetimeBudgetCents: integer('lifetime_budget_cents'),
  currency: text('currency').default('USD').notNull(),
  targetingJson: jsonb('targeting_json').$type<Record<string, unknown>>().default({}).notNull(),
  metricsSnapshotJson: jsonb('metrics_snapshot_json')
    .$type<{
      spendCents: number;
      impressions: number;
      clicks: number;
      leadsCount: number;
      conversionsCount: number;
      revenueCents: number;
      cplCents: number | null;
      roas: number | null;
    }>()
    .default({
      spendCents: 0,
      impressions: 0,
      clicks: 0,
      leadsCount: 0,
      conversionsCount: 0,
      revenueCents: 0,
      cplCents: null,
      roas: null,
    })
    .notNull(),
  budgetConfirmedAt: timestamp('budget_confirmed_at', { withTimezone: true }),
  publishedAt: timestamp('published_at', { withTimezone: true }),
  lastError: text('last_error'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const adLeadEvents = lpV2.table(
  'ad_lead_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    externalLeadId: text('external_lead_id').notNull(),
    externalFormId: text('external_form_id').default('').notNull(),
    contactId: uuid('contact_id').references(() => contacts.id, { onDelete: 'set null' }),
    opportunityId: uuid('opportunity_id').references(() => opportunities.id, { onDelete: 'set null' }),
    status: text('status').default('processed').notNull(),
    errorText: text('error_text'),
    payloadJson: jsonb('payload_json').$type<Record<string, unknown>>().default({}).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('ad_lead_events_ws_prov_lead_uniq').on(t.workspaceId, t.provider, t.externalLeadId)]
);

// ==========================================
// STEP 8 OF 14: Multi-Gateway Payment Layer (Stripe, Razorpay, PayPal)
// ==========================================

export const paymentGateways = lpV2.table(
  'payment_gateways',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(), // 'stripe' | 'razorpay' | 'paypal'
    displayName: text('display_name').default('').notNull(),
    mode: text('mode').default('test').notNull(), // 'test' | 'live'
    currency: text('currency').default('USD').notNull(),
    credentialsEncrypted: text('credentials_encrypted'),
    applePayDomainsJson: jsonb('apple_pay_domains_json').$type<string[]>().default([]).notNull(),
    isDefault: boolean('is_default').default(false).notNull(),
    enabled: boolean('enabled').default(false).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('payment_gateways_ws_prov_mode_uniq').on(t.workspaceId, t.provider, t.mode)]
);

export const paymentWebhookEvents = lpV2.table(
  'payment_webhook_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    eventId: text('event_id').notNull(),
    eventType: text('event_type').notNull(),
    normalizedEvent: text('normalized_event'),
    orderId: uuid('order_id').references(() => orders.id, { onDelete: 'set null' }),
    payloadJson: jsonb('payload_json').$type<Record<string, unknown>>().default({}).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('payment_webhook_events_ws_prov_eid_uniq').on(t.workspaceId, t.provider, t.eventId)]
);

// ==========================================
// STEP 9 OF 14: Social Media Planner & Scheduler
// ==========================================

export const socialAccounts = lpV2.table(
  'social_accounts',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    platform: text('platform').notNull(), // 'facebook' | 'instagram' | 'linkedin' | 'x' | 'youtube' | 'tiktok'
    accountName: text('account_name').notNull(),
    externalAccountId: text('external_account_id').notNull(),
    accessTokenEncrypted: text('access_token_encrypted'),
    refreshTokenEncrypted: text('refresh_token_encrypted'),
    status: text('status').default('unconfigured').notNull(),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('social_accounts_ws_plat_ext_uniq').on(t.workspaceId, t.platform, t.externalAccountId)]
);

export const socialQueues = lpV2.table('social_queues', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  category: text('category').default('General').notNull(),
  daysOfWeekJson: jsonb('days_of_week_json').$type<number[]>().default([1, 3, 5]).notNull(),
  timesOfDayJson: jsonb('times_of_day_json').$type<string[]>().default(['09:00']).notNull(),
  timezone: text('timezone').default('UTC').notNull(),
  targetPlatformsJson: jsonb('target_platforms_json').$type<string[]>().default([]).notNull(),
  isActive: boolean('is_active').default(true).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const socialPosts = lpV2.table('social_posts', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  queueId: uuid('queue_id').references(() => socialQueues.id, { onDelete: 'set null' }),
  caption: text('caption').default('').notNull(),
  networkOverridesJson: jsonb('network_overrides_json')
    .$type<Record<string, { caption?: string; hashtags?: string[] }>>()
    .default({})
    .notNull(),
  targetPlatformsJson: jsonb('target_platforms_json').$type<string[]>().default([]).notNull(),
  targetAccountIdsJson: jsonb('target_account_ids_json').$type<string[]>().default([]).notNull(),
  mediaAssetIdsJson: jsonb('media_asset_ids_json').$type<string[]>().default([]).notNull(),
  status: text('status').default('draft').notNull(), // 'draft' | 'needs_approval' | 'scheduled' | 'publishing' | 'published' | 'failed'
  scheduledAt: timestamp('scheduled_at', { withTimezone: true }),
  timezone: text('timezone').default('UTC').notNull(),
  approvalTokenHash: text('approval_token_hash'),
  approvalBy: text('approval_by'),
  approvedAt: timestamp('approved_at', { withTimezone: true }),
  approvalNotes: text('approval_notes').default('').notNull(),
  externalPostIdsJson: jsonb('external_post_ids_json').$type<Record<string, string>>().default({}).notNull(),
  errorLog: text('error_log').default('').notNull(),
  publishIdempotencyKey: text('publish_idempotency_key').notNull().unique(),
  retryCount: integer('retry_count').default(0).notNull(),
  publishedAt: timestamp('published_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

// ==========================================
// STEP 10 OF 14: Native Affiliate & Referral Manager
// ==========================================

export const affiliatePrograms = lpV2.table(
  'affiliate_programs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').default('Partner Program').notNull(),
    slug: text('slug').notNull(),
    cookieWindowDays: integer('cookie_window_days').default(30).notNull(),
    attributionModel: text('attribution_model').default('last_touch').notNull(), // 'first_touch' | 'last_touch'
    commissionType: text('commission_type').default('percent').notNull(), // 'percent' | 'fixed'
    commissionValue: integer('commission_value').default(2000).notNull(), // bps for percent (2000 = 20%), cents for fixed
    recurringEnabled: boolean('recurring_enabled').default(true).notNull(),
    tierRulesJson: jsonb('tier_rules_json')
      .$type<{ tier1Bps: number; tier2Bps: number; minMaturityDays: number }>()
      .default({ tier1Bps: 2000, tier2Bps: 500, minMaturityDays: 14 })
      .notNull(),
    payoutThresholdCents: integer('payout_threshold_cents').default(5000).notNull(),
    autoApprove: boolean('auto_approve').default(false).notNull(),
    linkedProductIdsJson: jsonb('linked_product_ids_json').$type<string[]>().default([]).notNull(),
    linkedOfferIdsJson: jsonb('linked_offer_ids_json').$type<string[]>().default([]).notNull(),
    swipeAssetsJson: jsonb('swipe_assets_json')
      .$type<Array<{ title: string; body: string; url?: string }>>()
      .default([])
      .notNull(),
    isActive: boolean('is_active').default(true).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('affiliate_programs_ws_slug_uniq').on(t.workspaceId, t.slug)]
);

export const affiliates = lpV2.table(
  'affiliates',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    programId: uuid('program_id')
      .notNull()
      .references(() => affiliatePrograms.id, { onDelete: 'cascade' }),
    parentAffiliateId: uuid('parent_affiliate_id'),
    name: text('name').notNull(),
    email: text('email').notNull(),
    passwordHash: text('password_hash'),
    referralCode: text('referral_code').notNull().unique(),
    status: text('status').default('pending').notNull(), // 'pending' | 'active' | 'suspended'
    payoutMethod: text('payout_method').default('paypal').notNull(),
    payoutDetailsEncrypted: text('payout_details_encrypted'),
    taxNote: text('tax_note').default('').notNull(),
    signupIpHash: text('signup_ip_hash'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('affiliates_ws_prog_email_uniq').on(t.workspaceId, t.programId, t.email)]
);

export const affiliateClicks = lpV2.table('affiliate_clicks', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  programId: uuid('program_id')
    .notNull()
    .references(() => affiliatePrograms.id, { onDelete: 'cascade' }),
  affiliateId: uuid('affiliate_id')
    .notNull()
    .references(() => affiliates.id, { onDelete: 'cascade' }),
  visitorId: text('visitor_id').default('').notNull(),
  ipHash: text('ip_hash').default('').notNull(),
  uaHash: text('ua_hash').default('').notNull(),
  referrer: text('referrer').default('').notNull(),
  landingUrl: text('landing_url').default('').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const affiliatePayouts = lpV2.table('affiliate_payouts', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  affiliateId: uuid('affiliate_id')
    .notNull()
    .references(() => affiliates.id, { onDelete: 'cascade' }),
  amountCents: integer('amount_cents').notNull(),
  currency: text('currency').default('USD').notNull(),
  method: text('method').default('paypal').notNull(),
  reference: text('reference').default('').notNull(),
  status: text('status').default('pending').notNull(),
  paidAt: timestamp('paid_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const affiliateCommissions = lpV2.table(
  'affiliate_commissions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    programId: uuid('program_id')
      .notNull()
      .references(() => affiliatePrograms.id, { onDelete: 'cascade' }),
    affiliateId: uuid('affiliate_id')
      .notNull()
      .references(() => affiliates.id, { onDelete: 'cascade' }),
    orderId: text('order_id').notNull(),
    tier: integer('tier').default(1).notNull(),
    saleAmountCents: integer('sale_amount_cents').default(0).notNull(),
    amountCents: integer('amount_cents').default(0).notNull(),
    currency: text('currency').default('USD').notNull(),
    isRecurring: boolean('is_recurring').default(false).notNull(),
    status: text('status').default('pending').notNull(), // 'pending' | 'approved' | 'clawed_back' | 'paid'
    maturityDate: timestamp('maturity_date', { withTimezone: true }),
    payoutId: uuid('payout_id').references(() => affiliatePayouts.id, { onDelete: 'set null' }),
    clawbackReason: text('clawback_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('affiliate_commissions_ws_ord_aff_tier_uniq').on(t.workspaceId, t.orderId, t.affiliateId, t.tier)]
);

// ==========================================
// STEP 11 OF 14: Multi-Product E-Commerce Storefront
// ==========================================

export const storeCollections = lpV2.table(
  'store_collections',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    siteId: uuid('site_id').references(() => sites.id, { onDelete: 'set null' }),
    name: text('name').notNull(),
    slug: text('slug').notNull(),
    description: text('description').default('').notNull(),
    imageUrl: text('image_url').default('').notNull(),
    position: integer('position').default(0).notNull(),
    status: text('status').default('active').notNull(), // 'draft' | 'active'
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('store_collections_ws_slug_uniq').on(t.workspaceId, t.slug)]
);

export const storeItems = lpV2.table(
  'store_items',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    siteId: uuid('site_id').references(() => sites.id, { onDelete: 'set null' }),
    productId: uuid('product_id').references(() => products.id, { onDelete: 'set null' }),
    collectionId: uuid('collection_id').references(() => storeCollections.id, { onDelete: 'set null' }),
    title: text('title').notNull(),
    slug: text('slug').notNull(),
    sku: text('sku').default('').notNull(),
    description: text('description').default('').notNull(),
    imagesJson: jsonb('images_json').$type<string[]>().default([]).notNull(),
    itemType: text('item_type').default('physical').notNull(), // 'physical' | 'digital'
    priceCents: integer('price_cents').notNull(),
    compareAtPriceCents: integer('compare_at_price_cents'),
    currency: text('currency').default('USD').notNull(),
    weightGrams: integer('weight_grams').default(0).notNull(),
    taxable: boolean('taxable').default(true).notNull(),
    requiresShipping: boolean('requires_shipping').default(true).notNull(),
    stockQty: integer('stock_qty').default(0).notNull(),
    trackInventory: boolean('track_inventory').default(true).notNull(),
    digitalDownloadUrl: text('digital_download_url').default('').notNull(),
    status: text('status').default('active').notNull(), // 'draft' | 'active' | 'archived'
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (t) => [uniqueIndex('store_items_ws_slug_uniq').on(t.workspaceId, t.slug)]
);

export const storeVariants = lpV2.table('store_variants', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  storeItemId: uuid('store_item_id')
    .notNull()
    .references(() => storeItems.id, { onDelete: 'cascade' }),
  sku: text('sku').default('').notNull(),
  title: text('title').notNull(),
  optionsJson: jsonb('options_json').$type<Record<string, string>>().default({}).notNull(),
  priceOverrideCents: integer('price_override_cents'),
  stockQty: integer('stock_qty').default(0).notNull(),
  trackInventory: boolean('track_inventory').default(true).notNull(),
  weightGramsOverride: integer('weight_grams_override'),
  position: integer('position').default(0).notNull(),
  active: boolean('active').default(true).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const carts = lpV2.table('carts', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  siteId: uuid('site_id').references(() => sites.id, { onDelete: 'set null' }),
  cartToken: text('cart_token').notNull().unique(),
  contactId: uuid('contact_id').references(() => contacts.id, { onDelete: 'set null' }),
  customerEmail: text('customer_email').default('').notNull(),
  customerName: text('customer_name').default('').notNull(),
  shippingAddressJson: jsonb('shipping_address_json').$type<Record<string, string>>().default({}).notNull(),
  couponCode: text('coupon_code').default('').notNull(),
  currency: text('currency').default('USD').notNull(),
  status: text('status').default('open').notNull(), // 'open' | 'converted' | 'abandoned' | 'expired'
  abandonedAt: timestamp('abandoned_at', { withTimezone: true }),
  lastActivityAt: timestamp('last_activity_at', { withTimezone: true }).defaultNow().notNull(),
  convertedOrderId: uuid('converted_order_id').references(() => orders.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const cartItems = lpV2.table('cart_items', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  cartId: uuid('cart_id')
    .notNull()
    .references(() => carts.id, { onDelete: 'cascade' }),
  storeItemId: uuid('store_item_id')
    .notNull()
    .references(() => storeItems.id, { onDelete: 'cascade' }),
  variantId: uuid('variant_id').references(() => storeVariants.id, { onDelete: 'set null' }),
  quantity: integer('quantity').default(1).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const shippingZones = lpV2.table('shipping_zones', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  countriesJson: jsonb('countries_json').$type<string[]>().default(['*']).notNull(),
  isDefault: boolean('is_default').default(false).notNull(),
  active: boolean('active').default(true).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const shippingRates = lpV2.table('shipping_rates', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  zoneId: uuid('zone_id')
    .notNull()
    .references(() => shippingZones.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  rateType: text('rate_type').default('flat').notNull(), // 'flat' | 'free_over' | 'weight_based'
  flatAmountCents: integer('flat_amount_cents').default(0).notNull(),
  freeOverCents: integer('free_over_cents'),
  weightBracketsJson: jsonb('weight_brackets_json')
    .$type<Array<{ maxGrams: number; amountCents: number }>>()
    .default([])
    .notNull(),
  perKgAmountCents: integer('per_kg_amount_cents').default(0).notNull(),
  active: boolean('active').default(true).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const fulfillments = lpV2.table('fulfillments', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  orderId: uuid('order_id')
    .notNull()
    .references(() => orders.id, { onDelete: 'cascade' }),
  orderNumber: text('order_number').default('').notNull(),
  carrier: text('carrier').default('').notNull(),
  trackingNumber: text('tracking_number').default('').notNull(),
  trackingUrl: text('tracking_url').default('').notNull(),
  itemsJson: jsonb('items_json')
    .$type<Array<{ storeItemId?: string; variantId?: string | null; description: string; quantity: number }>>()
    .default([])
    .notNull(),
  status: text('status').default('pending').notNull(), // 'pending' | 'packed' | 'shipped' | 'delivered' | 'cancelled'
  notes: text('notes').default('').notNull(),
  shippedAt: timestamp('shipped_at', { withTimezone: true }),
  deliveredAt: timestamp('delivered_at', { withTimezone: true }),
  notifiedAt: timestamp('notified_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

// ==========================================
// STEP 12 OF 14: Outbound Sales Accelerators
// ==========================================

export const dialerSessions = lpV2.table('dialer_sessions', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  ownerUserId: uuid('owner_user_id').notNull(),
  name: text('name').notNull(),
  sourceType: text('source_type').default('prospects').notNull(), // 'segment' | 'prospects' | 'manual'
  sourceId: text('source_id'),
  scriptText: text('script_text').default('').notNull(),
  localPresenceEnabled: boolean('local_presence_enabled').default(true).notNull(),
  callerIdE164: text('caller_id_e164'),
  voicemailDropEnabled: boolean('voicemail_drop_enabled').default(false).notNull(),
  voicemailDropUrl: text('voicemail_drop_url').default('').notNull(),
  voicemailDropComplianceAck: boolean('voicemail_drop_compliance_ack').default(false).notNull(),
  quietHoursStart: text('quiet_hours_start').default('08:00').notNull(),
  quietHoursEnd: text('quiet_hours_end').default('21:00').notNull(),
  status: text('status').default('active').notNull(), // 'active' | 'paused' | 'completed'
  currentIndex: integer('current_index').default(0).notNull(),
  statsJson: jsonb('stats_json')
    .$type<Record<string, number>>()
    .default({ connected: 0, voicemail: 0, no_answer: 0, dnc: 0, booked: 0, skipped: 0 })
    .notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const dialerQueueItems = lpV2.table('dialer_queue_items', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  sessionId: uuid('session_id')
    .notNull()
    .references(() => dialerSessions.id, { onDelete: 'cascade' }),
  contactId: uuid('contact_id').references(() => contacts.id, { onDelete: 'set null' }),
  prospectId: uuid('prospect_id').references(() => prospects.id, { onDelete: 'set null' }),
  displayName: text('display_name').default('Unknown').notNull(),
  phoneRaw: text('phone_raw').default('').notNull(),
  phoneE164: text('phone_e164'),
  timezone: text('timezone').default('UTC').notNull(),
  position: integer('position').default(0).notNull(),
  status: text('status').default('pending').notNull(), // 'pending' | 'dialing' | 'completed' | 'skipped_dnc' | 'skipped_quiet_hours'
  disposition: text('disposition'), // 'connected' | 'voicemail' | 'no_answer' | 'dnc' | 'booked'
  notes: text('notes').default('').notNull(),
  localCallerIdUsed: text('local_caller_id_used'),
  voicemailDropped: boolean('voicemail_dropped').default(false).notNull(),
  calledAt: timestamp('called_at', { withTimezone: true }),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const sendingMailboxes = lpV2.table(
  'sending_mailboxes',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    emailAddress: text('email_address').notNull(),
    displayName: text('display_name').default('').notNull(),
    domain: text('domain').notNull(),
    dkimSelector: text('dkim_selector').default('lp1').notNull(),
    provider: text('provider').default('smtp').notNull(), // 'smtp' | 'resend' | 'postmark' | 'api'
    smtpHost: text('smtp_host').default('').notNull(),
    smtpPort: integer('smtp_port').default(587).notNull(),
    imapHost: text('imap_host').default('').notNull(),
    imapPort: integer('imap_port').default(993).notNull(),
    credentialsEncrypted: text('credentials_encrypted'),
    dailyCap: integer('daily_cap').default(40).notNull(),
    sentToday: integer('sent_today').default(0).notNull(),
    sentTodayDate: text('sent_today_date').default('').notNull(),
    sentTotal: integer('sent_total').default(0).notNull(),
    bouncesCount: integer('bounces_count').default(0).notNull(),
    complaintsCount: integer('complaints_count').default(0).notNull(),
    bouncePauseThresholdPct: text('bounce_pause_threshold_pct').default('5.00').notNull(),
    complaintPauseThresholdPct: text('complaint_pause_threshold_pct').default('0.30').notNull(),
    status: text('status').default('needs_dns').notNull(), // 'active' | 'paused_circuit_breaker' | 'paused_manual' | 'needs_dns'
    pauseReason: text('pause_reason').default('').notNull(),
    dnsStatusJson: jsonb('dns_status_json')
      .$type<{ spf: boolean; dkim: boolean; dmarc: boolean; mx: boolean; checkedAt?: string; error?: string }>()
      .default({ spf: false, dkim: false, dmarc: false, mx: false })
      .notNull(),
    warmupStatus: text('warmup_status').default('not_started').notNull(), // 'not_started' | 'in_progress' | 'graduated' | 'unknown'
    warmupStartedAt: timestamp('warmup_started_at', { withTimezone: true }),
    replyPausedEmailsJson: jsonb('reply_paused_emails_json').$type<string[]>().default([]).notNull(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('sending_mailboxes_ws_email_uniq').on(t.workspaceId, t.emailAddress)]
);

export const enrichmentProviders = lpV2.table(
  'enrichment_providers',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(), // 'website_crawler' | 'dns_mx' | 'apollo' | 'hunter' | 'clearbit'
    enabled: boolean('enabled').default(true).notNull(),
    priority: integer('priority').default(10).notNull(),
    apiKeyEncrypted: text('api_key_encrypted'),
    dailyLimit: integer('daily_limit').default(200).notNull(),
    usedToday: integer('used_today').default(0).notNull(),
    usedTodayDate: text('used_today_date').default('').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('enrichment_providers_ws_provider_uniq').on(t.workspaceId, t.provider)]
);

export const enrichmentJobs = lpV2.table('enrichment_jobs', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  targetType: text('target_type').notNull(), // 'prospect' | 'contact'
  targetId: uuid('target_id').notNull(),
  status: text('status').default('pending').notNull(), // 'pending' | 'running' | 'completed' | 'failed'
  stepsLogJson: jsonb('steps_log_json')
    .$type<Array<{ provider: string; status: string; found: boolean; confidence: number; detail: string }>>()
    .default([])
    .notNull(),
  resultJson: jsonb('result_json').$type<Record<string, unknown>>().default({}).notNull(),
  appliedFieldsJson: jsonb('applied_fields_json').$type<string[]>().default([]).notNull(),
  skippedManualFieldsJson: jsonb('skipped_manual_fields_json').$type<string[]>().default([]).notNull(),
  errorMessage: text('error_message'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
});

// ==========================================
// STEP 13 OF 14: Webinars, Helpdesk Ticketing & Public Knowledge Base
// ==========================================

export const webinars = lpV2.table('webinars', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  slug: text('slug').notNull().unique(),
  title: text('title').notNull(),
  description: text('description').default('').notNull(),
  mode: text('mode').default('live').notNull(), // 'live' | 'evergreen'
  roomProvider: text('room_provider').default('embed').notNull(), // 'livekit' | 'daily' | 'mux_live' | 'embed'
  embedUrl: text('embed_url').default('').notNull(),
  replayUrl: text('replay_url').default('').notNull(),
  scheduledAt: timestamp('scheduled_at', { withTimezone: true }),
  timezone: text('timezone').default('UTC').notNull(),
  durationMinutes: integer('duration_minutes').default(60).notNull(),
  hostName: text('host_name').default('').notNull(),
  status: text('status').default('draft').notNull(), // 'draft' | 'scheduled' | 'live' | 'ended' | 'replay'
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const webinarRegistrations = lpV2.table(
  'webinar_registrations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    webinarId: uuid('webinar_id')
      .notNull()
      .references(() => webinars.id, { onDelete: 'cascade' }),
    contactId: uuid('contact_id').references(() => contacts.id, { onDelete: 'set null' }),
    name: text('name').default('').notNull(),
    email: text('email').notNull(),
    phone: text('phone').default('').notNull(),
    status: text('status').default('registered').notNull(), // 'registered' | 'attended' | 'missed'
    remindersJson: jsonb('reminders_json')
      .$type<Array<{ offset: string; sendAtIso: string; channel: string }>>()
      .default([])
      .notNull(),
    attendedAt: timestamp('attended_at', { withTimezone: true }),
    watchSeconds: integer('watch_seconds').default(0).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('webinar_registrations_uniq').on(t.webinarId, t.email)]
);

export const webinarChatMessages = lpV2.table('webinar_chat_messages', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  webinarId: uuid('webinar_id')
    .notNull()
    .references(() => webinars.id, { onDelete: 'cascade' }),
  senderName: text('sender_name').default('Attendee').notNull(),
  body: text('body').notNull(),
  isQuestion: boolean('is_question').default(false).notNull(),
  isHost: boolean('is_host').default(false).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const webinarOffers = lpV2.table('webinar_offers', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  webinarId: uuid('webinar_id')
    .notNull()
    .references(() => webinars.id, { onDelete: 'cascade' }),
  title: text('title').notNull(),
  description: text('description').default('').notNull(),
  ctaLabel: text('cta_label').default('Claim Offer').notNull(),
  ctaUrl: text('cta_url').default('#').notNull(),
  showAtSeconds: integer('show_at_seconds').default(0).notNull(),
  durationSeconds: integer('duration_seconds').default(300).notNull(),
  clicksCount: integer('clicks_count').default(0).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const ticketSlaPolicies = lpV2.table(
  'ticket_sla_policies',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    priority: text('priority').notNull(), // 'low' | 'medium' | 'high' | 'urgent'
    firstResponseMinutes: integer('first_response_minutes').notNull(),
    resolutionMinutes: integer('resolution_minutes').notNull(),
    isDefault: boolean('is_default').default(true).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('ticket_sla_ws_prio_uniq').on(t.workspaceId, t.priority)]
);

export const tickets = lpV2.table('tickets', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  ticketNumber: text('ticket_number').notNull(),
  conversationId: uuid('conversation_id').references(() => conversations.id, { onDelete: 'set null' }),
  contactId: uuid('contact_id').references(() => contacts.id, { onDelete: 'set null' }),
  slaPolicyId: uuid('sla_policy_id').references(() => ticketSlaPolicies.id, { onDelete: 'set null' }),
  subject: text('subject').notNull(),
  priority: text('priority').default('medium').notNull(), // 'low' | 'medium' | 'high' | 'urgent'
  status: text('status').default('open').notNull(), // 'open' | 'pending' | 'waiting' | 'resolved' | 'closed'
  assigneeUserId: uuid('assignee_user_id').references(() => users.id, { onDelete: 'set null' }),
  firstResponseDueAt: timestamp('first_response_due_at', { withTimezone: true }),
  resolutionDueAt: timestamp('resolution_due_at', { withTimezone: true }),
  firstResponseAt: timestamp('first_response_at', { withTimezone: true }),
  resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  closedAt: timestamp('closed_at', { withTimezone: true }),
  csatToken: text('csat_token').unique(),
  csatScore: integer('csat_score'),
  csatComment: text('csat_comment').default('').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const ticketMessages = lpV2.table('ticket_messages', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  ticketId: uuid('ticket_id')
    .notNull()
    .references(() => tickets.id, { onDelete: 'cascade' }),
  senderType: text('sender_type').default('agent').notNull(), // 'customer' | 'agent' | 'system'
  senderName: text('sender_name').default('').notNull(),
  body: text('body').notNull(),
  isInternal: boolean('is_internal').default(false).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const kbCollections = lpV2.table(
  'kb_collections',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    slug: text('slug').notNull(),
    description: text('description').default('').notNull(),
    position: integer('position').default(0).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('kb_collections_ws_slug_uniq').on(t.workspaceId, t.slug)]
);

export const kbArticles = lpV2.table('kb_articles', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  collectionId: uuid('collection_id').references(() => kbCollections.id, { onDelete: 'set null' }),
  title: text('title').notNull(),
  slug: text('slug').notNull().unique(),
  bodyMarkdown: text('body_markdown').default('').notNull(),
  excerpt: text('excerpt').default('').notNull(),
  seoTitle: text('seo_title').default('').notNull(),
  seoDescription: text('seo_description').default('').notNull(),
  tagsJson: jsonb('tags_json').$type<string[]>().default([]).notNull(),
  status: text('status').default('draft').notNull(), // 'draft' | 'published'
  aiSourceId: uuid('ai_source_id').references(() => aiKnowledgeSources.id, { onDelete: 'set null' }),
  helpfulYes: integer('helpful_yes').default(0).notNull(),
  helpfulNo: integer('helpful_no').default(0).notNull(),
  viewsCount: integer('views_count').default(0).notNull(),
  publishedAt: timestamp('published_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const kbFeedback = lpV2.table('kb_feedback', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  articleId: uuid('article_id')
    .notNull()
    .references(() => kbArticles.id, { onDelete: 'cascade' }),
  helpful: boolean('helpful').notNull(),
  comment: text('comment').default('').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// ==========================================
// STEP 14 OF 14: Enterprise & Agency Closure
// ==========================================

export const localListingsProfiles = lpV2.table('local_listings_profiles', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .unique()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  businessName: text('business_name').default('').notNull(),
  address: text('address').default('').notNull(),
  phone: text('phone').default('').notNull(),
  website: text('website').default('').notNull(),
  hoursJson: jsonb('hours_json').$type<Record<string, string>>().default({}).notNull(),
  provider: text('provider').default('manual').notNull(), // 'yext' | 'data_axle' | 'manual'
  apiKeyEncrypted: text('api_key_encrypted'),
  syncStatus: text('sync_status').default('manual_pending').notNull(),
  listingsJson: jsonb('listings_json')
    .$type<Array<{ directory: string; status: string; foundName?: string; foundAddress?: string; foundPhone?: string; note?: string; lastCheckedAt?: string }>>()
    .default([])
    .notNull(),
  lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const seoAudits = lpV2.table('seo_audits', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  domain: text('domain').notNull(),
  status: text('status').default('pending').notNull(), // 'pending' | 'completed' | 'failed'
  pagesCrawled: integer('pages_crawled').default(0).notNull(),
  issuesCount: integer('issues_count').default(0).notNull(),
  robotsOk: boolean('robots_ok').default(false).notNull(),
  sitemapOk: boolean('sitemap_ok').default(false).notNull(),
  issuesJson: jsonb('issues_json')
    .$type<Array<{ url: string; severity: string; code: string; message: string; fix: string }>>()
    .default([])
    .notNull(),
  scoreHintsJson: jsonb('score_hints_json').$type<Record<string, unknown>>().default({}).notNull(),
  errorMessage: text('error_message'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
});

export const userSecurityFactors = lpV2.table(
  'user_security_factors',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    totpEnabled: boolean('totp_enabled').default(false).notNull(),
    totpSecretEncrypted: text('totp_secret_encrypted'),
    recoveryCodesHashesJson: jsonb('recovery_codes_hashes_json').$type<string[]>().default([]).notNull(),
    passkeysJson: jsonb('passkeys_json')
      .$type<Array<{ credentialId: string; publicKey: string; label: string; createdAt: string }>>()
      .default([])
      .notNull(),
    require2faWorkspace: boolean('require_2fa_workspace').default(false).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('user_security_factors_ws_user_uniq').on(t.workspaceId, t.userId)]
);

export const ssoConnections = lpV2.table('sso_connections', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .unique()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  provider: text('provider').default('native_saml').notNull(), // 'workos' | 'native_saml'
  idpEntityId: text('idp_entity_id').default('').notNull(),
  idpSsoUrl: text('idp_sso_url').default('').notNull(),
  idpCertPem: text('idp_cert_pem').default('').notNull(),
  scimTokenHash: text('scim_token_hash'),
  enforced: boolean('enforced').default(false).notNull(),
  enabled: boolean('enabled').default(false).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const integrationConnections = lpV2.table(
  'integration_connections',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(), // 'slack' | 'quickbooks' | 'xero'
    webhookUrlEncrypted: text('webhook_url_encrypted'),
    credentialsEncrypted: text('credentials_encrypted'),
    eventsJson: jsonb('events_json').$type<string[]>().default(['new_lead', 'won_deal', 'ticket_breach']).notNull(),
    enabled: boolean('enabled').default(false).notNull(),
    lastStatus: text('last_status').default('unconfigured').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('integration_connections_ws_prov_uniq').on(t.workspaceId, t.provider)]
);

export const workspaceLocaleSettings = lpV2.table('workspace_locale_settings', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .unique()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  defaultLocale: text('default_locale').default('en').notNull(), // 'en' | 'hi' | 'es' | 'ar'
  rtlEnabled: boolean('rtl_enabled').default(false).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

// ==========================================
// Legal Social Lead Discovery & Public Business Footprint
// ==========================================

export const signalMonitors = lpV2.table('signal_monitors', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  keywordsJson: jsonb('keywords_json').$type<string[]>().default([]).notNull(),
  hashtagsJson: jsonb('hashtags_json').$type<string[]>().default([]).notNull(),
  excludedTermsJson: jsonb('excluded_terms_json').$type<string[]>().default([]).notNull(),
  locationsJson: jsonb('locations_json').$type<string[]>().default([]).notNull(),
  enabledSourcesJson: jsonb('enabled_sources_json').$type<string[]>().default(['hackernews']).notNull(),
  schedule: text('schedule').default('manual').notNull(), // 'manual' | 'hourly' | 'daily'
  active: boolean('active').default(true).notNull(),
  lastRunAt: timestamp('last_run_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const intentSignals = lpV2.table(
  'intent_signals',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    monitorId: uuid('monitor_id').references(() => signalMonitors.id, { onDelete: 'set null' }),
    sourcePlatform: text('source_platform').notNull(),
    sourceMethod: text('source_method').notNull(), // 'official_api' | 'ad_library' | 'hashtag_api' | 'connected_page' | 'licensed_search'
    externalId: text('external_id').notNull(),
    authorHandle: text('author_handle').default('').notNull(),
    sourceUrl: text('source_url').default('').notNull(),
    snippet: text('snippet').default('').notNull(),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    matchedKeywordsJson: jsonb('matched_keywords_json').$type<string[]>().default([]).notNull(),
    aiIntentScore: integer('ai_intent_score'),
    aiIntentLabel: text('ai_intent_label'), // 'high_intent' | 'medium' | 'noise' | 'competitor'
    aiReason: text('ai_reason').default('').notNull(),
    aiDraftOutreach: text('ai_draft_outreach').default('').notNull(),
    status: text('status').default('new').notNull(), // 'new' | 'saved' | 'dismissed' | 'promoted'
    linkedProspectId: uuid('linked_prospect_id').references(() => prospects.id, { onDelete: 'set null' }),
    linkedContactId: uuid('linked_contact_id').references(() => contacts.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('intent_signals_ws_platform_ext_uniq').on(t.workspaceId, t.sourcePlatform, t.externalId)]
);

export const socialHashtagQuota = lpV2.table(
  'social_hashtag_quota',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    igUserId: text('ig_user_id').notNull(),
    hashtag: text('hashtag').notNull(),
    firstUsedAt: timestamp('first_used_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('social_hashtag_quota_ws_ig_tag_uniq').on(t.workspaceId, t.igUserId, t.hashtag)]
);

export const businessFootprints = lpV2.table(
  'business_footprints',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    entityType: text('entity_type').notNull(), // 'prospect' | 'contact' | 'company'
    entityId: uuid('entity_id').notNull(),
    canonicalDomain: text('canonical_domain').default('').notNull(),
    publicProfilesJson: jsonb('public_profiles_json')
      .$type<Array<{ platform: string; url: string; handle: string; sourceUrl: string; fetchedAt: string }>>()
      .default([])
      .notNull(),
    activeAdsCount: integer('active_ads_count').default(0).notNull(),
    techStackJson: jsonb('tech_stack_json').$type<string[]>().default([]).notNull(),
    publicContactsJson: jsonb('public_contacts_json')
      .$type<Array<{ kind: 'email' | 'phone'; value: string; mxStatus?: string; sourceUrl: string }>>()
      .default([])
      .notNull(),
    companySignalsJson: jsonb('company_signals_json')
      .$type<Array<{ type: string; summary: string; sourceUrl?: string; fetchedAt: string }>>()
      .default([])
      .notNull(),
    aiSummary: text('ai_summary').default('').notNull(),
    aiIcebreaker: text('ai_icebreaker').default('').notNull(),
    lastEnrichedAt: timestamp('last_enriched_at', { withTimezone: true }),
    optOutFlag: boolean('opt_out_flag').default(false).notNull(),
    optedOutAt: timestamp('opted_out_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('business_footprints_ws_entity_uniq').on(t.workspaceId, t.entityType, t.entityId)]
);

export const footprintSourcesLog = lpV2.table('footprint_sources_log', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  entityType: text('entity_type').notNull(), // 'prospect' | 'contact' | 'company'
  entityId: uuid('entity_id').notNull(),
  field: text('field').notNull(),
  valuePreview: text('value_preview').default('').notNull(),
  sourceProvider: text('source_provider').notNull(),
  sourceUrl: text('source_url').default('').notNull(),
  confidence: text('confidence').default('0.00').notNull(),
  legalBasis: text('legal_basis').notNull(), // 'official_api' | 'ad_library' | 'public_business_info' | 'licensed_provider'
  fetchedAt: timestamp('fetched_at', { withTimezone: true }).defaultNow().notNull(),
});
