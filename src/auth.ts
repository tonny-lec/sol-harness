import type { AuthResolution } from './types.ts';

const SECRET_TOKEN_RE = /\bsk-[A-Za-z0-9_-]{16,}\b/g;

export interface ResolvedAuthContext {
  readonly auth: AuthResolution;
  readonly childEnv: NodeJS.ProcessEnv;
}

function readNonEmpty(value: string | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Resolve API-key vs subscription fallback auth without mutating process.env. */
export function resolveAuth(env: NodeJS.ProcessEnv): ResolvedAuthContext {
  const codexKey = readNonEmpty(env['CODEX_API_KEY']);
  if (codexKey !== null) {
    return {
      auth: { kind: 'api_key', source: 'CODEX_API_KEY' },
      childEnv: { ...env, CODEX_API_KEY: codexKey },
    };
  }

  const openaiKey = readNonEmpty(env['OPENAI_API_KEY']);
  if (openaiKey !== null) {
    return {
      auth: { kind: 'api_key', source: 'OPENAI_API_KEY' },
      childEnv: { ...env, CODEX_API_KEY: openaiKey, OPENAI_API_KEY: openaiKey },
    };
  }

  return {
    auth: { kind: 'subscription_fallback' },
    childEnv: { ...env },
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
  let out = text.replace(SECRET_TOKEN_RE, '[REDACTED]');
  if (env) {
    for (const key of ['CODEX_API_KEY', 'OPENAI_API_KEY'] as const) {
      const raw = readNonEmpty(env[key]);
      if (raw !== null && raw.length >= 8) {
        out = out.split(raw).join('[REDACTED]');
      }
    }
  }
  return out;
}
