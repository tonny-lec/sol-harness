import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseCliArgs } from '../src/cli.ts';

const BIN_PATH = fileURLToPath(new URL('../bin/sol.ts', import.meta.url));

function createStubEnvRepo(mode: 'clear' | 'ambiguous' | 'malformed'): {
  repoDir: string;
  stubBin: string;
  markerFile: string;
  cleanup: () => void;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sol-cli-e2e-'));
  const repoDir = path.join(root, 'repo');
  const stubBin = path.join(root, 'fake-codex.mjs');
  const markerFile = path.join(root, 'phase2-ran.txt');

  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'test'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, 'package.json'),
    JSON.stringify({ name: 'stub-target', type: 'module', scripts: { test: 'node --test' } }, null, 2),
    'utf8',
  );
  fs.writeFileSync(
    path.join(repoDir, 'src/math.js'),
    'export function add(a, b) {\n  return a + b;\n}\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(repoDir, 'test/math.test.js'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/math.js';\ntest('add', () => assert.equal(add(1, 2), 3));\n",
    'utf8',
  );

  execFileSync('git', ['-C', repoDir, 'init']);
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test']);
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', repoDir, 'add', 'package.json', 'src/math.js', 'test/math.test.js']);
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init']);

  const stubScript = `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  if (
    process.env.EXPECT_NO_API_KEYS === '1' &&
    (process.env.CODEX_API_KEY !== undefined || process.env.OPENAI_API_KEY !== undefined)
  ) {
    process.stderr.write('Unexpected API key passed to codex --version\\n');
    process.exit(1);
  }
  process.stdout.write('codex-cli 0.177.4-stub\\n');
  process.exit(0);
}

if (
  process.env.EXPECT_CODEX_KEY &&
  process.env.CODEX_API_KEY !== process.env.EXPECT_CODEX_KEY
) {
  process.stderr.write('Expected CODEX_API_KEY missing during codex exec\\n');
  process.exit(1);
}

const outIdx = args.indexOf('-o');
const outFile = outIdx !== -1 ? args[outIdx + 1] : null;
const cwdIdx = args.indexOf('-C');
const cwd = cwdIdx !== -1 ? args[cwdIdx + 1] : process.cwd();
const prompt = args[args.length - 1] ?? '';
const mode = process.env.FAKE_CODEX_MODE || '${mode}';

if (args.includes('--output-schema')) {
  if (mode === 'malformed') {
    if (outFile) fs.writeFileSync(outFile, '{broken-json', 'utf8');
    process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } }) + '\\n');
    process.exit(0);
  }

  const payload = mode === 'ambiguous'
    ? {
        objective: 'Add discount helper',
        in_scope_files: ['src/math.js', 'test/math.test.js'],
        explicit_constraints: ['Keep add intact'],
        non_goals: [],
        material_assumptions: [],
        unresolved_decisions: [
          {
            question: 'Should roundMode use floor or round?',
            why_it_matters: 'Changes rounding outcome',
            options: ['floor', 'round'],
            recommended_default: 'round'
          }
        ],
        acceptance_checks: ['npm test passes'],
        risk_flags: ['ambiguous_spec'],
        proposed_plan_summary: 'Implement agreed helper.'
      }
    : {
        objective: 'Export double(n) in src/math.js',
        in_scope_files: ['src/math.js', 'test/math.test.js'],
        explicit_constraints: ['Keep add intact'],
        non_goals: [],
        material_assumptions: [],
        unresolved_decisions: [],
        acceptance_checks: ['npm test passes'],
        risk_flags: ['none'],
        proposed_plan_summary: 'Add double(n) and a unit test.'
      };

  const jsonText = JSON.stringify(payload);
  if (outFile) fs.writeFileSync(outFile, jsonText, 'utf8');
  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'thr_intake' }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: jsonText } }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 40 } }) + '\\n');
  process.exit(0);
}

fs.writeFileSync(${JSON.stringify(markerFile)}, prompt, 'utf8');
if (mode === 'ambiguous' && !prompt.includes('Decision: floor') && !prompt.includes('Decision: round')) {
  process.stderr.write('Missing clarified decision in contract prompt\\n');
  process.exit(1);
}
fs.appendFileSync(path.join(cwd, 'src/math.js'), 'export function double(n) {\\n  return n * 2;\\n}\\n', 'utf8');
fs.appendFileSync(
  path.join(cwd, 'test/math.test.js'),
  "import { double } from '../src/math.js';\\ntest('double', () => assert.equal(double(3), 6));\\n",
  'utf8',
);
const msg = 'Added double(n) and verified npm test.';
if (outFile) fs.writeFileSync(outFile, msg, 'utf8');
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'thr_exec' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: msg } }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 200, cached_input_tokens: 100, output_tokens: 60 } }) + '\\n');
`;

  fs.writeFileSync(stubBin, stubScript, 'utf8');
  fs.chmodSync(stubBin, 0o755);

  return {
    repoDir,
    stubBin,
    markerFile,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

test('CLI E2E: clear prompt auto-passes Phase 1, executes Phase 2, and verifies in Phase 3', (t) => {
  const ctx = createStubEnvRepo('clear');
  t.after(ctx.cleanup);

  const res = spawnSync(
    process.execPath,
    [BIN_PATH, '--cwd', ctx.repoDir, '--json', 'Export double(n) in src/math.js'],
    {
      env: { ...process.env, SOL_CODEX_BIN: ctx.stubBin, FAKE_CODEX_MODE: 'clear' },
      encoding: 'utf8',
      timeout: 30_000,
    },
  );

  assert.equal(res.status, 0, res.stderr);
  const parsed: unknown = JSON.parse(res.stdout);
  assert.equal(typeof parsed, 'object');
  assert.notEqual(parsed, null);
  assert.match(res.stdout, /"gate": "auto_pass"/);
  assert.match(res.stdout, /"overallPassed": true/);
  assert.equal(fs.existsSync(ctx.markerFile), true);
  assert.equal(fs.existsSync(path.join(ctx.repoDir, 'contract.json')), false);
});

test('CLI E2E: ambiguous prompt uses piped clarification answer in compiled TaskContract', (t) => {
  const ctx = createStubEnvRepo('ambiguous');
  t.after(ctx.cleanup);

  const res = spawnSync(
    process.execPath,
    [BIN_PATH, '--cwd', ctx.repoDir, 'Add discount helper'],
    {
      env: { ...process.env, SOL_CODEX_BIN: ctx.stubBin, FAKE_CODEX_MODE: 'ambiguous' },
      input: '1\n',
      encoding: 'utf8',
      timeout: 30_000,
    },
  );

  assert.equal(res.status, 0, res.stderr);
  const contractPrompt = fs.readFileSync(ctx.markerFile, 'utf8');
  assert.match(contractPrompt, /Decision: floor/);
});

test('CLI E2E: ambiguous prompt with --accept-defaults selects recommended default non-interactively', (t) => {
  const ctx = createStubEnvRepo('ambiguous');
  t.after(ctx.cleanup);

  const res = spawnSync(
    process.execPath,
    [BIN_PATH, '--cwd', ctx.repoDir, '--accept-defaults', 'Add discount helper'],
    {
      env: { ...process.env, SOL_CODEX_BIN: ctx.stubBin, FAKE_CODEX_MODE: 'ambiguous' },
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      timeout: 30_000,
    },
  );

  assert.equal(res.status, 0, res.stderr);
  const contractPrompt = fs.readFileSync(ctx.markerFile, 'utf8');
  assert.match(contractPrompt, /Decision: round/);
});

test('CLI E2E: ambiguous prompt without TTY or --accept-defaults fails closed before Phase 2', (t) => {
  const ctx = createStubEnvRepo('ambiguous');
  t.after(ctx.cleanup);

  const res = spawnSync(process.execPath, [BIN_PATH, '--cwd', ctx.repoDir, 'Add discount helper'], {
    env: { ...process.env, SOL_CODEX_BIN: ctx.stubBin, FAKE_CODEX_MODE: 'ambiguous' },
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout: 30_000,
  });

  assert.notEqual(res.status, 0);
  assert.equal(fs.existsSync(ctx.markerFile), false);
});

test('CLI E2E: malformed Intake JSON fails closed without running Phase 2', (t) => {
  const ctx = createStubEnvRepo('malformed');
  t.after(ctx.cleanup);

  const res = spawnSync(
    process.execPath,
    [BIN_PATH, '--cwd', ctx.repoDir, 'Export double(n)'],
    {
      env: { ...process.env, SOL_CODEX_BIN: ctx.stubBin, FAKE_CODEX_MODE: 'malformed' },
      encoding: 'utf8',
      timeout: 30_000,
    },
  );

  assert.notEqual(res.status, 0);
  assert.equal(fs.existsSync(ctx.markerFile), false);
});

test('CLI E2E: --contract-out inside repo succeeds without scope self-failure and directory target fails cleanly', (t) => {
  const ctx = createStubEnvRepo('clear');
  t.after(ctx.cleanup);

  const inRepoContract = path.join(ctx.repoDir, 'contract.json');
  const okRes = spawnSync(
    process.execPath,
    [BIN_PATH, '--cwd', ctx.repoDir, '--contract-out', inRepoContract, '--json', 'Export double(n) in src/math.js'],
    {
      env: { ...process.env, SOL_CODEX_BIN: ctx.stubBin, FAKE_CODEX_MODE: 'clear' },
      encoding: 'utf8',
      timeout: 30_000,
    },
  );

  assert.equal(okRes.status, 0, okRes.stderr);
  assert.match(okRes.stdout, /"overallPassed": true/);
  assert.match(okRes.stdout, /"outOfScopeFiles": \[\]/);
  assert.equal(fs.existsSync(inRepoContract), true);

  const dirRes = spawnSync(
    process.execPath,
    [BIN_PATH, '--cwd', ctx.repoDir, '--contract-out', ctx.repoDir, 'Export double(n)'],
    {
      env: { ...process.env, SOL_CODEX_BIN: ctx.stubBin, FAKE_CODEX_MODE: 'clear' },
      encoding: 'utf8',
      timeout: 30_000,
    },
  );
  assert.equal(dirRes.status, 2);
  assert.match(dirRes.stderr, /Failed to write contract/);
});

test('CLI E2E: --contract-out inside a .gitignored directory succeeds without Phase 3 failure', (t) => {
  const ctx = createStubEnvRepo('clear');
  t.after(ctx.cleanup);

  fs.writeFileSync(path.join(ctx.repoDir, '.gitignore'), '.artifacts/\n', 'utf8');
  execFileSync('git', ['-C', ctx.repoDir, 'add', '.gitignore']);
  execFileSync('git', ['-C', ctx.repoDir, 'commit', '-m', 'ignore artifacts']);

  const ignoredContract = path.join(ctx.repoDir, '.artifacts', 'contract.json');
  const res = spawnSync(
    process.execPath,
    [BIN_PATH, '--cwd', ctx.repoDir, '--contract-out', ignoredContract, '--json', 'Export double(n) in src/math.js'],
    {
      env: { ...process.env, SOL_CODEX_BIN: ctx.stubBin, FAKE_CODEX_MODE: 'clear' },
      encoding: 'utf8',
      timeout: 30_000,
    },
  );

  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /"overallPassed": true/);
  assert.match(res.stdout, /"outOfScopeFiles": \[\]/);
  assert.equal(fs.existsSync(ignoredContract), true);
});

