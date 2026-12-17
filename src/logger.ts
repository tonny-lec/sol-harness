import { redactSecrets } from './auth.ts';

export interface Logger {
  info(event: string, message: string, data?: Record<string, unknown>): void;
  warn(event: string, message: string, data?: Record<string, unknown>): void;
  error(event: string, message: string, data?: Record<string, unknown>): void;
  writeStdout(text: string): void;
}

/** Create a stderr/stdout logger that redacts secrets and supports NDJSON mode. */
export function createLogger(options: {
  readonly runId: string;
  readonly jsonMode: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): Logger {
  const { runId, jsonMode, env } = options;

  function emit(
    level: 'info' | 'warn' | 'error',
    event: string,
    message: string,
    data?: Record<string, unknown>,
  ): void {
    const safeMsg = redactSecrets(message, env);
    if (jsonMode) {
      const record = {
        ts: new Date().toISOString(),
        runId,
        level,
        event,
        message: safeMsg,
        ...(data !== undefined ? { data } : {}),
      };
      const serialized = redactSecrets(JSON.stringify(record), env);
      process.stderr.write(`${serialized}\n`);
      return;
    }
    const prefix = level === 'info' ? `[sol:${runId}]` : `[sol:${runId}:${level}]`;
    process.stderr.write(`${prefix} ${safeMsg}\n`);
  }

  return {
    info: (event, message, data) => emit('info', event, message, data),
    warn: (event, message, data) => emit('warn', event, message, data),
    error: (event, message, data) => emit('error', event, message, data),
    writeStdout: (text) => {
      process.stdout.write(redactSecrets(text, env));
    },
  };
}
