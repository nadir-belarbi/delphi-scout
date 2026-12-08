import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { EvidenceDirection, EvidenceLogEntry, ScoutMode, SupportedLanguage } from "../types.js";

/**
 * Shared append-only JSONL log compatible with Gensyn's multi-agent `evidence-log.jsonl` pattern:
 * - `claim` marks a fact an agent is about to research so sibling agents don't duplicate work.
 * - `submit` records every dispatched submission + idempotencyKey + market + direction.
 * - `no_answer` records network timeouts with the idempotencyKey so retries stay idempotent.
 * - `result` records terminal verdicts & USDC.e bounties.
 */
const MAX_EVIDENCE_LOG_ENTRIES = 5000;

export class EvidenceLogStore {
  private readonly logPath: string;
  private entries: EvidenceLogEntry[] = [];

  constructor(logPath: string) {
    this.logPath = logPath;
    this.ensureDir();
    this.loadExisting();
  }

  private ensureDir(): void {
    const dir = path.dirname(this.logPath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
  }

  private loadExisting(): void {
    if (!existsSync(this.logPath)) return;
    try {
      const raw = readFileSync(this.logPath, "utf8");
      const parsed = raw
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
        .slice(-MAX_EVIDENCE_LOG_ENTRIES)
        .map((line) => {
          try {
            return JSON.parse(line) as EvidenceLogEntry;
          } catch {
            return null;
          }
        })
        .filter((e): e is EvidenceLogEntry => e !== null);
      this.entries = parsed;
    } catch {
      this.entries = [];
    }
  }

  append(entry: Omit<EvidenceLogEntry, "at"> & { at?: string }): EvidenceLogEntry {
    const full: EvidenceLogEntry = {
      at: entry.at ?? new Date().toISOString(),
      ...entry,
    };
    this.entries.push(full);
    if (this.entries.length > MAX_EVIDENCE_LOG_ENTRIES) {
      this.entries.splice(0, this.entries.length - MAX_EVIDENCE_LOG_ENTRIES);
    }
    try {
      this.ensureDir();
      appendFileSync(this.logPath, `${JSON.stringify(full)}\n`, "utf8");
    } catch {
      // Keep in-memory log resilient even if filesystem is read-only
    }
    return full;
  }

  claim(params: {
    mode: ScoutMode;
    agentId: string | null;
    marketAddress: string;
    claim: string;
    language?: SupportedLanguage;
    direction?: EvidenceDirection;
  }): EvidenceLogEntry {
    return this.append({
      kind: "claim",
      ...params,
    });
  }

  getForMarket(marketAddress: string, mode?: ScoutMode): EvidenceLogEntry[] {
    const target = marketAddress.toLowerCase();
    return this.entries.filter(
      (e) =>
        e.marketAddress.toLowerCase() === target &&
        (mode === undefined || e.mode === mode),
    );
  }

  getAll(mode?: ScoutMode, limit = 200): EvidenceLogEntry[] {
    const filtered = mode ? this.entries.filter((e) => e.mode === mode) : this.entries;
    return filtered.slice(-limit).reverse();
  }

  clearMode(mode: ScoutMode): void {
    this.entries = this.entries.filter((e) => e.mode !== mode);
    try {
      this.ensureDir();
      const content = this.entries.map((e) => JSON.stringify(e)).join("\n");
      writeFileSync(this.logPath, content ? `${content}\n` : "", "utf8");
    } catch {
      // ignore
    }
  }
}
