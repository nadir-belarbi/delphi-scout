import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AccountStanding } from "../types.js";

export type NormalizedVerdict =
  | "ACCEPTED"
  | "DUPLICATE"
  | "NO_INFORMATION"
  | "IRRELEVANT"
  | "MANIPULATION"
  | "OTHER";

export interface OutcomeRecord {
  at: string;
  submissionId: string;
  marketId: string;
  archetype: string;
  adapterId: string;
  sourceDomain: string;
  isPrimaryAdapter: boolean;
  noteTemplateId: string;
  verdict: NormalizedVerdict;
  reason: string;
  rewardUsdc: number;
  strikes: number;
}

export interface AdapterPerformanceStats {
  adapterId: string;
  total: number;
  accepted: number;
  acceptanceRatePct: number;
  totalRewardUsdc: number;
  demoted: boolean;
  rejectionReasons: Record<string, number>;
}

export interface OutcomeSummaryReport {
  totalRecorded: number;
  overallAcceptanceRatePct: number;
  totalRewardUsdc: number;
  byAdapter: AdapterPerformanceStats[];
  byArchetype: Record<string, { total: number; accepted: number; acceptanceRatePct: number }>;
  rejectionCounts: Record<string, number>;
  quarantinedDomains: string[];
  demotedAdapters: string[];
}

export function normalizeVerdict(raw: string | null | undefined): NormalizedVerdict {
  const v = (raw ?? "").trim().toUpperCase().replace(/\s+/g, "_");
  if (v === "ACCEPTED") return "ACCEPTED";
  if (v === "DUPLICATE") return "DUPLICATE";
  if (v === "NO_INFORMATION") return "NO_INFORMATION";
  if (v === "IRRELEVANT") return "IRRELEVANT";
  if (v === "MANIPULATION") return "MANIPULATION";
  return "OTHER";
}

export class OutcomeFeedbackLoop {
  private records: OutcomeRecord[] = [];
  private quarantined = new Set<string>();

  constructor(
    private readonly verdictsPath = "logs/verdicts.jsonl",
    private readonly quarantinePath = "logs/quarantined-domains.json",
    private readonly demoteFloorPct = 40,
  ) {
    this.load();
  }

