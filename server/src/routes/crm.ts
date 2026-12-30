import { Readable } from 'node:stream';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { parse } from 'csv-parse';
import { and, asc, desc, eq, ilike, inArray, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { CountryCode } from 'libphonenumber-js';
import { withTenantDb } from '../db/index.js';
import {
  activities,
  companies,
  contacts,
  contactTags,
  customFieldDefs,
  opportunities,
  pipelines,
  pipelineStages,
  prospectingJobs,
  prospects,
  savedSegments,
  scoringRules,
  tags,
  tasks,
} from '../db/schema.js';
import { domainEvents } from '../events.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { ensureWorkspaceCrmDefaults } from '../crm/bootstrap.js';
import { buildFinderCacheKey, executeProspectingJob } from '../crm/finder-service.js';
import {
  composeFullName,
  extractDomain,
  normalizeEmail,
  normalizePhoneE164,
  normalizeWebsite,
  splitFullName,
} from '../crm/normalize.js';
import { evaluateScoringRules, type ScoringRuleRow } from '../crm/scoring.js';
import { compileSegmentAst, segmentAstSchema } from '../crm/segments.js';
import {
  companyCreateSchema,
  companyUpdateSchema,
  contactCreateSchema,
  contactMergeSchema,
  contactTagAssignSchema,
  contactUpdateSchema,
  csvImportSchema,
  csvPreviewSchema,
  customFieldCreateSchema,
  finderJobCreateSchema,
  finderPromoteSchema,
  noteCreateSchema,
  opportunityCreateSchema,
  opportunityMoveSchema,
  opportunityUpdateSchema,
  pipelineCreateSchema,
  pipelineStageCreateSchema,
  scoringRuleCreateSchema,
  scoringRuleUpdateSchema,
  segmentCreateSchema,
  tagCreateSchema,
  taskCreateSchema,
  taskUpdateSchema,
} from '../crm/validation.js';
import { enqueueWorkspaceJob } from '../queue.js';
import { getRedis } from '../redis.js';

const uuidParam = z.string().uuid();

function parseUuid(raw: unknown): string | null {
  const res = uuidParam.safeParse(raw);
  return res.success ? res.data : null;
}

function asScoringRules(rows: Array<typeof scoringRules.$inferSelect>): ScoringRuleRow[] {
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    ruleKind: r.ruleKind,
    conditionJson: r.conditionJson,
    points: r.points,
    isActive: r.isActive,
    priority: r.priority,
  }));
}

async function ensureTagIds(
  tx: Parameters<Parameters<typeof withTenantDb>[1]>[0],
  workspaceId: string,
  tagNames: string[]
): Promise<string[]> {
  const ids: string[] = [];
  for (const rawName of tagNames) {
    const clean = rawName.trim();
    if (!clean) continue;
    await tx.insert(tags).values({ workspaceId, name: clean }).onConflictDoNothing();
    const [row] = await tx
      .select({ id: tags.id })
      .from(tags)
      .where(and(eq(tags.workspaceId, workspaceId), sql`lower(${tags.name}) = lower(${clean})`))
      .limit(1);
    if (row) ids.push(row.id);
  }
  return ids;
}

async function findDuplicatesForContact(
  tx: Parameters<Parameters<typeof withTenantDb>[1]>[0],
  workspaceId: string,
  emailNorm: string,
  phoneE164: string | null,
  excludeId?: string
) {
  const conds: SQL[] = [];
  if (emailNorm) conds.push(eq(contacts.email, emailNorm));
  if (phoneE164) conds.push(eq(contacts.phoneE164, phoneE164));
  if (conds.length === 0) return [];
  const baseConds: SQL[] = [
    eq(contacts.workspaceId, workspaceId),
    isNull(contacts.deletedAt),
    isNull(contacts.mergedIntoId),
    conds.length === 1 ? conds[0] : or(...conds)!,
  ];
  if (excludeId) baseConds.push(ne(contacts.id, excludeId));
  return tx
    .select({
      id: contacts.id,
      fullName: contacts.fullName,
      email: contacts.email,
      phoneE164: contacts.phoneE164,
      leadScore: contacts.leadScore,
      status: contacts.status,
    })
    .from(contacts)
    .where(and(...baseConds))
    .limit(10);
}

