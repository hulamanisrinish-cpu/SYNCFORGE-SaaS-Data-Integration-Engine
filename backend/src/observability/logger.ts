export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogFields = Record<string, unknown>;

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const SENSITIVE = /(token|secret|password|passwd|authorization|api[-_]?key|credential|signature|refresh)/i;

/** Deep redaction. Secrets must never reach stdout, files or log shipping. */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[depth-limit]';
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => redact(item, depth + 1));
  if (value instanceof Error) return { name: value.name, message: value.message };
  if (typeof value === 'string') return value.length > 2_000 ? `${value.slice(0, 2_000)}… [truncated]` : value;
  if (typeof value === 'object') {
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      output[key] = SENSITIVE.test(key) ? '[redacted]' : redact(item, depth + 1);
    }
    return output;
  }
  return value;
}

let threshold = LEVELS[(process.env.LOG_LEVEL as LogLevel) in LEVELS ? (process.env.LOG_LEVEL as LogLevel) : 'info'];

export function setLogLevel(level: LogLevel): void {
  threshold = LEVELS[level];
}

export function log(level: LogLevel, event: string, fields: LogFields = {}): void {
  if (LEVELS[level] < threshold) return;
  const entry = { level, time: new Date().toISOString(), event, ...(redact(fields) as LogFields) };
  const line = JSON.stringify(entry);
  if (level === 'error') console.error(line);
  else console.log(line);
}

export interface Logger {
  debug: (event: string, fields?: LogFields) => void;
  info: (event: string, fields?: LogFields) => void;
  warn: (event: string, fields?: LogFields) => void;
  error: (event: string, fields?: LogFields) => void;
  child: (context: LogFields) => Logger;
}

function createLogger(context: LogFields = {}): Logger {
  return {
    debug: (event, fields) => log('debug', event, { ...context, ...fields }),
    info: (event, fields) => log('info', event, { ...context, ...fields }),
    warn: (event, fields) => log('warn', event, { ...context, ...fields }),
    error: (event, fields) => log('error', event, { ...context, ...fields }),
    child: (extra) => createLogger({ ...context, ...extra }),
  };
}

export const logger: Logger = createLogger();
