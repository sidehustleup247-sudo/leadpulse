import crypto from 'node:crypto';
import { z } from 'zod';

export const WORKFLOW_TRIGGER_TYPES = [
  'contact.created',
  'contact.updated',
  'tag.added',
  'tag.removed',
  'form.submitted',
  'opportunity.created',
  'opportunity.stage_changed',
  'opportunity.won',
  'opportunity.lost',
  'message.received',
  'sms.received',
  'whatsapp.received',
  'social.comment_matched',
  'ad_lead.received',
  'intent_signal.high',
  'booking.created',
  'booking.rescheduled',
  'booking.cancelled',
  'booking.no_show',
  'call.missed',
  'call.ended',
  'review.received',
  'document.sent',
  'document.signed',
  'document.declined',
  'invoice.paid',
  'course.completed',
  'payment.succeeded',
  'payment.refunded',
  'subscription.cancelled',
  'cart.abandoned',
  'order.fulfilled',
  'order.cancelled',
  'webinar.registered',
  'webinar.attended',
  'webinar.missed',
  'inbound.webhook',
  'manual',
] as const;

export type WorkflowTriggerType = (typeof WORKFLOW_TRIGGER_TYPES)[number];

export const WORKFLOW_NODE_TYPES = [
  'trigger',
  'send_email',
  'send_sms',
  'send_whatsapp_template',
  'send_social_dm',
  'internal_notification',
  'update_contact',
  'add_tag',
  'remove_tag',
  'create_opportunity',
  'move_opportunity',
  'create_task',
  'add_note',
  'webhook',
  'wait',
  'if_else',
  'ab_split',
  'goal',
  'request_review',
  'grant_offer',
  'revoke_offer',
  'exit_workflow',
] as const;

export type WorkflowNodeType = (typeof WORKFLOW_NODE_TYPES)[number];

export const conditionRuleSchema = z.object({
  field: z.string().trim().min(1).max(120),
  op: z.enum([
    'eq',
    'neq',
    'contains',
    'not_contains',
    'gt',
    'gte',
    'lt',
    'lte',
    'exists',
    'not_exists',
    'has_tag',
  ]),
  value: z.unknown().optional(),
});

export const conditionAstSchema = z.object({
  logic: z.enum(['AND', 'OR']).default('AND'),
  rules: z.array(conditionRuleSchema).default([]),
});

export type ConditionRule = z.infer<typeof conditionRuleSchema>;
export type ConditionAst = z.infer<typeof conditionAstSchema>;

export const workflowNodeSchema = z.object({
  id: z.string().trim().min(1).max(80),
  type: z.enum(WORKFLOW_NODE_TYPES),
  label: z.string().trim().min(1).max(120),
  x: z.number().finite().default(80),
  y: z.number().finite().default(80),
  config: z.record(z.unknown()).default({}),
});

export const workflowEdgeSchema = z.object({
  id: z.string().trim().min(1).max(80),
  source: z.string().trim().min(1).max(80),
  target: z.string().trim().min(1).max(80),
  branch: z.string().trim().max(40).default('default'),
  label: z.string().trim().max(40).default(''),
});

export const workflowGraphSchema = z.object({
  nodes: z.array(workflowNodeSchema).max(100),
  edges: z.array(workflowEdgeSchema).max(200),
});

export type WorkflowNode = z.infer<typeof workflowNodeSchema>;
export type WorkflowEdge = z.infer<typeof workflowEdgeSchema>;
export type WorkflowGraph = z.infer<typeof workflowGraphSchema>;

export interface GraphValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  triggerTypes: string[];
}

export function extractTriggerTypes(graph: WorkflowGraph): string[] {
  const out = new Set<string>();
  for (const node of graph.nodes) {
    if (node.type === 'trigger') {
      const t = typeof node.config.eventType === 'string' ? node.config.eventType.trim() : '';
      if (t) out.add(t);
    }
  }
  return Array.from(out);
}

/**
 * Validates DAG integrity, triggers, dangling edges, and detects instant cycles
 * that do NOT pass through a `wait` node (preventing runaway infinite loops!).
 */
