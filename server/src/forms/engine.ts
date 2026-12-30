import { z } from 'zod';

export const FORM_FIELD_TYPES = [
  'short_text',
  'long_text',
  'email',
  'phone',
  'number',
  'dropdown',
  'radio',
  'checkbox',
  'image_choice',
  'date_time',
  'linear_scale',
  'nps',
  'star_rating',
  'file_upload',
  'signature',
] as const;

export type FormFieldType = (typeof FORM_FIELD_TYPES)[number];

export const FORM_MODES = ['classic', 'quiz', 'survey'] as const;
export type FormMode = (typeof FORM_MODES)[number];

export const BRANCH_OPS = [
  'eq',
  'neq',
  'contains',
  'gt',
  'lt',
  'gte',
  'lte',
  'is_empty',
  'not_empty',
] as const;

export const formOptionSchema = z.object({
  label: z.string().trim().min(1).max(200),
  value: z.string().trim().min(1).max(200).optional(),
  imageUrl: z.string().trim().max(500).optional(),
  score: z.coerce.number().int().min(-100).max(100).optional(),
});

export const formFieldSchema = z.object({
  key: z
    .string()
    .trim()
    .regex(/^[a-zA-Z][a-zA-Z0-9_]{0,49}$/, 'Field key must start with a letter and use letters, digits, or _'),
  type: z.enum(FORM_FIELD_TYPES),
  label: z.string().trim().min(1).max(300),
  placeholder: z.string().trim().max(200).optional().default(''),
  required: z.boolean().optional().default(false),
  page: z.coerce.number().int().min(1).max(20).optional().default(1),
  options: z.array(formOptionSchema).max(30).optional().default([]),
  min: z.coerce.number().optional(),
  max: z.coerce.number().optional(),
  minLabel: z.string().trim().max(60).optional(),
  maxLabel: z.string().trim().max(60).optional(),
  crmMap: z.enum(['none', 'fullName', 'email', 'phone', 'company', 'notes']).optional().default('none'),
});

export const branchConditionSchema = z.object({
  fieldKey: z.string().trim().min(1).max(50),
  op: z.enum(BRANCH_OPS),
  value: z.union([z.string(), z.number(), z.boolean()]).optional().default(''),
});

export const branchRuleSchema = z.object({
  id: z.string().trim().min(1).max(64),
  fromFieldKey: z.string().trim().max(50).optional().default(''),
  logic: z.enum(['AND', 'OR']).default('AND'),
  conditions: z.array(branchConditionSchema).min(1).max(10),
  action: z.enum(['jump_to', 'outcome', 'disqualify']),
  target: z.string().trim().max(100).optional().default(''),
  addTags: z.array(z.string().trim().min(1).max(60)).max(10).optional().default([]),
});

export const formOutcomeSchema = z.object({
  key: z.string().trim().min(1).max(64),
  title: z.string().trim().min(1).max(200),
  message: z.string().trim().max(1000).default(''),
  redirectUrl: z.string().trim().max(500).optional().default(''),
  disqualified: z.boolean().optional().default(false),
});

export const formSchemaDefinition = z.object({
  fields: z.array(formFieldSchema).min(1).max(60),
  rules: z.array(branchRuleSchema).max(50).default([]),
  outcomes: z
    .array(formOutcomeSchema)
    .default([
      {
        key: 'default',
        title: 'Thank You! Your Submission Is Confirmed.',
        message: 'A specialist has received your answers and will reach out shortly.',
        redirectUrl: '',
        disqualified: false,
      },
      {
        key: 'disqualified',
        title: 'Thanks for Reaching Out',
        message: 'Based on your answers, we may not be the best fit right now, but we have saved your inquiry.',
        redirectUrl: '',
        disqualified: true,
      },
    ]),
});

export type FormField = z.infer<typeof formFieldSchema>;
export type BranchRule = z.infer<typeof branchRuleSchema>;
export type BranchCondition = z.infer<typeof branchConditionSchema>;
export type FormSchema = z.infer<typeof formSchemaDefinition>;

/**
 * Safely interpolates {{answer.key}} piping tokens into labels/headlines/thank-you messages.
 */
export function interpolatePiping(
  template: string,
  answers: Record<string, unknown> = {},
  hiddenFields: Record<string, unknown> = {}
): string {
  if (!template || !template.includes('{{')) return template || '';
  return template.replace(/\{\{\s*(answer|utm|hidden)\.([a-zA-Z0-9_]+)\s*\}\}/g, (_m, ns, key) => {
    const source = ns === 'answer' ? answers : hiddenFields;
    const raw = source?.[key];
    if (raw === null || raw === undefined) return '';
    if (Array.isArray(raw)) return raw.map(String).join(', ');
    if (typeof raw === 'object') {
      const obj = raw as Record<string, unknown>;
      return String(obj.filename || obj.url || obj.label || '');
    }
    return String(raw);
  });
}

function normalizeAnswerScalar(val: unknown): string {
  if (val === null || val === undefined) return '';
  if (Array.isArray(val)) return val.map(String).join(', ');
  if (typeof val === 'object') {
    const obj = val as Record<string, unknown>;
    return String(obj.url || obj.objectKey || obj.dataUrl || obj.filename || '');
  }
  return String(val);
}

