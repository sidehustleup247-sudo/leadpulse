import crypto from 'node:crypto';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { withTenantDb } from '../db/index.js';
import {
  calendars,
  customFieldDefs,
  emailTemplates,
  forms,
  funnels,
  funnelSteps,
  pages,
  pipelines,
  pipelineStages,
  snapshotImports,
  snapshots,
  snippets,
  tags,
  workflows,
} from '../db/schema.js';
import { slugify } from '../validation.js';

export type SnapshotConflictStrategy = 'skip' | 'overwrite' | 'duplicate';

export interface SnapshotBundle {
  schemaVersion: number;
  exportedAt: string;
  niche: string;
  funnels: Array<Record<string, unknown>>;
  funnelSteps: Array<Record<string, unknown>>;
  pages: Array<Record<string, unknown>>;
  forms: Array<Record<string, unknown>>;
  pipelines: Array<Record<string, unknown>>;
  pipelineStages: Array<Record<string, unknown>>;
  tags: Array<Record<string, unknown>>;
  customFieldDefs: Array<Record<string, unknown>>;
  emailTemplates: Array<Record<string, unknown>>;
  smsSnippets: Array<Record<string, unknown>>;
  workflows: Array<Record<string, unknown>>;
  calendars: Array<Record<string, unknown>>;
}

export function hashSnapshotBundle(bundle: SnapshotBundle): string {
  return crypto.createHash('sha256').update(JSON.stringify(bundle)).digest('hex');
}

export async function exportWorkspaceSnapshot(params: {
  userId: string;
  workspaceId: string;
  agencyId: string;
  name: string;
  niche: string;
  description?: string;
  versionNumber?: number;
}) {
  const bundle = await withTenantDb({ userId: params.userId, workspaceId: params.workspaceId }, async (tx) => {
    const fRows = await tx.select().from(funnels).where(and(eq(funnels.workspaceId, params.workspaceId), isNull(funnels.deletedAt)));
    const fsRows = await tx.select().from(funnelSteps).where(and(eq(funnelSteps.workspaceId, params.workspaceId), isNull(funnelSteps.deletedAt)));
    const pgRows = await tx.select().from(pages).where(and(eq(pages.workspaceId, params.workspaceId), isNull(pages.deletedAt)));
    const formRows = await tx.select().from(forms).where(and(eq(forms.workspaceId, params.workspaceId), isNull(forms.deletedAt)));
    const plRows = await tx.select().from(pipelines).where(and(eq(pipelines.workspaceId, params.workspaceId), isNull(pipelines.deletedAt)));
    const psRows = await tx.select().from(pipelineStages).where(eq(pipelineStages.workspaceId, params.workspaceId)).orderBy(asc(pipelineStages.position));
    const tagRows = await tx.select().from(tags).where(eq(tags.workspaceId, params.workspaceId));
    const cfRows = await tx.select().from(customFieldDefs).where(eq(customFieldDefs.workspaceId, params.workspaceId));
    const etRows = await tx.select().from(emailTemplates).where(and(eq(emailTemplates.workspaceId, params.workspaceId), isNull(emailTemplates.deletedAt)));
    const snRows = await tx.select().from(snippets).where(eq(snippets.workspaceId, params.workspaceId));
    const wfRows = await tx.select().from(workflows).where(and(eq(workflows.workspaceId, params.workspaceId), isNull(workflows.deletedAt)));
    const calRows = await tx.select().from(calendars).where(and(eq(calendars.workspaceId, params.workspaceId), isNull(calendars.deletedAt)));

    return {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      niche: params.niche,
      funnels: fRows as unknown as Array<Record<string, unknown>>,
      funnelSteps: fsRows as unknown as Array<Record<string, unknown>>,
      pages: pgRows as unknown as Array<Record<string, unknown>>,
      forms: formRows as unknown as Array<Record<string, unknown>>,
      pipelines: plRows as unknown as Array<Record<string, unknown>>,
      pipelineStages: psRows as unknown as Array<Record<string, unknown>>,
      tags: tagRows as unknown as Array<Record<string, unknown>>,
      customFieldDefs: cfRows as unknown as Array<Record<string, unknown>>,
      emailTemplates: etRows as unknown as Array<Record<string, unknown>>,
      smsSnippets: snRows as unknown as Array<Record<string, unknown>>,
      workflows: wfRows as unknown as Array<Record<string, unknown>>,
      calendars: calRows as unknown as Array<Record<string, unknown>>,
    } satisfies SnapshotBundle;
  });

  const sha = hashSnapshotBundle(bundle);
  const [row] = await withTenantDb({ userId: params.userId, workspaceId: params.workspaceId }, (tx) =>
    tx
      .insert(snapshots)
      .values({
        workspaceId: params.workspaceId,
        agencyId: params.agencyId,
        name: params.name,
        niche: params.niche,
        versionNumber: params.versionNumber ?? 1,
        description: params.description || '',
        bundleJson: bundle as unknown as Record<string, unknown>,
        sha256Hash: sha,
        createdByUserId: params.userId,
      })
      .returning()
  );
  return row;
}

