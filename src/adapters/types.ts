import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { CompetitionMarket, DiscoveredSource, EvidenceDirection, SupportedLanguage } from "../types.js";

export type UpperDirection = "YES" | "NO" | "NEUTRAL";

export interface EvidenceCard {
  marketId: string;
  sourceId: string;
  adapterId: string;
  archetype:
    | "hydrology"
    | "weather"
    | "drought"
    | "cpi_macro"
    | "ietf_standards"
    | "software_release"
    | "wikipedia_metrics"
    | "elections"
    | "news_fallback";
  sourceUrl: string;
  publisher: string;
  domain: string;
  language: SupportedLanguage;
  retrievedAt: string;
  factText: string;
  numericValue?: number;
  unit?: string;
  thresholdValue?: number;
  asOfDate: string;
  priorValue?: number;
  delta?: number;
  direction: UpperDirection;
  resolutionRelevance: string;
  whyNew: string;
  confidence: number; // 0..1
  estimatedShiftPp: number;
  rawExcerpt?: string;
  stats: Record<string, number | string>;
  csvRows: string[][];
}

export interface AdapterStateEntry {
  adapterId: string;
  marketAddress: string;
  etag?: string;
  lastModified?: string;
  payloadHash?: string;
  lastNumericValue?: number;
  lastAsOfDate?: string;
  firstObservedAt?: string;
  updatedAt: string;
}

export interface AdapterFrictionEntry {
  at: string;
  adapterId: string;
  marketAddress: string;
  endpoint: string;
  status: number;
  reason: string;
}

export interface PrimaryAdapter {
  id: string;
  name: string;
  archetype: EvidenceCard["archetype"];
  endpoint: string;
  lastVerified: string;
  matches(market: CompetitionMarket): boolean;
  fetchEvidence(
    market: CompetitionMarket,
    ctx: AdapterRunContext,
  ): Promise<EvidenceCard[]>;
}

export interface AdapterRunContext {
  fetchFn: typeof fetch;
  stateStore: AdapterStateStore;
  logFriction: (entry: Omit<AdapterFrictionEntry, "at">) => void;
  nowMs: number;
  /** When true (e.g. 0 submissions on this market yet, or dry-run), ignore cached ETag so 304 never hides an unsubmitted candidate. */
  skipConditionalEtag?: boolean;
}

export class AdapterStateStore {
  private map: Record<string, AdapterStateEntry> = {};

  constructor(private readonly statePath: string) {
    this.load();
  }

  private key(adapterId: string, marketAddress: string): string {
    return `${adapterId}:${marketAddress.toLowerCase()}`;
  }

  private load(): void {
    if (!existsSync(this.statePath)) return;
    try {
      const raw = readFileSync(this.statePath, "utf8");
      const parsed = JSON.parse(raw) as Record<string, AdapterStateEntry>;
      if (parsed && typeof parsed === "object") this.map = parsed;
    } catch {
      this.map = {};
    }
  }

  get(adapterId: string, marketAddress: string): AdapterStateEntry | undefined {
    return this.map[this.key(adapterId, marketAddress)];
  }

  set(entry: AdapterStateEntry): void {
    this.map[this.key(entry.adapterId, entry.marketAddress)] = entry;
    try {
      const dir = path.dirname(this.statePath);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      const serialized = JSON.stringify(this.map, null, 2);
      const tmpPath = `${this.statePath}.tmp.${process.pid}`;
      writeFileSync(tmpPath, serialized, "utf8");
      try {
        renameSync(tmpPath, this.statePath);
      } catch {
        // Windows EPERM/EBUSY fallback if file is momentarily locked
        writeFileSync(this.statePath, serialized, "utf8");
      }
    } catch {
      // resilient to read-only fs
    }
  }
}

export function appendAdapterFriction(logPath: string, entry: Omit<AdapterFrictionEntry, "at">): void {
  try {
    const dir = path.dirname(logPath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    appendFileSync(logPath, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, "utf8");
  } catch {
    // resilient to read-only fs
  }
}

export function sha1Short(input: string): string {
  return createHash("sha1").update(input).digest("hex").slice(0, 12);
}

export function stripEmails(text: string): string {
  return text.replace(/\s*<[^>]*@[^>]*>/g, "").replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "").trim();
}

export function evidenceCardToDiscoveredSource(card: EvidenceCard): DiscoveredSource {
  const dirLower: EvidenceDirection =
    card.direction === "YES" ? "yes" : card.direction === "NO" ? "no" : "neutral";
  const effectivePublishedAt =
    typeof card.stats?.publishedIso === "string" && Number.isFinite(Date.parse(card.stats.publishedIso))
      ? card.stats.publishedIso
      : card.asOfDate.slice(0, 10);
  return {
    id: card.sourceId,
    language: card.language,
    title: `${card.publisher} — ${card.factText.slice(0, 110)}`,
    publisher: card.publisher,
    domain: card.domain,
    url: card.sourceUrl,
    publishedAt: effectivePublishedAt,
    retrievedAt: card.retrievedAt,
    authorityTier: "official_registry",
    excerpt: card.rawExcerpt ?? card.factText,
    englishSummary: `${card.factText} ${card.whyNew}`,
    keyMetricOrFact: card.factText,
    calculationWorking:
      card.csvRows.length > 1
        ? {
            formula: card.resolutionRelevance,
            inputs: card.stats,
            result: `${card.direction} (confidence ${(card.confidence * 100).toFixed(0)}%, est shift ${card.estimatedShiftPp.toFixed(1)} pp) — ${card.whyNew}`,
            csvRows: card.csvRows,
          }
        : undefined,
    direction: dirLower,
    estimatedShiftPp: card.estimatedShiftPp,
    judgeFetchRisk: "low",
    isLiveFetched: true,
  };
}
