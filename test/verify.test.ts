import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  captureGitBaseline,
  parseVerifyCommand,
  runVerification,
} from '../src/verify.ts';

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sol-verify-test-'));
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'tmp-repo', type: 'module', scripts: { test: 'node --test' } }, null, 2),
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'src/a.js'), 'export const a = 1;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'src/b.js'), 'export const b = 2;\n', 'utf8');
  fs.writeFileSync(
    path.join(dir, 'test/a.test.js'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { a } from '../src/a.js';\ntest('a', () => assert.equal(a, 1));\n",
    'utf8',
  );
  execFileSync('git', ['-C', dir, 'init']);
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test']);
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', dir, 'add', 'package.json', 'src/a.js', 'src/b.js', 'test/a.test.js']);
  execFileSync('git', ['-C', dir, 'commit', '-m', 'init']);
  return dir;
}

test('runVerification preserves pre-existing dirty/untracked files and passes in-scope edits', (t) => {
  const dir = makeTempRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.writeFileSync(path.join(dir, 'src/b.js'), 'export const b = 20;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'notes.tmp'), 'user scratch\n', 'utf8');

  const baseline = captureGitBaseline(dir);
  assert.equal(baseline.isGitRepo, true);
  assert.equal(baseline.fileHashes.size, 2);

  fs.writeFileSync(path.join(dir, 'src/a.js'), 'export const a = 1;\nexport const x = 2;\n', 'utf8');

  const report = runVerification({
    cwd: dir,
    env: process.env,
    baseline,
    inScopeFiles: ['src/a.js'],
    noVerify: false,
    explicitVerifyCommands: [],
  });

  assert.equal(report.overallPassed, true);
  assert.deepEqual(report.changedByRun, ['src/a.js']);
  assert.deepEqual(report.preExistingUnchanged.toSorted(), ['notes.tmp', 'src/b.js']);
  assert.deepEqual(report.outOfScopeFiles, []);
  assert.deepEqual(report.newSuppressions, []);
  assert.equal(report.checks[0]?.status, 'passed');
});

test('runVerification flags out-of-scope edits and new suppression directives', (t) => {
  const dir = makeTempRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const baseline = captureGitBaseline(dir);
  const tsIgnoreLine = `// ${'@ts'}-ignore\n`;
  fs.writeFileSync(path.join(dir, 'src/a.js'), `${tsIgnoreLine}export const a = 1;\n`, 'utf8');
  fs.writeFileSync(path.join(dir, 'src/b.js'), 'export const b = 99;\n', 'utf8');

  const report = runVerification({
    cwd: dir,
    env: process.env,
    baseline,
    inScopeFiles: ['src/a.js'],
    noVerify: false,
    explicitVerifyCommands: [],
  });

  assert.equal(report.overallPassed, false);
  assert.deepEqual(report.outOfScopeFiles, ['src/b.js']);
  assert.equal(report.newSuppressions.length, 1);
  assert.equal(report.newSuppressions[0]?.pattern, 'ts-ignore');
});

test('runVerification handles unavailable, skipped, and failed check states accurately', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sol-verify-nogit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const baseline = captureGitBaseline(dir);
  assert.equal(baseline.isGitRepo, false);

  const unavail = runVerification({
    cwd: dir,
    env: process.env,
    baseline,
    inScopeFiles: [],
    noVerify: false,
    explicitVerifyCommands: [],
  });
  assert.equal(unavail.checks.some((c) => c.status === 'unavailable'), true);

  const skipped = runVerification({
    cwd: dir,
    env: process.env,
    baseline,
    inScopeFiles: [],
    noVerify: true,
    explicitVerifyCommands: [],
  });
  assert.equal(skipped.checks.some((c) => c.status === 'skipped'), true);

  const failingCmd = parseVerifyCommand('node -e process.exit(1)');
  assert.equal(failingCmd.ok, true);
  if (failingCmd.ok) {
    const failed = runVerification({
      cwd: dir,
      env: process.env,
      baseline,
      inScopeFiles: [],
      noVerify: false,
      explicitVerifyCommands: [failingCmd.value],
    });
    assert.equal(failed.overallPassed, false);
    assert.equal(failed.checks.some((c) => c.status === 'failed'), true);
  }
});

test('parseVerifyCommand rejects shell metacharacters and NUL bytes', () => {
  assert.equal(parseVerifyCommand('npm test && rm -rf /').ok, false);
  assert.equal(parseVerifyCommand('npm test; echo hi').ok, false);
  assert.equal(parseVerifyCommand('node\0-v').ok, false);
  assert.equal(parseVerifyCommand('node --test test/a.test.js').ok, true);
});

