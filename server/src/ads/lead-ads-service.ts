import crypto from 'node:crypto';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { withTenantDb } from '../db/index.js';
import {
  activities,
  adLeadEvents,
  contacts,
  contactTags,
  leadAdMappings,
  opportunities,
  pipelines,
  pipelineStages,
  tags,
} from '../db/schema.js';
import { domainEvents } from '../events.js';
import { ensureWorkspaceCrmDefaults } from '../crm/bootstrap.js';
import { normalizeEmail, normalizePhoneE164, splitFullName } from '../crm/normalize.js';
import { verifyMetaWebhookSignature } from '../whatsapp/service.js';

export type AdsProvider = 'meta_ads' | 'google_ads';
export { verifyMetaWebhookSignature };

export class AdNotConfiguredError extends Error {
  readonly code = 'AD_NOT_CONFIGURED';
  constructor(message: string) {
    super(message);
    this.name = 'AdNotConfiguredError';
  }
}

export function hashGoogleWebhookKey(rawKey: string): string {
  return crypto.createHash('sha256').update(String(rawKey || ''), 'utf8').digest('hex');
}

export function verifyGoogleAdsWebhookKey(providedKey: string | undefined, expectedHash: string | null | undefined): boolean {
  if (!providedKey || !expectedHash) return false;
  const actual = hashGoogleWebhookKey(providedKey);
  if (actual.length !== expectedHash.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(expectedHash));
  } catch {
    return false;
  }
}

/**
 * Normalizes and SHA-256 hashes email or phone per Meta Custom Audiences / Google Customer Match specs.
 */
export function sha256AudienceHash(raw: string | null | undefined, kind: 'email' | 'phone'): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  const norm =
    kind === 'email'
      ? s.toLowerCase().replace(/\s+/g, '')
      : s.replace(/\D+/g, '');
  if (!norm) return '';
  return crypto.createHash('sha256').update(norm, 'utf8').digest('hex');
}

export interface AudienceContactCandidate {
  id?: string;
  email?: string | null;
  phoneE164?: string | null;
  dndEmail?: boolean | null;
  dndSms?: boolean | null;
}

/**
 * Builds Meta Custom Audience / Google Customer Match hashed identifier sets
 * while STRICTLY excluding opted-out / DND contacts!
 */
export function buildHashedAudiencePayload(
  contactsList: AudienceContactCandidate[],
  provider: AdsProvider
) {
  const emailSet = new Set<string>();
  const phoneSet = new Set<string>();
  let skippedDndCount = 0;
  let exportedCount = 0;

  for (const c of contactsList) {
    const emailAllowed = Boolean(c.email && !c.dndEmail);
    const phoneAllowed = Boolean(c.phoneE164 && !c.dndSms);
    const hadAnyContactInfo = Boolean(c.email || c.phoneE164);

    if (!emailAllowed && !phoneAllowed) {
      if (hadAnyContactInfo && (c.dndEmail || c.dndSms)) skippedDndCount += 1;
      continue;
    }

    let addedForContact = false;
    if (emailAllowed) {
      const h = sha256AudienceHash(c.email, 'email');
      if (h) {
        emailSet.add(h);
        addedForContact = true;
      }
    }
    if (phoneAllowed) {
      const h = sha256AudienceHash(c.phoneE164, 'phone');
      if (h) {
        phoneSet.add(h);
        addedForContact = true;
      }
    }
    if (addedForContact) exportedCount += 1;
  }

  const hashedEmails = Array.from(emailSet);
  const hashedPhones = Array.from(phoneSet);

  if (provider === 'meta_ads') {
    const data: Array<[string, string]> = [];
    for (const em of hashedEmails) data.push([em, '']);
    for (const ph of hashedPhones) data.push(['', ph]);
    return {
      provider,
      hashedEmails,
      hashedPhones,
      skippedDndCount,
      exportedCount,
      payload: {
        schema: ['EMAIL', 'PHONE'],
        data,
      },
    };
  }

  return {
    provider,
    hashedEmails,
    hashedPhones,
    skippedDndCount,
    exportedCount,
    payload: {
      operations: [
        ...hashedEmails.map((hashedEmail) => ({ create: { userIdentifiers: [{ hashedEmail }] } })),
        ...hashedPhones.map((hashedPhoneNumber) => ({ create: { userIdentifiers: [{ hashedPhoneNumber }] } })),
      ],
    },
  };
}

