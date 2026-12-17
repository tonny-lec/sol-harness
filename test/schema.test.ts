import assert from 'node:assert/strict';
import test from 'node:test';
import { parseIntakeJson, parseIntakePayload } from '../src/schema.ts';

function makeValidRaw(): Record<string, unknown> {
  return {
    objective: 'Export roundYen helper',
    in_scope_files: ['src/pricing.js', 'test/pricing.test.js'],
    explicit_constraints: ['Preserve calculateTotal behavior'],
    non_goals: ['Do not edit src/logger.js'],
    material_assumptions: [],
    unresolved_decisions: [],
    acceptance_checks: ['npm test passes'],
    risk_flags: ['none'],
    proposed_plan_summary: 'Add roundYen and unit tests.',
  };
}

test('parseIntakePayload accepts valid schema-compliant payload', () => {
  const res = parseIntakePayload(makeValidRaw());
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.value.objective, 'Export roundYen helper');
    assert.deepEqual(res.value.risk_flags, ['none']);
  }
});

test('parseIntakePayload rejects missing required properties', () => {
  const raw = makeValidRaw();
  delete raw['non_goals'];
  const res = parseIntakePayload(raw);
  assert.equal(res.ok, false);
});

test('parseIntakePayload rejects unexpected extra properties', () => {
  const raw = makeValidRaw();
  raw['ready'] = true;
  const res = parseIntakePayload(raw);
  assert.equal(res.ok, false);
});

test('parseIntakePayload rejects invalid risk_flags enum values', () => {
  const raw = makeValidRaw();
  raw['risk_flags'] = ['unknown_flag'];
  const res = parseIntakePayload(raw);
  assert.equal(res.ok, false);
});

test('parseIntakePayload rejects more than 3 unresolved_decisions', () => {
  const raw = makeValidRaw();
  const decision = {
    question: 'Q?',
    why_it_matters: 'Matters',
    options: ['A', 'B'],
    recommended_default: 'A',
  };
  raw['unresolved_decisions'] = [decision, decision, decision, decision];
  const res = parseIntakePayload(raw);
  assert.equal(res.ok, false);
});

test('parseIntakeJson fails closed on malformed or oversized JSON', () => {
  assert.equal(parseIntakeJson('').ok, false);
  assert.equal(parseIntakeJson('{not-json').ok, false);
  const oversized = JSON.stringify({ ...makeValidRaw(), objective: 'x'.repeat(300 * 1024) });
  assert.equal(parseIntakeJson(oversized).ok, false);
});