test('runVerification resolves subdirectory --cwd paths, dirty edits, scope, and suppressions', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sol-verify-subdir-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const pkgDir = path.join(root, 'packages', 'app');
  fs.mkdirSync(path.join(pkgDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'src/a.js'), 'export const a = 1;\n', 'utf8');
  fs.writeFileSync(path.join(pkgDir, 'src/dirty.js'), 'export const d = 1;\n', 'utf8');
  execFileSync('git', ['-C', root, 'init']);
  execFileSync('git', ['-C', root, 'config', 'user.name', 'Test']);
  execFileSync('git', ['-C', root, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', root, 'add', '.']);
  execFileSync('git', ['-C', root, 'commit', '-m', 'init']);

  fs.writeFileSync(path.join(pkgDir, 'src/dirty.js'), 'export const d = 2;\n', 'utf8');
  const baseline = captureGitBaseline(pkgDir);

  const tsIgnoreLine = `// ${'@ts'}-ignore\n`;
  fs.writeFileSync(path.join(pkgDir, 'src/a.js'), `${tsIgnoreLine}export const a = 2;\n`, 'utf8');
  fs.writeFileSync(path.join(pkgDir, 'src/dirty.js'), 'export const d = 999;\n', 'utf8');

  const report = runVerification({
    cwd: pkgDir,
    env: process.env,
    baseline,
    inScopeFiles: ['src/a.js'],
    noVerify: true,
    explicitVerifyCommands: [],
  });

  assert.deepEqual(report.changedByRun.toSorted(), ['src/a.js', 'src/dirty.js']);
  assert.deepEqual(report.preExistingUnchanged, []);
  assert.deepEqual(report.outOfScopeFiles, ['src/dirty.js']);
  assert.equal(report.newSuppressions.length, 1);
  assert.equal(report.newSuppressions[0]?.file, 'src/a.js');
  assert.equal(report.overallPassed, false);
});

test('runVerification inspects files inside untracked directories', (t) => {
  const dir = makeTempRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.mkdirSync(path.join(dir, 'scratch'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'scratch/old.js'), 'export const o = 1;\n', 'utf8');
  const baseline = captureGitBaseline(dir);

  const tsIgnoreLine = `// ${'@ts'}-ignore\n`;
  fs.mkdirSync(path.join(dir, 'newdir'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'newdir/evil.js'), `${tsIgnoreLine}export const e = 1;\n`, 'utf8');
  fs.writeFileSync(path.join(dir, 'scratch/injected.js'), `${tsIgnoreLine}export const i = 1;\n`, 'utf8');

  const report = runVerification({
    cwd: dir,
    env: process.env,
    baseline,
    inScopeFiles: ['newdir/evil.js'],
    noVerify: true,
    explicitVerifyCommands: [],
  });

  assert.deepEqual(report.changedByRun.toSorted(), ['newdir/evil.js', 'scratch/injected.js']);
  assert.deepEqual(report.preExistingUnchanged, ['scratch/old.js']);
  assert.deepEqual(report.outOfScopeFiles, ['scratch/injected.js']);
  assert.equal(report.newSuppressions.length, 2);
  assert.equal(report.overallPassed, false);
});

test('runVerification tracks committed edits, renames, pre-existing suppressions, and .git loss', (t) => {
  const dir = makeTempRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const tsIgnoreLine = `// ${'@ts'}-ignore\n`;
  fs.writeFileSync(path.join(dir, 'src/pre_head.js'), `${tsIgnoreLine}export const p = 1;\n`, 'utf8');
  execFileSync('git', ['-C', dir, 'add', 'src/pre_head.js']);
  execFileSync('git', ['-C', dir, 'commit', '-m', 'add pre_head']);

  fs.writeFileSync(path.join(dir, 'src/pre_dirty.js'), `${tsIgnoreLine}export const d = 1;\n`, 'utf8');

  const baseline = captureGitBaseline(dir);

  fs.appendFileSync(path.join(dir, 'src/pre_head.js'), 'export const p2 = 2;\n', 'utf8');
  execFileSync('git', ['-C', dir, 'add', 'src/pre_head.js']);
  fs.appendFileSync(path.join(dir, 'src/pre_dirty.js'), 'export const d2 = 2;\n', 'utf8');
  execFileSync('git', ['-C', dir, 'mv', 'src/b.js', 'src/b_renamed.js']);
  fs.writeFileSync(path.join(dir, 'src/committed.js'), `${tsIgnoreLine}export const c = 1;\n`, 'utf8');
  execFileSync('git', ['-C', dir, 'add', 'src/committed.js']);
  execFileSync('git', ['-C', dir, 'commit', '-m', 'committed during run']);

  const report = runVerification({
    cwd: dir,
    env: process.env,
    baseline,
    inScopeFiles: ['src/pre_head.js', 'src/pre_dirty.js', 'src/b_renamed.js', 'src/committed.js'],
    noVerify: true,
    explicitVerifyCommands: [],
  });

  assert.equal(report.changedByRun.includes('src/committed.js'), true);
  assert.deepEqual(report.outOfScopeFiles, ['src/b.js']);
  assert.equal(report.newSuppressions.length, 1);
  assert.equal(report.newSuppressions[0]?.file, 'src/committed.js');
  assert.equal(report.overallPassed, false);

  fs.rmSync(path.join(dir, '.git'), { recursive: true, force: true });
  const corrupted = runVerification({
    cwd: dir,
    env: process.env,
    baseline,
    inScopeFiles: [],
    noVerify: true,
    explicitVerifyCommands: [],
  });
  assert.equal(corrupted.overallPassed, false);
  assert.equal(corrupted.checks.some((c) => c.status === 'failed' && c.name === 'git-diff-scope'), true);
});

test('runVerification strips CODEX_API_KEY and OPENAI_API_KEY before executing checks', (t) => {
  const dir = makeTempRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.writeFileSync(
    path.join(dir, 'test/a.test.js'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "test('no api keys in verify env', () => {",
      '  assert.equal(process.env.CODEX_API_KEY, undefined);',
      '  assert.equal(process.env.OPENAI_API_KEY, undefined);',
      '});',
      '',
    ].join('\n'),
    'utf8',
  );
  execFileSync('git', ['-C', dir, 'add', 'test/a.test.js']);
  execFileSync('git', ['-C', dir, 'commit', '-m', 'assert clean verify env']);

  const baseline = captureGitBaseline(dir);
  const report = runVerification({
    cwd: dir,
    env: {
      ...process.env,
      CODEX_API_KEY: 'dummy-verify-codex-key',
      OPENAI_API_KEY: 'dummy-verify-openai-key',
    },
    baseline,
    inScopeFiles: [],
    noVerify: false,
    explicitVerifyCommands: [],
  });

  assert.equal(report.overallPassed, true);
  assert.equal(report.checks[0]?.status, 'passed');
});