export function validateWorkflowGraph(graph: WorkflowGraph): GraphValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const nodeMap = new Map<string, WorkflowNode>();

  for (const node of graph.nodes) {
    if (nodeMap.has(node.id)) {
      errors.push(`Duplicate node ID "${node.id}".`);
    }
    nodeMap.set(node.id, node);
  }

  const triggers = graph.nodes.filter((n) => n.type === 'trigger');
  if (triggers.length === 0) {
    errors.push('Workflow must include at least one Trigger node.');
  }

  const triggerTypes = extractTriggerTypes(graph);
  if (triggers.length > 0 && triggerTypes.length === 0) {
    errors.push('Trigger node must specify an eventType.');
  }

  const adjNonWait = new Map<string, string[]>();
  const adjAll = new Map<string, string[]>();
  for (const n of graph.nodes) {
    adjNonWait.set(n.id, []);
    adjAll.set(n.id, []);
  }

  for (const edge of graph.edges) {
    if (!nodeMap.has(edge.source)) {
      errors.push(`Edge "${edge.id}" references missing source node "${edge.source}".`);
      continue;
    }
    if (!nodeMap.has(edge.target)) {
      errors.push(`Edge "${edge.id}" references missing target node "${edge.target}".`);
      continue;
    }
    adjAll.get(edge.source)!.push(edge.target);
    const srcNode = nodeMap.get(edge.source)!;
    // Edges leaving a `wait` node break immediate synchronous loops
    if (srcNode.type !== 'wait') {
      adjNonWait.get(edge.source)!.push(edge.target);
    }
  }

  // DFS cycle detection over non-wait edges (white=0, gray=1, black=2)
  const color = new Map<string, number>();
  let cycleFound = false;
  const dfs = (nodeId: string) => {
    if (cycleFound) return;
    color.set(nodeId, 1);
    for (const nextId of adjNonWait.get(nodeId) ?? []) {
      const c = color.get(nextId) ?? 0;
      if (c === 1) {
        cycleFound = true;
        errors.push(`Infinite loop detected involving node "${nextId}" without a Wait node.`);
        return;
      }
      if (c === 0) dfs(nextId);
    }
    color.set(nodeId, 2);
  };
  for (const n of graph.nodes) {
    if ((color.get(n.id) ?? 0) === 0) dfs(n.id);
  }

  // Reachability warnings from trigger nodes
  const reachable = new Set<string>();
  const stack = triggers.map((t) => t.id);
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (reachable.has(cur)) continue;
    reachable.add(cur);
    for (const nxt of adjAll.get(cur) ?? []) {
      if (!reachable.has(nxt)) stack.push(nxt);
    }
  }
  for (const n of graph.nodes) {
    if (n.type !== 'goal' && !reachable.has(n.id)) {
      warnings.push(`Node "${n.label}" (${n.id}) is not reachable from any trigger.`);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    triggerTypes,
  };
}

