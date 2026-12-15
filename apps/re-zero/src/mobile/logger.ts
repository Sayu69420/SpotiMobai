import type { LogEntry, LogLevel } from '@kaijin-re-zero/shared';

export type { LogEntry, LogLevel };

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const MAX_RING_BUFFER = 300;
const MIN_LEVEL: LogLevel = 'info';

let nextLogId = 1;
const logRingBuffer: LogEntry[] = [];
const logSubscribers = new Set<(entry: LogEntry) => void>();

export function getRecentLogs(limit = MAX_RING_BUFFER): LogEntry[] {
  if (limit >= logRingBuffer.length) return [...logRingBuffer];
  return logRingBuffer.slice(logRingBuffer.length - Math.max(0, limit));
}

export function onLogEntry(listener: (entry: LogEntry) => void): () => void {
  logSubscribers.add(listener);
  return () => logSubscribers.delete(listener);
}

function formatArgs(args: unknown[]): string {
  if (args.length === 0) return '';
  return (
    ' ' +
    args
      .map((arg) => {
        if (arg instanceof Error) {
          return arg.stack ? `${arg.message}\n${arg.stack}` : arg.message;
        }
        if (typeof arg === 'string') return arg;
        try {
          return JSON.stringify(arg);
        } catch {
          return String(arg);
        }
      })
      .join(' ')
  );
}

function recordLogEntry(level: LogLevel, scope: string, message: string): void {
  const entry: LogEntry = {
    id: nextLogId++,
    timestamp: new Date().toISOString(),
    level,
    scope,
    message,
  };
  logRingBuffer.push(entry);
  if (logRingBuffer.length > MAX_RING_BUFFER) logRingBuffer.shift();
  for (const listener of logSubscribers) {
    try {
      listener(entry);
    } catch {
      // ignore
    }
  }
}

export interface Logger {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
  child(scope: string): Logger;
}

export function createLogger(scope = 'SpotiMobai-mobile'): Logger {
  const write = (level: LogLevel, message: string, args: unknown[]): void => {
    const fullMessage = `${message}${formatArgs(args)}`;
    recordLogEntry(level, scope, fullMessage);
    if (LEVEL_PRIORITY[level] < LEVEL_PRIORITY[MIN_LEVEL]) return;
    const line = `[${level.toUpperCase()}] (${scope}) ${fullMessage}`;
    if (level === 'error') console.error(line);
    else if (level === 'warn') console.warn(line);
    else console.log(line);
  };
  return {
    debug: (message, ...args) => write('debug', message, args),
    info: (message, ...args) => write('info', message, args),
    warn: (message, ...args) => write('warn', message, args),
    error: (message, ...args) => write('error', message, args),
    child: (childScope) => createLogger(`${scope}:${childScope}`),
  };
}

export const logger = createLogger('SpotiMobai-mobile');