export interface ParsedMetaLeadgenEvent {
  pageId: string;
  leadgenId: string;
  formId: string;
  adId: string;
  adgroupId: string;
  createdTime?: number;
}

export function extractMetaLeadgenEvents(payload: Record<string, any>): ParsedMetaLeadgenEvent[] {
  const out: ParsedMetaLeadgenEvent[] = [];
  if (String(payload?.object || '').toLowerCase() !== 'page') return out;
  for (const entry of Array.isArray(payload?.entry) ? payload.entry : []) {
    const pageId = String(entry?.id || '');
    for (const ch of Array.isArray(entry?.changes) ? entry.changes : []) {
      if (String(ch?.field || '') !== 'leadgen') continue;
      const v = ch?.value || {};
      const leadgenId = String(v.leadgen_id || '');
      if (!leadgenId) continue;
      out.push({
        pageId: String(v.page_id || pageId),
        leadgenId,
        formId: String(v.form_id || ''),
        adId: String(v.ad_id || ''),
        adgroupId: String(v.adgroup_id || ''),
        createdTime: Number(v.created_time) > 0 ? Number(v.created_time) : undefined,
      });
    }
  }
  return out;
}

export interface MappedAdLead {
  fullName: string;
  firstName: string;
  lastName: string;
  email: string;
  phoneRaw: string;
  phoneE164: string | null;
  company: string;
  notes: string;
  customFields: Record<string, string>;
}

export function mapExternalLeadFields(
  rawFields: Record<string, string>,
  fieldMap: Record<string, string> = {}
): MappedAdLead {
  const mapped: Record<string, string> = {};
  const customFields: Record<string, string> = {};

  for (const [rawKey, rawVal] of Object.entries(rawFields)) {
    const val = String(rawVal || '').trim();
    if (!val) continue;
    const keyLower = rawKey.toLowerCase();
    const target = fieldMap[rawKey] || fieldMap[keyLower] || '';
    if (target) {
      if (target.startsWith('custom.')) customFields[target.slice(7)] = val;
      else mapped[target] = val;
      continue;
    }
    if (['full_name', 'fullname', 'name'].includes(keyLower)) mapped.fullName = val;
    else if (['first_name', 'firstname'].includes(keyLower)) mapped.firstName = val;
    else if (['last_name', 'lastname'].includes(keyLower)) mapped.lastName = val;
    else if (['email', 'work_email', 'email_address'].includes(keyLower)) mapped.email = val;
    else if (['phone_number', 'phone', 'mobile', 'tel'].includes(keyLower)) mapped.phone = val;
    else if (['company_name', 'company', 'business_name'].includes(keyLower)) mapped.company = val;
    else customFields[rawKey] = val;
  }

  const composedName =
    mapped.fullName ||
    [mapped.firstName, mapped.lastName].filter(Boolean).join(' ') ||
    mapped.email ||
    'Ad Lead';
  const sp = splitFullName(composedName);
  const email = mapped.email ? normalizeEmail(mapped.email) : '';
  const phoneRaw = mapped.phone || '';
  const phoneE164 = phoneRaw ? normalizePhoneE164(phoneRaw) : null;

  return {
    fullName: sp.fullName,
    firstName: mapped.firstName || sp.firstName,
    lastName: mapped.lastName || sp.lastName,
    email,
    phoneRaw,
    phoneE164,
    company: mapped.company || '',
    notes: mapped.notes || '',
    customFields,
  };
}

