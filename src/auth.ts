import type { AuthResolution } from './types.ts';

const SECRET_TOKEN_RE = /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{16,}/g;

export interface ResolvedAuthContext {
  readonly auth: AuthResolution;
  readonly childEnv: NodeJS.ProcessEnv;
  readonly verifyEnv: NodeJS.ProcessEnv;
}

function readNonEmpty(value: string | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Return a shallow copy of env with Codex/OpenAI API keys removed. */
export function stripApiKeysFromEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const cleanEnv: NodeJS.ProcessEnv = { ...env };
  delete cleanEnv['CODEX_API_KEY'];
  delete cleanEnv['OPENAI_API_KEY'];
  return cleanEnv;
}

/** Resolve API-key vs subscription fallback auth without mutating process.env. */
export function resolveAuth(env: NodeJS.ProcessEnv): ResolvedAuthContext {
  const verifyEnv = stripApiKeysFromEnv(env);
  const codexKey = readNonEmpty(env['CODEX_API_KEY']);
  if (codexKey !== null) {
    return {
      auth: { kind: 'api_key', source: 'CODEX_API_KEY' },
      childEnv: { ...env, CODEX_API_KEY: codexKey },
      verifyEnv,
    };
  }

  const openaiKey = readNonEmpty(env['OPENAI_API_KEY']);
  if (openaiKey !== null) {
    return {
      auth: { kind: 'api_key', source: 'OPENAI_API_KEY' },
      childEnv: { ...env, CODEX_API_KEY: openaiKey, OPENAI_API_KEY: openaiKey },
      verifyEnv,
    };
  }

  return {
    auth: { kind: 'subscription_fallback' },
    childEnv: verifyEnv,
    verifyEnv,
  };
}

/** Format the resolved auth mode for human output without exposing secrets. */
export function formatAuthLabel(auth: AuthResolution): string {
  switch (auth.kind) {
    case 'api_key':
      return `api_key (${auth.source})`;
    case 'subscription_fallback':
      return 'subscription_fallback (codex login)';
    default: {
      const _exhaustive: never = auth;
      return _exhaustive;
    }
  }
}

/** Scrub exact configured secret values and sk-* token patterns from output text. */
export function redactSecrets(text: string, env?: NodeJS.ProcessEnv): string {
  let out = text;
  if (env) {
    for (const key of ['CODEX_API_KEY', 'OPENAI_API_KEY'] as const) {
      const raw = readNonEmpty(env[key]);
      if (raw !== null && raw.length >= 8) {
        out = out.split(raw).join('[REDACTED]');
      }
    }
  }
  return out.replace(SECRET_TOKEN_RE, '[REDACTED]');
}
