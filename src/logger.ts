import { appendFileSync, renameSync, statSync, writeFileSync } from "node:fs";

export type LogLevel = "silent" | "error" | "warn" | "info" | "debug";

const PRIORITY: Record<LogLevel, number> = {
  silent: 0,
  error: 1,
  warn: 2,
  info: 3,
  debug: 4,
};

const MAX_LOG_BYTES = 2_000_000;

export function isLogLevel(value: unknown): value is LogLevel {
  return value === "silent" || value === "error" || value === "warn" || value === "info" || value === "debug";
}

/**
 * Tiny JSONL file logger. It never writes to stdout/stderr (those show up in
 * the OpenCode TUI) and never writes inside the watched plugin directory.
 */
export class Logger {
  readonly level: LogLevel;
  readonly file: string | undefined;
  private readonly writeLine?: (line: string) => void;

  constructor(level: LogLevel, file: string | undefined, writeLine?: (line: string) => void) {
    this.level = level;
    this.file = file;
    this.writeLine = writeLine;
  }

  enabled(level: Exclude<LogLevel, "silent">): boolean {
    return PRIORITY[this.level] >= PRIORITY[level];
  }

  error(event: string, data?: Record<string, unknown>): void {
    this.log("error", event, data);
  }

  warn(event: string, data?: Record<string, unknown>): void {
    this.log("warn", event, data);
  }

  info(event: string, data?: Record<string, unknown>): void {
    this.log("info", event, data);
  }

  debug(event: string, data?: Record<string, unknown>): void {
    this.log("debug", event, data);
  }

  log(level: Exclude<LogLevel, "silent">, event: string, data?: Record<string, unknown>): void {
    if (!this.enabled(level) || !this.file) return;
    try {
      const line = JSON.stringify({
        time: new Date().toISOString(),
        level,
        event,
        ...(data ?? {}),
      });
      if (this.writeLine) this.writeLine(line);
      else appendLine(this.file, line + "\n");
    } catch {
      // Logging must never break the bot or the OpenCode server.
    }
  }
}

/**
 * Build a logger. Kept synchronous and dependency-free so it can be used even
 * before the plugin configuration has been validated.
 */
export function createLogger(options: { logLevel?: unknown; logFile?: unknown }, defaultFile: string): Logger {
  const level: LogLevel = isLogLevel(options.logLevel) ? options.logLevel : "info";
  const file = typeof options.logFile === "string" && options.logFile.trim() ? options.logFile.trim() : defaultFile;
  return new Logger(level, file);
}

export function createMemoryLogger(level: LogLevel = "debug"): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    logger: new Logger(level, "memory", (line) => {
      lines.push(line);
    }),
  };
}

function appendLine(file: string, line: string): void {
  try {
    let size = 0;
    try {
      size = statSync(file).size;
    } catch {
      // File does not exist yet.
    }
    if (size > MAX_LOG_BYTES) {
      try {
        renameSync(file, `${file}.1`);
      } catch {
        try {
          writeFileSync(file, "", "utf8");
        } catch {
          // Ignore.
        }
      }
    }
    appendFileSync(file, line, "utf8");
  } catch {
    // Ignore log write failures.
  }
}