export function evaluateBranchCondition(cond: BranchCondition, answers: Record<string, unknown>): boolean {
  const raw = answers[cond.fieldKey];
  const str = normalizeAnswerScalar(raw).trim();
  const targetStr = String(cond.value ?? '').trim();
  const lower = str.toLowerCase();
  const targetLower = targetStr.toLowerCase();
  const num = Number(str);
  const targetNum = Number(targetStr);

  switch (cond.op) {
    case 'is_empty':
      return str.length === 0;
    case 'not_empty':
      return str.length > 0;
    case 'eq':
      return lower === targetLower;
    case 'neq':
      return lower !== targetLower;
    case 'contains':
      return Array.isArray(raw)
        ? raw.some((item) => String(item).toLowerCase().includes(targetLower))
        : lower.includes(targetLower);
    case 'gt':
      return Number.isFinite(num) && Number.isFinite(targetNum) && num > targetNum;
    case 'lt':
      return Number.isFinite(num) && Number.isFinite(targetNum) && num < targetNum;
    case 'gte':
      return Number.isFinite(num) && Number.isFinite(targetNum) && num >= targetNum;
    case 'lte':
      return Number.isFinite(num) && Number.isFinite(targetNum) && num <= targetNum;
    default:
      return false;
  }
}

export interface BranchEvaluationResult {
  action: 'next' | 'jump_to' | 'outcome' | 'disqualify';
  target?: string;
  outcomeKey?: string;
  addTags: string[];
  matchedRuleId?: string;
}

/**
 * Evaluates declarative conditional branching rules against current form answers.
 * Collects tags from ALL matching rules and returns the highest-priority navigation action.
 */
export function evaluateBranchRules(
  rules: BranchRule[],
  answers: Record<string, unknown>,
  fromFieldKey?: string
): BranchEvaluationResult {
  const addTags = new Set<string>();
  let nav: Omit<BranchEvaluationResult, 'addTags'> | null = null;

  for (const rule of rules || []) {
    if (fromFieldKey && rule.fromFieldKey && rule.fromFieldKey !== fromFieldKey) continue;
    const results = (rule.conditions || []).map((c) => evaluateBranchCondition(c, answers));
    const matched = rule.logic === 'OR' ? results.some(Boolean) : results.every(Boolean);
    if (!matched) continue;

    for (const tag of rule.addTags || []) {
      if (tag.trim()) addTags.add(tag.trim());
    }

    if (!nav) {
      if (rule.action === 'disqualify') {
        nav = { action: 'disqualify', outcomeKey: rule.target || 'disqualified', matchedRuleId: rule.id };
      } else if (rule.action === 'outcome') {
        nav = { action: 'outcome', outcomeKey: rule.target || 'default', matchedRuleId: rule.id };
      } else if (rule.action === 'jump_to' && rule.target) {
        nav = { action: 'jump_to', target: rule.target, matchedRuleId: rule.id };
      }
    }
  }

  return {
    ...(nav || { action: 'next' as const }),
    addTags: [...addTags],
  };
}

/**
 * Extracts allowed hidden attribution params (UTM, click IDs, referrer, landing URL).
 */
export function extractHiddenFields(raw: unknown): Record<string, string> {
  const ALLOWED = [
    'utm_source',
    'utm_medium',
    'utm_campaign',
    'utm_term',
    'utm_content',
    'gclid',
    'fbclid',
    'referrer',
    'landing_url',
  ];
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== 'object') return out;
  const rec = raw as Record<string, unknown>;
  for (const k of ALLOWED) {
    if (rec[k] !== undefined && rec[k] !== null && String(rec[k]).trim() !== '') {
      out[k] = String(rec[k]).trim().slice(0, 500);
    }
  }
  return out;
}

/**
 * Converts a legacy 3-question LeadPulse funnel preset into a Step 3 Forms & Surveys schema.
 */
export function legacyFunnelToFormSchema(funnel: {
  questions?: Array<{ id?: string; label?: string; options?: string[] }>;
}): FormSchema {
  const qs = Array.isArray(funnel.questions) ? funnel.questions : [];
  const fields: FormField[] = qs.map((q, idx) => ({
    key: q.id && /^[a-zA-Z][a-zA-Z0-9_]*$/.test(q.id) ? q.id : `q${idx + 1}`,
    type: 'radio',
    label: String(q.label || `Question ${idx + 1}`),
    placeholder: '',
    required: true,
    page: idx + 1,
    options: (Array.isArray(q.options) ? q.options : ['Option A', 'Option B']).map((opt) => ({
      label: String(opt),
      value: String(opt),
    })),
    crmMap: 'none',
  }));

  const contactPage = fields.length + 1;
  fields.push(
    {
      key: 'full_name',
      type: 'short_text',
      label: 'Full Name',
      placeholder: 'Alex Rivera',
      required: true,
      page: contactPage,
      options: [],
      crmMap: 'fullName',
    },
    {
      key: 'email',
      type: 'email',
      label: 'Work or Personal Email',
      placeholder: 'alex@company.com',
      required: true,
      page: contactPage,
      options: [],
      crmMap: 'email',
    },
    {
      key: 'phone',
      type: 'phone',
      label: 'Phone Number',
      placeholder: '(555) 123-4567',
      required: true,
      page: contactPage,
      options: [],
      crmMap: 'phone',
    },
    {
      key: 'company',
      type: 'short_text',
      label: 'Company / City (optional)',
      placeholder: 'Acme Co. / Austin, TX',
      required: false,
      page: contactPage,
      options: [],
      crmMap: 'company',
    }
  );

  return {
    fields,
    rules: [],
    outcomes: [
      {
        key: 'default',
        title: 'Thank You! Your Plan Is Ready.',
        message: 'We received your answers and a specialist will follow up shortly.',
        redirectUrl: '',
        disqualified: false,
      },
      {
        key: 'disqualified',
        title: 'Thanks for Reaching Out',
        message: 'Based on your answers, we saved your details for future opportunities.',
        redirectUrl: '',
        disqualified: true,
      },
    ],
  };
}
