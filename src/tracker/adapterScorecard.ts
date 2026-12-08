import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { V22_CUTOFF_ISO } from "./verdictMonitor.js";

export interface AdapterVerdictEvent {
  at: string;
  submissionId: string;
  marketAddress: string;
  adapterId: string;
  verdict: string;
  judgmentUsdc: number;
  settlementUpToUsd: number;
  claimedShiftPp: number;
  sourceAgeMinutes?: number;
}

export interface AdapterScorecardRow {
  adapterId: string;
  totalJudged: number;
  accepted: number;
  duplicate: number;
  irrelevant: number;
  noInformation: number;
  unverifiable: number;
  manipulation: number;
  acceptanceRate: number;
  duplicateRate: number;
  irrelevantRate: number;
  noInfoRate: number;
  avgClaimedShiftPp: number;
  totalSettlementUpToUsd: number;
  medianLatencyMin: number | null;
  consecutiveNonAccepts: number;
  cooldownUntil: string | null;
  calibratedStatus: "PROMOTED" | "PROVISIONAL" | "COOLDOWN" | "DEMOTED";
}

function normalizeVerdictKey(verdict: string | null | undefined): string {
  return (verdict ?? "").trim().toLowerCase().replace(/\s+/g, "_");
}

function median(nums: number[]): number | null {
  if (nums.length === 0) return null;
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : Number(((s[mid - 1]! + s[mid]!) / 2).toFixed(1));
}

/**
 * Calibrated Per-Adapter Verdict Scorecard:
 * Tracks live acceptance/duplicate/irrelevant/no-info rates, settlement ceilings,
 * median latency after source update, and enforces 12h cooldowns after 2 consecutive non-accepts.
 */
export class AdapterScorecard {
  private events: AdapterVerdictEvent[] = [];
  private seenIds = new Set<string>();

  constructor(
    private readonly filePath = path.resolve(process.cwd(), "logs", "adapter-scorecard.json"),
  ) {
    this.load();
  }

  private load(): void {
    if (!existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as AdapterVerdictEvent[];
      if (Array.isArray(parsed)) {
        this.events = parsed;
        for (const e of parsed) this.seenIds.add(e.submissionId);
      }
    } catch {
      this.events = [];
    }
  }

  private persist(): void {
    try {
      const dir = path.dirname(this.filePath);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      writeFileSync(this.filePath, JSON.stringify(this.events, null, 2), "utf8");
    } catch {
      // resilient
    }
  }

  record(event: Omit<AdapterVerdictEvent, "at"> & { at?: string }): void {
    const dedupKey = `${event.submissionId}::${event.marketAddress.toLowerCase()}`;
    if (this.seenIds.has(dedupKey) || this.seenIds.has(event.submissionId)) return;
    this.seenIds.add(dedupKey);
    this.events.push({
      ...event,
      verdict: normalizeVerdictKey(event.verdict),
      at: event.at ?? new Date().toISOString(),
    });
    this.persist();
  }

