import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { formatAuthLabel, resolveAuth } from './auth.ts';
import { checkCodexAvailable, findCodexBinary } from './codex.ts';
import { runExecution } from './execute.ts';
import {
  collectClarifications,
  compileTaskContract,
  createDirectContract,
  evaluateGate,
  runIntake,
} from './intake.ts';
import { createLogger } from './logger.ts';
import {
  INTAKE_EFFORTS,
  REASONING_EFFORTS,
  type IntakeEffort,
  type ReasoningEffort,
  type Result,
  type TaskContract,
  type TokenUsage,
  type VerificationReport,
} from './types.ts';
import {
  captureGitBaseline,
  parseVerifyCommand,
  recordBaselineFile,
  runVerification,
  type DiscoveredCheck,
} from './verify.ts';

export const CLI_VERSION = '0.1.0';

export interface CliOptions {
  readonly kind: 'run';
  readonly prompt: string;
  readonly cwd: string;
  readonly effort: ReasoningEffort;
  readonly intakeEffort: IntakeEffort;
  readonly verifyCommands: readonly DiscoveredCheck[];
  readonly noVerify: boolean;
  readonly dryRun: boolean;
  readonly direct: boolean;
  readonly acceptDefaults: boolean;
  readonly contractOut: string | null;
  readonly json: boolean;
}

export type CliParseResult =
  | { readonly kind: 'help' }
  | { readonly kind: 'version' }
  | CliOptions;

export function getHelpText(): string {
  return [
    'Usage: sol [options] "<prompt>"',
    '',
    'Options:',
    '  --prompt <text>           Task prompt (alternative to positional argument)',
    '  -C, --cwd <dir>           Target working directory (default: current directory)',
    '  --effort <level>          Phase 2 effort: low|medium|high|xhigh|max (default: medium)',
    '  --intake-effort <level>   Phase 1 effort: medium|high|xhigh (default: high)',
    '  --verify <cmd>            Explicit verification command (repeatable, no shell ops)',
    '  --no-verify               Skip verification commands in Phase 3',
    '  --dry-run                 Run Phase 1 Intake + Gate and print Task Contract only',
    '  --direct                  Skip Phase 1 Intake and run Phase 2 + 3 directly',
    '  --accept-defaults         Auto-select recommended defaults when Intake asks questions',
    '  --contract-out <path>     Write compiled Task Contract JSON to a custom path',
    '  --json                    Emit machine-readable final summary JSON to stdout',
    '  -h, --help                Show help',
    '  -V, --version             Show version',
  ].join('\n');
}

function parseEffort(value: string): ReasoningEffort | null {
  for (const item of REASONING_EFFORTS) {
    if (value === item) return item;
  }
  return null;
}

function parseIntakeEffort(value: string): IntakeEffort | null {
  for (const item of INTAKE_EFFORTS) {
    if (value === item) return item;
  }
  return null;
}

function takeValue(argv: readonly string[], index: number, flag: string): Result<string, string> {
  const next = argv[index + 1];
  if (next === undefined || next.startsWith('-')) {
    return { ok: false, error: `Missing value for ${flag}` };
  }
  return { ok: true, value: next };
}

function takeRawValue(
  argv: readonly string[],
  index: number,
  flag: string,
): Result<string, string> {
  const next = argv[index + 1];
  if (next === undefined) {
    return { ok: false, error: `Missing value for ${flag}` };
  }
  return { ok: true, value: next };
}

