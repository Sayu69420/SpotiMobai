import type { LogEntry, LogLevel } from '@kaijin-re-zero/shared';

export type { LogEntry, LogLevel };

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const LEVEL_COLORS: Record<LogLevel, string> = {
  debug: '\x1b[90m',
  info: '\x1b[36m',
  warn: '\x1b[33m',
  error: '\x1b[31m',
};

const RESET = '\x1b[0m';
const DIM = '\x1b[2m';
const MAX_RING_BUFFER = 300;

let nextLogId = 1;
const logRingBuffer: LogEntry[] = [];
const logSubscribers = new Set<(entry: LogEntry) => void>();

export function getRecentLogs(limit = MAX_RING_BUFFER): LogEntry[] {
  if (limit >= logRingBuffer.length) {
    return [...logRingBuffer];
  }
  return logRingBuffer.slice(logRingBuffer.length - Math.max(0, limit));
}

export function onLogEntry(listener: (entry: LogEntry) => void): () => void {
  logSubscribers.add(listener);
  return () => {
    logSubscribers.delete(listener);
  };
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
  if (logRingBuffer.length > MAX_RING_BUFFER) {
    logRingBuffer.shift();
  }
  for (const listener of logSubscribers) {
    try {
      listener(entry);
    } catch {
      // Never let a subscriber break logging
    }
  }
}

function getMinLevel(): LogLevel {
  const raw = process.env.LOG_LEVEL?.trim().toLowerCase();
  if (raw === 'debug' || raw === 'info' || raw === 'warn' || raw === 'error') {
    return raw;
  }
  return 'info';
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

export interface Logger {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
  child(scope: string): Logger;
}

export function createLogger(scope = 'kaijin'): Logger {
  const write = (level: LogLevel, message: string, args: unknown[]): void => {
    const fullMessage = `${message}${formatArgs(args)}`;
    recordLogEntry(level, scope, fullMessage);

    if (LEVEL_PRIORITY[level] < LEVEL_PRIORITY[getMinLevel()]) return;
    const ts = new Date().toISOString().slice(11, 23);
    const color = LEVEL_COLORS[level];
    const line = `${DIM}${ts}${RESET} ${color}[${level.toUpperCase()}]${RESET} ${DIM}(${scope})${RESET} ${fullMessage}\n`;
    if (level === 'error' || level === 'warn') {
      process.stderr.write(line);
    } else {
      process.stdout.write(line);
    }
  };

  return {
    debug: (message, ...args) => write('debug', message, args),
    info: (message, ...args) => write('info', message, args),
    warn: (message, ...args) => write('warn', message, args),
    error: (message, ...args) => write('error', message, args),
    child: (childScope) => createLogger(`${scope}:${childScope}`),
  };
}

export const logger = createLogger('kaijin');
