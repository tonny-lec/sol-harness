import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatAuthLabel,
  redactSecrets,
  resolveAuth,
  stripApiKeysFromEnv,
} from '../src/auth.ts';

test('resolveAuth prioritizes CODEX_API_KEY over OPENAI_API_KEY', () => {
  const resolved = resolveAuth({
    CODEX_API_KEY: 'dummy-codex-key-123456',
    OPENAI_API_KEY: 'dummy-openai-key-123456',
  });
  assert.deepEqual(resolved.auth, { kind: 'api_key', source: 'CODEX_API_KEY' });
  assert.equal(resolved.childEnv['CODEX_API_KEY'], 'dummy-codex-key-123456');
  assert.equal(formatAuthLabel(resolved.auth), 'api_key (CODEX_API_KEY)');
});

test('resolveAuth maps OPENAI_API_KEY into CODEX_API_KEY when CODEX_API_KEY is absent', () => {
  const resolved = resolveAuth({
    CODEX_API_KEY: '   ',
    OPENAI_API_KEY: 'dummy-openai-key-123456',
  });
  assert.deepEqual(resolved.auth, { kind: 'api_key', source: 'OPENAI_API_KEY' });
  assert.equal(resolved.childEnv['CODEX_API_KEY'], 'dummy-openai-key-123456');
});

test('resolveAuth falls back to subscription_fallback and removes blank API keys from childEnv', () => {
  const resolved = resolveAuth({ CODEX_API_KEY: '   ', OPENAI_API_KEY: '', PATH: '/usr/bin' });
  assert.deepEqual(resolved.auth, { kind: 'subscription_fallback' });
  assert.equal('CODEX_API_KEY' in resolved.childEnv, false);
  assert.equal('OPENAI_API_KEY' in resolved.childEnv, false);
  assert.equal(formatAuthLabel(resolved.auth), 'subscription_fallback (codex login)');
});

test('redactSecrets masks exact env keys with dots and underscore-prefixed synthetic tokens', () => {
  const dottedKey = ['sk', '1234567890abcdef1234.tailSecretPart'].join('-');
  const env: NodeJS.ProcessEnv = {
    OPENAI_API_KEY: dottedKey,
  };
  const syntheticToken = ['sk', 'proj', 'abcdefghijklmnop123'].join('-');
  const input = `err: ${dottedKey} token_${syntheticToken} val=${syntheticToken} end`;
  const redacted = redactSecrets(input, env);
  assert.equal(redacted.includes('tailSecretPart'), false);
  assert.equal(redacted.includes(syntheticToken), false);
  assert.equal(redacted, 'err: [REDACTED] token_[REDACTED] val=[REDACTED] end');
});

test('stripApiKeysFromEnv and verifyEnv exclude API keys without mutating source env', () => {
  const inputEnv: NodeJS.ProcessEnv = {
    CODEX_API_KEY: 'dummy-codex-key-123456',
    OPENAI_API_KEY: 'dummy-openai-key-123456',
    PATH: '/usr/bin',
  };

  const stripped = stripApiKeysFromEnv(inputEnv);
  assert.equal('CODEX_API_KEY' in stripped, false);
  assert.equal('OPENAI_API_KEY' in stripped, false);
  assert.equal(stripped['PATH'], '/usr/bin');
  assert.equal(inputEnv['CODEX_API_KEY'], 'dummy-codex-key-123456');

  const resolved = resolveAuth(inputEnv);
  assert.equal(resolved.childEnv['CODEX_API_KEY'], 'dummy-codex-key-123456');
  assert.equal('CODEX_API_KEY' in resolved.verifyEnv, false);
  assert.equal('OPENAI_API_KEY' in resolved.verifyEnv, false);
  assert.equal(resolved.verifyEnv['PATH'], '/usr/bin');
});
