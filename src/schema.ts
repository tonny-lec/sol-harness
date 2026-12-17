import {
  RISK_FLAGS,
  type IntakePayload,
  type Result,
  type RiskFlag,
  type UnresolvedDecision,
} from './types.ts';

const MAX_JSON_BYTES = 256 * 1024;
const MAX_STRING_LEN = 8_000;
const MAX_ARRAY_ITEMS = 50;
const MAX_UNRESOLVED_DECISIONS = 3;

const INTAKE_KEYS = new Set<string>([
  'objective',
  'in_scope_files',
  'explicit_constraints',
  'non_goals',
  'material_assumptions',
  'unresolved_decisions',
  'acceptance_checks',
  'risk_flags',
  'proposed_plan_summary',
]);

const DECISION_KEYS = new Set<string>([
  'question',
  'why_it_matters',
  'options',
  'recommended_default',
]);

function ok<T>(value: T): Result<T, string> {
  return { ok: true, value };
}

function err<T>(error: string): Result<T, string> {
  return { ok: false, error };
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): Result<null, string> {
  const keys = Object.keys(obj);
  for (const key of keys) {
    if (!allowed.has(key)) {
      return err(`${label}: unexpected property "${key}"`);
    }
  }
  for (const key of allowed) {
    if (!(key in obj)) {
      return err(`${label}: missing required property "${key}"`);
    }
  }
  return ok(null);
}

function parseBoundedString(value: unknown, label: string): Result<string, string> {
  if (typeof value !== 'string') {
    return err(`${label}: expected string`);
  }
  if (value.length > MAX_STRING_LEN) {
    return err(`${label}: string exceeds max length (${MAX_STRING_LEN})`);
  }
  return ok(value);
}

function parseStringArray(
  value: unknown,
  label: string,
  maxItems = MAX_ARRAY_ITEMS,
): Result<readonly string[], string> {
  if (!Array.isArray(value)) {
    return err(`${label}: expected array`);
  }
  if (value.length > maxItems) {
    return err(`${label}: array exceeds max items (${maxItems})`);
  }
  const result: string[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const parsed = parseBoundedString(value[i], `${label}[${i}]`);
    if (!parsed.ok) return parsed;
    result.push(parsed.value);
  }
  return ok(result);
}

function parseRiskFlag(value: unknown): RiskFlag | null {
  if (typeof value !== 'string') return null;
  for (const flag of RISK_FLAGS) {
    if (value === flag) return flag;
  }
  return null;
}

function parseRiskFlags(value: unknown): Result<readonly RiskFlag[], string> {
  if (!Array.isArray(value)) {
    return err('risk_flags: expected array');
  }
  if (value.length > MAX_ARRAY_ITEMS) {
    return err(`risk_flags: array exceeds max items (${MAX_ARRAY_ITEMS})`);
  }
  const flags: RiskFlag[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const parsed = parseRiskFlag(value[i]);
    if (parsed === null) {
      return err(`risk_flags[${i}]: invalid enum value`);
    }
    flags.push(parsed);
  }
  return ok(flags);
}

function parseUnresolvedDecision(
  raw: unknown,
  index: number,
): Result<UnresolvedDecision, string> {
  const label = `unresolved_decisions[${index}]`;
  if (!isPlainObject(raw)) {
    return err(`${label}: expected object`);
  }
  const keysCheck = checkAllowedKeys(raw, DECISION_KEYS, label);
  if (!keysCheck.ok) return keysCheck;

  const question = parseBoundedString(raw['question'], `${label}.question`);
  if (!question.ok) return question;
  const why = parseBoundedString(raw['why_it_matters'], `${label}.why_it_matters`);
  if (!why.ok) return why;
  const options = parseStringArray(raw['options'], `${label}.options`);
  if (!options.ok) return options;
  const recommended = parseBoundedString(
    raw['recommended_default'],
    `${label}.recommended_default`,
  );
  if (!recommended.ok) return recommended;

  return ok({
    question: question.value,
    why_it_matters: why.value,
    options: options.value,
    recommended_default: recommended.value,
  });
}

/** Validate and parse an unknown value into a strict IntakePayload. */
export function parseIntakePayload(raw: unknown): Result<IntakePayload, string> {
  if (!isPlainObject(raw)) {
    return err('intake: expected JSON object');
  }
  const keysCheck = checkAllowedKeys(raw, INTAKE_KEYS, 'intake');
  if (!keysCheck.ok) return keysCheck;

  const objective = parseBoundedString(raw['objective'], 'objective');
  if (!objective.ok) return objective;
  const inScopeFiles = parseStringArray(raw['in_scope_files'], 'in_scope_files');
  if (!inScopeFiles.ok) return inScopeFiles;
  const explicitConstraints = parseStringArray(
    raw['explicit_constraints'],
    'explicit_constraints',
  );
  if (!explicitConstraints.ok) return explicitConstraints;
  const nonGoals = parseStringArray(raw['non_goals'], 'non_goals');
  if (!nonGoals.ok) return nonGoals;
  const materialAssumptions = parseStringArray(
    raw['material_assumptions'],
    'material_assumptions',
  );
  if (!materialAssumptions.ok) return materialAssumptions;

  const rawDecisions = raw['unresolved_decisions'];
  if (!Array.isArray(rawDecisions)) {
    return err('unresolved_decisions: expected array');
  }
  if (rawDecisions.length > MAX_UNRESOLVED_DECISIONS) {
    return err(
      `unresolved_decisions: exceeds max items (${MAX_UNRESOLVED_DECISIONS})`,
    );
  }
  const decisions: UnresolvedDecision[] = [];
  for (let i = 0; i < rawDecisions.length; i += 1) {
    const parsedDecision = parseUnresolvedDecision(rawDecisions[i], i);
    if (!parsedDecision.ok) return parsedDecision;
    decisions.push(parsedDecision.value);
  }

  const acceptanceChecks = parseStringArray(raw['acceptance_checks'], 'acceptance_checks');
  if (!acceptanceChecks.ok) return acceptanceChecks;
  const riskFlags = parseRiskFlags(raw['risk_flags']);
  if (!riskFlags.ok) return riskFlags;
  const proposedPlanSummary = parseBoundedString(
    raw['proposed_plan_summary'],
    'proposed_plan_summary',
  );
  if (!proposedPlanSummary.ok) return proposedPlanSummary;

  return ok({
    objective: objective.value,
    in_scope_files: inScopeFiles.value,
    explicit_constraints: explicitConstraints.value,
    non_goals: nonGoals.value,
    material_assumptions: materialAssumptions.value,
    unresolved_decisions: decisions,
    acceptance_checks: acceptanceChecks.value,
    risk_flags: riskFlags.value,
    proposed_plan_summary: proposedPlanSummary.value,
  });
}

/** Parse bounded raw JSON text into an IntakePayload, failing closed on any error. */
export function parseIntakeJson(text: string): Result<IntakePayload, string> {
  if (Buffer.byteLength(text, 'utf8') > MAX_JSON_BYTES) {
    return err(`intake: payload exceeds max bytes (${MAX_JSON_BYTES})`);
  }
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return err('intake: empty JSON output');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return err(`intake: invalid JSON (${msg})`);
  }
  return parseIntakePayload(parsed);
}
