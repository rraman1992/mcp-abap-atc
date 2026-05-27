type LogLevel = "debug" | "info" | "warn" | "error" | "audit";

interface LogEntry {
  timestamp: string;
  level: LogLevel;
  message: string;
  data?: Record<string, unknown> | undefined;
}

function formatEntry(entry: LogEntry): string {
  const base = `[${entry.timestamp}] [${entry.level.toUpperCase()}] ${entry.message}`;
  if (entry.data && Object.keys(entry.data).length > 0) {
    return `${base} ${JSON.stringify(entry.data)}`;
  }
  return base;
}

const LOG_LEVEL = (process.env.MCP_LOG_LEVEL ?? "error").toLowerCase();
const LEVEL_ORDER: Record<string, number> = { debug: 0, info: 1, warn: 2, error: 3, audit: 4 };

function log(level: LogLevel, message: string, data?: Record<string, unknown>): void {
  if ((LEVEL_ORDER[level] ?? 0) < (LEVEL_ORDER[LOG_LEVEL] ?? 3)) return;
  const entry: LogEntry = data !== undefined
    ? { timestamp: new Date().toISOString(), level, message, data }
    : { timestamp: new Date().toISOString(), level, message };
  process.stderr.write(formatEntry(entry) + "\n");
}

export const logger = {
  debug: (message: string, data?: Record<string, unknown>) => log("debug", message, data),
  info: (message: string, data?: Record<string, unknown>) => log("info", message, data),
  warn: (message: string, data?: Record<string, unknown>) => log("warn", message, data),
  error: (message: string, data?: Record<string, unknown>) => log("error", message, data),
  audit: (user: string, object: string, transport: string, status: "success" | "fail", detail?: string) => {
    const entry = `[AUDIT] ${new Date().toISOString()} | USER=${user} | OBJECT=${object} | TR=${transport} | STATUS=${status}${detail ? ` | ${detail}` : ""}`;
    process.stderr.write(entry + "\n");
  },
};
