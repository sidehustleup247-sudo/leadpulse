import { and, eq, gte, ilike, inArray, isNotNull, isNull, lte, ne, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { contacts, contactTags, tags } from '../db/schema.js';

export const SEGMENT_FIELDS = [
  'name',
  'email',
  'phone_e164',
  'source',
  'category',
  'status',
  'lead_score',
  'dnd_email',
  'dnd_sms',
  'tag',
  'has_email',
  'has_phone',
  'created_at',
] as const;

export const SEGMENT_OPS = ['eq', 'neq', 'contains', 'gte', 'lte', 'in'] as const;

export const segmentRuleSchema = z.object({
  field: z.string().trim().min(1).max(80),
  op: z.enum(SEGMENT_OPS),
  value: z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]),
});

export const segmentAstSchema = z.object({
  logic: z.enum(['AND', 'OR']).default('AND'),
  rules: z.array(segmentRuleSchema).max(25).default([]),
});

export type SegmentAst = z.infer<typeof segmentAstSchema>;
export type SegmentRule = z.infer<typeof segmentRuleSchema>;

function isSafeCustomKey(key: string): boolean {
  return /^[a-zA-Z0-9_]{1,50}$/.test(key);
}

/**
 * Compiles a validated Smart List filter AST into parameterized Drizzle SQL expressions.
 */
export function compileSegmentRule(workspaceId: string, rule: SegmentRule): SQL | undefined {
  const { field, op, value } = rule;

  if (field.startsWith('custom.')) {
    const customKey = field.slice('custom.'.length);
    if (!isSafeCustomKey(customKey)) return undefined;
    const jsonExpr = sql`${contacts.customFieldsJson}->>${customKey}`;
    const strVal = String(value ?? '');
    if (op === 'eq') return sql`lower(coalesce(${jsonExpr}, '')) = lower(${strVal})`;
    if (op === 'neq') return sql`lower(coalesce(${jsonExpr}, '')) <> lower(${strVal})`;
    if (op === 'contains') return sql`coalesce(${jsonExpr}, '') ILIKE ${'%' + strVal + '%'}`;
    return undefined;
  }

  switch (field) {
    case 'name': {
      const s = String(value ?? '');
      if (op === 'eq') return eq(contacts.fullName, s);
      if (op === 'neq') return ne(contacts.fullName, s);
      return ilike(contacts.fullName, `%${s}%`);
    }
    case 'email': {
      const s = String(value ?? '').toLowerCase();
      if (op === 'eq') return eq(contacts.email, s);
      if (op === 'neq') return ne(contacts.email, s);
      return ilike(contacts.email, `%${s}%`);
    }
    case 'phone_e164': {
      const s = String(value ?? '');
      if (op === 'eq') return eq(contacts.phoneE164, s);
      if (op === 'neq') return ne(contacts.phoneE164, s);
      return ilike(sql`coalesce(${contacts.phoneE164}, '')`, `%${s}%`);
    }
    case 'source': {
      const s = String(value ?? '');
      if (op === 'in' && Array.isArray(value) && value.length > 0) return inArray(contacts.source, value);
      if (op === 'neq') return ne(contacts.source, s);
      if (op === 'contains') return ilike(contacts.source, `%${s}%`);
      return eq(contacts.source, s);
    }
    case 'category': {
      const s = String(value ?? '');
      if (op === 'in' && Array.isArray(value) && value.length > 0) return inArray(contacts.category, value);
      if (op === 'neq') return ne(contacts.category, s);
      if (op === 'contains') return ilike(contacts.category, `%${s}%`);
      return eq(contacts.category, s);
    }
    case 'status': {
      const s = String(value ?? '');
      if (op === 'in' && Array.isArray(value) && value.length > 0) return inArray(contacts.status, value);
      if (op === 'neq') return ne(contacts.status, s);
      if (op === 'contains') return ilike(contacts.status, `%${s}%`);
      return eq(contacts.status, s);
    }
    case 'lead_score': {
      const n = Number(value);
      if (!Number.isFinite(n)) return undefined;
      if (op === 'gte') return gte(contacts.leadScore, n);
      if (op === 'lte') return lte(contacts.leadScore, n);
      if (op === 'neq') return ne(contacts.leadScore, n);
      return eq(contacts.leadScore, n);
    }
    case 'dnd_email':
      return eq(contacts.dndEmail, Boolean(value === true || value === 'true'));
    case 'dnd_sms':
      return eq(contacts.dndSms, Boolean(value === true || value === 'true'));
    case 'has_email':
      return value === true || value === 'true' ? ne(contacts.email, '') : eq(contacts.email, '');
    case 'has_phone':
      return value === true || value === 'true'
        ? isNotNull(contacts.phoneE164)
        : isNull(contacts.phoneE164);
    case 'tag': {
      const tagName = String(value ?? '').trim().toLowerCase();
      if (!tagName) return undefined;
      const cond = sql`EXISTS (
        SELECT 1 FROM lp_v2.contact_tags ct
        JOIN lp_v2.tags t ON t.id = ct.tag_id
        WHERE ct.workspace_id = ${workspaceId}
          AND ct.contact_id = ${contacts.id}
          AND lower(t.name) = ${tagName}
      )`;
      return op === 'neq' ? sql`NOT ${cond}` : cond;
    }
    case 'created_at': {
      const d = new Date(String(value));
      if (Number.isNaN(d.getTime())) return undefined;
      if (op === 'gte') return gte(contacts.createdAt, d);
      if (op === 'lte') return lte(contacts.createdAt, d);
      return undefined;
    }
    default:
      return undefined;
  }
}

export function compileSegmentAst(workspaceId: string, ast: SegmentAst): SQL | undefined {
  const parts: SQL[] = [];
  for (const rule of ast.rules) {
    const compiled = compileSegmentRule(workspaceId, rule);
    if (compiled) parts.push(compiled);
  }
  if (parts.length === 0) return undefined;
  return ast.logic === 'OR' ? or(...parts) : and(...parts);
}