let fetchOverrideForTests: typeof fetch | null = null;
export function setAdsFetchForTests(fn: typeof fetch | null) {
  fetchOverrideForTests = fn;
}
const activeFetch = () => fetchOverrideForTests ?? globalThis.fetch;

export async function fetchMetaLeadDetails(params: {
  leadgenId: string;
  accessToken: string;
  apiVersion?: string;
}): Promise<{ formId: string; fields: Record<string, string> }> {
  if (!params.accessToken) throw new AdNotConfiguredError('Meta access token missing for Lead Ads fetch.');
  const ver = params.apiVersion || process.env.META_GRAPH_API_VERSION || 'v21.0';
  const url = `https://graph.facebook.com/${encodeURIComponent(ver)}/${encodeURIComponent(params.leadgenId)}?fields=id,created_time,ad_id,form_id,field_data`;
  const res = await activeFetch()(url, {
    headers: { Authorization: `Bearer ${params.accessToken}` },
  });
  const data = (await res.json().catch(() => ({}))) as {
    form_id?: string;
    field_data?: Array<{ name?: string; values?: string[] }>;
    error?: { message?: string };
  };
  if (!res.ok) throw new Error(data?.error?.message || `Meta leadgen fetch failed (HTTP ${res.status})`);
  const fields: Record<string, string> = {};
  for (const item of data.field_data || []) {
    if (item.name && Array.isArray(item.values) && item.values[0] !== undefined) {
      fields[item.name] = String(item.values[0]);
    }
  }
  return { formId: String(data.form_id || ''), fields };
}

export async function publishCampaignToProvider(params: {
  provider: AdsProvider;
  externalAccountId: string;
  accessToken: string;
  name: string;
  objective: string;
  dailyBudgetCents: number;
  apiVersion?: string;
}): Promise<{ externalCampaignId: string }> {
  if (!params.accessToken || !params.externalAccountId) {
    throw new AdNotConfiguredError(`Connect an active ${params.provider} account with OAuth token before publishing live.`);
  }
  if (params.provider === 'meta_ads') {
    const ver = params.apiVersion || process.env.META_GRAPH_API_VERSION || 'v21.0';
    const actId = params.externalAccountId.startsWith('act_') ? params.externalAccountId : `act_${params.externalAccountId}`;
    const objMap: Record<string, string> = {
      leads: 'OUTCOME_LEADS',
      conversions: 'OUTCOME_SALES',
      traffic: 'OUTCOME_TRAFFIC',
      awareness: 'OUTCOME_AWARENESS',
    };
    const res = await activeFetch()(`https://graph.facebook.com/${encodeURIComponent(ver)}/${encodeURIComponent(actId)}/campaigns`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${params.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: params.name,
        objective: objMap[params.objective] || 'OUTCOME_LEADS',
        status: 'ACTIVE',
        daily_budget: String(params.dailyBudgetCents),
        special_ad_categories: [],
      }),
    });
    const data = (await res.json().catch(() => ({}))) as { id?: string; error?: { message?: string } };
    if (!res.ok || !data.id) throw new Error(data?.error?.message || `Meta campaign publish failed (HTTP ${res.status})`);
    return { externalCampaignId: String(data.id) };
  }

  throw new AdNotConfiguredError('Google Ads live campaign creation requires Google Ads Developer Token + Customer Match OAuth approval.');
}

