import assert from 'node:assert/strict';
import test from 'node:test';
import { formatAuthLabel, redactSecrets, resolveAuth } from '../src/auth.ts';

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

test('resolveAuth falls back to subscription_fallback when no API keys exist', () => {
  const resolved = resolveAuth({ PATH: '/usr/bin' });
  assert.deepEqual(resolved.auth, { kind: 'subscription_fallback' });
  assert.equal(formatAuthLabel(resolved.auth), 'subscription_fallback (codex login)');
});

test('redactSecrets masks configured key values and sk-* patterns', () => {
  const env: NodeJS.ProcessEnv = {
    OPENAI_API_KEY: 'custom-secret-value-12345',
  };
  const syntheticToken = ['sk', 'proj', 'abcdefghijklmnop123'].join('-');
  const input = `failed with key custom-secret-value-12345 and ${syntheticToken}`;
  const redacted = redactSecrets(input, env);
  assert.equal(redacted.includes('custom-secret-value-12345'), false);
  assert.equal(redacted.includes(syntheticToken), false);
  assert.equal(redacted, 'failed with key [REDACTED] and [REDACTED]');
});