function getNestedValue(obj: Record<string, unknown>, dotPath: string): unknown {
  const parts = dotPath.split('.');
  let cur: unknown = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/**
 * Safe AST condition evaluator (zero eval/Function!) supporting contact, event, and tag checks.
 */
export function evaluateConditionAst(
  ast: ConditionAst,
  context: {
    contact?: Record<string, unknown> | null;
    event?: Record<string, unknown>;
    tags?: string[];
  }
): boolean {
  const rules = ast.rules || [];
  if (rules.length === 0) return true;

  const root: Record<string, unknown> = {
    contact: context.contact ?? {},
    event: context.event ?? {},
    tags: context.tags ?? [],
    ...(context.contact ?? {}),
  };

  const evalRule = (r: ConditionRule): boolean => {
    if (r.op === 'has_tag') {
      const targetTag = String(r.value ?? '').trim().toLowerCase();
      return (context.tags ?? []).some((t) => t.toLowerCase() === targetTag);
    }
    const actual = getNestedValue(root, r.field);
    const expected = r.value;

    switch (r.op) {
      case 'exists':
        return actual !== undefined && actual !== null && String(actual).trim() !== '';
      case 'not_exists':
        return actual === undefined || actual === null || String(actual).trim() === '';
      case 'eq':
        return String(actual ?? '').toLowerCase() === String(expected ?? '').toLowerCase();
      case 'neq':
        return String(actual ?? '').toLowerCase() !== String(expected ?? '').toLowerCase();
      case 'contains':
        return String(actual ?? '').toLowerCase().includes(String(expected ?? '').toLowerCase());
      case 'not_contains':
        return !String(actual ?? '').toLowerCase().includes(String(expected ?? '').toLowerCase());
      case 'gt':
        return Number(actual) > Number(expected);
      case 'gte':
        return Number(actual) >= Number(expected);
      case 'lt':
        return Number(actual) < Number(expected);
      case 'lte':
        return Number(actual) <= Number(expected);
      default:
        return false;
    }
  };

  if (ast.logic === 'OR') return rules.some(evalRule);
  return rules.every(evalRule);
}

/**
 * Deterministic percentage-based A/B split router using SHA-256 of enrollment + node ID.
 */
export function pickAbBranch(
  enrollmentId: string,
  nodeId: string,
  edges: WorkflowEdge[],
  weights?: Record<string, number>
): WorkflowEdge | null {
  if (edges.length === 0) return null;
  if (edges.length === 1) return edges[0];

  const totalWeight = edges.reduce((sum, e) => sum + Math.max(1, Number(weights?.[e.branch] ?? 50)), 0);
  const hash = crypto.createHash('sha256').update(`${enrollmentId}:${nodeId}`).digest();
  const bucket = (hash.readUInt32BE(0) / 0xffffffff) * totalWeight;

  let acc = 0;
  for (const edge of edges) {
    acc += Math.max(1, Number(weights?.[edge.branch] ?? 50));
    if (bucket <= acc) return edge;
  }
  return edges[edges.length - 1];
}

export function buildStepIdempotencyKey(
  enrollmentId: string,
  nodeId: string,
  attemptBucket = 0
): string {
  return `${enrollmentId}:${nodeId}:${attemptBucket}`;
}

export function interpolateWorkflowText(
  template: string,
  context: { contact?: Record<string, unknown> | null; event?: Record<string, unknown> }
): string {
  const c = context.contact ?? {};
  const fullName = String(c.fullName || c.full_name || 'there');
  const firstName = String(c.firstName || c.first_name || fullName.split(' ')[0] || 'there');
  const map: Record<string, string> = {
    first_name: firstName,
    full_name: fullName,
    email: String(c.email || ''),
    phone: String(c.phoneE164 || c.phoneRaw || ''),
    status: String(c.status || ''),
    category: String(c.category || ''),
  };
  return String(template ?? '').replace(/\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g, (_m, key: string) => {
    if (key in map) return map[key];
    if (key.startsWith('event.') && context.event) {
      return String(getNestedValue(context.event, key.slice(6)) ?? '');
    }
    return '';
  });
}

export function getStarterWorkflowGraph(
  template: 'booking_goal' | 'lead_followup' | 'missed_call_textback' | 'blank'
): WorkflowGraph {
  if (template === 'missed_call_textback') {
    return {
      nodes: [
        { id: 'trg_1', type: 'trigger', label: 'Missed Call', x: 60, y: 130, config: { eventType: 'call.missed' } },
        { id: 'sms_1', type: 'send_sms', label: 'Auto Text-Back', x: 300, y: 80, config: { body: 'Sorry we missed your call! How can we help you today?', bypassQuietHours: true } },
        { id: 'note_1', type: 'internal_notification', label: 'Alert Team', x: 300, y: 200, config: { message: 'Missed call from {{phone}} — auto SMS text-back triggered.' } },
      ],
      edges: [
        { id: 'e1', source: 'trg_1', target: 'sms_1', branch: 'default', label: '' },
        { id: 'e2', source: 'trg_1', target: 'note_1', branch: 'default', label: '' },
      ],
    };
  }
  if (template === 'booking_goal') {
    return {
      nodes: [
        { id: 'trg_1', type: 'trigger', label: 'Form Submitted', x: 60, y: 120, config: { eventType: 'form.submitted' } },
        { id: 'tag_1', type: 'add_tag', label: 'Tag: Quiz Lead', x: 280, y: 120, config: { tagName: 'Quiz Lead' } },
        { id: 'opp_1', type: 'create_opportunity', label: 'Create Deal ($1,500)', x: 500, y: 120, config: { title: 'Inbound Quiz Lead', valueCents: 150000 } },
        { id: 'note_1', type: 'internal_notification', label: 'Notify Team', x: 720, y: 120, config: { message: 'New quiz lead {{first_name}} entered booking nurture.' } },
        { id: 'wait_1', type: 'wait', label: 'Wait for Booking (2d)', x: 500, y: 260, config: { waitMode: 'duration', durationSeconds: 172800, waitEventType: 'booking.created' } },
        { id: 'goal_1', type: 'goal', label: 'Goal: Call Booked', x: 760, y: 260, config: { eventType: 'booking.created', exitOnGoal: true } },
      ],
      edges: [
        { id: 'e1', source: 'trg_1', target: 'tag_1', branch: 'default', label: '' },
        { id: 'e2', source: 'tag_1', target: 'opp_1', branch: 'default', label: '' },
        { id: 'e3', source: 'opp_1', target: 'note_1', branch: 'default', label: '' },
        { id: 'e4', source: 'note_1', target: 'wait_1', branch: 'default', label: '' },
        { id: 'e5', source: 'wait_1', target: 'goal_1', branch: 'default', label: 'Next' },
      ],
    };
  }
  if (template === 'lead_followup') {
    return {
      nodes: [
        { id: 'trg_1', type: 'trigger', label: 'Contact Created', x: 60, y: 140, config: { eventType: 'contact.created' } },
        { id: 'if_1', type: 'if_else', label: 'Has Phone?', x: 280, y: 140, config: { logic: 'AND', rules: [{ field: 'contact.phoneE164', op: 'exists' }] } },
        { id: 'task_1', type: 'create_task', label: 'Call Lead Task', x: 540, y: 70, config: { title: 'Call {{first_name}} within 5 min', priority: 'high' } },
        { id: 'tag_1', type: 'add_tag', label: 'Tag: Email Only', x: 540, y: 210, config: { tagName: 'Email Only' } },
      ],
      edges: [
        { id: 'e1', source: 'trg_1', target: 'if_1', branch: 'default', label: '' },
        { id: 'e2', source: 'if_1', target: 'task_1', branch: 'yes', label: 'YES' },
        { id: 'e3', source: 'if_1', target: 'tag_1', branch: 'no', label: 'NO' },
      ],
    };
  }
  return {
    nodes: [
      { id: 'trg_1', type: 'trigger', label: 'Contact Created', x: 80, y: 120, config: { eventType: 'contact.created' } },
      { id: 'tag_1', type: 'add_tag', label: 'Add Tag', x: 320, y: 120, config: { tagName: 'Automated' } },
    ],
    edges: [{ id: 'e1', source: 'trg_1', target: 'tag_1', branch: 'default', label: '' }],
  };
}
