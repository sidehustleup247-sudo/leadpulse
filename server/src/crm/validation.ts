import { z } from 'zod';
import { segmentAstSchema } from './segments.js';

export const companyCreateSchema = z.object({
  name: z.string().trim().min(1).max(200),
  website: z.string().trim().max(500).optional().default(''),
  phone: z.string().trim().max(60).optional().default(''),
  industry: z.string().trim().max(120).optional().default(''),
  address: z.string().trim().max(400).optional().default(''),
  size: z.string().trim().max(60).optional().default(''),
});

export const companyUpdateSchema = companyCreateSchema.partial();

export const contactCreateSchema = z.object({
  firstName: z.string().trim().max(100).optional().default(''),
  lastName: z.string().trim().max(100).optional().default(''),
  fullName: z.string().trim().max(200).optional().default(''),
  email: z.string().trim().max(200).optional().default(''),
  phone: z.string().trim().max(60).optional().default(''),
  defaultCountry: z.string().trim().length(2).optional().default('US'),
  companyId: z.string().uuid().nullable().optional(),
  companyName: z.string().trim().max(200).optional().default(''),
  website: z.string().trim().max(500).optional().default(''),
  address: z.string().trim().max(400).optional().default(''),
  timezone: z.string().trim().max(64).optional().default('UTC'),
  source: z.string().trim().max(80).optional().default('Inbound Funnel'),
  category: z.string().trim().max(120).optional().default('General'),
  status: z.string().trim().max(40).optional().default('New'),
  dndEmail: z.boolean().optional().default(false),
  dndSms: z.boolean().optional().default(false),
  notes: z.string().trim().max(4000).optional().default(''),
  customFields: z.record(z.unknown()).optional().default({}),
  tagNames: z.array(z.string().trim().min(1).max(60)).max(20).optional().default([]),
  allowDuplicate: z.boolean().optional().default(false),
});

export const contactUpdateSchema = z.object({
  firstName: z.string().trim().max(100).optional(),
  lastName: z.string().trim().max(100).optional(),
  fullName: z.string().trim().max(200).optional(),
  email: z.string().trim().max(200).optional(),
  phone: z.string().trim().max(60).optional(),
  companyId: z.string().uuid().nullable().optional(),
  timezone: z.string().trim().max(64).optional(),
  source: z.string().trim().max(80).optional(),
  category: z.string().trim().max(120).optional(),
  status: z.string().trim().max(40).optional(),
  ownerId: z.string().uuid().nullable().optional(),
  dndEmail: z.boolean().optional(),
  dndSms: z.boolean().optional(),
  notes: z.string().trim().max(4000).optional(),
  customFields: z.record(z.unknown()).optional(),
});

export const contactMergeSchema = z.object({
  primaryId: z.string().uuid(),
  secondaryId: z.string().uuid(),
  fieldChoices: z
    .record(z.enum(['primary', 'secondary']))
    .optional()
    .default({}),
});

export const contactTagAssignSchema = z.object({
  tagIds: z.array(z.string().uuid()).max(30).optional(),
  tagNames: z.array(z.string().trim().min(1).max(60)).max(30).optional(),
});

export const noteCreateSchema = z.object({
  summary: z.string().trim().min(1).max(4000),
  activityType: z
    .enum(['note', 'call_booked', 'email_reply', 'sms_reply', 'status_change'])
    .optional()
    .default('note'),
  opportunityId: z.string().uuid().nullable().optional(),
});

