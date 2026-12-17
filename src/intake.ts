import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { redactSecrets } from './auth.ts';
import { runCodexExec } from './codex.ts';
import { parseIntakeJson } from './schema.ts';
import {
  MODEL_SLUG,
  type ClarificationAnswer,
  type GateDecision,
  type IntakeEffort,
  type IntakePayload,
  type NonNoneRiskFlag,
  type Result,
  type TaskContract,
  type TokenUsage,
  type UnresolvedDecision,
} from './types.ts';

export const INTAKE_SCHEMA_PATH = fileURLToPath(
  new URL('../schemas/intake.schema.json', import.meta.url),
);

export const INTAKE_DEV_INSTRUCTIONS = [
  'You are in the Stage 1 Intent Intake phase (strictly read-only).',
  '1. Inspect the relevant repository files first. Never ask questions that can be answered by reading the code.',
  '2. Do NOT modify files or write code. Your only deliverable is the Intake JSON matching the provided output schema.',
  '3. Populate `unresolved_decisions` (max 3) ONLY when plausible interpretations would materially change runtime behavior, public API/schema, compatibility, or scope.',
  '4. If the request is clear, bounded, and unambiguous, leave `unresolved_decisions` empty ([]) and set `risk_flags` to ["none"].',
  '5. When `unresolved_decisions` is non-empty, include "ambiguous_spec" (and any other applicable flag) in `risk_flags`.',
].join('\n');

const INTAKE_NOISE_CONSTRAINT_RE =
  /^(this intake (is|was) read-only|keep this intake read-only|proceed without asking the user questions)\.?$/i;

export interface IntakeRunResult {
  readonly intake: IntakePayload;
  readonly usage: TokenUsage;
  readonly latencyMs: number;
  readonly threadId: string | null;
}

/** Run read-only Phase 1 Intake using codex exec and validate output strictly. */
export async function runIntake(options: {
  readonly codexBin: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly prompt: string;
  readonly effort: IntakeEffort;
  readonly artifactDir: string;
  readonly timeoutMs?: number;
  readonly schemaPath?: string;
}): Promise<Result<IntakeRunResult, string>> {
  fs.mkdirSync(options.artifactDir, { recursive: true });
  const outputPath = path.join(options.artifactDir, 'intake-last.json');
  const schemaPath = options.schemaPath ?? INTAKE_SCHEMA_PATH;

  const args = [
    'exec',
    '-m',
    MODEL_SLUG,
    '-s',
    'read-only',
    '--ephemeral',
    '--ignore-user-config',
    '--json',
    '--output-schema',
    schemaPath,
    '-o',
    outputPath,
    '-C',
    options.cwd,
    '-c',
    `model_reasoning_effort=${JSON.stringify(options.effort)}`,
    '-c',
    `developer_instructions=${JSON.stringify(INTAKE_DEV_INSTRUCTIONS)}`,
    '--',
    options.prompt,
  ];

  const execRes = await runCodexExec({
    codexBin: options.codexBin,
    args,
    cwd: options.cwd,
    env: options.env,
    timeoutMs: options.timeoutMs ?? 120_000,
  });

  if (!execRes.ok) {
    const tail = execRes.error.stderrTail ? `\n${execRes.error.stderrTail}` : '';
    return { ok: false, error: `Phase 1 Intake failed: ${execRes.error.message}${tail}` };
  }

  let rawJson = '';
  if (fs.existsSync(outputPath)) {
    rawJson = fs.readFileSync(outputPath, 'utf8');
  }
  if (rawJson.trim().length === 0 && execRes.value.parsed.lastAgentMessage !== null) {
    rawJson = execRes.value.parsed.lastAgentMessage;
  }

  const parsed = parseIntakeJson(rawJson);
  if (!parsed.ok) {
    return { ok: false, error: `Phase 1 Intake schema validation failed: ${parsed.error}` };
  }

  return {
    ok: true,
    value: {
      intake: parsed.value,
      usage: execRes.value.parsed.usage,
      latencyMs: execRes.value.latencyMs,
      threadId: execRes.value.parsed.threadId,
    },
  };
}

