import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { resolveProjectPath } from "../config.js";

export interface SdkFindingRecord {
  timestamp: string;
  marketId: string | null;
  endpoint: string;
  httpStatus: number;
  requestId: string | null;
  latencyMs: number;
  rateLimitError: string | null;
  schemaError: string | null;
  error: string | null;
}

export interface SdkFindingInput {
  timestamp?: string;
  marketId?: string | null;
  endpoint: string;
  httpStatus: number;
  requestId?: string | null;
  latencyMs: number;
  rateLimitError?: string | null;
  schemaError?: string | null;
  error?: string | null;
}

export interface SdkFindingWriteResult {
  written: boolean;
  record: SdkFindingRecord;
  writeError?: string;
}

const MAX_TEXT_LENGTH = 500;

/**
 * Redacts credentials/secrets and collapses newlines so JSONL lines remain single-line and safe.
 */
export function sanitizeFindingText(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const cleaned = value
    .replace(/\bBearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]")
    .replace(/\bdlph_[A-Za-z0-9_-]+/g, "dlph_[REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]+/g, "sk-[REDACTED]")
    .replace(/\b0x[0-9a-fA-F]{64}\b/g, "0x[REDACTED_KEY]")
    .replace(/[\r\n]+/g, " ")
    .trim();

  if (!cleaned) return null;
  return cleaned.length > MAX_TEXT_LENGTH ? `${cleaned.slice(0, MAX_TEXT_LENGTH - 3)}...` : cleaned;
}

/**
 * Lightweight append-only JSONL logger for live Delphi SDK / REST calls (`logs/sdk-findings.jsonl`).
 */
export class SdkFindingsLogger {
  private readonly logPath: string;

  constructor(logPath: string = resolveProjectPath("logs/sdk-findings.jsonl")) {
    this.logPath = logPath;
  }

  getLogPath(): string {
    return this.logPath;
  }

  log(input: SdkFindingInput): SdkFindingWriteResult {
    const safeLatency = Number.isFinite(input.latencyMs) ? Math.max(0, Math.round(input.latencyMs)) : 0;
    const record: SdkFindingRecord = {
      timestamp: input.timestamp ?? new Date().toISOString(),
      marketId: sanitizeFindingText(input.marketId ?? null),
      endpoint: sanitizeFindingText(input.endpoint) ?? "/",
      httpStatus: Number.isFinite(input.httpStatus) ? input.httpStatus : 0,
      requestId: sanitizeFindingText(input.requestId ?? null),
      latencyMs: safeLatency,
      rateLimitError: sanitizeFindingText(input.rateLimitError ?? null),
      schemaError: sanitizeFindingText(input.schemaError ?? null),
      error: sanitizeFindingText(input.error ?? null),
    };

    try {
      const dir = path.dirname(this.logPath);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
      appendFileSync(this.logPath, `${JSON.stringify(record)}\n`, "utf8");
      return { written: true, record };
    } catch (err) {
      const writeError =
        sanitizeFindingText(err instanceof Error ? err.message : String(err)) ?? "write_failed";
      return { written: false, record, writeError };
    }
  }

  readAll(): SdkFindingRecord[] {
    if (!existsSync(this.logPath)) return [];
    try {
      const raw = readFileSync(this.logPath, "utf8");
      return raw
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
        .map((line) => {
          try {
            return JSON.parse(line) as SdkFindingRecord;
          } catch (parseErr) {
            void parseErr;
            return null;
          }
        })
        .filter((entry): entry is SdkFindingRecord => entry !== null);
    } catch (readErr) {
      void readErr;
      return [];
    }
  }
}