export const tagCreateSchema = z.object({
  name: z.string().trim().min(1).max(60),
  color: z.string().trim().regex(/^#[0-9a-fA-F]{3,8}$/).optional().default('#2563eb'),
});

export const customFieldCreateSchema = z.object({
  entityType: z.enum(['contact', 'company', 'opportunity']).default('contact'),
  fieldKey: z
    .string()
    .trim()
    .regex(/^[a-zA-Z][a-zA-Z0-9_]{0,49}$/, 'Field key must start with a letter and use letters, numbers, or _'),
  label: z.string().trim().min(1).max(80),
  fieldType: z.enum(['text', 'number', 'date', 'select', 'multiselect', 'bool', 'file']).default('text'),
  options: z.array(z.string().trim().min(1).max(80)).max(40).optional().default([]),
});

export const segmentCreateSchema = z.object({
  name: z.string().trim().min(1).max(100),
  filterAst: segmentAstSchema,
});

export const scoringRuleCreateSchema = z.object({
  name: z.string().trim().min(2).max(100),
  ruleKind: z.enum(['attribute', 'event', 'decay']).default('attribute'),
  conditionJson: z.record(z.unknown()).default({}),
  points: z.coerce.number().int().min(-100).max(100),
  isActive: z.boolean().optional().default(true),
  priority: z.coerce.number().int().min(0).max(1000).optional().default(50),
});

export const scoringRuleUpdateSchema = scoringRuleCreateSchema.partial();

export const pipelineCreateSchema = z.object({
  name: z.string().trim().min(2).max(100),
  stages: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(60),
        winProbability: z.coerce.number().int().min(0).max(100).default(25),
        rottenAfterDays: z.coerce.number().int().min(1).max(365).default(14),
        color: z.string().trim().regex(/^#[0-9a-fA-F]{3,8}$/).default('#2563eb'),
      })
    )
    .min(1)
    .max(15)
    .optional(),
});

export const pipelineStageCreateSchema = z.object({
  name: z.string().trim().min(1).max(60),
  position: z.coerce.number().int().min(0).max(100).optional(),
  winProbability: z.coerce.number().int().min(0).max(100).default(25),
  rottenAfterDays: z.coerce.number().int().min(1).max(365).default(14),
  color: z.string().trim().regex(/^#[0-9a-fA-F]{3,8}$/).default('#2563eb'),
});

export const opportunityCreateSchema = z.object({
  title: z.string().trim().min(1).max(200),
  pipelineId: z.string().uuid().optional(),
  stageId: z.string().uuid().optional(),
  contactId: z.string().uuid().nullable().optional(),
  companyId: z.string().uuid().nullable().optional(),
  valueCents: z.coerce.number().int().min(0).max(1_000_000_000).default(0),
  currency: z.string().trim().length(3).transform((v) => v.toUpperCase()).default('USD'),
  expectedCloseDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
});

export const opportunityUpdateSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  valueCents: z.coerce.number().int().min(0).max(1_000_000_000).optional(),
  status: z.enum(['open', 'won', 'lost', 'abandoned']).optional(),
  lossReason: z.string().trim().max(500).optional(),
  expectedCloseDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
});

export const opportunityMoveSchema = z.object({
  stageId: z.string().uuid(),
  status: z.enum(['open', 'won', 'lost', 'abandoned']).optional(),
  lossReason: z.string().trim().max(500).optional(),
});

export const taskCreateSchema = z.object({
  title: z.string().trim().min(1).max(240),
  contactId: z.string().uuid().nullable().optional(),
  opportunityId: z.string().uuid().nullable().optional(),
  dueAt: z.string().datetime().nullable().optional(),
  priority: z.enum(['low', 'medium', 'high']).default('medium'),
});

export const taskUpdateSchema = z.object({
  title: z.string().trim().min(1).max(240).optional(),
  dueAt: z.string().datetime().nullable().optional(),
  priority: z.enum(['low', 'medium', 'high']).optional(),
  completed: z.boolean().optional(),
});

export const csvPreviewSchema = z.object({
  csv: z.string().min(1).max(5_000_000),
});

export const csvImportSchema = z.object({
  csv: z.string().min(1).max(5_000_000),
  mapping: z.record(z.string().trim().max(80)),
  dedupeMode: z.enum(['skip', 'update', 'create']).default('update'),
  defaultSource: z.string().trim().max(80).default('CSV Import'),
  defaultCountry: z.string().trim().length(2).default('US'),
});

export const finderJobCreateSchema = z.object({
  category: z.string().trim().min(1).max(120),
  location: z.string().trim().min(1).max(160),
  forceRefresh: z.boolean().optional().default(false),
});

export const finderPromoteSchema = z.object({
  prospectIds: z.array(z.string().uuid()).min(1).max(100),
  createDeal: z.boolean().optional().default(true),
  pipelineId: z.string().uuid().optional(),
  stageId: z.string().uuid().optional(),
  dealValueCents: z.coerce.number().int().min(0).max(1_000_000_000).optional().default(150000),
  tagName: z.string().trim().max(60).optional().default('Outbound'),
});