/** Parse and validate CLI arguments without external dependencies. */
export function parseCliArgs(
  argv: readonly string[],
  defaultCwd: string = process.cwd(),
): Result<CliParseResult, string> {
  let cwd = defaultCwd;
  let effort: ReasoningEffort = 'medium';
  let intakeEffort: IntakeEffort = 'high';
  const verifyCommands: DiscoveredCheck[] = [];
  let noVerify = false;
  let dryRun = false;
  let direct = false;
  let acceptDefaults = false;
  let contractOut: string | null = null;
  let json = false;
  let promptFlag: string | null = null;
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;

    if (arg === '-h' || arg === '--help') return { ok: true, value: { kind: 'help' } };
    if (arg === '-V' || arg === '--version') return { ok: true, value: { kind: 'version' } };
    if (arg === '--no-verify') {
      noVerify = true;
      continue;
    }
    if (arg === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (arg === '--direct') {
      direct = true;
      continue;
    }
    if (arg === '--accept-defaults') {
      acceptDefaults = true;
      continue;
    }
    if (arg === '--json') {
      json = true;
      continue;
    }

    if (arg === '-C' || arg === '--cwd') {
      const val = takeValue(argv, i, arg);
      if (!val.ok) return val;
      cwd = path.resolve(defaultCwd, val.value);
      i += 1;
      continue;
    }
    if (arg === '--prompt') {
      const val = takeRawValue(argv, i, arg);
      if (!val.ok) return val;
      promptFlag = val.value;
      i += 1;
      continue;
    }
    if (arg === '--effort') {
      const val = takeValue(argv, i, arg);
      if (!val.ok) return val;
      const parsed = parseEffort(val.value);
      if (parsed === null) return { ok: false, error: `Invalid --effort value: ${val.value}` };
      effort = parsed;
      i += 1;
      continue;
    }
    if (arg === '--intake-effort') {
      const val = takeValue(argv, i, arg);
      if (!val.ok) return val;
      const parsed = parseIntakeEffort(val.value);
      if (parsed === null) {
        return { ok: false, error: `Invalid --intake-effort value: ${val.value}` };
      }
      intakeEffort = parsed;
      i += 1;
      continue;
    }
    if (arg === '--verify') {
      const val = takeValue(argv, i, arg);
      if (!val.ok) return val;
      const parsed = parseVerifyCommand(val.value);
      if (!parsed.ok) return parsed;
      verifyCommands.push(parsed.value);
      i += 1;
      continue;
    }
    if (arg === '--contract-out') {
      const val = takeValue(argv, i, arg);
      if (!val.ok) return val;
      contractOut = path.resolve(defaultCwd, val.value);
      i += 1;
      continue;
    }
    if (arg === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('-')) {
      return { ok: false, error: `Unknown option: ${arg}` };
    }
    positional.push(arg);
  }

  const prompt = (promptFlag ?? positional.join(' ')).trim();
  if (prompt.length === 0) {
    return { ok: false, error: 'Prompt is required. Run `sol --help` for usage.' };
  }
  if (dryRun && direct) {
    return { ok: false, error: '--dry-run cannot be combined with --direct' };
  }

  return {
    ok: true,
    value: {
      kind: 'run',
      prompt,
      cwd,
      effort,
      intakeEffort,
      verifyCommands,
      noVerify,
      dryRun,
      direct,
      acceptDefaults,
      contractOut,
      json,
    },
  };
}

function sumUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
  };
}

function formatHumanSummary(params: {
  readonly runId: string;
  readonly contract: TaskContract;
  readonly finalMessage: string;
  readonly verification: VerificationReport;
  readonly totalUsage: TokenUsage;
  readonly totalMs: number;
}): string {
  const { verification } = params;
  const lines: string[] = [
    '',
    `=== sol summary (${params.runId}) ===`,
    `Status: ${verification.overallPassed ? 'PASSED' : 'FAILED'} (${(params.totalMs / 1000).toFixed(1)}s)`,
    `Objective: ${params.contract.objective}`,
    `Changed by run (${verification.changedByRun.length}): ${
      verification.changedByRun.length > 0 ? verification.changedByRun.join(', ') : '(none)'
    }`,
  ];

  if (verification.preExistingUnchanged.length > 0) {
    lines.push(
      `Pre-existing dirty preserved (${verification.preExistingUnchanged.length}): ${verification.preExistingUnchanged.join(', ')}`,
    );
  }
  if (verification.outOfScopeFiles.length > 0) {
    lines.push(`Out-of-scope edits: ${verification.outOfScopeFiles.join(', ')}`);
  }
  if (verification.newSuppressions.length > 0) {
    lines.push(
      `New suppressions (${verification.newSuppressions.length}): ${verification.newSuppressions
        .map((s) => `${s.file}:${s.line} [${s.pattern}]`)
        .join(', ')}`,
    );
  }

  lines.push('Checks:');
  for (const check of verification.checks) {
    switch (check.status) {
      case 'passed':
        lines.push(`  - [passed] ${check.name} (${check.durationMs}ms)`);
        break;
      case 'failed':
        lines.push(
          `  - [failed] ${check.name} (exit=${String(check.exitCode)}, ${check.durationMs}ms)\n    ${check.outputTail.replace(/\n/g, '\n    ')}`,
        );
        break;
      case 'skipped':
        lines.push(`  - [skipped] ${check.name}: ${check.reason}`);
        break;
      case 'unavailable':
        lines.push(`  - [unavailable] ${check.name}: ${check.reason}`);
        break;
      default: {
        const _exhaustive: never = check;
        return _exhaustive;
      }
    }
  }

  lines.push(
    `Tokens: input=${params.totalUsage.inputTokens} (cached=${params.totalUsage.cachedInputTokens}), output=${params.totalUsage.outputTokens}`,
  );
  if (params.finalMessage.length > 0) {
    lines.push('', 'Model report:', params.finalMessage);
  }
  return `${lines.join('\n')}\n`;
}