/** Deterministic outer gate: auto-pass clear/bounded work; ask once on ambiguity or risk. */
export function evaluateGate(intake: IntakePayload): GateDecision {
  const nonNoneRisks: NonNoneRiskFlag[] = [];
  for (const flag of intake.risk_flags) {
    if (flag !== 'none') {
      nonNoneRisks.push(flag);
    }
  }

  if (intake.unresolved_decisions.length === 0 && nonNoneRisks.length === 0) {
    return {
      kind: 'auto_pass',
      reason: 'Request is clear, bounded, and has no unresolved decisions or risk flags.',
    };
  }

  const reasons: string[] = [];
  if (intake.unresolved_decisions.length > 0) {
    reasons.push(`${intake.unresolved_decisions.length} unresolved decision(s)`);
  }
  if (nonNoneRisks.length > 0) {
    reasons.push(`risk flags: ${nonNoneRisks.join(', ')}`);
  }

  return {
    kind: 'ask_user',
    reason: reasons.join('; '),
    decisions: intake.unresolved_decisions,
    riskFlags: nonNoneRisks,
  };
}

function resolveOptionInput(raw: string, decision: UnresolvedDecision): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return decision.recommended_default;
  }
  if (/^\d+$/.test(trimmed)) {
    const idx = Number.parseInt(trimmed, 10) - 1;
    const chosen = decision.options[idx];
    if (chosen !== undefined) {
      return chosen;
    }
  }
  return trimmed;
}

function canReadStdin(): boolean {
  if (process.stdin.isTTY) return true;
  try {
    const stat = fs.fstatSync(0);
    return stat.isFIFO() || stat.isFile() || stat.isSocket();
  } catch {
    return false;
  }
}

function createLineReader(
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
): {
  readonly ask: (prompt: string) => Promise<string | null>;
  readonly close: () => void;
} {
  const rl = readline.createInterface({ input, output });
  const queuedLines: string[] = [];
  const waiters: ((line: string | null) => void)[] = [];
  let closed = false;

  rl.on('line', (line) => {
    const waiter = waiters.shift();
    if (waiter) {
      waiter(line);
    } else {
      queuedLines.push(line);
    }
  });

  rl.on('close', () => {
    closed = true;
    while (waiters.length > 0) {
      const waiter = waiters.shift();
      if (waiter) waiter(null);
    }
  });

  return {
    ask: (prompt: string) => {
      output.write(prompt);
      const queued = queuedLines.shift();
      if (queued !== undefined) {
        return Promise.resolve(queued);
      }
      if (closed) {
        return Promise.resolve(null);
      }
      return new Promise((resolve) => {
        waiters.push(resolve);
      });
    },
    close: () => rl.close(),
  };
}

/** Collect one batched round of clarifications from the user (or accept defaults). */
export async function collectClarifications(options: {
  readonly gate: GateDecision;
  readonly intake: IntakePayload;
  readonly acceptDefaults: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly input?: NodeJS.ReadableStream;
  readonly output?: NodeJS.WritableStream;
  readonly isTty?: boolean;
}): Promise<Result<readonly ClarificationAnswer[], string>> {
  const { gate, intake, acceptDefaults } = options;
  if (gate.kind === 'auto_pass') {
    return { ok: true, value: [] };
  }

  if (acceptDefaults) {
    if (gate.decisions.length > 0) {
      return {
        ok: true,
        value: gate.decisions.map((d) => ({
          question: d.question,
          answer: d.recommended_default,
        })),
      };
    }
    return {
      ok: true,
      value: [
        {
          question: `Confirm proceeding despite risk flags (${gate.riskFlags.join(', ')})`,
          answer: 'Proceed with Intake material assumptions (--accept-defaults)',
        },
      ],
    };
  }

  const hasCustomInput = options.input !== undefined;
  const stdinAvailable = options.isTty !== undefined ? options.isTty : canReadStdin();
  if (!hasCustomInput && !stdinAvailable) {
    return {
      ok: false,
      error:
        'Clarification required for ambiguous/risky request in non-interactive mode. Re-run in a TTY, or pass --accept-defaults or --direct.',
    };
  }

  const out = options.output ?? process.stderr;
  const writeRedacted = (text: string): void => {
    out.write(redactSecrets(text, options.env));
  };
  const reader = createLineReader(options.input ?? process.stdin, out);

  try {
    writeRedacted(`\n[sol] Clarification needed (${gate.reason})\n`);
    writeRedacted(`[sol] Objective: ${intake.objective}\n`);
    const answers: ClarificationAnswer[] = [];

    if (gate.decisions.length > 0) {
      for (let i = 0; i < gate.decisions.length; i += 1) {
        const d = gate.decisions[i];
        if (!d) continue;
        writeRedacted(`\nQ${i + 1}: ${d.question}\n`);
        writeRedacted(`  Why: ${d.why_it_matters}\n`);
        for (let j = 0; j < d.options.length; j += 1) {
          writeRedacted(`  ${j + 1}) ${d.options[j]}\n`);
        }
        writeRedacted(`  Default [Enter]: ${d.recommended_default}\n`);
        const raw = await reader.ask('  Choice (number, text, or Enter for default): ');
        if (raw === null) {
          return { ok: false, error: 'Input stream closed before clarification completed.' };
        }
        answers.push({
          question: d.question,
          answer: resolveOptionInput(raw, d),
        });
      }
      return { ok: true, value: answers };
    }

    writeRedacted('\nAssumptions to confirm:\n');
    for (const assumption of intake.material_assumptions) {
      writeRedacted(`  - ${assumption}\n`);
    }
    const confirm = await reader.ask('Proceed with these assumptions? [Y/n]: ');
    if (confirm === null) {
      return { ok: false, error: 'Input stream closed before confirmation completed.' };
    }
    const normalized = confirm.trim().toLowerCase();
    if (normalized === 'n' || normalized === 'no') {
      return { ok: false, error: 'Aborted by user at Intake confirmation gate.' };
    }
    return {
      ok: true,
      value: [
        {
          question: `Confirm proceeding despite risk flags (${gate.riskFlags.join(', ')})`,
          answer: 'Confirmed by user',
        },
      ],
    };
  } finally {
    reader.close();
  }
}