  summarize(nowMs = Date.now()): AdapterScorecardRow[] {
    const byAdapter = new Map<string, AdapterVerdictEvent[]>();
    for (const e of this.events) {
      const arr = byAdapter.get(e.adapterId) ?? [];
      arr.push(e);
      byAdapter.set(e.adapterId, arr);
    }

    const rows: AdapterScorecardRow[] = [];
    for (const [adapterId, list] of byAdapter.entries()) {
      const sorted = [...list].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
      const total = sorted.length;
      const accepted = sorted.filter((e) => normalizeVerdictKey(e.verdict) === "accepted").length;
      const duplicate = sorted.filter((e) => normalizeVerdictKey(e.verdict) === "duplicate").length;
      const irrelevant = sorted.filter((e) => normalizeVerdictKey(e.verdict) === "irrelevant").length;
      const noInformation = sorted.filter(
        (e) => normalizeVerdictKey(e.verdict) === "no_information",
      ).length;
      const unverifiable = sorted.filter(
        (e) => normalizeVerdictKey(e.verdict) === "unverifiable",
      ).length;
      const manipulation = sorted.filter(
        (e) => normalizeVerdictKey(e.verdict) === "manipulation",
      ).length;

      const v22CutoffMs = Date.parse(V22_CUTOFF_ISO);
      const postCutoff = sorted.filter((e) => Date.parse(e.at) >= v22CutoffMs);
      const postManipulation = postCutoff.filter(
        (e) => normalizeVerdictKey(e.verdict) === "manipulation",
      ).length;
      const postTotal = postCutoff.length;
      const postAccepted = postCutoff.filter(
        (e) => normalizeVerdictKey(e.verdict) === "accepted",
      ).length;
      const postAccRate = postTotal > 0 ? Number((postAccepted / postTotal).toFixed(2)) : 0;

      let consecutiveNonAccepts = 0;
      let lastNonAcceptMs = 0;
      for (let i = postCutoff.length - 1; i >= 0; i -= 1) {
        if (normalizeVerdictKey(postCutoff[i]!.verdict) === "accepted") break;
        consecutiveNonAccepts += 1;
        if (lastNonAcceptMs === 0) lastNonAcceptMs = Date.parse(postCutoff[i]!.at) || nowMs;
      }

      const cooldownMs = consecutiveNonAccepts >= 2 ? lastNonAcceptMs + 12 * 3_600_000 : 0;
      const inCooldown = cooldownMs > nowMs;
      const accRate = total > 0 ? Number((accepted / total).toFixed(2)) : 0;

      let calibratedStatus: AdapterScorecardRow["calibratedStatus"] = "PROVISIONAL";
      if (postManipulation > 0 || (postTotal >= 5 && postAccRate < 0.3)) {
        calibratedStatus = "DEMOTED";
      } else if (inCooldown) {
        calibratedStatus = "COOLDOWN";
      } else if (total >= 3 && accRate >= 0.6) {
        calibratedStatus = "PROMOTED";
      }

      const latencies = sorted
        .map((e) => e.sourceAgeMinutes)
        .filter((v): v is number => typeof v === "number" && Number.isFinite(v));

      rows.push({
        adapterId,
        totalJudged: total,
        accepted,
        duplicate,
        irrelevant,
        noInformation,
        unverifiable,
        manipulation,
        acceptanceRate: accRate,
        duplicateRate: total > 0 ? Number((duplicate / total).toFixed(2)) : 0,
        irrelevantRate: total > 0 ? Number((irrelevant / total).toFixed(2)) : 0,
        noInfoRate: total > 0 ? Number((noInformation / total).toFixed(2)) : 0,
        avgClaimedShiftPp:
          total > 0
            ? Number((sorted.reduce((s, e) => s + e.claimedShiftPp, 0) / total).toFixed(1))
            : 0,
        totalSettlementUpToUsd: Number(
          sorted.reduce((s, e) => s + e.settlementUpToUsd, 0).toFixed(2),
        ),
        medianLatencyMin: median(latencies),
        consecutiveNonAccepts,
        cooldownUntil: inCooldown ? new Date(cooldownMs).toISOString() : null,
        calibratedStatus,
      });
    }

    return rows.sort((a, b) => b.acceptanceRate - a.acceptanceRate || b.totalJudged - a.totalJudged);
  }

  getCoolingOrDemotedAdapterIds(nowMs = Date.now()): Set<string> {
    const out = new Set<string>();
    for (const row of this.summarize(nowMs)) {
      if (row.calibratedStatus === "COOLDOWN" || row.calibratedStatus === "DEMOTED") {
        out.add(row.adapterId);
      }
    }
    return out;
  }

  getRow(adapterId: string, nowMs = Date.now()): AdapterScorecardRow | null {
    return this.summarize(nowMs).find((r) => r.adapterId === adapterId) ?? null;
  }
}