/** Run the sol-harness CLI entrypoint and return a process exit code. */
export async function runCli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const parsedArgs = parseCliArgs(argv);
  if (!parsedArgs.ok) {
    process.stderr.write(`Error: ${parsedArgs.error}\n`);
    return 2;
  }

  const opts = parsedArgs.value;
  if (opts.kind === 'help') {
    process.stdout.write(`${getHelpText()}\n`);
    return 0;
  }
  if (opts.kind === 'version') {
    process.stdout.write(`sol-harness v${CLI_VERSION}\n`);
    return 0;
  }

  if (!fs.existsSync(opts.cwd) || !fs.statSync(opts.cwd).isDirectory()) {
    process.stderr.write(`Error: --cwd does not exist or is not a directory: ${opts.cwd}\n`);
    return 2;
  }

  const startedAt = Date.now();
  const runId = crypto.randomBytes(4).toString('hex');
  const artifactDir = path.join(os.tmpdir(), 'sol-harness', runId);
  fs.mkdirSync(artifactDir, { recursive: true });

  const { auth, childEnv, verifyEnv } = resolveAuth(env);
  const logger = createLogger({ runId, jsonMode: opts.json, env: childEnv });
  const codexBin = findCodexBinary(verifyEnv);

  const codexCheck = checkCodexAvailable({ codexBin, env: verifyEnv });
  if (!codexCheck.ok) {
    logger.error('preflight.failed', codexCheck.error);
    return 1;
  }

  logger.info(
    'startup',
    `auth=${formatAuthLabel(auth)} codex=${codexCheck.value.version} cwd=${opts.cwd}`,
  );

  let baseline = captureGitBaseline(opts.cwd);
  let totalUsage: TokenUsage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
  let contract: TaskContract;
  let gateKind: 'direct' | 'auto_pass' | 'ask_user' = 'direct';

  if (opts.direct) {
    contract = createDirectContract({ runId, originalRequest: opts.prompt });
    logger.info('phase1.skipped', 'Skipping Phase 1 Intake (--direct)');
  } else {
    logger.info('phase1.start', `Running read-only Intent Intake (effort=${opts.intakeEffort})`);
    const intakeRes = await runIntake({
      codexBin,
      cwd: opts.cwd,
      env: childEnv,
      prompt: opts.prompt,
      effort: opts.intakeEffort,
      artifactDir,
    });
    if (!intakeRes.ok) {
      logger.error('phase1.failed', intakeRes.error);
      return 1;
    }
    totalUsage = sumUsage(totalUsage, intakeRes.value.usage);

    const gate = evaluateGate(intakeRes.value.intake);
    gateKind = gate.kind;
    if (gate.kind === 'auto_pass') {
      logger.info(
        'gate.auto_pass',
        `Auto-pass: ${intakeRes.value.intake.objective} (scope=${intakeRes.value.intake.in_scope_files.join(', ') || 'unspecified'})`,
      );
    } else {
      logger.info('gate.ask_user', `Clarification required: ${gate.reason}`);
    }

    const clarificationsRes = await collectClarifications({
      gate,
      intake: intakeRes.value.intake,
      acceptDefaults: opts.acceptDefaults,
      env: childEnv,
    });
    if (!clarificationsRes.ok) {
      logger.error('gate.aborted', clarificationsRes.error);
      return 1;
    }

    contract = compileTaskContract({
      runId,
      originalRequest: opts.prompt,
      intake: intakeRes.value.intake,
      clarifications: clarificationsRes.value,
    });
  }

  const contractPath = opts.contractOut ?? path.join(artifactDir, 'contract.json');
  try {
    fs.mkdirSync(path.dirname(contractPath), { recursive: true });
    fs.writeFileSync(contractPath, `${JSON.stringify(contract, null, 2)}\n`, 'utf8');
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    logger.error('contract.write_failed', `Failed to write contract to ${contractPath}: ${msg}`);
    return 2;
  }
  if (opts.contractOut !== null) {
    baseline = recordBaselineFile(baseline, contractPath);
  }
  logger.info('contract.saved', `TaskContract saved to ${contractPath}`);

  if (opts.dryRun) {
    if (opts.json) {
      logger.writeStdout(`${JSON.stringify({ runId, dryRun: true, gate: gateKind, contract }, null, 2)}\n`);
    } else {
      logger.writeStdout(`${JSON.stringify(contract, null, 2)}\n`);
    }
    return 0;
  }

  logger.info('phase2.start', `Running Scoped Execution (effort=${opts.effort})`);
  const execRes = await runExecution({
    codexBin,
    cwd: opts.cwd,
    env: childEnv,
    contract,
    effort: opts.effort,
    artifactDir,
  });
  if (!execRes.ok) {
    logger.error('phase2.failed', execRes.error);
    return 1;
  }
  totalUsage = sumUsage(totalUsage, execRes.value.usage);

  logger.info('phase3.start', 'Running independent verification');
  const verification = runVerification({
    cwd: opts.cwd,
    env: verifyEnv,
    redactEnv: childEnv,
    baseline,
    inScopeFiles: contract.inScopeFiles,
    noVerify: opts.noVerify,
    explicitVerifyCommands: opts.verifyCommands,
  });

  const totalMs = Date.now() - startedAt;
  if (opts.json) {
    logger.writeStdout(
      `${JSON.stringify(
        {
          runId,
          gate: gateKind,
          contractPath,
          contract,
          verification,
          usage: totalUsage,
          totalMs,
          finalMessage: execRes.value.finalMessage,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    logger.writeStdout(
      formatHumanSummary({
        runId,
        contract,
        finalMessage: execRes.value.finalMessage,
        verification,
        totalUsage,
        totalMs,
      }),
    );
  }

  return verification.overallPassed ? 0 : 1;
}