export function createCrmRouter(
  apiRateLimit: (req: Request, res: Response, next: NextFunction) => void | Promise<void>
) {
  const router = Router();
  router.use(apiRateLimit, requireAuth);

  // ==========================================
  // BOOTSTRAP / SUMMARY
  // ==========================================
  router.post('/crm/bootstrap', async (req, res, next) => {
    try {
      const auth = req.auth!;
      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        await ensureWorkspaceCrmDefaults(tx, auth.workspaceId);
      });
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // ==========================================
  // COMPANIES
  // ==========================================
  router.get('/companies', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const q = String(req.query.q || '').trim();
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        await ensureWorkspaceCrmDefaults(tx, auth.workspaceId);
        const conds: SQL[] = [eq(companies.workspaceId, auth.workspaceId), isNull(companies.deletedAt)];
        if (q) conds.push(or(ilike(companies.name, `%${q}%`), ilike(companies.domain, `%${q}%`))!);
        const list = await tx
          .select()
          .from(companies)
          .where(and(...conds))
          .orderBy(desc(companies.createdAt))
          .limit(200);
        const contactCounts = await tx
          .select({ companyId: contacts.companyId, cnt: sql<number>`count(*)::int` })
          .from(contacts)
          .where(and(eq(contacts.workspaceId, auth.workspaceId), isNull(contacts.deletedAt), isNull(contacts.mergedIntoId)))
          .groupBy(contacts.companyId);
        const oppCounts = await tx
          .select({ companyId: opportunities.companyId, cnt: sql<number>`count(*)::int` })
          .from(opportunities)
          .where(and(eq(opportunities.workspaceId, auth.workspaceId), isNull(opportunities.deletedAt)))
          .groupBy(opportunities.companyId);
        const cMap = new Map(contactCounts.map((r) => [r.companyId, r.cnt]));
        const oMap = new Map(oppCounts.map((r) => [r.companyId, r.cnt]));
        return list.map((c) => ({
          ...c,
          contactCount: cMap.get(c.id) ?? 0,
          opportunityCount: oMap.get(c.id) ?? 0,
        }));
      });
      res.json({ companies: rows });
    } catch (err) {
      next(err);
    }
  });

  router.post('/companies', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const auth = req.auth!;
      const parsed = companyCreateSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid company payload.' });
        return;
      }
      const website = normalizeWebsite(parsed.data.website);
      const domain = extractDomain(website);
      const created = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [row] = await tx
          .insert(companies)
          .values({
            workspaceId: auth.workspaceId,
            name: parsed.data.name,
            website,
            domain,
            phone: parsed.data.phone,
            industry: parsed.data.industry,
            address: parsed.data.address,
            size: parsed.data.size,
          })
          .returning();
        return row;
      });
      await domainEvents.emit({
        type: 'company.created',
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        entityType: 'company',
        entityId: created.id,
        payload: { name: created.name, domain: created.domain },
        ipAddress: req.ip,
      });
      res.status(201).json({ company: created });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/companies/:id', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid company id.' });
      const parsed = companyUpdateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid update.' });
      const auth = req.auth!;
      const updates: Record<string, unknown> = { updatedAt: new Date() };
      if (parsed.data.name !== undefined) updates.name = parsed.data.name;
      if (parsed.data.website !== undefined) {
        const w = normalizeWebsite(parsed.data.website);
        updates.website = w;
        updates.domain = extractDomain(w);
      }
      if (parsed.data.phone !== undefined) updates.phone = parsed.data.phone;
      if (parsed.data.industry !== undefined) updates.industry = parsed.data.industry;
      if (parsed.data.address !== undefined) updates.address = parsed.data.address;
      if (parsed.data.size !== undefined) updates.size = parsed.data.size;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) =>
        tx.update(companies).set(updates).where(and(eq(companies.id, id), eq(companies.workspaceId, auth.workspaceId))).returning()
      );
      if (!row) return void res.status(404).json({ error: 'Company not found.' });
      res.json({ company: row });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/companies/:id', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid company id.' });
      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) =>
        tx
          .update(companies)
          .set({ deletedAt: new Date(), updatedAt: new Date() })
          .where(and(eq(companies.id, id), eq(companies.workspaceId, auth.workspaceId)))
          .returning({ id: companies.id })
      );
      if (!row) return void res.status(404).json({ error: 'Company not found.' });
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // ==========================================
  // CONTACTS (Pagination, Smart Lists, Duplicates, Merge, 360°, CSV Import)
  // ==========================================
  router.get('/contacts', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const page = Math.max(1, Number(req.query.page || 1));
      const limit = Math.min(200, Math.max(1, Number(req.query.limit || 50)));
      const offset = (page - 1) * limit;
      const q = String(req.query.q || '').trim();
      const source = String(req.query.source || '').trim();
      const status = String(req.query.status || '').trim();
      const tagFilter = String(req.query.tag || '').trim().toLowerCase();
      const segmentId = parseUuid(req.query.segmentId);
      const rawAst = typeof req.query.ast === 'string' && req.query.ast ? req.query.ast : '';

      const result = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        await ensureWorkspaceCrmDefaults(tx, auth.workspaceId);

        const conds: SQL[] = [
          eq(contacts.workspaceId, auth.workspaceId),
          isNull(contacts.deletedAt),
          isNull(contacts.mergedIntoId),
        ];

        if (q) {
          conds.push(
            or(
              ilike(contacts.fullName, `%${q}%`),
              ilike(contacts.email, `%${q}%`),
              ilike(sql`coalesce(${contacts.phoneE164}, '')`, `%${q}%`),
              ilike(contacts.phoneRaw, `%${q}%`),
              ilike(contacts.category, `%${q}%`),
              ilike(contacts.notes, `%${q}%`)
            )!
          );
        }
        if (source && source !== 'all') conds.push(eq(contacts.source, source));
        if (status && status !== 'all') conds.push(eq(contacts.status, status));
        if (tagFilter) {
          conds.push(
            sql`EXISTS (
              SELECT 1 FROM lp_v2.contact_tags ct
              JOIN lp_v2.tags t ON t.id = ct.tag_id
              WHERE ct.workspace_id = ${auth.workspaceId}
                AND ct.contact_id = ${contacts.id}
                AND lower(t.name) = ${tagFilter}
            )`
          );
        }
        if (segmentId) {
          const [seg] = await tx
            .select()
            .from(savedSegments)
            .where(and(eq(savedSegments.id, segmentId), eq(savedSegments.workspaceId, auth.workspaceId), isNull(savedSegments.deletedAt)))
            .limit(1);
          if (seg) {
            const parsedAst = segmentAstSchema.safeParse(seg.filterAstJson);
            if (parsedAst.success) {
              const compiled = compileSegmentAst(auth.workspaceId, parsedAst.data);
              if (compiled) conds.push(compiled);
            }
          }
        } else if (rawAst) {
          try {
            const parsedAst = segmentAstSchema.safeParse(JSON.parse(rawAst));
            if (parsedAst.success) {
              const compiled = compileSegmentAst(auth.workspaceId, parsedAst.data);
              if (compiled) conds.push(compiled);
            }
          } catch {
            // Ignore malformed AST query param
          }
        }

        const whereExpr = and(...conds);
        const [{ total }] = await tx
          .select({ total: sql<number>`count(*)::int` })
          .from(contacts)
          .where(whereExpr);

        const rows = await tx
          .select({
            id: contacts.id,
            companyId: contacts.companyId,
            companyName: companies.name,
            firstName: contacts.firstName,
            lastName: contacts.lastName,
            fullName: contacts.fullName,
            email: contacts.email,
            phoneRaw: contacts.phoneRaw,
            phoneE164: contacts.phoneE164,
            timezone: contacts.timezone,
            source: contacts.source,
            category: contacts.category,
            status: contacts.status,
            ownerId: contacts.ownerId,
            leadScore: contacts.leadScore,
            dndEmail: contacts.dndEmail,
            dndSms: contacts.dndSms,
            notes: contacts.notes,
            customFieldsJson: contacts.customFieldsJson,
            lastActivityAt: contacts.lastActivityAt,
            createdAt: contacts.createdAt,
          })
          .from(contacts)
          .leftJoin(companies, eq(companies.id, contacts.companyId))
          .where(whereExpr)
          .orderBy(desc(contacts.createdAt))
          .limit(limit)
          .offset(offset);

        const contactIds = rows.map((r) => r.id);
        const tagRows =
          contactIds.length > 0
            ? await tx
                .select({
                  contactId: contactTags.contactId,
                  id: tags.id,
                  name: tags.name,
                  color: tags.color,
                })
                .from(contactTags)
                .innerJoin(tags, eq(tags.id, contactTags.tagId))
                .where(and(eq(contactTags.workspaceId, auth.workspaceId), inArray(contactTags.contactId, contactIds)))
            : [];

        const tagMap = new Map<string, Array<{ id: string; name: string; color: string }>>();
        for (const tr of tagRows) {
          const arr = tagMap.get(tr.contactId) || [];
          arr.push({ id: tr.id, name: tr.name, color: tr.color });
          tagMap.set(tr.contactId, arr);
        }

        return {
          total,
          page,
          limit,
          contacts: rows.map((r) => ({ ...r, tags: tagMap.get(r.id) || [] })),
        };
      });

      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // Duplicate detection MUST be registered before /contacts/:id
  router.get('/contacts/duplicates', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const groups = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const all = await tx
          .select({
            id: contacts.id,
            fullName: contacts.fullName,
            firstName: contacts.firstName,
            lastName: contacts.lastName,
            email: contacts.email,
            phoneRaw: contacts.phoneRaw,
            phoneE164: contacts.phoneE164,
            source: contacts.source,
            category: contacts.category,
            status: contacts.status,
            leadScore: contacts.leadScore,
            notes: contacts.notes,
            customFieldsJson: contacts.customFieldsJson,
            createdAt: contacts.createdAt,
          })
          .from(contacts)
          .where(and(eq(contacts.workspaceId, auth.workspaceId), isNull(contacts.deletedAt), isNull(contacts.mergedIntoId)))
          .orderBy(asc(contacts.createdAt));

        const byEmail = new Map<string, typeof all>();
        const byPhone = new Map<string, typeof all>();
        for (const c of all) {
          if (c.email) {
            const arr = byEmail.get(c.email) || [];
            arr.push(c);
            byEmail.set(c.email, arr);
          }
          if (c.phoneE164) {
            const arr = byPhone.get(c.phoneE164) || [];
            arr.push(c);
            byPhone.set(c.phoneE164, arr);
          }
        }

        const out: Array<{ matchType: 'email' | 'phone'; matchValue: string; contacts: typeof all }> = [];
        const seenPairs = new Set<string>();
        for (const [email, list] of byEmail.entries()) {
          if (list.length > 1) {
            const sig = list.map((x) => x.id).sort().join('|');
            if (!seenPairs.has(sig)) {
              seenPairs.add(sig);
              out.push({ matchType: 'email', matchValue: email, contacts: list });
            }
          }
        }
        for (const [phone, list] of byPhone.entries()) {
          if (list.length > 1) {
            const sig = list.map((x) => x.id).sort().join('|');
            if (!seenPairs.has(sig)) {
              seenPairs.add(sig);
              out.push({ matchType: 'phone', matchValue: phone, contacts: list });
            }
          }
        }
        return out;
      });
      res.json({ duplicates: groups });
    } catch (err) {
      next(err);
    }
  });

  // CSV Import Preview (header detection + first 5 rows)
  router.post('/contacts/import/preview', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const parsed = csvPreviewSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid CSV.' });
      const rows: Record<string, string>[] = [];
      let headers: string[] = [];
      const stream = Readable.from([parsed.data.csv]).pipe(
        parse({ columns: true, skip_empty_lines: true, trim: true, to: 6 })
      );
      for await (const rec of stream) {
        const obj = rec as Record<string, string>;
        if (headers.length === 0) headers = Object.keys(obj);
        rows.push(obj);
      }
      res.json({ headers, sampleRows: rows.slice(0, 5), previewCount: rows.length });
    } catch (err) {
      next(err);
    }
  });

  // Streaming CSV Import with column mapping + dedupe mode (skip | update | create)
  router.post('/contacts/import', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const auth = req.auth!;
      const parsed = csvImportSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid import payload.' });
      const { csv, mapping, dedupeMode, defaultSource, defaultCountry } = parsed.data;
      const country = defaultCountry.toUpperCase() as CountryCode;

      const summary = { created: 0, updated: 0, skipped: 0, errors: [] as Array<{ row: number; message: string }> };

      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        await ensureWorkspaceCrmDefaults(tx, auth.workspaceId);
        const rules = asScoringRules(
          await tx.select().from(scoringRules).where(eq(scoringRules.workspaceId, auth.workspaceId))
        );

        const stream = Readable.from([csv]).pipe(
          parse({ columns: true, skip_empty_lines: true, trim: true })
        );
        let rowNum = 1;
        for await (const rec of stream) {
          rowNum += 1;
          try {
            const raw = rec as Record<string, string>;
            const getMapped = (target: string) => {
              const col = mapping[target];
              return col ? String(raw[col] ?? '').trim() : '';
            };

            const rawName = getMapped('fullName');
            const fName = getMapped('firstName');
            const lName = getMapped('lastName');
            const parts = rawName
              ? splitFullName(rawName)
              : { firstName: fName, lastName: lName, fullName: composeFullName(fName, lName) };
            const email = normalizeEmail(getMapped('email'));
            const phoneRaw = getMapped('phone');
            const phoneE164 = normalizePhoneE164(phoneRaw, country);
            const companyName = getMapped('company');
            const category = getMapped('category') || 'General';
            const source = getMapped('source') || defaultSource;
            const status = getMapped('status') || 'New';
            const notes = getMapped('notes');
            const website = normalizeWebsite(getMapped('website'));
            const tagCsv = getMapped('tags');
            const rowTags = tagCsv ? tagCsv.split(/[,;|]/).map((s) => s.trim()).filter(Boolean) : [];

            if (parts.fullName === 'Unknown' && !email && !phoneE164) {
              summary.errors.push({ row: rowNum, message: 'Row has no name, email, or valid phone.' });
              continue;
            }

            let companyId: string | null = null;
            if (companyName) {
              const [existingCo] = await tx
                .select({ id: companies.id })
                .from(companies)
                .where(and(eq(companies.workspaceId, auth.workspaceId), sql`lower(${companies.name}) = lower(${companyName})`, isNull(companies.deletedAt)))
                .limit(1);
              if (existingCo) {
                companyId = existingCo.id;
              } else {
                const [newCo] = await tx
                  .insert(companies)
                  .values({
                    workspaceId: auth.workspaceId,
                    name: companyName,
                    website,
                    domain: extractDomain(website || email),
                  })
                  .returning({ id: companies.id });
                companyId = newCo.id;
              }
            }

            const dups = dedupeMode === 'create' ? [] : await findDuplicatesForContact(tx, auth.workspaceId, email, phoneE164);
            const { score } = evaluateScoringRules(
              { email, phoneE164, phoneRaw, website, source, category, notes, tags: rowTags },
              rules
            );

            if (dups.length > 0 && dedupeMode === 'skip') {
              summary.skipped += 1;
              continue;
            }

            if (dups.length > 0 && dedupeMode === 'update') {
              const target = dups[0];
              await tx
                .update(contacts)
                .set({
                  firstName: parts.firstName || undefined,
                  lastName: parts.lastName || undefined,
                  fullName: parts.fullName !== 'Unknown' ? parts.fullName : undefined,
                  email: email || undefined,
                  phoneRaw: phoneRaw || undefined,
                  phoneE164: phoneE164 || undefined,
                  companyId: companyId ?? undefined,
                  category,
                  notes: notes || undefined,
                  leadScore: score,
                  updatedAt: new Date(),
                })
                .where(eq(contacts.id, target.id));
              if (rowTags.length > 0) {
                const tids = await ensureTagIds(tx, auth.workspaceId, rowTags);
                for (const tid of tids) {
                  await tx.insert(contactTags).values({ workspaceId: auth.workspaceId, contactId: target.id, tagId: tid }).onConflictDoNothing();
                }
              }
              summary.updated += 1;
              continue;
            }

            const [inserted] = await tx
              .insert(contacts)
              .values({
                workspaceId: auth.workspaceId,
                companyId,
                firstName: parts.firstName,
                lastName: parts.lastName,
                fullName: parts.fullName,
                email,
                phoneRaw,
                phoneE164,
                source,
                category,
                status,
                notes,
                leadScore: score,
              })
              .returning({ id: contacts.id });

            if (rowTags.length > 0) {
              const tids = await ensureTagIds(tx, auth.workspaceId, rowTags);
              for (const tid of tids) {
                await tx.insert(contactTags).values({ workspaceId: auth.workspaceId, contactId: inserted.id, tagId: tid }).onConflictDoNothing();
              }
            }
            await tx.insert(activities).values({
              workspaceId: auth.workspaceId,
              contactId: inserted.id,
              companyId,
              actorUserId: auth.userId,
              activityType: 'csv_import',
              summary: `Imported via CSV (${source})`,
              payloadJson: { rowNum, dedupeMode },
            });
            summary.created += 1;
          } catch (err) {
            summary.errors.push({ row: rowNum, message: err instanceof Error ? err.message : 'Row error' });
          }
        }
      });

      await domainEvents.emit({
        type: 'import.completed',
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        entityType: 'contact',
        payload: summary,
        ipAddress: req.ip,
      });

      res.json(summary);
    } catch (err) {
      next(err);
    }
  });

  // Side-by-side Contact Merge (reparents tags, opps, tasks, and immutable activities)
  router.post('/contacts/merge', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const auth = req.auth!;
      const parsed = contactMergeSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid merge request.' });
      const { primaryId, secondaryId, fieldChoices } = parsed.data;
      if (primaryId === secondaryId) return void res.status(400).json({ error: 'Cannot merge a contact into itself.' });

      const merged = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [primary] = await tx
          .select()
          .from(contacts)
          .where(and(eq(contacts.id, primaryId), eq(contacts.workspaceId, auth.workspaceId), isNull(contacts.deletedAt)))
          .limit(1);
        const [secondary] = await tx
          .select()
          .from(contacts)
          .where(and(eq(contacts.id, secondaryId), eq(contacts.workspaceId, auth.workspaceId), isNull(contacts.deletedAt)))
          .limit(1);
        if (!primary || !secondary) return null;

        const pick = <K extends keyof typeof primary>(key: K) =>
          fieldChoices[key as string] === 'secondary' ? secondary[key] : primary[key];

        const mergedNotes = [primary.notes, secondary.notes].filter(Boolean).join('\n---\n');
        const mergedCustom = {
          ...(secondary.customFieldsJson || {}),
          ...(primary.customFieldsJson || {}),
        };

        const [updated] = await tx
          .update(contacts)
          .set({
            firstName: String(pick('firstName') || ''),
            lastName: String(pick('lastName') || ''),
            fullName: String(pick('fullName') || primary.fullName),
            email: normalizeEmail(String(pick('email') || primary.email || secondary.email)),
            phoneRaw: String(pick('phoneRaw') || primary.phoneRaw || secondary.phoneRaw),
            phoneE164: (pick('phoneE164') || primary.phoneE164 || secondary.phoneE164) as string | null,
            companyId: (pick('companyId') || primary.companyId || secondary.companyId) as string | null,
            source: String(pick('source') || primary.source),
            category: String(pick('category') || primary.category),
            status: String(pick('status') || primary.status),
            leadScore: Math.max(primary.leadScore, secondary.leadScore),
            dndEmail: primary.dndEmail || secondary.dndEmail,
            dndSms: primary.dndSms || secondary.dndSms,
            notes: mergedNotes,
            customFieldsJson: mergedCustom,
            updatedAt: new Date(),
          })
          .where(eq(contacts.id, primary.id))
          .returning();

        // Reparent tags (skip conflicts)
        const secTags = await tx
          .select({ tagId: contactTags.tagId })
          .from(contactTags)
          .where(eq(contactTags.contactId, secondary.id));
        for (const st of secTags) {
          await tx
            .insert(contactTags)
            .values({ workspaceId: auth.workspaceId, contactId: primary.id, tagId: st.tagId })
            .onConflictDoNothing();
        }
        await tx.delete(contactTags).where(eq(contactTags.contactId, secondary.id));

        // Reparent opportunities, tasks, prospects, and immutable activities (FK-only UPDATE allowed by trigger!)
        await tx.update(opportunities).set({ contactId: primary.id, updatedAt: new Date() }).where(eq(opportunities.contactId, secondary.id));
        await tx.update(tasks).set({ contactId: primary.id, updatedAt: new Date() }).where(eq(tasks.contactId, secondary.id));
        await tx.update(prospects).set({ promotedContactId: primary.id, updatedAt: new Date() }).where(eq(prospects.promotedContactId, secondary.id));
        await tx.update(activities).set({ contactId: primary.id }).where(eq(activities.contactId, secondary.id));

        // Soft-mark secondary as merged into primary
        await tx
          .update(contacts)
          .set({ mergedIntoId: primary.id, deletedAt: new Date(), updatedAt: new Date() })
          .where(eq(contacts.id, secondary.id));

        await tx.insert(activities).values({
          workspaceId: auth.workspaceId,
          contactId: primary.id,
          actorUserId: auth.userId,
          activityType: 'contact_merged',
          summary: `Merged duplicate "${secondary.fullName}" (${secondary.email || secondary.phoneE164 || secondary.id}) into this contact`,
          payloadJson: { primaryId: primary.id, secondaryId: secondary.id, fieldChoices },
        });

        return updated;
      });

      if (!merged) return void res.status(404).json({ error: 'One or both contacts were not found.' });

      await domainEvents.emit({
        type: 'contact.merged',
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        entityType: 'contact',
        entityId: merged.id,
        payload: { primaryId, secondaryId },
        ipAddress: req.ip,
      });

      res.json({ contact: merged });
    } catch (err) {
      next(err);
    }
  });

  // Create contact (auto-normalizes email & E.164 phone, runs rule-based scoring, emits contact.created)
  router.post('/contacts', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const auth = req.auth!;
      const parsed = contactCreateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid contact payload.' });
      const d = parsed.data;
      const email = normalizeEmail(d.email);
      const phoneE164 = normalizePhoneE164(d.phone, d.defaultCountry.toUpperCase() as CountryCode);
      const parts = d.fullName
        ? splitFullName(d.fullName)
        : { firstName: d.firstName, lastName: d.lastName, fullName: composeFullName(d.firstName, d.lastName) };
      const website = normalizeWebsite(d.website);

      const outcome = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        await ensureWorkspaceCrmDefaults(tx, auth.workspaceId);

        if (!d.allowDuplicate) {
          const dups = await findDuplicatesForContact(tx, auth.workspaceId, email, phoneE164);
          if (dups.length > 0) return { conflict: dups };
        }

        let companyId = d.companyId ?? null;
        if (!companyId && d.companyName) {
          const [existingCo] = await tx
            .select({ id: companies.id })
            .from(companies)
            .where(and(eq(companies.workspaceId, auth.workspaceId), sql`lower(${companies.name}) = lower(${d.companyName})`, isNull(companies.deletedAt)))
            .limit(1);
          if (existingCo) {
            companyId = existingCo.id;
          } else {
            const [newCo] = await tx
              .insert(companies)
              .values({
                workspaceId: auth.workspaceId,
                name: d.companyName,
                website,
                domain: extractDomain(website || email),
                address: d.address,
              })
              .returning({ id: companies.id });
            companyId = newCo.id;
          }
        }

        const rules = asScoringRules(
          await tx.select().from(scoringRules).where(eq(scoringRules.workspaceId, auth.workspaceId))
        );
        const { score, breakdown } = evaluateScoringRules(
          { email, phoneE164, phoneRaw: d.phone, website, source: d.source, category: d.category, notes: d.notes, tags: d.tagNames, customFields: d.customFields },
          rules
        );

        const [created] = await tx
          .insert(contacts)
          .values({
            workspaceId: auth.workspaceId,
            companyId,
            firstName: parts.firstName,
            lastName: parts.lastName,
            fullName: parts.fullName,
            email,
            phoneRaw: d.phone,
            phoneE164,
            timezone: d.timezone,
            source: d.source,
            category: d.category,
            status: d.status,
            leadScore: score,
            dndEmail: d.dndEmail,
            dndSms: d.dndSms,
            notes: d.notes,
            customFieldsJson: {
              ...d.customFields,
              ...(website ? { website } : {}),
              ...(d.address ? { address: d.address } : {}),
            },
          })
          .returning();

        if (d.tagNames.length > 0) {
          const tagIds = await ensureTagIds(tx, auth.workspaceId, d.tagNames);
          for (const tid of tagIds) {
            await tx.insert(contactTags).values({ workspaceId: auth.workspaceId, contactId: created.id, tagId: tid }).onConflictDoNothing();
          }
        }

        await tx.insert(activities).values({
          workspaceId: auth.workspaceId,
          contactId: created.id,
          companyId,
          actorUserId: auth.userId,
          activityType: 'contact_created',
          summary: `Contact created from ${d.source} (score ${score})`,
          payloadJson: { score, breakdown },
        });

        return { contact: created, scoreBreakdown: breakdown };
      });

      if ('conflict' in outcome) {
        res.status(409).json({
          error: 'Possible duplicate contact detected.',
          duplicates: outcome.conflict,
        });
        return;
      }

      await domainEvents.emit({
        type: 'contact.created',
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        entityType: 'contact',
        entityId: outcome.contact.id,
        payload: { email: outcome.contact.email, phoneE164: outcome.contact.phoneE164, score: outcome.contact.leadScore, source: outcome.contact.source },
        ipAddress: req.ip,
      });

      res.status(201).json(outcome);
    } catch (err) {
      next(err);
    }
  });

  // Contact 360° profile
  router.get('/contacts/:id', async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid contact id.' });
      const auth = req.auth!;
      const profile = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [contact] = await tx
          .select()
          .from(contacts)
          .where(and(eq(contacts.id, id), eq(contacts.workspaceId, auth.workspaceId), isNull(contacts.deletedAt)))
          .limit(1);
        if (!contact) return null;

        const [company] = contact.companyId
          ? await tx.select().from(companies).where(eq(companies.id, contact.companyId)).limit(1)
          : [null];

        const cTags = await tx
          .select({ id: tags.id, name: tags.name, color: tags.color })
          .from(contactTags)
          .innerJoin(tags, eq(tags.id, contactTags.tagId))
          .where(eq(contactTags.contactId, id));

        const cOpps = await tx
          .select({
            id: opportunities.id,
            title: opportunities.title,
            valueCents: opportunities.valueCents,
            currency: opportunities.currency,
            status: opportunities.status,
            lossReason: opportunities.lossReason,
            stageId: opportunities.stageId,
            pipelineId: opportunities.pipelineId,
            stageName: pipelineStages.name,
            stageEnteredAt: opportunities.stageEnteredAt,
          })
          .from(opportunities)
          .innerJoin(pipelineStages, eq(pipelineStages.id, opportunities.stageId))
          .where(and(eq(opportunities.contactId, id), isNull(opportunities.deletedAt)))
          .orderBy(desc(opportunities.createdAt));

        const cActivities = await tx
          .select()
          .from(activities)
          .where(eq(activities.contactId, id))
          .orderBy(desc(activities.createdAt))
          .limit(100);

        const cTasks = await tx
          .select()
          .from(tasks)
          .where(and(eq(tasks.contactId, id), isNull(tasks.deletedAt)))
          .orderBy(asc(tasks.completedAt), asc(tasks.dueAt), desc(tasks.createdAt));

        const rules = asScoringRules(
          await tx.select().from(scoringRules).where(eq(scoringRules.workspaceId, auth.workspaceId))
        );
        const { breakdown } = evaluateScoringRules(
          {
            email: contact.email,
            phoneE164: contact.phoneE164,
            phoneRaw: contact.phoneRaw,
            website: String((contact.customFieldsJson as Record<string, unknown>)?.website || company?.website || ''),
            source: contact.source,
            category: contact.category,
            notes: contact.notes,
            tags: cTags.map((t) => t.name),
            customFields: contact.customFieldsJson,
            activityTypes: cActivities.map((a) => a.activityType),
            lastActivityAt: contact.lastActivityAt,
          },
          rules
        );

        return {
          contact,
          company: company || null,
          tags: cTags,
          opportunities: cOpps,
          activities: cActivities,
          tasks: cTasks,
          scoreBreakdown: breakdown,
        };
      });
      if (!profile) return void res.status(404).json({ error: 'Contact not found.' });
      res.json(profile);
    } catch (err) {
      next(err);
    }
  });

  router.patch('/contacts/:id', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid contact id.' });
      const parsed = contactUpdateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid update.' });
      const auth = req.auth!;
      const d = parsed.data;

      const updated = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [existing] = await tx
          .select()
          .from(contacts)
          .where(and(eq(contacts.id, id), eq(contacts.workspaceId, auth.workspaceId), isNull(contacts.deletedAt)))
          .limit(1);
        if (!existing) return null;

        const nextEmail = d.email !== undefined ? normalizeEmail(d.email) : existing.email;
        const nextPhoneRaw = d.phone !== undefined ? d.phone : existing.phoneRaw;
        const nextPhoneE164 = d.phone !== undefined ? normalizePhoneE164(d.phone) : existing.phoneE164;
        const nextFirst = d.firstName !== undefined ? d.firstName : existing.firstName;
        const nextLast = d.lastName !== undefined ? d.lastName : existing.lastName;
        const nextFull = d.fullName !== undefined ? d.fullName : composeFullName(nextFirst, nextLast, existing.fullName);
        const nextCustom = d.customFields !== undefined ? { ...existing.customFieldsJson, ...d.customFields } : existing.customFieldsJson;
        const nextNotes = d.notes !== undefined ? d.notes : existing.notes;
        const nextSource = d.source !== undefined ? d.source : existing.source;
        const nextCat = d.category !== undefined ? d.category : existing.category;

        const cTags = await tx
          .select({ name: tags.name })
          .from(contactTags)
          .innerJoin(tags, eq(tags.id, contactTags.tagId))
          .where(eq(contactTags.contactId, id));
        const cActs = await tx
          .select({ activityType: activities.activityType })
          .from(activities)
          .where(eq(activities.contactId, id));
        const rules = asScoringRules(
          await tx.select().from(scoringRules).where(eq(scoringRules.workspaceId, auth.workspaceId))
        );
        const { score } = evaluateScoringRules(
          {
            email: nextEmail,
            phoneE164: nextPhoneE164,
            phoneRaw: nextPhoneRaw,
            website: String((nextCustom as Record<string, unknown>)?.website || ''),
            source: nextSource,
            category: nextCat,
            notes: nextNotes,
            tags: cTags.map((t) => t.name),
            customFields: nextCustom,
            activityTypes: cActs.map((a) => a.activityType),
            lastActivityAt: new Date(),
          },
          rules
        );

        const [row] = await tx
          .update(contacts)
          .set({
            firstName: nextFirst,
            lastName: nextLast,
            fullName: nextFull,
            email: nextEmail,
            phoneRaw: nextPhoneRaw,
            phoneE164: nextPhoneE164,
            companyId: d.companyId !== undefined ? d.companyId : existing.companyId,
            timezone: d.timezone !== undefined ? d.timezone : existing.timezone,
            source: nextSource,
            category: nextCat,
            status: d.status !== undefined ? d.status : existing.status,
            ownerId: d.ownerId !== undefined ? d.ownerId : existing.ownerId,
            dndEmail: d.dndEmail !== undefined ? d.dndEmail : existing.dndEmail,
            dndSms: d.dndSms !== undefined ? d.dndSms : existing.dndSms,
            notes: nextNotes,
            customFieldsJson: nextCustom,
            leadScore: score,
            lastActivityAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(contacts.id, id))
          .returning();

        if (d.status && d.status !== existing.status) {
          await tx.insert(activities).values({
            workspaceId: auth.workspaceId,
            contactId: id,
            actorUserId: auth.userId,
            activityType: 'status_change',
            summary: `Status changed from ${existing.status} to ${d.status}`,
            payloadJson: { from: existing.status, to: d.status },
          });
        }
        return row;
      });
      if (!updated) return void res.status(404).json({ error: 'Contact not found.' });

      await domainEvents.emit({
        type: 'contact.updated',
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        entityType: 'contact',
        entityId: updated.id,
        payload: { status: updated.status, score: updated.leadScore },
        ipAddress: req.ip,
      });

      res.json({ contact: updated });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/contacts/:id', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid contact id.' });
      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) =>
        tx
          .update(contacts)
          .set({ deletedAt: new Date(), updatedAt: new Date() })
          .where(and(eq(contacts.id, id), eq(contacts.workspaceId, auth.workspaceId)))
          .returning({ id: contacts.id })
      );
      if (!row) return void res.status(404).json({ error: 'Contact not found.' });
      await domainEvents.emit({
        type: 'contact.deleted',
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        entityType: 'contact',
        entityId: id,
        payload: {},
        ipAddress: req.ip,
      });
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  router.post('/contacts/:id/tags', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid contact id.' });
      const parsed = contactTagAssignSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid tags.' });
      const auth = req.auth!;
      const assigned = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const tagIds = new Set(parsed.data.tagIds || []);
        if (parsed.data.tagNames && parsed.data.tagNames.length > 0) {
          for (const tid of await ensureTagIds(tx, auth.workspaceId, parsed.data.tagNames)) {
            tagIds.add(tid);
          }
        }
        await tx.delete(contactTags).where(eq(contactTags.contactId, id));
        for (const tid of tagIds) {
          await tx
            .insert(contactTags)
            .values({ workspaceId: auth.workspaceId, contactId: id, tagId: tid })
            .onConflictDoNothing();
        }
        return tx
          .select({ id: tags.id, name: tags.name, color: tags.color })
          .from(contactTags)
          .innerJoin(tags, eq(tags.id, contactTags.tagId))
          .where(eq(contactTags.contactId, id));
      });
      res.json({ tags: assigned });
    } catch (err) {
      next(err);
    }
  });

  router.post('/contacts/:id/notes', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid contact id.' });
      const parsed = noteCreateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid note.' });
      const auth = req.auth!;
      const result = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [act] = await tx
          .insert(activities)
          .values({
            workspaceId: auth.workspaceId,
            contactId: id,
            opportunityId: parsed.data.opportunityId ?? null,
            actorUserId: auth.userId,
            activityType: parsed.data.activityType,
            summary: parsed.data.summary,
          })
          .returning();

        // Update lastActivityAt & recompute event-based lead score
        const [contact] = await tx.select().from(contacts).where(eq(contacts.id, id)).limit(1);
        let newScore = contact?.leadScore ?? 50;
        if (contact) {
          const cTags = await tx
            .select({ name: tags.name })
            .from(contactTags)
            .innerJoin(tags, eq(tags.id, contactTags.tagId))
            .where(eq(contactTags.contactId, id));
          const cActs = await tx
            .select({ activityType: activities.activityType })
            .from(activities)
            .where(eq(activities.contactId, id));
          const rules = asScoringRules(
            await tx.select().from(scoringRules).where(eq(scoringRules.workspaceId, auth.workspaceId))
          );
          newScore = evaluateScoringRules(
            {
              email: contact.email,
              phoneE164: contact.phoneE164,
              phoneRaw: contact.phoneRaw,
              source: contact.source,
              category: contact.category,
              notes: contact.notes,
              tags: cTags.map((t) => t.name),
              customFields: contact.customFieldsJson,
              activityTypes: cActs.map((a) => a.activityType),
              lastActivityAt: new Date(),
            },
            rules
          ).score;
          await tx
            .update(contacts)
            .set({ lastActivityAt: new Date(), leadScore: newScore, updatedAt: new Date() })
            .where(eq(contacts.id, id));
        }
        return { activity: act, leadScore: newScore };
      });
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  });

  // ==========================================
  // TAGS & CUSTOM FIELDS
  // ==========================================
  router.get('/tags', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        await ensureWorkspaceCrmDefaults(tx, auth.workspaceId);
        return tx.select().from(tags).where(eq(tags.workspaceId, auth.workspaceId)).orderBy(asc(tags.name));
      });
      res.json({ tags: rows });
    } catch (err) {
      next(err);
    }
  });

  router.post('/tags', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const parsed = tagCreateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid tag.' });
      const auth = req.auth!;
      const row = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        await tx.insert(tags).values({ workspaceId: auth.workspaceId, name: parsed.data.name, color: parsed.data.color }).onConflictDoNothing();
        const [found] = await tx
          .select()
          .from(tags)
          .where(and(eq(tags.workspaceId, auth.workspaceId), sql`lower(${tags.name}) = lower(${parsed.data.name})`))
          .limit(1);
        return found;
      });
      res.status(201).json({ tag: row });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/tags/:id', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid tag id.' });
      const auth = req.auth!;
      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) =>
        tx.delete(tags).where(and(eq(tags.id, id), eq(tags.workspaceId, auth.workspaceId)))
      );
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  router.get('/custom-fields', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) =>
        tx.select().from(customFieldDefs).where(eq(customFieldDefs.workspaceId, auth.workspaceId)).orderBy(asc(customFieldDefs.label))
      );
      res.json({ customFields: rows });
    } catch (err) {
      next(err);
    }
  });

  router.post('/custom-fields', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const parsed = customFieldCreateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid custom field.' });
      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) =>
        tx
          .insert(customFieldDefs)
          .values({
            workspaceId: auth.workspaceId,
            entityType: parsed.data.entityType,
            fieldKey: parsed.data.fieldKey,
            label: parsed.data.label,
            fieldType: parsed.data.fieldType,
            optionsJson: parsed.data.options,
          })
          .returning()
      );
      res.status(201).json({ customField: row });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/custom-fields/:id', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid field id.' });
      const auth = req.auth!;
      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) =>
        tx.delete(customFieldDefs).where(and(eq(customFieldDefs.id, id), eq(customFieldDefs.workspaceId, auth.workspaceId)))
      );
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // ==========================================
  // SAVED SEGMENTS (Smart Lists)
  // ==========================================
  router.get('/segments', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) =>
        tx
          .select()
          .from(savedSegments)
          .where(and(eq(savedSegments.workspaceId, auth.workspaceId), isNull(savedSegments.deletedAt)))
          .orderBy(desc(savedSegments.createdAt))
      );
      res.json({ segments: rows });
    } catch (err) {
      next(err);
    }
  });

  router.post('/segments', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const parsed = segmentCreateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid segment.' });
      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) =>
        tx
          .insert(savedSegments)
          .values({
            workspaceId: auth.workspaceId,
            createdByUserId: auth.userId,
            name: parsed.data.name,
            filterAstJson: parsed.data.filterAst,
          })
          .returning()
      );
      res.status(201).json({ segment: row });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/segments/:id', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid segment id.' });
      const auth = req.auth!;
      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) =>
        tx
          .update(savedSegments)
          .set({ deletedAt: new Date(), updatedAt: new Date() })
          .where(and(eq(savedSegments.id, id), eq(savedSegments.workspaceId, auth.workspaceId)))
      );
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // ==========================================
  // SCORING RULES
  // ==========================================
  router.get('/scoring-rules', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        await ensureWorkspaceCrmDefaults(tx, auth.workspaceId);
        return tx
          .select()
          .from(scoringRules)
          .where(eq(scoringRules.workspaceId, auth.workspaceId))
          .orderBy(asc(scoringRules.priority));
      });
      res.json({ rules: rows });
    } catch (err) {
      next(err);
    }
  });

  router.post('/scoring-rules', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const parsed = scoringRuleCreateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid scoring rule.' });
      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) =>
        tx
          .insert(scoringRules)
          .values({
            workspaceId: auth.workspaceId,
            name: parsed.data.name,
            ruleKind: parsed.data.ruleKind,
            conditionJson: parsed.data.conditionJson,
            points: parsed.data.points,
            isActive: parsed.data.isActive,
            priority: parsed.data.priority,
          })
          .returning()
      );
      res.status(201).json({ rule: row });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/scoring-rules/:id', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid rule id.' });
      const parsed = scoringRuleUpdateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid update.' });
      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) =>
        tx
          .update(scoringRules)
          .set({ ...parsed.data, updatedAt: new Date() })
          .where(and(eq(scoringRules.id, id), eq(scoringRules.workspaceId, auth.workspaceId)))
          .returning()
      );
      if (!row) return void res.status(404).json({ error: 'Rule not found.' });
      res.json({ rule: row });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/scoring-rules/:id', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid rule id.' });
      const auth = req.auth!;
      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) =>
        tx.delete(scoringRules).where(and(eq(scoringRules.id, id), eq(scoringRules.workspaceId, auth.workspaceId)))
      );
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  router.post('/scoring-rules/recalculate', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const auth = req.auth!;
      const updatedCount = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const rules = asScoringRules(
          await tx.select().from(scoringRules).where(eq(scoringRules.workspaceId, auth.workspaceId))
        );
        const allContacts = await tx
          .select()
          .from(contacts)
          .where(and(eq(contacts.workspaceId, auth.workspaceId), isNull(contacts.deletedAt), isNull(contacts.mergedIntoId)));
        const allTags = await tx
          .select({ contactId: contactTags.contactId, name: tags.name })
          .from(contactTags)
          .innerJoin(tags, eq(tags.id, contactTags.tagId))
          .where(eq(contactTags.workspaceId, auth.workspaceId));
        const allActs = await tx
          .select({ contactId: activities.contactId, activityType: activities.activityType })
          .from(activities)
          .where(eq(activities.workspaceId, auth.workspaceId));

        const tMap = new Map<string, string[]>();
        for (const t of allTags) {
          const arr = tMap.get(t.contactId) || [];
          arr.push(t.name);
          tMap.set(t.contactId, arr);
        }
        const aMap = new Map<string, string[]>();
        for (const a of allActs) {
          if (!a.contactId) continue;
          const arr = aMap.get(a.contactId) || [];
          arr.push(a.activityType);
          aMap.set(a.contactId, arr);
        }

        let count = 0;
        for (const c of allContacts) {
          const { score } = evaluateScoringRules(
            {
              email: c.email,
              phoneE164: c.phoneE164,
              phoneRaw: c.phoneRaw,
              website: String((c.customFieldsJson as Record<string, unknown>)?.website || ''),
              source: c.source,
              category: c.category,
              notes: c.notes,
              tags: tMap.get(c.id) || [],
              customFields: c.customFieldsJson,
              activityTypes: aMap.get(c.id) || [],
              lastActivityAt: c.lastActivityAt,
            },
            rules
          );
          if (score !== c.leadScore) {
            await tx.update(contacts).set({ leadScore: score, updatedAt: new Date() }).where(eq(contacts.id, c.id));
            count += 1;
          }
        }
        return count;
      });
      await domainEvents.emit({
        type: 'score.recalculated',
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        entityType: 'scoring_rules',
        payload: { updatedCount },
        ipAddress: req.ip,
      });
      res.json({ ok: true, updatedCount });
    } catch (err) {
      next(err);
    }
  });

  // ==========================================
  // PIPELINES & OPPORTUNITIES (Kanban Board)
  // ==========================================
  router.get('/pipelines', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        await ensureWorkspaceCrmDefaults(tx, auth.workspaceId);
        const pls = await tx
          .select()
          .from(pipelines)
          .where(and(eq(pipelines.workspaceId, auth.workspaceId), isNull(pipelines.deletedAt)))
          .orderBy(desc(pipelines.isDefault), asc(pipelines.createdAt));
        const sts = await tx
          .select()
          .from(pipelineStages)
          .where(eq(pipelineStages.workspaceId, auth.workspaceId))
          .orderBy(asc(pipelineStages.position));
        return pls.map((p) => ({
          ...p,
          stages: sts.filter((s) => s.pipelineId === p.id),
        }));
      });
      res.json({ pipelines: rows });
    } catch (err) {
      next(err);
    }
  });

  router.post('/pipelines', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const parsed = pipelineCreateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid pipeline.' });
      const auth = req.auth!;
      const stagesInput = parsed.data.stages || [
        { name: 'Lead In', winProbability: 15, rottenAfterDays: 7, color: '#64748b' },
        { name: 'Qualified', winProbability: 40, rottenAfterDays: 14, color: '#2563eb' },
        { name: 'Proposal', winProbability: 70, rottenAfterDays: 14, color: '#d97706' },
        { name: 'Won', winProbability: 100, rottenAfterDays: 365, color: '#059669' },
        { name: 'Lost', winProbability: 0, rottenAfterDays: 365, color: '#dc2626' },
      ];
      const created = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [pl] = await tx.insert(pipelines).values({ workspaceId: auth.workspaceId, name: parsed.data.name }).returning();
        const sts = await tx
          .insert(pipelineStages)
          .values(
            stagesInput.map((s, idx) => ({
              workspaceId: auth.workspaceId,
              pipelineId: pl.id,
              name: s.name,
              position: idx,
              winProbability: s.winProbability,
              rottenAfterDays: s.rottenAfterDays,
              color: s.color,
            }))
          )
          .returning();
        return { ...pl, stages: sts };
      });
      res.status(201).json({ pipeline: created });
    } catch (err) {
      next(err);
    }
  });

  router.post('/pipelines/:id/stages', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const pipelineId = parseUuid(req.params.id);
      if (!pipelineId) return void res.status(400).json({ error: 'Invalid pipeline id.' });
      const parsed = pipelineStageCreateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid stage.' });
      const auth = req.auth!;
      const [stage] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const existing = await tx.select({ position: pipelineStages.position }).from(pipelineStages).where(eq(pipelineStages.pipelineId, pipelineId));
        const pos = parsed.data.position ?? (existing.length > 0 ? Math.max(...existing.map((e) => e.position)) + 1 : 0);
        return tx
          .insert(pipelineStages)
          .values({
            workspaceId: auth.workspaceId,
            pipelineId,
            name: parsed.data.name,
            position: pos,
            winProbability: parsed.data.winProbability,
            rottenAfterDays: parsed.data.rottenAfterDays,
            color: parsed.data.color,
          })
          .returning();
      });
      res.status(201).json({ stage });
    } catch (err) {
      next(err);
    }
  });

  router.get('/opportunities', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const pipelineId = parseUuid(req.query.pipelineId);
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        await ensureWorkspaceCrmDefaults(tx, auth.workspaceId);
        const conds: SQL[] = [eq(opportunities.workspaceId, auth.workspaceId), isNull(opportunities.deletedAt)];
        if (pipelineId) conds.push(eq(opportunities.pipelineId, pipelineId));
        const list = await tx
          .select({
            id: opportunities.id,
            title: opportunities.title,
            pipelineId: opportunities.pipelineId,
            stageId: opportunities.stageId,
            stageName: pipelineStages.name,
            winProbability: pipelineStages.winProbability,
            rottenAfterDays: pipelineStages.rottenAfterDays,
            contactId: opportunities.contactId,
            contactName: contacts.fullName,
            companyId: opportunities.companyId,
            companyName: companies.name,
            valueCents: opportunities.valueCents,
            currency: opportunities.currency,
            status: opportunities.status,
            lossReason: opportunities.lossReason,
            expectedCloseDate: opportunities.expectedCloseDate,
            stageEnteredAt: opportunities.stageEnteredAt,
            createdAt: opportunities.createdAt,
          })
          .from(opportunities)
          .innerJoin(pipelineStages, eq(pipelineStages.id, opportunities.stageId))
          .leftJoin(contacts, eq(contacts.id, opportunities.contactId))
          .leftJoin(companies, eq(companies.id, opportunities.companyId))
          .where(and(...conds))
          .orderBy(desc(opportunities.updatedAt));

        const nowMs = Date.now();
        return list.map((o) => {
          const daysInStage = Math.floor((nowMs - new Date(o.stageEnteredAt).getTime()) / (1000 * 60 * 60 * 24));
          const isStale = o.status === 'open' && daysInStage >= o.rottenAfterDays;
          const weightedCents = Math.round((o.valueCents * o.winProbability) / 100);
          return { ...o, daysInStage, isStale, weightedCents };
        });
      });
      res.json({ opportunities: rows });
    } catch (err) {
      next(err);
    }
  });

  router.post('/opportunities', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const parsed = opportunityCreateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid opportunity.' });
      const auth = req.auth!;
      const created = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        await ensureWorkspaceCrmDefaults(tx, auth.workspaceId);
        let pipelineId = parsed.data.pipelineId ?? null;
        let stageId = parsed.data.stageId ?? null;

        if (!pipelineId) {
          const [pl] = await tx
            .select()
            .from(pipelines)
            .where(and(eq(pipelines.workspaceId, auth.workspaceId), isNull(pipelines.deletedAt)))
            .orderBy(desc(pipelines.isDefault), asc(pipelines.createdAt))
            .limit(1);
          if (!pl) throw new Error('No pipeline configured.');
          pipelineId = pl.id;
        }
        if (!stageId) {
          const [st] = await tx
            .select()
            .from(pipelineStages)
            .where(eq(pipelineStages.pipelineId, pipelineId))
            .orderBy(asc(pipelineStages.position))
            .limit(1);
          if (!st) throw new Error('Pipeline has no stages.');
          stageId = st.id;
        }

        const [opp] = await tx
          .insert(opportunities)
          .values({
            workspaceId: auth.workspaceId,
            pipelineId,
            stageId,
            contactId: parsed.data.contactId ?? null,
            companyId: parsed.data.companyId ?? null,
            title: parsed.data.title,
            valueCents: parsed.data.valueCents,
            currency: parsed.data.currency,
            expectedCloseDate: parsed.data.expectedCloseDate ?? null,
            ownerId: auth.userId,
          })
          .returning();

        await tx.insert(activities).values({
          workspaceId: auth.workspaceId,
          contactId: opp.contactId,
          companyId: opp.companyId,
          opportunityId: opp.id,
          actorUserId: auth.userId,
          activityType: 'opportunity_created',
          summary: `Deal created: "${opp.title}" ($${(opp.valueCents / 100).toLocaleString()})`,
          payloadJson: { valueCents: opp.valueCents, stageId: opp.stageId },
        });
        return opp;
      });

      await domainEvents.emit({
        type: 'opportunity.created',
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        entityType: 'opportunity',
        entityId: created.id,
        payload: { title: created.title, valueCents: created.valueCents, stageId: created.stageId },
        ipAddress: req.ip,
      });

      res.status(201).json({ opportunity: created });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/opportunities/:id', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid opportunity id.' });
      const parsed = opportunityUpdateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid update.' });
      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) =>
        tx
          .update(opportunities)
          .set({ ...parsed.data, updatedAt: new Date() })
          .where(and(eq(opportunities.id, id), eq(opportunities.workspaceId, auth.workspaceId)))
          .returning()
      );
      if (!row) return void res.status(404).json({ error: 'Opportunity not found.' });
      res.json({ opportunity: row });
    } catch (err) {
      next(err);
    }
  });

  // Kanban Stage Move (transactional, logs immutable activity, emits opportunity.stage_changed / won / lost)
  router.patch('/opportunities/:id/move', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid opportunity id.' });
      const parsed = opportunityMoveSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid move payload.' });
      const auth = req.auth!;

      const moved = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [existing] = await tx
          .select()
          .from(opportunities)
          .where(and(eq(opportunities.id, id), eq(opportunities.workspaceId, auth.workspaceId), isNull(opportunities.deletedAt)))
          .limit(1);
        if (!existing) return null;

        const [fromStage] = await tx.select().from(pipelineStages).where(eq(pipelineStages.id, existing.stageId)).limit(1);
        const [toStage] = await tx
          .select()
          .from(pipelineStages)
          .where(and(eq(pipelineStages.id, parsed.data.stageId), eq(pipelineStages.workspaceId, auth.workspaceId)))
          .limit(1);
        if (!toStage) throw new Error('Target pipeline stage not found.');

        let nextStatus = parsed.data.status || existing.status;
        if (!parsed.data.status) {
          const lowerName = toStage.name.toLowerCase();
          if (lowerName === 'won' || toStage.winProbability === 100) nextStatus = 'won';
          else if (lowerName === 'lost' || toStage.winProbability === 0) nextStatus = 'lost';
          else nextStatus = 'open';
        }
        const nextLossReason = nextStatus === 'lost' ? parsed.data.lossReason ?? existing.lossReason : '';

        const [updated] = await tx
          .update(opportunities)
          .set({
            pipelineId: toStage.pipelineId,
            stageId: toStage.id,
            status: nextStatus,
            lossReason: nextLossReason,
            stageEnteredAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(opportunities.id, id))
          .returning();

        await tx.insert(activities).values({
          workspaceId: auth.workspaceId,
          contactId: updated.contactId,
          companyId: updated.companyId,
          opportunityId: updated.id,
          actorUserId: auth.userId,
          activityType: 'opportunity_stage_changed',
          summary: `Deal "${updated.title}" moved ${fromStage?.name || 'Stage'} → ${toStage.name}${nextLossReason ? ` (Reason: ${nextLossReason})` : ''}`,
          payloadJson: {
            fromStageId: existing.stageId,
            fromStageName: fromStage?.name || '',
            toStageId: toStage.id,
            toStageName: toStage.name,
            status: nextStatus,
            lossReason: nextLossReason,
          },
        });
        return { opportunity: updated, fromStageName: fromStage?.name || '', toStageName: toStage.name };
      });
      if (!moved) return void res.status(404).json({ error: 'Opportunity not found.' });

      await domainEvents.emit({
        type: 'opportunity.stage_changed',
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        entityType: 'opportunity',
        entityId: moved.opportunity.id,
        payload: {
          fromStage: moved.fromStageName,
          toStage: moved.toStageName,
          status: moved.opportunity.status,
          valueCents: moved.opportunity.valueCents,
        },
        ipAddress: req.ip,
      });
      if (moved.opportunity.status === 'won') {
        await domainEvents.emit({
          type: 'opportunity.won',
          workspaceId: auth.workspaceId,
          actorUserId: auth.userId,
          entityType: 'opportunity',
          entityId: moved.opportunity.id,
          payload: { valueCents: moved.opportunity.valueCents },
          ipAddress: req.ip,
        });
      } else if (moved.opportunity.status === 'lost') {
        await domainEvents.emit({
          type: 'opportunity.lost',
          workspaceId: auth.workspaceId,
          actorUserId: auth.userId,
          entityType: 'opportunity',
          entityId: moved.opportunity.id,
          payload: { lossReason: moved.opportunity.lossReason },
          ipAddress: req.ip,
        });
      }

      res.json(moved);
    } catch (err) {
      next(err);
    }
  });

  // ==========================================
  // TASKS
  // ==========================================
  router.get('/tasks', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const contactId = parseUuid(req.query.contactId);
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const conds: SQL[] = [eq(tasks.workspaceId, auth.workspaceId), isNull(tasks.deletedAt)];
        if (contactId) conds.push(eq(tasks.contactId, contactId));
        return tx.select().from(tasks).where(and(...conds)).orderBy(asc(tasks.completedAt), asc(tasks.dueAt), desc(tasks.createdAt)).limit(200);
      });
      res.json({ tasks: rows });
    } catch (err) {
      next(err);
    }
  });

  router.post('/tasks', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const parsed = taskCreateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid task.' });
      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const inserted = await tx
          .insert(tasks)
          .values({
            workspaceId: auth.workspaceId,
            contactId: parsed.data.contactId ?? null,
            opportunityId: parsed.data.opportunityId ?? null,
            assigneeId: auth.userId,
            title: parsed.data.title,
            dueAt: parsed.data.dueAt ? new Date(parsed.data.dueAt) : null,
            priority: parsed.data.priority,
          })
          .returning();
        if (parsed.data.contactId) {
          await tx.insert(activities).values({
            workspaceId: auth.workspaceId,
            contactId: parsed.data.contactId,
            opportunityId: parsed.data.opportunityId ?? null,
            actorUserId: auth.userId,
            activityType: 'task_created',
            summary: `Task created: "${parsed.data.title}"`,
            payloadJson: { priority: parsed.data.priority, dueAt: parsed.data.dueAt ?? null },
          });
        }
        return inserted;
      });
      await domainEvents.emit({
        type: 'task.created',
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        entityType: 'task',
        entityId: row.id,
        payload: { title: row.title, contactId: row.contactId },
        ipAddress: req.ip,
      });
      res.status(201).json({ task: row });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/tasks/:id', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid task id.' });
      const parsed = taskUpdateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid task update.' });
      const auth = req.auth!;
      const updates: Record<string, unknown> = { updatedAt: new Date() };
      if (parsed.data.title !== undefined) updates.title = parsed.data.title;
      if (parsed.data.priority !== undefined) updates.priority = parsed.data.priority;
      if (parsed.data.dueAt !== undefined) updates.dueAt = parsed.data.dueAt ? new Date(parsed.data.dueAt) : null;
      if (parsed.data.completed !== undefined) updates.completedAt = parsed.data.completed ? new Date() : null;

      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const resRows = await tx
          .update(tasks)
          .set(updates)
          .where(and(eq(tasks.id, id), eq(tasks.workspaceId, auth.workspaceId)))
          .returning();
        if (resRows[0] && parsed.data.completed && resRows[0].contactId) {
          await tx.insert(activities).values({
            workspaceId: auth.workspaceId,
            contactId: resRows[0].contactId,
            actorUserId: auth.userId,
            activityType: 'task_completed',
            summary: `Task completed: "${resRows[0].title}"`,
          });
        }
        return resRows;
      });
      if (!row) return void res.status(404).json({ error: 'Task not found.' });
      if (parsed.data.completed) {
        await domainEvents.emit({
          type: 'task.completed',
          workspaceId: auth.workspaceId,
          actorUserId: auth.userId,
          entityType: 'task',
          entityId: row.id,
          payload: { title: row.title },
          ipAddress: req.ip,
        });
      }
      res.json({ task: row });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/tasks/:id', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid task id.' });
      const auth = req.auth!;
      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) =>
        tx.update(tasks).set({ deletedAt: new Date() }).where(and(eq(tasks.id, id), eq(tasks.workspaceId, auth.workspaceId)))
      );
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // ==========================================
  // SERVER-SIDE B2B LEAD FINDER JOBS & 1-CLICK PROMOTION
  // ==========================================
  router.get('/finder/jobs', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) =>
        tx
          .select()
          .from(prospectingJobs)
          .where(eq(prospectingJobs.workspaceId, auth.workspaceId))
          .orderBy(desc(prospectingJobs.createdAt))
          .limit(20)
      );
      res.json({ jobs: rows });
    } catch (err) {
      next(err);
    }
  });

  router.post('/finder/jobs', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const parsed = finderJobCreateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid search.' });
      const auth = req.auth!;
      const cacheKey = buildFinderCacheKey(parsed.data.category, parsed.data.location);

      if (parsed.data.forceRefresh) {
        await getRedis().del(`lp:finder:cache:${cacheKey}`).catch(() => undefined);
      }

      const [job] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) =>
        tx
          .insert(prospectingJobs)
          .values({
            workspaceId: auth.workspaceId,
            createdByUserId: auth.userId,
            category: parsed.data.category,
            location: parsed.data.location,
            cacheKey,
            status: 'queued',
          })
          .returning()
      );

      // Enqueue into durable BullMQ ledger (best-effort) AND kick off immediate guarded execution
      // so searches work seamlessly whether or not a separate worker window is running!
      enqueueWorkspaceJob({
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        jobType: 'prospecting.search',
        idempotencyKey: `finder-${job.id}`,
        payload: { prospectingJobId: job.id },
      }).catch(() => undefined);

      setImmediate(() => {
        void executeProspectingJob({
          jobId: job.id,
          workspaceId: auth.workspaceId,
          actorUserId: auth.userId,
        });
      });

      res.status(202).json({ job });
    } catch (err) {
      next(err);
    }
  });

  router.get('/finder/jobs/:id', async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid job id.' });
      const auth = req.auth!;
      const data = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [job] = await tx
          .select()
          .from(prospectingJobs)
          .where(and(eq(prospectingJobs.id, id), eq(prospectingJobs.workspaceId, auth.workspaceId)))
          .limit(1);
        if (!job) return null;
        const rows = await tx
          .select()
          .from(prospects)
          .where(and(eq(prospects.jobId, id), eq(prospects.workspaceId, auth.workspaceId)))
          .orderBy(desc(prospects.score));
        return { job, prospects: rows };
      });
      if (!data) return void res.status(404).json({ error: 'Prospecting job not found.' });
      res.json(data);
    } catch (err) {
      next(err);
    }
  });

  // 1-click "Save to CRM + Create Deal + Tag"
  router.post('/finder/jobs/:id/promote', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid job id.' });
      const parsed = finderPromoteSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid promote request.' });
      const auth = req.auth!;
      const d = parsed.data;

      const promoted = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        await ensureWorkspaceCrmDefaults(tx, auth.workspaceId);

        let pipelineId = d.pipelineId ?? null;
        let stageId = d.stageId ?? null;
        if (d.createDeal) {
          if (!pipelineId) {
            const [pl] = await tx
              .select()
              .from(pipelines)
              .where(and(eq(pipelines.workspaceId, auth.workspaceId), isNull(pipelines.deletedAt)))
              .orderBy(desc(pipelines.isDefault), asc(pipelines.createdAt))
              .limit(1);
            pipelineId = pl?.id ?? null;
          }
          if (pipelineId && !stageId) {
            const [st] = await tx
              .select()
              .from(pipelineStages)
              .where(eq(pipelineStages.pipelineId, pipelineId))
              .orderBy(asc(pipelineStages.position))
              .limit(1);
            stageId = st?.id ?? null;
          }
        }

        const tagIds = d.tagName ? await ensureTagIds(tx, auth.workspaceId, [d.tagName]) : [];
        const rows = await tx
          .select()
          .from(prospects)
          .where(and(eq(prospects.jobId, id), eq(prospects.workspaceId, auth.workspaceId), inArray(prospects.id, d.prospectIds)));

        const rules = asScoringRules(
          await tx.select().from(scoringRules).where(eq(scoringRules.workspaceId, auth.workspaceId))
        );

        const results: Array<{ prospectId: string; contactId: string; opportunityId: string | null }> = [];
        for (const p of rows) {
          // Company upsert by name
          let companyId: string | null = null;
          const [existingCo] = await tx
            .select({ id: companies.id })
            .from(companies)
            .where(and(eq(companies.workspaceId, auth.workspaceId), sql`lower(${companies.name}) = lower(${p.name})`, isNull(companies.deletedAt)))
            .limit(1);
          if (existingCo) {
            companyId = existingCo.id;
          } else {
            const [newCo] = await tx
              .insert(companies)
              .values({
                workspaceId: auth.workspaceId,
                name: p.name,
                website: p.website,
                domain: p.domain,
                phone: p.phone,
                industry: p.category,
                address: p.address,
              })
              .returning({ id: companies.id });
            companyId = newCo.id;
          }

          // Contact dedupe/upsert
          let contactId = p.promotedContactId;
          if (!contactId) {
            const dups = await findDuplicatesForContact(tx, auth.workspaceId, p.email, p.phoneE164);
            if (dups.length > 0) {
              contactId = dups[0].id;
            } else {
              const parts = splitFullName(p.name);
              const { score } = evaluateScoringRules(
                {
                  email: p.email,
                  phoneE164: p.phoneE164,
                  phoneRaw: p.phone,
                  website: p.website,
                  source: 'Outbound Finder',
                  category: p.category,
                  notes: `${p.isLive ? 'Live OpenStreetMap listing' : 'Sample listing'} • Tag: ${p.tag}`,
                  tags: d.tagName ? [d.tagName] : [],
                },
                rules
              );
              const [c] = await tx
                .insert(contacts)
                .values({
                  workspaceId: auth.workspaceId,
                  companyId,
                  firstName: parts.firstName,
                  lastName: parts.lastName,
                  fullName: parts.fullName,
                  email: p.email,
                  phoneRaw: p.phone,
                  phoneE164: p.phoneE164,
                  source: 'Outbound Finder',
                  category: p.category || 'General',
                  status: 'New',
                  leadScore: score,
                  notes: `${p.isLive ? 'Live OpenStreetMap listing' : 'Sample listing'} • Tag: ${p.tag}`,
                  customFieldsJson: {
                    ...(p.website ? { website: p.website } : {}),
                    ...(p.address ? { address: p.address } : {}),
                    sourceKey: p.sourceKey,
                  },
                })
                .returning({ id: contacts.id });
              contactId = c.id;
            }
          }

          for (const tid of tagIds) {
            await tx.insert(contactTags).values({ workspaceId: auth.workspaceId, contactId, tagId: tid }).onConflictDoNothing();
          }

          let oppId = p.promotedOpportunityId;
          if (d.createDeal && !oppId && pipelineId && stageId) {
            const [opp] = await tx
              .insert(opportunities)
              .values({
                workspaceId: auth.workspaceId,
                contactId,
                companyId,
                pipelineId,
                stageId,
                title: `${p.name} — ${p.category || 'Opportunity'}`,
                valueCents: d.dealValueCents,
                ownerId: auth.userId,
              })
              .returning({ id: opportunities.id });
            oppId = opp.id;
          }

          await tx
            .update(prospects)
            .set({ promotedContactId: contactId, promotedOpportunityId: oppId, updatedAt: new Date() })
            .where(eq(prospects.id, p.id));

          await tx.insert(activities).values({
            workspaceId: auth.workspaceId,
            contactId,
            companyId,
            opportunityId: oppId,
            actorUserId: auth.userId,
            activityType: 'prospect_promoted',
            summary: `Promoted from Lead Finder${d.tagName ? ` • Tag: ${d.tagName}` : ''}${oppId ? ' • Deal created' : ''}`,
            payloadJson: { prospectId: p.id, sourceKey: p.sourceKey, isLive: p.isLive },
          });

          results.push({ prospectId: p.id, contactId, opportunityId: oppId });
        }

        return results;
      });

      await domainEvents.emit({
        type: 'prospect.promoted',
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        entityType: 'prospecting_job',
        entityId: id,
        payload: { count: promoted.length, createDeal: d.createDeal, tagName: d.tagName },
        ipAddress: req.ip,
      });

      res.json({ promoted, count: promoted.length });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
