import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactSecrets } from './auth.ts';
import { isPlainObject } from './schema.ts';
import type { Result, TokenUsage } from './types.ts';

const MAX_CAPTURE_BYTES = 10 * 1024 * 1024;
const KILL_GRACE_MS = 3_000;

export interface ParsedCodexJsonl {
  readonly threadId: string | null;
  readonly usage: TokenUsage;
  readonly lastAgentMessage: string | null;
  readonly errorMessages: readonly string[];
}

export interface CodexExecSuccess {
  readonly exitCode: number;
  readonly latencyMs: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly parsed: ParsedCodexJsonl;
}

export interface CodexExecFailure {
  readonly message: string;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly latencyMs: number;
  readonly stderrTail: string;
  readonly parsed: ParsedCodexJsonl;
}

function isExecutable(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolve the codex CLI binary path, supporting SOL_CODEX_BIN for E2E testing. */
export function findCodexBinary(env: NodeJS.ProcessEnv = process.env): string {
  const override = env['SOL_CODEX_BIN']?.trim();
  if (override !== undefined && override.length > 0) {
    return override;
  }
  const pathEnv = env['PATH'] ?? '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (dir.length === 0) continue;
    const candidate = path.join(dir, 'codex');
    if (isExecutable(candidate)) {
      return candidate;
    }
  }
  const localFallback = path.join(os.homedir(), '.local', 'bin', 'codex');
  if (isExecutable(localFallback)) {
    return localFallback;
  }
  return 'codex';
}

/** Check whether the target codex binary is executable and return its version. */
export function checkCodexAvailable(options: {
  readonly codexBin: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}): Result<{ readonly version: string }, string> {
  const res = spawnSync(options.codexBin, ['--version'], {
    env: options.env,
    encoding: 'utf8',
    shell: false,
    timeout: options.timeoutMs ?? 5_000,
    maxBuffer: 256 * 1024,
  });
  if (res.error) {
    return { ok: false, error: redactSecrets(res.error.message, options.env) };
  }
  if (res.status !== 0) {
    const detail = redactSecrets((res.stderr || res.stdout || '').trim(), options.env);
    return {
      ok: false,
      error: `codex --version exited with code ${String(res.status)}${detail ? `: ${detail}` : ''}`,
    };
  }
  const version = (res.stdout || '').trim() || 'unknown';
  return { ok: true, value: { version } };
}

function readNumberField(obj: Record<string, unknown>, key: string): number {
  const val = obj[key];
  return typeof val === 'number' && Number.isFinite(val) ? val : 0;
}

/** Parse JSONL event output from `codex exec --json` without unsafe casts. */
export function parseCodexJsonl(stdout: string): ParsedCodexJsonl {
  let threadId: string | null = null;
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let lastAgentMessage: string | null = null;
  const errorMessages: string[] = [];

  for (const rawLine of stdout.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith('{')) continue;

    let parsedLine: unknown;
    try {
      parsedLine = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isPlainObject(parsedLine)) continue;

    const lineThreadId = parsedLine['thread_id'];
    if (typeof lineThreadId === 'string' && threadId === null) {
      threadId = lineThreadId;
    }

    const usageObj = parsedLine['usage'];
    if (isPlainObject(usageObj)) {
      inputTokens += readNumberField(usageObj, 'input_tokens');
      cachedInputTokens += readNumberField(usageObj, 'cached_input_tokens');
      outputTokens += readNumberField(usageObj, 'output_tokens');
    }

    const itemObj = parsedLine['item'];
    if (isPlainObject(itemObj)) {
      if (itemObj['type'] === 'agent_message' && typeof itemObj['text'] === 'string') {
        lastAgentMessage = itemObj['text'];
      }
    }

    if (parsedLine['type'] === 'error' && typeof parsedLine['message'] === 'string') {
      errorMessages.push(parsedLine['message']);
    }
  }

  return {
    threadId,
    usage: { inputTokens, cachedInputTokens, outputTokens },
    lastAgentMessage,
    errorMessages,
  };
}

/** Execute `codex` with explicit argv array, bounded buffer, and strict timeout. */
export function runCodexExec(options: {
  readonly codexBin: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly onProgressLine?: (line: string) => void;
}): Promise<Result<CodexExecSuccess, CodexExecFailure>> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn(options.codexBin, [...options.args], {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutLineBuf = '';
    let timedOut = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | null = null;

    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      killTimer = setTimeout(() => {
        child.kill('SIGKILL');
      }, KILL_GRACE_MS);
      killTimer.unref();
    }, options.timeoutMs);
    timeoutHandle.unref();

    function cleanupTimers(): void {
      clearTimeout(timeoutHandle);
      if (killTimer !== null) {
        clearTimeout(killTimer);
        killTimer = null;
      }
    }

    child.stdout.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      if (stdoutBytes < MAX_CAPTURE_BYTES) {
        stdout += text;
        stdoutBytes += chunk.byteLength;
      }
      if (options.onProgressLine) {
        stdoutLineBuf += text;
        let nlIdx = stdoutLineBuf.indexOf('\n');
        while (nlIdx !== -1) {
          const line = stdoutLineBuf.slice(0, nlIdx).trim();
          stdoutLineBuf = stdoutLineBuf.slice(nlIdx + 1);
          if (line.length > 0) {
            options.onProgressLine(line);
          }
          nlIdx = stdoutLineBuf.indexOf('\n');
        }
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrBytes < MAX_CAPTURE_BYTES) {
        stderr += chunk.toString('utf8');
        stderrBytes += chunk.byteLength;
      }
    });

    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      const latencyMs = Date.now() - startedAt;
      resolve({
        ok: false,
        error: {
          message: `Failed to launch codex: ${redactSecrets(error.message, options.env)}`,
          exitCode: null,
          timedOut,
          latencyMs,
          stderrTail: redactSecrets(stderr.slice(-800), options.env),
          parsed: parseCodexJsonl(stdout),
        },
      });
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      if (options.onProgressLine && stdoutLineBuf.trim().length > 0) {
        options.onProgressLine(stdoutLineBuf.trim());
      }
      const latencyMs = Date.now() - startedAt;
      const parsed = parseCodexJsonl(stdout);

      if (timedOut) {
        resolve({
          ok: false,
          error: {
            message: `codex exec timed out after ${options.timeoutMs}ms`,
            exitCode: code,
            timedOut: true,
            latencyMs,
            stderrTail: redactSecrets(stderr.slice(-800), options.env),
            parsed,
          },
        });
        return;
      }

      if (code !== 0) {
        const extraError = parsed.errorMessages.at(-1);
        const detail = extraError ? ` (${redactSecrets(extraError, options.env)})` : '';
        resolve({
          ok: false,
          error: {
            message: `codex exec exited with code ${String(code)}${detail}`,
            exitCode: code,
            timedOut: false,
            latencyMs,
            stderrTail: redactSecrets(stderr.slice(-800), options.env),
            parsed,
          },
        });
        return;
      }

      resolve({
        ok: true,
        value: {
          exitCode: code,
          latencyMs,
          stdout,
          stderr,
          parsed,
        },
      });
    });
  });
}
