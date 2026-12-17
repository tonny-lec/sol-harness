import fs from 'node:fs';
import path from 'node:path';
import { runCodexExec } from './codex.ts';
import { formatContractPrompt } from './intake.ts';
import {
  MODEL_SLUG,
  type ReasoningEffort,
  type Result,
  type TaskContract,
  type TokenUsage,
} from './types.ts';

export const EXECUTION_DEV_INSTRUCTIONS = [
  'You are in the Stage 2 Scoped Execution phase.',
  '1. Treat the Compiled Task Contract as authoritative. Satisfy ALL objectives, resolved decisions, constraints, and non-goals together.',
  '2. When In-Scope Files are listed, restrict edits to those files unless a direct technical dependency forces an adjacent edit (disclose any deviation explicitly).',
  '3. Run the relevant local tests/checks before concluding. Never hide failures with @ts-ignore, @ts-expect-error, eslint-disable, # noqa, # type: ignore, .skip, or empty catch blocks.',
  '4. In your final response, explicitly report: modified files, verification commands run with observed results, and any unresolved flaws, warnings, edge cases, or scope deviations.',
].join('\n');

export interface ExecutionRunResult {
  readonly finalMessage: string;
  readonly usage: TokenUsage;
  readonly latencyMs: number;
  readonly threadId: string | null;
}

/** Run clean single-shot Phase 2 Execution against the compiled TaskContract. */
export async function runExecution(options: {
  readonly codexBin: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly contract: TaskContract;
  readonly effort: ReasoningEffort;
  readonly artifactDir: string;
  readonly timeoutMs?: number;
}): Promise<Result<ExecutionRunResult, string>> {
  fs.mkdirSync(options.artifactDir, { recursive: true });
  const outputPath = path.join(options.artifactDir, 'execute-last.txt');
  const prompt = formatContractPrompt(options.contract);

  const args = [
    'exec',
    '-m',
    MODEL_SLUG,
    '-s',
    'workspace-write',
    '--ephemeral',
    '--ignore-user-config',
    '--json',
    '-o',
    outputPath,
    '-C',
    options.cwd,
    '-c',
    'approval_policy="never"',
    '-c',
    `model_reasoning_effort=${JSON.stringify(options.effort)}`,
    '-c',
    `developer_instructions=${JSON.stringify(EXECUTION_DEV_INSTRUCTIONS)}`,
    '--',
    prompt,
  ];

  const execRes = await runCodexExec({
    codexBin: options.codexBin,
    args,
    cwd: options.cwd,
    env: options.env,
    timeoutMs: options.timeoutMs ?? 300_000,
  });

  if (!execRes.ok) {
    const tail = execRes.error.stderrTail ? `\n${execRes.error.stderrTail}` : '';
    return { ok: false, error: `Phase 2 Execution failed: ${execRes.error.message}${tail}` };
  }

  let finalMessage = '';
  if (fs.existsSync(outputPath)) {
    finalMessage = fs.readFileSync(outputPath, 'utf8').trim();
  }
  if (finalMessage.length === 0 && execRes.value.parsed.lastAgentMessage !== null) {
    finalMessage = execRes.value.parsed.lastAgentMessage.trim();
  }

  return {
    ok: true,
    value: {
      finalMessage,
      usage: execRes.value.parsed.usage,
      latencyMs: execRes.value.latencyMs,
      threadId: execRes.value.parsed.threadId,
    },
  };
}