/**
 * Clones a snapshot into a target workspace with FULL UUID remapping & conflict handling (skip | overwrite | duplicate)!
 */
export async function importSnapshotToWorkspace(params: {
  userId: string;
  targetWorkspaceId: string;
  snapshotId: string;
  bundle: SnapshotBundle;
  conflictStrategy: SnapshotConflictStrategy;
}) {
  const idMap: Record<string, string> = {};
  const summary: Record<string, number> = {
    tags: 0,
    customFields: 0,
    pipelines: 0,
    pipelineStages: 0,
    funnels: 0,
    funnelSteps: 0,
    forms: 0,
    emailTemplates: 0,
    smsSnippets: 0,
    workflows: 0,
    calendars: 0,
    skipped: 0,
  };
  const suffix = crypto.randomBytes(2).toString('hex');

  const importRec = await withTenantDb({ userId: params.userId, workspaceId: params.targetWorkspaceId }, async (tx) => {
    // 1. Tags
    for (const t of params.bundle.tags || []) {
      const name = String(t.name || '').trim();
      if (!name) continue;
      const [existing] = await tx.select().from(tags).where(and(eq(tags.workspaceId, params.targetWorkspaceId), sql`lower(${tags.name}) = lower(${name})`)).limit(1);
      if (existing && params.conflictStrategy === 'skip') {
        idMap[String(t.id)] = existing.id;
        summary.skipped += 1;
        continue;
      }
      if (existing && params.conflictStrategy === 'overwrite') {
        await tx.update(tags).set({ color: String(t.color || '#2563eb') }).where(eq(tags.id, existing.id));
        idMap[String(t.id)] = existing.id;
        summary.tags += 1;
        continue;
      }
      const nextName = existing && params.conflictStrategy === 'duplicate' ? `${name} (${suffix})` : name;
      const [ins] = await tx.insert(tags).values({ workspaceId: params.targetWorkspaceId, name: nextName, color: String(t.color || '#2563eb') }).returning();
      idMap[String(t.id)] = ins.id;
      summary.tags += 1;
    }

    // 2. Custom fields
    for (const cf of params.bundle.customFieldDefs || []) {
      const fieldKey = String(cf.fieldKey || cf.field_key || '').trim();
      if (!fieldKey) continue;
      const entityType = (String(cf.entityType || cf.entity_type || 'contact') as 'contact' | 'company' | 'opportunity');
      const [existing] = await tx.select().from(customFieldDefs).where(and(eq(customFieldDefs.workspaceId, params.targetWorkspaceId), eq(customFieldDefs.fieldKey, fieldKey))).limit(1);
      if (existing && params.conflictStrategy === 'skip') {
        idMap[String(cf.id)] = existing.id;
        summary.skipped += 1;
        continue;
      }
      const nextKey = existing && params.conflictStrategy === 'duplicate' ? `${fieldKey}_${suffix}` : fieldKey;
      if (existing && params.conflictStrategy === 'overwrite') {
        await tx.update(customFieldDefs).set({ label: String(cf.label || fieldKey) }).where(eq(customFieldDefs.id, existing.id));
        idMap[String(cf.id)] = existing.id;
      } else {
        const [ins] = await tx.insert(customFieldDefs).values({
          workspaceId: params.targetWorkspaceId,
          entityType,
          fieldKey: nextKey,
          label: String(cf.label || nextKey),
          fieldType: (String(cf.fieldType || cf.field_type || 'text') as any),
          optionsJson: Array.isArray(cf.optionsJson) ? (cf.optionsJson as string[]) : [],
        }).returning();
        idMap[String(cf.id)] = ins.id;
      }
      summary.customFields += 1;
    }

    // 3. Pipelines + remapped Pipeline Stages
    for (const pl of params.bundle.pipelines || []) {
      const name = String(pl.name || 'Pipeline');
      const [existing] = await tx.select().from(pipelines).where(and(eq(pipelines.workspaceId, params.targetWorkspaceId), sql`lower(${pipelines.name}) = lower(${name})`)).limit(1);
      if (existing && params.conflictStrategy === 'skip') {
        idMap[String(pl.id)] = existing.id;
        summary.skipped += 1;
        continue;
      }
      const nextName = existing && params.conflictStrategy === 'duplicate' ? `${name} (${suffix})` : name;
      const [insPl] = await tx.insert(pipelines).values({ workspaceId: params.targetWorkspaceId, name: nextName, isDefault: false }).returning();
      idMap[String(pl.id)] = insPl.id;
      summary.pipelines += 1;
    }
    for (const st of params.bundle.pipelineStages || []) {
      const newPlId = idMap[String(st.pipelineId || st.pipeline_id)];
      if (!newPlId) continue;
      const [insSt] = await tx.insert(pipelineStages).values({
        workspaceId: params.targetWorkspaceId,
        pipelineId: newPlId,
        name: String(st.name || 'Stage'),
        position: Number(st.position || 0),
        winProbability: Number(st.winProbability ?? st.win_probability ?? 20),
        color: String(st.color || '#2563eb'),
      }).returning();
      idMap[String(st.id)] = insSt.id;
      summary.pipelineStages += 1;
    }

    // 4. Forms
    for (const fm of params.bundle.forms || []) {
      const name = String(fm.name || 'Form');
      const baseSlug = slugify(String(fm.slug || name), 'form');
      const [ins] = await tx.insert(forms).values({
        workspaceId: params.targetWorkspaceId,
        slug: `${baseSlug}-${suffix}`,
        name,
        headline: String(fm.headline || name),
        category: String(fm.category || 'General'),
        mode: (String(fm.mode || 'quiz') as any),
        draftSchemaJson: (fm.draftSchemaJson || {}) as Record<string, unknown>,
      }).returning();
      idMap[String(fm.id)] = ins.id;
      summary.forms += 1;
    }

    // 5. Funnels + remapped Funnel Steps
    for (const fn of params.bundle.funnels || []) {
      const baseSlug = slugify(String(fn.slug || fn.name || 'funnel'), 'funnel');
      const [insFn] = await tx.insert(funnels).values({
        workspaceId: params.targetWorkspaceId,
        slug: `${baseSlug}-${suffix}`,
        name: String(fn.name || 'Cloned Funnel'),
        category: String(fn.category || 'General'),
        accentColor: String(fn.accentColor || '#2563eb'),
        status: 'draft',
      }).returning();
      idMap[String(fn.id)] = insFn.id;
      summary.funnels += 1;
    }
    for (const step of params.bundle.funnelSteps || []) {
      const newFunnelId = idMap[String(step.funnelId || step.funnel_id)];
      if (!newFunnelId) continue;
      const [insStep] = await tx.insert(funnelSteps).values({
        workspaceId: params.targetWorkspaceId,
        funnelId: newFunnelId,
        slug: `${slugify(String(step.slug || step.name || 'step'), 'step')}-${crypto.randomBytes(1).toString('hex')}`,
        name: String(step.name || 'Step'),
        stepType: (String(step.stepType || step.step_type || 'opt_in') as any),
        position: Number(step.position || 0),
        pageAstJson: (step.pageAstJson || { version: 1, nodes: [] }) as Record<string, unknown>,
      }).returning();
      idMap[String(step.id)] = insStep.id;
      summary.funnelSteps += 1;
    }

    // 6. Email templates & SMS Snippets
    for (const et of params.bundle.emailTemplates || []) {
      const [ins] = await tx.insert(emailTemplates).values({
        workspaceId: params.targetWorkspaceId,
        name: `${String(et.name || 'Template')} (${suffix})`,
        subject: String(et.subject || ''),
        compiledHtml: String(et.compiledHtml || ''),
        compiledText: String(et.compiledText || ''),
      }).returning();
      idMap[String(et.id)] = ins.id;
      summary.emailTemplates += 1;
    }
    for (const sn of params.bundle.smsSnippets || []) {
      const sc = `${slugify(String(sn.shortcut || 'snip'), 'snip')}-${suffix}`;
      const [ins] = await tx.insert(snippets).values({
        workspaceId: params.targetWorkspaceId,
        shortcut: sc,
        title: String(sn.title || 'Snippet'),
        body: String(sn.body || ''),
      }).returning();
      idMap[String(sn.id)] = ins.id;
      summary.smsSnippets += 1;
    }

    // 7. Workflows
    for (const wf of params.bundle.workflows || []) {
      const [ins] = await tx.insert(workflows).values({
        workspaceId: params.targetWorkspaceId,
        name: `${String(wf.name || 'Workflow')} (${suffix})`,
        description: String(wf.description || ''),
        status: 'draft',
        draftGraphJson: (wf.draftGraphJson || { nodes: [], edges: [] }) as any,
      }).returning();
      idMap[String(wf.id)] = ins.id;
      summary.workflows += 1;
    }

    // 8. Calendars
    for (const cal of params.bundle.calendars || []) {
      const [ins] = await tx.insert(calendars).values({
        workspaceId: params.targetWorkspaceId,
        slug: `${slugify(String(cal.slug || cal.name || 'cal'), 'cal')}-${suffix}`,
        name: String(cal.name || 'Booking Calendar'),
        timezone: String(cal.timezone || 'UTC'),
      }).returning();
      idMap[String(cal.id)] = ins.id;
      summary.calendars += 1;
    }

    const [rec] = await tx.insert(snapshotImports).values({
      workspaceId: params.targetWorkspaceId,
      snapshotId: params.snapshotId,
      conflictStrategy: params.conflictStrategy,
      idMapJson: idMap,
      summaryJson: summary,
      status: 'completed',
      importedByUserId: params.userId,
    }).returning();
    return rec;
  });

  return { importRecord: importRec, idMap, summary };
}