/** Compile an immutable TaskContract from the original request, Intake, and user answers. */
export function compileTaskContract(params: {
  readonly runId: string;
  readonly originalRequest: string;
  readonly intake: IntakePayload;
  readonly clarifications: readonly ClarificationAnswer[];
}): TaskContract {
  const cleanedConstraints = params.intake.explicit_constraints.filter(
    (item) => !INTAKE_NOISE_CONSTRAINT_RE.test(item.trim()),
  );

  return {
    runId: params.runId,
    createdAt: new Date().toISOString(),
    originalRequest: params.originalRequest,
    objective: params.intake.objective,
    inScopeFiles: [...params.intake.in_scope_files],
    explicitConstraints: cleanedConstraints,
    nonGoals: [...params.intake.non_goals],
    materialAssumptions: [...params.intake.material_assumptions],
    clarifications: [...params.clarifications],
    acceptanceChecks: [...params.intake.acceptance_checks],
    proposedPlanSummary: params.intake.proposed_plan_summary,
  };
}

/** Create a minimal TaskContract for explicit `--direct` bypass runs. */
export function createDirectContract(params: {
  readonly runId: string;
  readonly originalRequest: string;
}): TaskContract {
  return {
    runId: params.runId,
    createdAt: new Date().toISOString(),
    originalRequest: params.originalRequest,
    objective: params.originalRequest,
    inScopeFiles: [],
    explicitConstraints: [],
    nonGoals: [],
    materialAssumptions: [],
    clarifications: [],
    acceptanceChecks: ['Run relevant project tests or checks and verify the git diff.'],
    proposedPlanSummary: 'Direct execution (--direct) bypassing Phase 1 Intake.',
  };
}

function formatListSection(title: string, items: readonly string[]): string {
  if (items.length === 0) return `## ${title}\n- (none)`;
  return `## ${title}\n${items.map((item) => `- ${item}`).join('\n')}`;
}

/** Render a compiled TaskContract into a balanced, holistic execution prompt. */
export function formatContractPrompt(contract: TaskContract): string {
  const clarificationLines =
    contract.clarifications.length === 0
      ? '- (none)'
      : contract.clarifications
          .map((c) => `- ${c.question} -> Decision: ${c.answer}`)
          .join('\n');

  return [
    '# Compiled Task Contract (Authoritative)',
    '',
    '## Original User Request',
    contract.originalRequest,
    '',
    '## Objective',
    contract.objective,
    '',
    '## Resolved Decisions (Authoritative)',
    clarificationLines,
    '',
    formatListSection('In-Scope Files', contract.inScopeFiles),
    '',
    formatListSection('Explicit Constraints (Must Preserve All)', contract.explicitConstraints),
    '',
    formatListSection('Non-Goals (Do Not Modify or Expand)', contract.nonGoals),
    '',
    formatListSection('Material Assumptions', contract.materialAssumptions),
    '',
    formatListSection('Acceptance Checks', contract.acceptanceChecks),
    '',
    '## Proposed Plan Summary',
    contract.proposedPlanSummary,
  ].join('\n');
}
