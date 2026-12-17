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

test('parseVerifyCommand rejects shell metacharacters', () => {
  assert.equal(parseVerifyCommand('npm test && rm -rf /').ok, false);
  assert.equal(parseVerifyCommand('npm test; echo hi').ok, false);
  assert.equal(parseVerifyCommand('node --test test/a.test.js').ok, true);
});