  private load(): void {
    if (existsSync(this.verdictsPath)) {
      try {
        const raw = readFileSync(this.verdictsPath, "utf8");
        const byId = new Map<string, OutcomeRecord>();
        for (const l of raw.split(/\r?\n/)) {
          if (!l.trim()) continue;
          try {
            const rec = JSON.parse(l) as OutcomeRecord;
            if (rec?.submissionId) byId.set(rec.submissionId, rec);
          } catch {
            // skip malformed line
          }
        }
        this.records = Array.from(byId.values());
      } catch {
        this.records = [];
      }
    }
    if (existsSync(this.quarantinePath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.quarantinePath, "utf8")) as string[];
        if (Array.isArray(parsed)) this.quarantined = new Set(parsed.map((d) => d.toLowerCase()));
      } catch {
        this.quarantined = new Set();
      }
    }
  }

  recordOutcome(input: Omit<OutcomeRecord, "at"> & { at?: string }): OutcomeRecord {
    const rec: OutcomeRecord = {
      at: input.at ?? new Date().toISOString(),
      ...input,
    };

    // Avoid duplicate logging for same submissionId (never inflate duplicate counts across poll cycles!)
    const idx = this.records.findIndex((r) => r.submissionId === rec.submissionId);
    if (idx >= 0) {
      const existing = this.records[idx]!;
      if (existing.verdict === rec.verdict && existing.rewardUsdc === rec.rewardUsdc) {
        return existing;
      }
      this.records[idx] = rec;
    } else {
      this.records.push(rec);
    }

    try {
      const dir = path.dirname(this.verdictsPath);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      appendFileSync(this.verdictsPath, `${JSON.stringify(rec)}\n`, "utf8");
    } catch {
      // resilient
    }

    this.recomputeDomainQuarantine();
    return rec;
  }

  private recomputeDomainQuarantine(): void {
    // Domain circuit breaker: quarantine any NON-primary news/RSS domain
    // after 2 consecutive NO_INFORMATION or IRRELEVANT verdicts.
    const byDomain = new Map<string, OutcomeRecord[]>();
    for (const r of this.records) {
      if (r.isPrimaryAdapter || !r.sourceDomain) continue;
      const d = r.sourceDomain.toLowerCase();
      const arr = byDomain.get(d) ?? [];
      arr.push(r);
      byDomain.set(d, arr);
    }

    for (const [domain, list] of byDomain.entries()) {
      const lastTwo = list.slice(-2);
      if (
        lastTwo.length === 2 &&
        lastTwo.every((r) => r.verdict === "NO_INFORMATION" || r.verdict === "IRRELEVANT")
      ) {
        this.quarantined.add(domain);
      }
    }

    try {
      const dir = path.dirname(this.quarantinePath);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      writeFileSync(this.quarantinePath, JSON.stringify(Array.from(this.quarantined), null, 2), "utf8");
    } catch {
      // resilient
    }
  }

  isDomainQuarantined(domain: string): boolean {
    return this.quarantined.has(domain.toLowerCase().replace(/^www\./, ""));
  }

  getPriorRationalesForMarket(marketId: string, limit = 5): string[] {
    const target = marketId.toLowerCase();
    return this.records
      .filter((r) => r.marketId.toLowerCase() === target && r.verdict !== "ACCEPTED" && r.reason)
      .slice(-limit)
      .map((r) => `[${r.verdict}] ${r.reason}`);
  }

  summarize(): OutcomeSummaryReport {
    const adapterBuckets = new Map<
      string,
      { total: number; accepted: number; reward: number; rejections: Record<string, number> }
    >();
    const archetypeBuckets: Record<string, { total: number; accepted: number }> = {};
    const rejectionCounts: Record<string, number> = {};
    let totalAccepted = 0;
    let totalRewardUsdc = 0;

    for (const r of this.records) {
      const ab = adapterBuckets.get(r.adapterId) ?? {
        total: 0,
        accepted: 0,
        reward: 0,
        rejections: {},
      };
      ab.total += 1;
      ab.reward += r.rewardUsdc;
      if (r.verdict === "ACCEPTED") {
        ab.accepted += 1;
        totalAccepted += 1;
      } else {
        ab.rejections[r.verdict] = (ab.rejections[r.verdict] ?? 0) + 1;
        rejectionCounts[r.verdict] = (rejectionCounts[r.verdict] ?? 0) + 1;
      }
      adapterBuckets.set(r.adapterId, ab);

      const arch = archetypeBuckets[r.archetype] ?? { total: 0, accepted: 0 };
      arch.total += 1;
      if (r.verdict === "ACCEPTED") arch.accepted += 1;
      archetypeBuckets[r.archetype] = arch;

      totalRewardUsdc += r.rewardUsdc;
    }

    const byAdapter: AdapterPerformanceStats[] = [];
    const demotedAdapters: string[] = [];
    for (const [adapterId, b] of adapterBuckets.entries()) {
      const rate = b.total > 0 ? Math.round((b.accepted / b.total) * 100) : 100;
      const demoted = b.total >= 3 && rate < this.demoteFloorPct;
      if (demoted) demotedAdapters.push(adapterId);
      byAdapter.push({
        adapterId,
        total: b.total,
        accepted: b.accepted,
        acceptanceRatePct: rate,
        totalRewardUsdc: Number(b.reward.toFixed(4)),
        demoted,
        rejectionReasons: b.rejections,
      });
    }

    const byArchetype: OutcomeSummaryReport["byArchetype"] = {};
    for (const [k, v] of Object.entries(archetypeBuckets)) {
      byArchetype[k] = {
        total: v.total,
        accepted: v.accepted,
        acceptanceRatePct: v.total > 0 ? Math.round((v.accepted / v.total) * 100) : 100,
      };
    }

    return {
      totalRecorded: this.records.length,
      overallAcceptanceRatePct:
        this.records.length > 0 ? Math.round((totalAccepted / this.records.length) * 100) : 100,
      totalRewardUsdc: Number(totalRewardUsdc.toFixed(4)),
      byAdapter: byAdapter.sort((a, b) => b.acceptanceRatePct - a.acceptanceRatePct),
      byArchetype,
      rejectionCounts,
      quarantinedDomains: Array.from(this.quarantined),
      demotedAdapters,
    };
  }
}

/**
 * Guard that pauses autonomous submissions if account standing trends toward RESTRICTED or BLOCKED.
 */
export function shouldPauseAutoSubmitForStanding(standing: AccountStanding | null | undefined): {
  pause: boolean;
  reason?: string;
} {
  if (!standing) return { pause: false };
  if (standing.tier === "blocked") {
    return { pause: true, reason: "Account standing is BLOCKED." };
  }
  if (standing.tier === "restricted") {
    return {
      pause: true,
      reason: `Account is RESTRICTED (${standing.restrictedReasons.join(", ") || "low standing"}); manual-only mode active.`,
    };
  }
  if (standing.strikes.blockAt > 1 && standing.strikes.inWindow >= standing.strikes.blockAt - 1) {
    return {
      pause: true,
      reason: `Strike Shield active (${standing.strikes.inWindow}/${standing.strikes.blockAt} strikes).`,
    };
  }
  if (
    standing.yield.judgedPairs >= Math.max(3, standing.yield.minPairs - 1) &&
    standing.yield.floor > 0 &&
    standing.yield.value <= standing.yield.floor * 1.15
  ) {
    return {
      pause: true,
      reason: `Yield (${standing.yield.value.toFixed(3)} nats) is near the restricted floor (${standing.yield.floor} nats); pausing auto-submit.`,
    };
  }
  return { pause: false };
}