test('parseCliArgs supports dash prompts via --prompt and -- delimiter', () => {
  const viaFlag = parseCliArgs(['--prompt', '- fix bug']);
  assert.equal(viaFlag.ok, true);
  if (viaFlag.ok && viaFlag.value.kind === 'run') {
    assert.equal(viaFlag.value.prompt, '- fix bug');
  }

  const viaDoubleDash = parseCliArgs(['--', '--help']);
  assert.equal(viaDoubleDash.ok, true);
  if (viaDoubleDash.ok && viaDoubleDash.value.kind === 'run') {
    assert.equal(viaDoubleDash.value.prompt, '--help');
  }
});

test('CLI E2E: dummy OPENAI_API_KEY reaches Codex execution but is excluded from Phase 3 npm test', (t) => {
  const ctx = createStubEnvRepo('clear');
  t.after(ctx.cleanup);

  fs.appendFileSync(
    path.join(ctx.repoDir, 'test/math.test.js'),
    [
      "test('phase 3 verify env has no API keys', () => {",
      '  assert.equal(process.env.CODEX_API_KEY, undefined);',
      '  assert.equal(process.env.OPENAI_API_KEY, undefined);',
      '});',
      '',
    ].join('\n'),
    'utf8',
  );
  execFileSync('git', ['-C', ctx.repoDir, 'add', 'test/math.test.js']);
  execFileSync('git', ['-C', ctx.repoDir, 'commit', '-m', 'assert no api keys in test env']);

  const dummyKey = 'dummy-openai-key-for-e2e-check';
  const res = spawnSync(
    process.execPath,
    [BIN_PATH, '--cwd', ctx.repoDir, '--json', 'Export double(n) in src/math.js'],
    {
      env: {
        ...process.env,
        SOL_CODEX_BIN: ctx.stubBin,
        FAKE_CODEX_MODE: 'clear',
        OPENAI_API_KEY: dummyKey,
        EXPECT_CODEX_KEY: dummyKey,
        EXPECT_NO_API_KEYS: '1',
      },
      encoding: 'utf8',
      timeout: 30_000,
    },
  );

  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /auth=api_key \(OPENAI_API_KEY\)/);
  assert.equal(res.stderr.includes(dummyKey), false);
  assert.equal(res.stdout.includes(dummyKey), false);
  assert.match(res.stdout, /"overallPassed": true/);
});