export async function setCampaignStatusOnProvider(params: {
  provider: AdsProvider;
  externalCampaignId: string;
  accessToken: string;
  status: 'active' | 'paused';
  apiVersion?: string;
}): Promise<void> {
  if (!params.externalCampaignId || !params.accessToken) return;
  if (params.provider === 'meta_ads') {
    const ver = params.apiVersion || process.env.META_GRAPH_API_VERSION || 'v21.0';
    const res = await activeFetch()(`https://graph.facebook.com/${encodeURIComponent(ver)}/${encodeURIComponent(params.externalCampaignId)}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${params.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: params.status === 'active' ? 'ACTIVE' : 'PAUSED' }),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
      throw new Error(data?.error?.message || `Meta status update failed (HTTP ${res.status})`);
    }
    return;
  }
  throw new AdNotConfiguredError('Google Ads live status toggle requires Google Ads Developer Token + OAuth approval.');
}

export async function syncCustomAudienceToProvider(params: {
  provider: AdsProvider;
  externalAudienceId: string;
  accessToken: string;
  contactsList: AudienceContactCandidate[];
  apiVersion?: string;
}) {
  const built = buildHashedAudiencePayload(params.contactsList, params.provider);
  if (!params.accessToken || !params.externalAudienceId) {
    throw new AdNotConfiguredError(`Provide an active ${params.provider} access token and external audience ID.`);
  }
  if (built.exportedCount === 0) {
    return { ...built, uploaded: false, reason: 'No eligible non-DND contacts with email or phone.' };
  }

  if (params.provider === 'meta_ads') {
    const ver = params.apiVersion || process.env.META_GRAPH_API_VERSION || 'v21.0';
    const res = await activeFetch()(`https://graph.facebook.com/${encodeURIComponent(ver)}/${encodeURIComponent(params.externalAudienceId)}/users`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${params.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ payload: built.payload }),
    });
    const data = (await res.json().catch(() => ({}))) as { num_received?: number; error?: { message?: string } };
    if (!res.ok) throw new Error(data?.error?.message || `Meta Custom Audience sync failed (HTTP ${res.status})`);
    return { ...built, uploaded: true, receivedCount: data.num_received ?? built.exportedCount };
  }

  throw new AdNotConfiguredError('Google Customer Match upload requires Google Ads Developer Token + OAuth approval.');
}

/**
 * Idempotently records an instant ad lead, upserts Contact, applies tags, creates Opportunity,
 * and emits `ad_lead.received` to Workflows within seconds.
 */
