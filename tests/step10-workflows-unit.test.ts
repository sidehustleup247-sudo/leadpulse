import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildStepIdempotencyKey,
  evaluateConditionAst,
  getStarterWorkflowGraph,
  interpolateWorkflowText,
  pickAbBranch,
  validateWorkflowGraph,
} from '../server/src/workflows/engine.js';

test('validateWorkflowGraph accepts valid DAGs and detects cycle-without-wait loops', () => {
  const starter = getStarterWorkflowGraph('booking_goal');
  const res = validateWorkflowGraph(starter);
  assert.equal(res.valid, true);
  assert.deepEqual(res.triggerTypes, ['form.submitted']);

  // Cycle WITHOUT a wait node -> REJECTED!
  const badCycle = validateWorkflowGraph({
    nodes: [
      { id: 't1', type: 'trigger', label: 'Start', x: 0, y: 0, config: { eventType: 'contact.created' } },
      { id: 'a1', type: 'add_tag', label: 'A', x: 100, y: 0, config: { tagName: 'X' } },
      { id: 'a2', type: 'add_note', label: 'B', x: 200, y: 0, config: { message: 'hi' } },
    ],
    edges: [
      { id: 'e1', source: 't1', target: 'a1', branch: 'default', label: '' },
      { id: 'e2', source: 'a1', target: 'a2', branch: 'default', label: '' },
      { id: 'e3', source: 'a2', target: 'a1', branch: 'default', label: '' },
    ],
  });
  assert.equal(badCycle.valid, false);
  assert.ok(badCycle.errors.some((e) => e.toLowerCase().includes('infinite loop')));

  // Cycle WITH a wait node -> ALLOWED!
  const goodWaitCycle = validateWorkflowGraph({
    nodes: [
      { id: 't1', type: 'trigger', label: 'Start', x: 0, y: 0, config: { eventType: 'contact.created' } },
      { id: 'a1', type: 'add_note', label: 'Ping', x: 100, y: 0, config: { message: 'ping' } },
      { id: 'w1', type: 'wait', label: 'Wait 1d', x: 200, y: 0, config: { durationSeconds: 86400 } },
    ],
    edges: [
      { id: 'e1', source: 't1', target: 'a1', branch: 'default', label: '' },
      { id: 'e2', source: 'a1', target: 'w1', branch: 'default', label: '' },
      { id: 'e3', source: 'w1', target: 'a1', branch: 'default', label: '' },
    ],
  });
  assert.equal(goodWaitCycle.valid, true);

  // Dangling edge + missing trigger -> REJECTED!
  const invalid = validateWorkflowGraph({
    nodes: [{ id: 'a1', type: 'add_tag', label: 'Tag', x: 0, y: 0, config: {} }],
    edges: [{ id: 'e1', source: 'a1', target: 'missing', branch: 'default', label: '' }],
  });
  assert.equal(invalid.valid, false);
  assert.ok(invalid.errors.length >= 2);
});

test('evaluateConditionAst handles AND/OR, tags, numeric comparisons & missing fields safely', () => {
  const ctx = {
    contact: { fullName: 'Ada Lovelace', leadScore: 85, phoneE164: '+15125550199', status: 'Qualified' },
    event: { amount: 250 },
    tags: ['Hot Lead', 'Quiz Lead'],
  };

  assert.equal(
    evaluateConditionAst(
      {
        logic: 'AND',
        rules: [
          { field: 'contact.leadScore', op: 'gte', value: 80 },
          { field: 'contact.phoneE164', op: 'exists' },
          { field: 'tags', op: 'has_tag', value: 'hot lead' },
          { field: 'event.amount', op: 'gt', value: 100 },
        ],
      },
      ctx
    ),
    true
  );

  assert.equal(
    evaluateConditionAst(
      {
        logic: 'OR',
        rules: [
          { field: 'contact.leadScore', op: 'lt', value: 20 },
          { field: 'contact.status', op: 'eq', value: 'qualified' },
        ],
      },
      ctx
    ),
    true
  );

  assert.equal(
    evaluateConditionAst(
      { logic: 'AND', rules: [{ field: 'contact.email', op: 'exists' }] },
      ctx
    ),
    false
  );
});

test('pickAbBranch is deterministic, interpolateWorkflowText substitutes tokens, and idempotency keys are stable', () => {
  const edges = [
    { id: 'ea', source: 'ab1', target: 'nA', branch: 'a', label: 'A' },
    { id: 'eb', source: 'ab1', target: 'nB', branch: 'b', label: 'B' },
  ];
  const r1 = pickAbBranch('enr-123', 'ab1', edges, { a: 50, b: 50 });
  const r2 = pickAbBranch('enr-123', 'ab1', edges, { a: 50, b: 50 });
  assert.equal(r1?.id, r2?.id);

  assert.equal(
    interpolateWorkflowText('Hi {{first_name}} ({{event.plan}})', {
      contact: { fullName: 'Grace Hopper' },
      event: { plan: 'Pro' },
    }),
    'Hi Grace (Pro)'
  );

  assert.equal(buildStepIdempotencyKey('enr1', 'node2', 0), 'enr1:node2:0');
  assert.equal(buildStepIdempotencyKey('enr1', 'node2', 1), 'enr1:node2:1');
});
