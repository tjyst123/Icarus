import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_VALUE: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const SENSITIVE_KEY = /(?:secret|token|authorization|password|api.?key)/i;

export class JsonLogger {
  private readonly threshold: number;

  constructor(
    private readonly level: LogLevel,
    private readonly filePath = "",
  ) {
    this.threshold = LEVEL_VALUE[level];
    if (filePath) {
      mkdirSync(dirname(resolve(filePath)), { recursive: true });
    }
  }

  debug = (message: string, meta?: Record<string, unknown>): void => {
    this.write("debug", message, meta);
  };

  info = (message: string, meta?: Record<string, unknown>): void => {
    this.write("info", message, meta);
  };

  warn = (message: string, meta?: Record<string, unknown>): void => {
    this.write("warn", message, meta);
  };

  error = (message: string, meta?: Record<string, unknown>): void => {
    this.write("error", message, meta);
  };

  private write(level: LogLevel, message: string, meta?: Record<string, unknown>): void {
    if (LEVEL_VALUE[level] < this.threshold) {
      return;
    }

    const record = {
      time: new Date().toISOString(),
      level,
      message: redactString(message),
      ...(meta ? { meta: redact(meta) } : {}),
    };
    const line = JSON.stringify(record);

    if (level === "error" || level === "warn") {
      console.error(line);
    } else {
      console.log(line);
    }

    if (this.filePath) {
      try {
        appendFileSync(resolve(this.filePath), `${line}\n`, { encoding: "utf8", mode: 0o600 });
      } catch {
        // Logging must never crash the bot.
      }
    }
  }
}

export function serializeError(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) {
    return { message: String(error) };
  }
  return {
    name: error.name,
    message: redactString(error.message),
    ...(error.stack ? { stack: redactString(error.stack) } : {}),
    ...("code" in error ? { code: (error as Error & { code?: unknown }).code } : {}),
  };
}

function redact(value: unknown, depth = 0): unknown {
  if (depth > 5) {
    return "[truncated]";
  }
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => redact(item, depth + 1));
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        SENSITIVE_KEY.test(key) ? "[redacted]" : redact(item, depth + 1),
      ]),
    );
  }
  if (typeof value === "string") {
    return redactString(value);
  }
  return value;
}

function redactString(value: string): string {
  return value
    .replace(/(api[_-]?key|access_token|clientSecret|appSecret|password)=([^&\s]+)/gi, "$1=[redacted]")
    .replace(/QQBot\s+[A-Za-z0-9._-]+/g, "QQBot [redacted]");
}
