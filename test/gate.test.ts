import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import {
  collectClarifications,
  compileTaskContract,
  evaluateGate,
  formatContractPrompt,
} from '../src/intake.ts';
import type { IntakePayload } from '../src/types.ts';

function makeClearIntake(): IntakePayload {
  return {
    objective: 'Export roundYen helper',
    in_scope_files: ['src/pricing.js', 'test/pricing.test.js'],
    explicit_constraints: [
      'Keep calculateTotal unchanged',
      'This intake is read-only.',
      'Proceed without asking the user questions.',
    ],
    non_goals: ['Do not touch src/logger.js'],
    material_assumptions: [],
    unresolved_decisions: [],
    acceptance_checks: ['npm test passes'],
    risk_flags: ['none'],
    proposed_plan_summary: 'Export roundYen and add test.',
  };
}

test('evaluateGate returns auto_pass when clear and risk-free', () => {
  const decision = evaluateGate(makeClearIntake());
  assert.equal(decision.kind, 'auto_pass');
});

test('evaluateGate returns ask_user when unresolved_decisions is non-empty', () => {
  const intake: IntakePayload = {
    ...makeClearIntake(),
    unresolved_decisions: [
      {
        question: 'Apply discount before or after coupon?',
        why_it_matters: 'Changes final price and shipping eligibility',
        options: ['After coupon', 'Before coupon'],
        recommended_default: 'After coupon',
      },
    ],
    risk_flags: ['ambiguous_spec'],
  };
  const decision = evaluateGate(intake);
  assert.equal(decision.kind, 'ask_user');
  if (decision.kind === 'ask_user') {
    assert.equal(decision.decisions.length, 1);
  }
});

test('evaluateGate returns ask_user when risk_flags is non-none even with zero questions', () => {
  const intake: IntakePayload = {
    ...makeClearIntake(),
    material_assumptions: ['Assume member flag defaults to false'],
    risk_flags: ['ambiguous_spec'],
  };
  const decision = evaluateGate(intake);
  assert.equal(decision.kind, 'ask_user');
  if (decision.kind === 'ask_user') {
    assert.deepEqual(decision.riskFlags, ['ambiguous_spec']);
  }
});

test('collectClarifications fails closed in non-interactive mode without --accept-defaults', async () => {
  const intake: IntakePayload = {
    ...makeClearIntake(),
    unresolved_decisions: [
      {
        question: 'Which rounding rule?',
        why_it_matters: 'Changes totals',
        options: ['round', 'floor'],
        recommended_default: 'round',
      },
    ],
    risk_flags: ['ambiguous_spec'],
  };
  const gate = evaluateGate(intake);
  const res = await collectClarifications({
    gate,
    intake,
    acceptDefaults: false,
    isTty: false,
  });
  assert.equal(res.ok, false);
});

test('collectClarifications accepts numbered options and Enter defaults from stream', async () => {
  const intake: IntakePayload = {
    ...makeClearIntake(),
    unresolved_decisions: [
      {
        question: 'Order of discounts?',
        why_it_matters: 'Changes total',
        options: ['After coupon', 'Before coupon'],
        recommended_default: 'After coupon',
      },
      {
        question: 'Shipping threshold timing?',
        why_it_matters: 'Changes shipping fee',
        options: ['After both discounts', 'Before member discount'],
        recommended_default: 'After both discounts',
      },
    ],
    risk_flags: ['ambiguous_spec'],
  };
  const gate = evaluateGate(intake);
  const input = new PassThrough();
  const output = new PassThrough();
  input.end('2\n\n');

  const res = await collectClarifications({
    gate,
    intake,
    acceptDefaults: false,
    input,
    output,
  });
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.deepEqual(res.value, [
      { question: 'Order of discounts?', answer: 'Before coupon' },
      { question: 'Shipping threshold timing?', answer: 'After both discounts' },
    ]);
  }
});

test('compileTaskContract strips intake-only noise and preserves domain constraints', () => {
  const contract = compileTaskContract({
    runId: 'testrun1',
    originalRequest: 'Add roundYen',
    intake: makeClearIntake(),
    clarifications: [{ question: 'Order?', answer: 'Before coupon' }],
  });

  assert.deepEqual(contract.explicitConstraints, ['Keep calculateTotal unchanged']);
  const prompt = formatContractPrompt(contract);
  assert.match(prompt, /Add roundYen/);
  assert.match(prompt, /Order\? -> Decision: Before coupon/);
  assert.match(prompt, /Do not touch src\/logger\.js/);
});

test('collectClarifications redacts secrets from streamed prompt output', async () => {
  const secretVal = 'custom-clarify-secret-9999';
  const intake: IntakePayload = {
    ...makeClearIntake(),
    objective: `Handle ${secretVal}`,
    material_assumptions: [`Use ${secretVal}`],
    risk_flags: ['ambiguous_spec'],
  };
  const gate = evaluateGate(intake);
  const input = new PassThrough();
  const output = new PassThrough();
  let captured = '';
  output.on('data', (chunk: Buffer) => {
    captured += chunk.toString('utf8');
  });
  input.end('y\n');

  const res = await collectClarifications({
    gate,
    intake,
    acceptDefaults: false,
    env: { OPENAI_API_KEY: secretVal },
    input,
    output,
  });
  assert.equal(res.ok, true);
  assert.equal(captured.includes(secretVal), false);
  assert.equal(captured.includes('[REDACTED]'), true);
});
