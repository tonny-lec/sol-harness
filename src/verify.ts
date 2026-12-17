import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets, stripApiKeysFromEnv } from './auth.ts';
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
const SHELL_META_RE = /[;&|<>`$\n\r\0]/;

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
  readonly repoRoot: string | null;
  readonly cwdCanonical: string;
  readonly baselineHead: string | null;
  readonly fileHashes: ReadonlyMap<string, string>;
  readonly baselineSuppressions: ReadonlyMap<string, ReadonlyMap<string, number>>;
}

export interface DiscoveredCheck {
  readonly name: string;
  readonly command: string;
  readonly bin: string;
  readonly args: readonly string[];
}

export interface SuppressionScanResult {
  readonly findings: readonly SuppressionFinding[];
  readonly unreadableFiles: readonly { readonly file: string; readonly reason: string }[];
}

export interface RunDelta {
  readonly changedRepoPaths: readonly string[];
  readonly changedByRun: readonly string[];
  readonly preExistingUnchanged: readonly string[];
}

function safeRealpath(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function toPosixPath(p: string): string {
  return p.replace(/\\/g, '/');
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

function hashFilePath(repoRoot: string, repoRelPath: string): string {
  const fullPath = path.resolve(repoRoot, repoRelPath);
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
      paths.push(toPosixPath(filePath));
    }
    if (statusX === 'R' || statusX === 'C' || statusY === 'R' || statusY === 'C') {
      // Porcelain v1 -z emits a second NUL-terminated path for renames/copies.
      const origPath = tokens[i];
      if (origPath !== undefined && origPath.length > 0) {
        paths.push(toPosixPath(origPath));
      }
      i += 1;
    }
  }
  return paths;
}

function parseNulPathList(buffer: Buffer): readonly string[] {
  return buffer
    .toString('utf8')
    .split('\0')
    .map((item) => toPosixPath(item.trim()))
    .filter((item) => item.length > 0);
}

function readGitStatusPaths(repoRoot: string): Result<readonly string[], string> {
  const res = spawnSync(
    'git',
    ['-C', repoRoot, 'status', '--porcelain=v1', '-z', '--untracked-files=all'],
    {
      encoding: 'buffer',
      shell: false,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: MAX_CHECK_BUFFER,
    },
  );
  if (res.error) {
    return { ok: false, error: res.error.message };
  }
  if (res.status !== 0) {
    const msg = res.stderr ? res.stderr.toString('utf8').trim() : 'git status failed';
    return { ok: false, error: msg };
  }
  return { ok: true, value: parsePorcelainZ(res.stdout) };
}

function readGitHead(repoRoot: string): Result<string | null, string> {
  const res = spawnSync('git', ['-C', repoRoot, 'rev-parse', '--verify', 'HEAD'], {
    encoding: 'utf8',
    shell: false,
    timeout: GIT_TIMEOUT_MS,
  });
  if (res.error) {
    return { ok: false, error: res.error.message };
  }
  if (res.status === 0) {
    const sha = res.stdout.trim();
    return { ok: true, value: sha.length > 0 ? sha : null };
  }
  const stderr = res.stderr.trim();
  if (
    stderr.includes('Needed a single revision') ||
    stderr.includes('not a valid object name') ||
    stderr.includes('fatal: bad revision')
  ) {
    return { ok: true, value: null };
  }
  return { ok: false, error: stderr || `git rev-parse HEAD failed with ${String(res.status)}` };
}

function readCommittedChangedPaths(
  repoRoot: string,
  baselineHead: string | null,
  currentHead: string | null,
): Result<readonly string[], string> {
  if (currentHead === null) {
    if (baselineHead !== null) {
      return { ok: false, error: 'Repository HEAD disappeared during execution' };
    }
    return { ok: true, value: [] };
  }
  if (baselineHead === currentHead) {
    return { ok: true, value: [] };
  }

  const args =
    baselineHead !== null
      ? ['-C', repoRoot, 'diff', '--name-only', '--no-renames', '-z', `${baselineHead}..${currentHead}`]
      : [
          '-C',
          repoRoot,
          'diff-tree',
          '--no-commit-id',
          '--name-only',
          '--no-renames',
          '-r',
          '-z',
          '--root',
          currentHead,
        ];

  const res = spawnSync('git', args, {
    encoding: 'buffer',
    shell: false,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: MAX_CHECK_BUFFER,
  });
  if (res.error) {
    return { ok: false, error: res.error.message };
  }
  if (res.status !== 0) {
    const msg = res.stderr ? res.stderr.toString('utf8').trim() : 'git diff failed';
    return { ok: false, error: msg };
  }
  return { ok: true, value: parseNulPathList(res.stdout) };
}

function suppressionKey(pattern: string, trimmedLine: string): string {
  return `${pattern}\0${trimmedLine}`;
}

function countSuppressionsInText(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const rawLine of text.split('\n')) {
    const trimmed = rawLine.trim().slice(0, 160);
    for (const entry of SUPPRESSION_PATTERNS) {
      if (entry.regex.test(rawLine)) {
        const key = suppressionKey(entry.name, trimmed);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
  }
  return counts;
}

function toDisplayPath(repoRoot: string, cwdCanonical: string, repoRelPath: string): string {
  const abs = path.resolve(repoRoot, repoRelPath);
  const relFromCwd = toPosixPath(path.relative(cwdCanonical, abs));
  if (relFromCwd.length > 0 && !relFromCwd.startsWith('..') && !path.isAbsolute(relFromCwd)) {
    return relFromCwd;
  }
  return repoRelPath;
}

/** Capture pre-execution git dirty/untracked file hashes and suppression baselines. */
export function captureGitBaseline(cwd: string): GitBaseline {
  const cwdCanonical = safeRealpath(cwd);
  const probe = spawnSync('git', ['-C', cwdCanonical, 'rev-parse', '--show-toplevel'], {
    encoding: 'utf8',
    shell: false,
    timeout: GIT_TIMEOUT_MS,
  });
  if (probe.status !== 0 || probe.stdout.trim().length === 0) {
    return {
      isGitRepo: false,
      repoRoot: null,
      cwdCanonical,
      baselineHead: null,
      fileHashes: new Map(),
      baselineSuppressions: new Map(),
    };
  }

  const repoRoot = safeRealpath(probe.stdout.trim());
  const headRes = readGitHead(repoRoot);
  const statusRes = readGitStatusPaths(repoRoot);
  if (!headRes.ok || !statusRes.ok) {
    return {
      isGitRepo: false,
      repoRoot: null,
      cwdCanonical,
      baselineHead: null,
      fileHashes: new Map(),
      baselineSuppressions: new Map(),
    };
  }

  const hashes = new Map<string, string>();
  const baselineSuppressions = new Map<string, ReadonlyMap<string, number>>();
  for (const repoRelPath of statusRes.value) {
    hashes.set(repoRelPath, hashFilePath(repoRoot, repoRelPath));
    const fileRes = readRegularTextFileIfPresent(path.resolve(repoRoot, repoRelPath));
    if (fileRes.ok && fileRes.value !== null) {
      baselineSuppressions.set(repoRelPath, countSuppressionsInText(fileRes.value));
    }
  }

  return {
    isGitRepo: true,
    repoRoot,
    cwdCanonical,
    baselineHead: headRes.value,
    fileHashes: hashes,
    baselineSuppressions,
  };
}

/** Record an externally written file (such as --contract-out) into the pre-run baseline. */
export function recordBaselineFile(baseline: GitBaseline, filePath: string): GitBaseline {
  if (!baseline.isGitRepo || baseline.repoRoot === null) {
    return baseline;
  }
  const canonical = safeRealpath(filePath);
  const repoRelPath = toPosixPath(path.relative(baseline.repoRoot, canonical));
  if (
    repoRelPath.length === 0 ||
    repoRelPath.startsWith('..') ||
    path.isAbsolute(repoRelPath)
  ) {
    return baseline;
  }

  const statusRes = spawnSync(
    'git',
    ['-C', baseline.repoRoot, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--', repoRelPath],
    {
      encoding: 'buffer',
      shell: false,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: MAX_CHECK_BUFFER,
    },
  );
  if (statusRes.error || statusRes.status !== 0) {
    return baseline;
  }
  const reportedPaths = parsePorcelainZ(statusRes.stdout);
  if (!reportedPaths.includes(repoRelPath)) {
    return baseline;
  }

  const nextHashes = new Map(baseline.fileHashes);
  nextHashes.set(repoRelPath, hashFilePath(baseline.repoRoot, repoRelPath));

  const nextSuppressions = new Map(baseline.baselineSuppressions);
  const fileRes = readRegularTextFileIfPresent(canonical);
  if (fileRes.ok && fileRes.value !== null) {
    nextSuppressions.set(repoRelPath, countSuppressionsInText(fileRes.value));
  }

  return {
    ...baseline,
    fileHashes: nextHashes,
    baselineSuppressions: nextSuppressions,
  };
}

/** Separate files modified or committed during this run from pre-existing dirty/untracked files. */
export function computeRunDelta(baseline: GitBaseline): Result<RunDelta, string> {
  if (!baseline.isGitRepo || baseline.repoRoot === null) {
    return {
      ok: true,
      value: { changedRepoPaths: [], changedByRun: [], preExistingUnchanged: [] },
    };
  }

  const currentRes = readGitStatusPaths(baseline.repoRoot);
  if (!currentRes.ok) {
    return { ok: false, error: `Phase 3 git status failed: ${currentRes.error}` };
  }

  const currentHeadRes = readGitHead(baseline.repoRoot);
  if (!currentHeadRes.ok) {
    return { ok: false, error: `Phase 3 git HEAD check failed: ${currentHeadRes.error}` };
  }

  const committedRes = readCommittedChangedPaths(
    baseline.repoRoot,
    baseline.baselineHead,
    currentHeadRes.value,
  );
  if (!committedRes.ok) {
    return { ok: false, error: `Phase 3 git diff failed: ${committedRes.error}` };
  }

  const changedRepoSet = new Set<string>(committedRes.value);
  const preExistingRepoPaths: string[] = [];
  const seenStatus = new Set<string>();

  for (const repoRelPath of currentRes.value) {
    seenStatus.add(repoRelPath);
    const prevHash = baseline.fileHashes.get(repoRelPath);
    const currHash = hashFilePath(baseline.repoRoot, repoRelPath);
    if (prevHash === undefined || prevHash !== currHash) {
      changedRepoSet.add(repoRelPath);
    } else if (!changedRepoSet.has(repoRelPath)) {
      preExistingRepoPaths.push(repoRelPath);
    }
  }

  for (const prevPath of baseline.fileHashes.keys()) {
    if (!seenStatus.has(prevPath)) {
      changedRepoSet.add(prevPath);
    }
  }

  const changedRepoPaths = [...changedRepoSet];
  const { repoRoot, cwdCanonical } = baseline;
  return {
    ok: true,
    value: {
      changedRepoPaths,
      changedByRun: changedRepoPaths.map((p) => toDisplayPath(repoRoot, cwdCanonical, p)),
      preExistingUnchanged: preExistingRepoPaths.map((p) =>
        toDisplayPath(repoRoot, cwdCanonical, p),
      ),
    },
  };
}

function normalizeScopeEntry(raw: string): string {
  return raw
    .trim()
    .replace(/\s+\([^)]*\)$/, '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
}

function resolveScopeCandidates(
  rawScope: string,
  repoRoot: string | null,
  cwdCanonical: string,
): readonly string[] {
  const cleaned = normalizeScopeEntry(rawScope);
  if (cleaned.length === 0) return [];
  if (repoRoot === null) return [cleaned];

  const isDir = cleaned.endsWith('/');
  const candidates = new Set<string>();
  const resolvedFromCwd = path.resolve(cwdCanonical, cleaned);
  let relFromRoot = toPosixPath(path.relative(repoRoot, resolvedFromCwd));
  if (isDir && relFromRoot.length > 0 && !relFromRoot.endsWith('/')) {
    relFromRoot = `${relFromRoot}/`;
  }
  if (relFromRoot.length > 0 && !relFromRoot.startsWith('..') && !path.isAbsolute(relFromRoot)) {
    candidates.add(relFromRoot);
  }

  const cwdRelFromRoot = toPosixPath(path.relative(repoRoot, cwdCanonical));
  if (
    cwdRelFromRoot.length > 0 &&
    !cwdRelFromRoot.startsWith('..') &&
    (cleaned === cwdRelFromRoot || cleaned.startsWith(`${cwdRelFromRoot}/`))
  ) {
    candidates.add(cleaned);
  }

  return [...candidates];
}

/** Identify changed files outside the declared Intake in-scope files. */
export function findOutOfScopeFiles(
  changedRepoPaths: readonly string[],
  inScopeFiles: readonly string[],
  repoRoot: string | null = null,
  cwdCanonical: string = process.cwd(),
): readonly string[] {
  const normalizedScope: string[] = [];
  for (const entry of inScopeFiles) {
    for (const candidate of resolveScopeCandidates(entry, repoRoot, cwdCanonical)) {
      normalizedScope.push(candidate);
    }
  }
  if (normalizedScope.length === 0) {
    return [];
  }

  const outOfScope: string[] = [];
  for (const changed of changedRepoPaths) {
    const normChanged = normalizeScopeEntry(changed);
    const matched = normalizedScope.some((scope) =>
      scope.endsWith('/') ? normChanged.startsWith(scope) : normChanged === scope,
    );
    if (!matched) {
      outOfScope.push(
        repoRoot !== null ? toDisplayPath(repoRoot, cwdCanonical, changed) : changed,
      );
    }
  }
  return outOfScope;
}

function readBaselineBlobSuppressions(
  repoRoot: string,
  baselineHead: string | null,
  repoRelPath: string,
): Map<string, number> {
  if (baselineHead === null) {
    return new Map();
  }
  const res = spawnSync('git', ['-C', repoRoot, 'show', `${baselineHead}:${repoRelPath}`], {
    encoding: 'utf8',
    shell: false,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: MAX_CHECK_BUFFER,
  });
  if (res.status !== 0) {
    return new Map();
  }
  return countSuppressionsInText(res.stdout);
}

/** Scan changed files for suppression directives added during this run. */
export function scanNewSuppressions(
  baseline: GitBaseline,
  changedRepoPaths: readonly string[],
): SuppressionScanResult {
  const findings: SuppressionFinding[] = [];
  const unreadableFiles: { readonly file: string; readonly reason: string }[] = [];
  if (baseline.repoRoot === null) {
    return { findings, unreadableFiles };
  }

  const { repoRoot, cwdCanonical } = baseline;

  for (const repoRelPath of changedRepoPaths) {
    const displayPath = toDisplayPath(repoRoot, cwdCanonical, repoRelPath);
    const fileRes = readRegularTextFileIfPresent(path.resolve(repoRoot, repoRelPath));
    if (!fileRes.ok) {
      unreadableFiles.push({ file: displayPath, reason: fileRes.error });
      continue;
    }
    if (fileRes.value === null) continue;

    const preCaptured = baseline.baselineSuppressions.get(repoRelPath);
    const remainingBaseline =
      preCaptured !== undefined
        ? new Map(preCaptured)
        : readBaselineBlobSuppressions(repoRoot, baseline.baselineHead, repoRelPath);

    const lines = fileRes.value.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const lineText = lines[i];
      if (lineText === undefined) continue;
      const trimmed = lineText.trim().slice(0, 160);
      for (const entry of SUPPRESSION_PATTERNS) {
        if (!entry.regex.test(lineText)) continue;
        const key = suppressionKey(entry.name, trimmed);
        const baselineCount = remainingBaseline.get(key) ?? 0;
        if (baselineCount > 0) {
          remainingBaseline.set(key, baselineCount - 1);
        } else {
          findings.push({
            file: displayPath,
            line: i + 1,
            pattern: entry.name,
            text: trimmed,
          });
        }
      }
    }
  }

  return { findings, unreadableFiles };
}

/** Parse a user-supplied `--verify` command into binary + argv without invoking a shell. */
export function parseVerifyCommand(raw: string): Result<DiscoveredCheck, string> {
  if (SHELL_META_RE.test(raw)) {
    return {
      ok: false,
      error: '--verify command contains disallowed shell metacharacters or control bytes',
    };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: '--verify command cannot be empty' };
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
  redactEnv: NodeJS.ProcessEnv,
  timeoutMs: number,
): VerificationCheckResult {
  const startedAt = Date.now();
  const res = spawnSync(check.bin, [...check.args], {
    cwd,
    env: stripApiKeysFromEnv(env),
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
      outputTail: redactSecrets(res.error.message, redactEnv),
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
      outputTail: redactSecrets(combined.slice(-1000), redactEnv),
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
  readonly redactEnv?: NodeJS.ProcessEnv;
  readonly baseline: GitBaseline;
  readonly inScopeFiles: readonly string[];
  readonly noVerify: boolean;
  readonly explicitVerifyCommands: readonly DiscoveredCheck[];
  readonly checkTimeoutMs?: number;
}): VerificationReport {
  const checks: VerificationCheckResult[] = [];
  if (!options.baseline.isGitRepo) {
    checks.push({
      status: 'unavailable',
      name: 'git-diff-scope',
      reason: 'Target directory is not a git worktree',
    });
  }

  const deltaRes = computeRunDelta(options.baseline);
  let changedByRun: readonly string[] = [];
  let preExistingUnchanged: readonly string[] = [];
  let outOfScopeFiles: readonly string[] = [];
  let newSuppressions: readonly SuppressionFinding[] = [];

  if (!deltaRes.ok) {
    checks.push({
      status: 'failed',
      name: 'git-diff-scope',
      command: 'git status / git diff',
      durationMs: 0,
      exitCode: null,
      outputTail: deltaRes.error,
    });
  } else {
    changedByRun = deltaRes.value.changedByRun;
    preExistingUnchanged = deltaRes.value.preExistingUnchanged;
    outOfScopeFiles = findOutOfScopeFiles(
      deltaRes.value.changedRepoPaths,
      options.inScopeFiles,
      options.baseline.repoRoot,
      options.baseline.cwdCanonical,
    );
    if (options.baseline.isGitRepo) {
      const suppressionScan = scanNewSuppressions(
        options.baseline,
        deltaRes.value.changedRepoPaths,
      );
      newSuppressions = suppressionScan.findings;
      for (const item of suppressionScan.unreadableFiles) {
        checks.push({
          status: 'unavailable',
          name: `suppression-scan:${item.file}`,
          reason: item.reason,
        });
      }
    }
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
      const redactEnv = options.redactEnv ?? options.env;
      for (const target of targets) {
        checks.push(executeCheck(target, options.cwd, options.env, redactEnv, timeoutMs));
      }
    }
  }

  const hasFailedCheck = checks.some((c) => c.status === 'failed');
  const overallPassed =
    !hasFailedCheck && outOfScopeFiles.length === 0 && newSuppressions.length === 0;

  return {
    baselineDirtyCount: options.baseline.fileHashes.size,
    changedByRun,
    preExistingUnchanged,
    outOfScopeFiles,
    newSuppressions,
    checks,
    overallPassed,
  };
}
