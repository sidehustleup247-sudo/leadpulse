import { and, eq, isNull, sql } from 'drizzle-orm';
import type { LeadPulseDb } from '../db/index.js';
import {
  contacts,
  legacyLeads,
  pipelines,
  pipelineStages,
  scoringRules,
  tags,
} from '../db/schema.js';
import { DEFAULT_SCORING_RULES } from './scoring.js';
import { normalizeEmail, normalizePhoneE164, splitFullName } from './normalize.js';

const DEFAULT_STAGES = [
  { name: 'New', position: 0, winProbability: 10, rottenAfterDays: 7, color: '#64748b' },
  { name: 'Contacted', position: 1, winProbability: 25, rottenAfterDays: 10, color: '#2563eb' },
  { name: 'Qualified', position: 2, winProbability: 50, rottenAfterDays: 14, color: '#7c3aed' },
  { name: 'Proposal', position: 3, winProbability: 75, rottenAfterDays: 14, color: '#d97706' },
  { name: 'Won', position: 4, winProbability: 100, rottenAfterDays: 365, color: '#059669' },
  { name: 'Lost', position: 5, winProbability: 0, rottenAfterDays: 365, color: '#dc2626' },
];

const DEFAULT_TAGS = [
  { name: 'Inbound', color: '#2563eb' },
  { name: 'Outbound', color: '#059669' },
  { name: 'Hot Lead', color: '#dc2626' },
  { name: 'No Website', color: '#d97706' },
];

/**
 * Idempotently seeds default CRM pipeline, stages, scoring rules, starter tags,
 * and imports any legacy_leads rows that do not yet exist in lp_v2.contacts.
 */
export async function ensureWorkspaceCrmDefaults(tx: LeadPulseDb, workspaceId: string) {
  // Fast lock-free sequential check when workspace is already bootstrapped
  const hasPipeline = await tx
    .select({ id: pipelines.id })
    .from(pipelines)
    .where(and(eq(pipelines.workspaceId, workspaceId), isNull(pipelines.deletedAt)))
    .limit(1);
  if (hasPipeline.length > 0) {
    const hasRules = await tx
      .select({ id: scoringRules.id })
      .from(scoringRules)
      .where(eq(scoringRules.workspaceId, workspaceId))
      .limit(1);
    if (hasRules.length > 0) {
      return;
    }
  }

  // Serialize first-time seeding per workspace so concurrent requests never insert duplicate pipelines or scoring rules
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${workspaceId}))`);

  // 1. Default Sales Pipeline + 6 Stages
  const existingPipelines = await tx
    .select({ id: pipelines.id })
    .from(pipelines)
    .where(and(eq(pipelines.workspaceId, workspaceId), isNull(pipelines.deletedAt)))
    .limit(1);

  if (existingPipelines.length === 0) {
    const [pl] = await tx
      .insert(pipelines)
      .values({ workspaceId, name: 'Sales Pipeline', isDefault: true })
      .returning();
    await tx.insert(pipelineStages).values(
      DEFAULT_STAGES.map((s) => ({
        workspaceId,
        pipelineId: pl.id,
        name: s.name,
        position: s.position,
        winProbability: s.winProbability,
        rottenAfterDays: s.rottenAfterDays,
        color: s.color,
      }))
    );
  }

  // 2. Default Scoring Rules
  const existingRules = await tx
    .select({ id: scoringRules.id })
    .from(scoringRules)
    .where(eq(scoringRules.workspaceId, workspaceId))
    .limit(1);

  if (existingRules.length === 0) {
    await tx.insert(scoringRules).values(
      DEFAULT_SCORING_RULES.map((r) => ({
        workspaceId,
        name: r.name,
        ruleKind: r.ruleKind,
        conditionJson: r.conditionJson,
        points: r.points,
        isActive: r.isActive,
        priority: r.priority,
      }))
    );
  }

  // 3. Starter Tags (safe ON CONFLICT DO NOTHING)
  for (const t of DEFAULT_TAGS) {
    await tx
      .insert(tags)
      .values({ workspaceId, name: t.name, color: t.color })
      .onConflictDoNothing();
  }

  // 4. Sync any legacy_leads into contacts once (tracked by custom_fields_json.__legacyId)
  const existingLegacyLeads = await tx
    .select()
    .from(legacyLeads)
    .where(and(eq(legacyLeads.workspaceId, workspaceId), isNull(legacyLeads.deletedAt)));

  if (existingLegacyLeads.length > 0) {
    const currentContacts = await tx
      .select({ customFieldsJson: contacts.customFieldsJson })
      .from(contacts)
      .where(and(eq(contacts.workspaceId, workspaceId), isNull(contacts.deletedAt)));
    const syncedIds = new Set(
      currentContacts
        .map((c) => String((c.customFieldsJson as Record<string, unknown>)?.__legacyId || ''))
        .filter(Boolean)
    );

    for (const ll of existingLegacyLeads) {
      if (syncedIds.has(ll.legacyId)) continue;
      const parts = splitFullName(ll.name);
      await tx.insert(contacts).values({
        workspaceId,
        firstName: parts.firstName,
        lastName: parts.lastName,
        fullName: parts.fullName,
        email: normalizeEmail(ll.email),
        phoneRaw: ll.phone || '',
        phoneE164: normalizePhoneE164(ll.phone),
        source: ll.source || 'Inbound Funnel',
        category: ll.category || 'General',
        status: ll.status || 'New',
        leadScore: Math.max(0, Math.min(100, ll.score ?? 75)),
        notes: ll.notes || '',
        customFieldsJson: {
          __legacyId: ll.legacyId,
          ...(ll.company ? { legacyCompany: ll.company } : {}),
          ...(ll.website ? { website: ll.website } : {}),
          ...(ll.address ? { address: ll.address } : {}),
        },
        createdAt: ll.createdAt,
        lastActivityAt: ll.updatedAt,
      });
    }
  }
}
