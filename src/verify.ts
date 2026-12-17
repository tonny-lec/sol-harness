import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets } from './auth.ts';
import { isPlainObject } from './schema.ts';
import type {
  Result,
  SuppressionFinding,
  VerificationCheckResult,
  VerificationReport,
} from './types.ts';

const GIT_TIMEOUT_MS = 10_000;
const CHECK_TIMEOUT_MS = 120_000;
const MAX_CHECK_BUFFER = 5 * 1024 * 1024;
const MAX_FILE_SCAN_BYTES = 1024 * 1024;
const SHELL_META_RE = /[;&|<>`$\n\r]/;

const SUPPRESSION_PATTERNS: readonly { readonly name: string; readonly regex: RegExp }[] = [
  { name: 'ts-ignore', regex: /@ts-ignore\b/ },
  { name: 'ts-expect-error', regex: /@ts-expect-error\b/ },
  { name: 'eslint-disable', regex: /eslint-disable\b/ },
  { name: 'noqa', regex: /#\s*noqa\b/ },
  { name: 'type-ignore', regex: /#\s*type:\s*ignore\b/ },
  { name: 'test-skip', regex: /\.skip\s*\(/ },
];

export interface GitBaseline {
  readonly isGitRepo: boolean;
  readonly fileHashes: ReadonlyMap<string, string>;
}

export interface DiscoveredCheck {
  readonly name: string;
  readonly command: string;
  readonly bin: string;
  readonly args: readonly string[];
}

function hashFilePath(cwd: string, relPath: string): string {
  const fullPath = path.resolve(cwd, relPath);
  try {
    const stat = fs.statSync(fullPath);
    if (!stat.isFile()) return '<NON_FILE>';
    const buf = fs.readFileSync(fullPath);
    return crypto.createHash('sha256').update(buf).digest('hex');
  } catch {
    return '<MISSING>';
  }
}

function parsePorcelainZ(buffer: Buffer): readonly string[] {
  const text = buffer.toString('utf8');
  const tokens = text.split('\0');
  const paths: string[] = [];
  let i = 0;
  while (i < tokens.length) {
    const entry = tokens[i];
    i += 1;
    if (entry === undefined || entry.length < 4) continue;
    const statusX = entry[0] ?? ' ';
    const statusY = entry[1] ?? ' ';
    const filePath = entry.slice(3);
    if (filePath.length > 0) {
      paths.push(filePath);
    }
    if (statusX === 'R' || statusX === 'C' || statusY === 'R' || statusY === 'C') {
      // Porcelain v1 -z emits a second NUL-terminated path for renames/copies.
      i += 1;
    }
  }
  return paths;
}

function readGitStatusPaths(cwd: string): Result<readonly string[], string> {
  const res = spawnSync('git', ['-C', cwd, 'status', '--porcelain=v1', '-z'], {
    encoding: 'buffer',
    shell: false,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: MAX_CHECK_BUFFER,
  });
  if (res.error) {
    return { ok: false, error: res.error.message };
  }
  if (res.status !== 0) {
    const msg = res.stderr ? res.stderr.toString('utf8').trim() : 'git status failed';
    return { ok: false, error: msg };
  }
  return { ok: true, value: parsePorcelainZ(res.stdout) };
}

/** Capture pre-execution git dirty/untracked file hashes so pre-existing work is preserved. */
export function captureGitBaseline(cwd: string): GitBaseline {
  const probe = spawnSync('git', ['-C', cwd, 'rev-parse', '--is-inside-work-tree'], {
    encoding: 'utf8',
    shell: false,
    timeout: GIT_TIMEOUT_MS,
  });
  if (probe.status !== 0 || probe.stdout.trim() !== 'true') {
    return { isGitRepo: false, fileHashes: new Map() };
  }

  const statusRes = readGitStatusPaths(cwd);
  if (!statusRes.ok) {
    return { isGitRepo: false, fileHashes: new Map() };
  }

  const hashes = new Map<string, string>();
  for (const relPath of statusRes.value) {
    hashes.set(relPath, hashFilePath(cwd, relPath));
  }
  return { isGitRepo: true, fileHashes: hashes };
}

/** Separate files modified by this run from pre-existing dirty/untracked files. */
export function computeRunDelta(
  cwd: string,
  baseline: GitBaseline,
): { readonly changedByRun: readonly string[]; readonly preExistingUnchanged: readonly string[] } {
  if (!baseline.isGitRepo) {
    return { changedByRun: [], preExistingUnchanged: [] };
  }

  const currentRes = readGitStatusPaths(cwd);
  if (!currentRes.ok) {
    return { changedByRun: [], preExistingUnchanged: [...baseline.fileHashes.keys()] };
  }

  const changedByRun: string[] = [];
  const preExistingUnchanged: string[] = [];
  const seen = new Set<string>();

  for (const relPath of currentRes.value) {
    seen.add(relPath);
    const prevHash = baseline.fileHashes.get(relPath);
    const currHash = hashFilePath(cwd, relPath);
    if (prevHash === undefined || prevHash !== currHash) {
      changedByRun.push(relPath);
    } else {
      preExistingUnchanged.push(relPath);
    }
  }

  for (const prevPath of baseline.fileHashes.keys()) {
    if (!seen.has(prevPath)) {
      changedByRun.push(prevPath);
    }
  }

  return { changedByRun, preExistingUnchanged };
}

function normalizeScopeEntry(raw: string): string {
  return raw
    .trim()
    .replace(/\s+\([^)]*\)$/, '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
}

/** Identify changed files outside the declared Intake in-scope files. */
export function findOutOfScopeFiles(
  changedByRun: readonly string[],
  inScopeFiles: readonly string[],
): readonly string[] {
  const normalizedScope = inScopeFiles.map(normalizeScopeEntry).filter((s) => s.length > 0);
  if (normalizedScope.length === 0) {
    return [];
  }

  const outOfScope: string[] = [];
  for (const changed of changedByRun) {
    const normChanged = normalizeScopeEntry(changed);
    const matched = normalizedScope.some((scope) =>
      scope.endsWith('/') ? normChanged.startsWith(scope) : normChanged === scope,
    );
    if (!matched) {
      outOfScope.push(changed);
    }
  }
  return outOfScope;
}

function findSuppressionsInLine(
  file: string,
  line: number,
  text: string,
  out: SuppressionFinding[],
): void {
  for (const entry of SUPPRESSION_PATTERNS) {
    if (entry.regex.test(text)) {
      out.push({ file, line, pattern: entry.name, text: text.trim().slice(0, 160) });
    }
  }
}

export interface SuppressionScanResult {
  readonly findings: readonly SuppressionFinding[];
  readonly unreadableFiles: readonly { readonly file: string; readonly reason: string }[];
}

function isEnoentError(error: unknown): boolean {
  return isPlainObject(error) && error['code'] === 'ENOENT';
}

function readRegularTextFileIfPresent(fullPath: string): Result<string | null, string> {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(fullPath);
  } catch (error) {
    if (isEnoentError(error)) {
      return { ok: true, value: null };
    }
    const msg = error instanceof Error ? error.message : String(error);
    return { ok: false, error: msg };
  }

  if (!stat.isFile() || stat.size > MAX_FILE_SCAN_BYTES) {
    return { ok: true, value: null };
  }

  try {
    return { ok: true, value: fs.readFileSync(fullPath, 'utf8') };
  } catch (error) {
    if (isEnoentError(error)) {
      return { ok: true, value: null };
    }
    const msg = error instanceof Error ? error.message : String(error);
    return { ok: false, error: msg };
  }
}

/** Scan only newly added lines (or new untracked files) in changedByRun for suppression directives. */
export function scanNewSuppressions(
  cwd: string,
  changedByRun: readonly string[],
): SuppressionScanResult {
  const findings: SuppressionFinding[] = [];
  const unreadableFiles: { readonly file: string; readonly reason: string }[] = [];

  for (const relPath of changedByRun) {
    const diffRes = spawnSync('git', ['-C', cwd, 'diff', '--unified=0', '--', relPath], {
      encoding: 'utf8',
      shell: false,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: MAX_CHECK_BUFFER,
    });

    if (diffRes.status === 0 && diffRes.stdout.trim().length > 0) {
      let currentLine = 0;
      for (const rawLine of diffRes.stdout.split('\n')) {
        const hunkMatch = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(rawLine);
        if (hunkMatch && hunkMatch[1] !== undefined) {
          currentLine = Number.parseInt(hunkMatch[1], 10);
          continue;
        }
        if (rawLine.startsWith('+++')) continue;
        if (rawLine.startsWith('+')) {
          findSuppressionsInLine(relPath, currentLine, rawLine.slice(1), findings);
          currentLine += 1;
        }
      }
      continue;
    }

    const fileRes = readRegularTextFileIfPresent(path.resolve(cwd, relPath));
    if (!fileRes.ok) {
      unreadableFiles.push({ file: relPath, reason: fileRes.error });
      continue;
    }
    if (fileRes.value === null) continue;

    const lines = fileRes.value.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const lineText = lines[i];
      if (lineText !== undefined) {
        findSuppressionsInLine(relPath, i + 1, lineText, findings);
      }
    }
  }

  return { findings, unreadableFiles };
}

/** Parse a user-supplied `--verify` command into binary + argv without invoking a shell. */
export function parseVerifyCommand(raw: string): Result<DiscoveredCheck, string> {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: '--verify command cannot be empty' };
  }
  if (SHELL_META_RE.test(trimmed)) {
    return {
      ok: false,
      error: `--verify command contains disallowed shell metacharacters: ${trimmed}`,
    };
  }
  const parts = trimmed.split(/\s+/);
  const bin = parts[0];
  if (bin === undefined || bin.length === 0) {
    return { ok: false, error: '--verify command missing executable' };
  }
  return {
    ok: true,
    value: {
      name: trimmed,
      command: trimmed,
      bin,
      args: parts.slice(1),
    },
  };
}

/** Deterministically discover safe project verification scripts from package.json. */
export function discoverDefaultChecks(cwd: string): readonly DiscoveredCheck[] {
  const pkgPath = path.join(cwd, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch {
    return [];
  }
  if (!isPlainObject(parsed)) return [];
  const scripts = parsed['scripts'];
  if (!isPlainObject(scripts)) return [];

  const checks: DiscoveredCheck[] = [];
  const typecheckScript = scripts['typecheck'];
  if (typeof typecheckScript === 'string' && typecheckScript.trim().length > 0) {
    checks.push({
      name: 'npm run typecheck',
      command: 'npm run typecheck',
      bin: 'npm',
      args: ['run', 'typecheck'],
    });
  }

  const testScript = scripts['test'];
  if (
    typeof testScript === 'string' &&
    testScript.trim().length > 0 &&
    !testScript.includes('no test specified')
  ) {
    checks.push({
      name: 'npm test',
      command: 'npm test',
      bin: 'npm',
      args: ['test'],
    });
  }

  return checks;
}

function executeCheck(
  check: DiscoveredCheck,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): VerificationCheckResult {
  const startedAt = Date.now();
  const res = spawnSync(check.bin, [...check.args], {
    cwd,
    env,
    encoding: 'utf8',
    shell: false,
    timeout: timeoutMs,
    maxBuffer: MAX_CHECK_BUFFER,
  });
  const durationMs = Date.now() - startedAt;

  if (res.error) {
    return {
      status: 'failed',
      name: check.name,
      command: check.command,
      durationMs,
      exitCode: res.status,
      outputTail: redactSecrets(res.error.message, env),
    };
  }
  if (res.status !== 0) {
    const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim();
    return {
      status: 'failed',
      name: check.name,
      command: check.command,
      durationMs,
      exitCode: res.status,
      outputTail: redactSecrets(combined.slice(-1000), env),
    };
  }
  return {
    status: 'passed',
    name: check.name,
    command: check.command,
    durationMs,
  };
}

/** Run Phase 3 independent verification against git baseline, scope, suppressions, and checks. */
export function runVerification(options: {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly baseline: GitBaseline;
  readonly inScopeFiles: readonly string[];
  readonly noVerify: boolean;
  readonly explicitVerifyCommands: readonly DiscoveredCheck[];
  readonly checkTimeoutMs?: number;
}): VerificationReport {
  const delta = computeRunDelta(options.cwd, options.baseline);
  const outOfScopeFiles = findOutOfScopeFiles(delta.changedByRun, options.inScopeFiles);
  const suppressionScan = options.baseline.isGitRepo
    ? scanNewSuppressions(options.cwd, delta.changedByRun)
    : { findings: [], unreadableFiles: [] };
  const newSuppressions = suppressionScan.findings;

  const checks: VerificationCheckResult[] = [];
  if (!options.baseline.isGitRepo) {
    checks.push({
      status: 'unavailable',
      name: 'git-diff-scope',
      reason: 'Target directory is not a git worktree',
    });
  }
  for (const item of suppressionScan.unreadableFiles) {
    checks.push({
      status: 'unavailable',
      name: `suppression-scan:${item.file}`,
      reason: item.reason,
    });
  }

  if (options.noVerify) {
    checks.push({
      status: 'skipped',
      name: 'project-checks',
      reason: 'Skipped by --no-verify flag',
    });
  } else {
    const targets =
      options.explicitVerifyCommands.length > 0
        ? options.explicitVerifyCommands
        : discoverDefaultChecks(options.cwd);

    if (targets.length === 0) {
      checks.push({
        status: 'unavailable',
        name: 'project-checks',
        reason: 'No runnable test/typecheck script discovered and no --verify specified',
      });
    } else {
      const timeoutMs = options.checkTimeoutMs ?? CHECK_TIMEOUT_MS;
      for (const target of targets) {
        checks.push(executeCheck(target, options.cwd, options.env, timeoutMs));
      }
    }
  }

  const hasFailedCheck = checks.some((c) => c.status === 'failed');
  const overallPassed =
    !hasFailedCheck && outOfScopeFiles.length === 0 && newSuppressions.length === 0;

  return {
    baselineDirtyCount: options.baseline.fileHashes.size,
    changedByRun: delta.changedByRun,
    preExistingUnchanged: delta.preExistingUnchanged,
    outOfScopeFiles,
    newSuppressions,
    checks,
    overallPassed,
  };
}