export async function processNormalizedAdLead(params: {
  actorUserId: string;
  workspaceId: string;
  provider: AdsProvider;
  externalLeadId: string;
  externalFormId: string;
  rawFields: Record<string, string>;
  metadata?: Record<string, unknown>;
}) {
  const result = await withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, async (tx) => {
    // 1. Idempotency claim: duplicate webhook deliveries are silently skipped!
    const claimed = await tx
      .insert(adLeadEvents)
      .values({
        workspaceId: params.workspaceId,
        provider: params.provider,
        externalLeadId: params.externalLeadId,
        externalFormId: params.externalFormId,
        status: 'processed',
        payloadJson: { rawFields: params.rawFields, ...(params.metadata || {}) },
      })
      .onConflictDoNothing({
        target: [adLeadEvents.workspaceId, adLeadEvents.provider, adLeadEvents.externalLeadId],
      })
      .returning();

    if (claimed.length === 0) {
      return { duplicate: true as const };
    }

    await ensureWorkspaceCrmDefaults(tx, params.workspaceId);

    const [mapping] = params.externalFormId
      ? await tx
          .select()
          .from(leadAdMappings)
          .where(
            and(
              eq(leadAdMappings.workspaceId, params.workspaceId),
              eq(leadAdMappings.provider, params.provider),
              eq(leadAdMappings.externalFormId, params.externalFormId),
              eq(leadAdMappings.isActive, true)
            )
          )
          .limit(1)
      : [undefined];

    const mapped = mapExternalLeadFields(params.rawFields, mapping?.fieldMapJson || {});

    let contact: typeof contacts.$inferSelect | undefined;
    if (mapped.email) {
      [contact] = await tx
        .select()
        .from(contacts)
        .where(and(eq(contacts.workspaceId, params.workspaceId), eq(contacts.email, mapped.email), isNull(contacts.deletedAt)))
        .limit(1);
    }
    if (!contact && mapped.phoneE164) {
      [contact] = await tx
        .select()
        .from(contacts)
        .where(and(eq(contacts.workspaceId, params.workspaceId), eq(contacts.phoneE164, mapped.phoneE164), isNull(contacts.deletedAt)))
        .limit(1);
    }
    if (!contact) {
      [contact] = await tx
        .insert(contacts)
        .values({
          workspaceId: params.workspaceId,
          firstName: mapped.firstName,
          lastName: mapped.lastName,
          fullName: mapped.fullName,
          email: mapped.email,
          phoneRaw: mapped.phoneRaw,
          phoneE164: mapped.phoneE164,
          source: params.provider === 'meta_ads' ? 'Meta Lead Ad' : 'Google Lead Form',
          status: 'New',
          notes: mapped.notes,
          customFieldsJson: {
            ...mapped.customFields,
            ad_form_id: params.externalFormId,
            ad_lead_id: params.externalLeadId,
          },
          lastActivityAt: new Date(),
        })
        .returning();
    }

    // Apply mapped tags
    for (const tagName of mapping?.tagsJson || []) {
      const clean = String(tagName || '').trim();
      if (!clean) continue;
      let [tRow] = await tx
        .select()
        .from(tags)
        .where(and(eq(tags.workspaceId, params.workspaceId), sql`lower(${tags.name}) = ${clean.toLowerCase()}`))
        .limit(1);
      if (!tRow) [tRow] = await tx.insert(tags).values({ workspaceId: params.workspaceId, name: clean, color: '#B45023' }).returning();
      await tx.insert(contactTags).values({ workspaceId: params.workspaceId, contactId: contact.id, tagId: tRow.id }).onConflictDoNothing();
    }

    // Create Opportunity in mapped pipeline/stage (or workspace default)
    let pipelineId = mapping?.pipelineId || null;
    let stageId = mapping?.stageId || null;
    if (!pipelineId || !stageId) {
      const [pl] = await tx.select().from(pipelines).where(and(eq(pipelines.workspaceId, params.workspaceId), isNull(pipelines.deletedAt))).orderBy(desc(pipelines.isDefault)).limit(1);
      if (pl) {
        pipelineId = pipelineId || pl.id;
        const [st] = await tx.select().from(pipelineStages).where(eq(pipelineStages.pipelineId, pipelineId)).orderBy(pipelineStages.position).limit(1);
        stageId = stageId || st?.id || null;
      }
    }

    let oppId: string | null = null;
    if (pipelineId && stageId) {
      const [opp] = await tx
        .insert(opportunities)
        .values({
          workspaceId: params.workspaceId,
          pipelineId,
          stageId,
          contactId: contact.id,
          title: `${mapped.fullName} — ${params.provider === 'meta_ads' ? 'Meta Lead Ad' : 'Google Lead Form'}`,
          status: 'open',
        })
        .returning({ id: opportunities.id });
      oppId = opp.id;
    }

    await tx
      .update(adLeadEvents)
      .set({ contactId: contact.id, opportunityId: oppId })
      .where(eq(adLeadEvents.id, claimed[0].id));

    await tx.insert(activities).values({
      workspaceId: params.workspaceId,
      contactId: contact.id,
      activityType: 'note',
      summary: `Instant ${params.provider === 'meta_ads' ? 'Meta Lead Ad' : 'Google Lead Form'} received (form ${params.externalFormId || 'unmapped'}).`,
      payloadJson: { externalLeadId: params.externalLeadId, opportunityId: oppId, provider: params.provider },
    });

    return { duplicate: false as const, eventId: claimed[0].id, contactId: contact.id, opportunityId: oppId };
  });

  if (!result.duplicate) {
    await domainEvents.emit({
      type: 'ad_lead.received',
      workspaceId: params.workspaceId,
      actorUserId: params.actorUserId,
      entityType: 'contact',
      entityId: result.contactId,
      payload: {
        provider: params.provider,
        externalLeadId: params.externalLeadId,
        externalFormId: params.externalFormId,
        opportunityId: result.opportunityId,
      },
    });
  }

  return result;
}
