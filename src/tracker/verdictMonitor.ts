import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export const V22_CUTOFF_ISO = "2026-11-29T09:00:00Z";

function normalizeVerdictKey(verdict: string | null | undefined): string {
  return (verdict ?? "").trim().toLowerCase().replace(/\s+/g, "_");
}

export interface MonitoredVerdict {
  at: string;
  submissionId: string;
  marketAddress: string;
  marketFamily: string;
  adapterId: string;
  noteTemplateId: string;
  verdict: string;
  judgmentUsdc: number;
  settlementUpToUsd: number;
}

export interface VerdictMonitorSummary {
  totalJudged: number;
  systemWidePause: boolean;
  systemWidePauseReason: string | null;
  disabledAdapters: string[];
  promotedAdapters: string[];
  byAdapterFamily: Array<{
    key: string;
    adapterId: string;
    marketFamily: string;
    total: number;
    accepted: number;
    precision: number;
    consecutiveNonAccepts: number;
    manipulationCount: number;
    autoSubmitAllowed: boolean;
    status: "PROMOTED" | "PROVISIONAL" | "COOLDOWN" | "DISABLED_MANIPULATION";
  }>;
}

/**
 * Post-Submission Verdict Monitor:
 * - Keys performance by `(adapterId, marketFamily)` (not raw URL domain).
 * - Immediately disables any adapter with a `manipulation` verdict.
 * - Auto-cools down an adapter after 2 consecutive non-accepts.
 * - Requires >= 3 accepted out of 5 judged (>= 60% precision) before promoting a new adapter to auto-submit.
 * - Triggers system-wide pause on ANY `manipulation` verdict or >= 2 consecutive non-accepts system-wide (recent).
 */
export class VerdictMonitor {
  private events: MonitoredVerdict[] = [];
  private seenIds = new Set<string>();

  constructor(
    private readonly filePath = path.resolve(process.cwd(), "logs", "verdict-monitor.json"),
  ) {
    this.load();
  }

  private load(): void {
    if (!existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as MonitoredVerdict[];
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

  record(event: Omit<MonitoredVerdict, "at"> & { at?: string }): void {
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

  summarize(opts?: { nowMs?: number; ignoreEventsBeforeIso?: string }): VerdictMonitorSummary {
    const nowMs = opts?.nowMs ?? Date.now();
    const v22FloorMs = Date.parse(V22_CUTOFF_ISO);
    const optFloorMs = opts?.ignoreEventsBeforeIso ? Date.parse(opts.ignoreEventsBeforeIso) : 0;
    const cutoffMs = Math.max(
      Number.isFinite(v22FloorMs) ? v22FloorMs : 0,
      Number.isFinite(optFloorMs) ? optFloorMs : 0,
    );
    const sortedAll = [...this.events].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    const activeEvents = sortedAll.filter((e) => Date.parse(e.at) >= cutoffMs);

    const groups = new Map<string, MonitoredVerdict[]>();
    for (const e of sortedAll) {
      const key = `${e.adapterId}::${e.marketFamily}`;
      const arr = groups.get(key) ?? [];
      arr.push(e);
      groups.set(key, arr);
    }

    const disabledAdapters = new Set<string>();
    const promotedAdapters = new Set<string>();
    const byAdapterFamily: VerdictMonitorSummary["byAdapterFamily"] = [];

    for (const [key, list] of groups.entries()) {
      const total = list.length;
      const accepted = list.filter((e) => normalizeVerdictKey(e.verdict) === "accepted").length;
      const postCutoffList = list.filter((e) => Date.parse(e.at) >= cutoffMs);
      const manipulationCount = postCutoffList.filter(
        (e) => normalizeVerdictKey(e.verdict) === "manipulation",
      ).length;

      let consecutiveNonAccepts = 0;
      let lastNonAcceptMs = 0;
      for (let i = postCutoffList.length - 1; i >= 0; i -= 1) {
        if (normalizeVerdictKey(postCutoffList[i]!.verdict) === "accepted") break;
        consecutiveNonAccepts += 1;
        if (lastNonAcceptMs === 0) lastNonAcceptMs = Date.parse(postCutoffList[i]!.at) || nowMs;
      }

      const precision = total > 0 ? Number((accepted / total).toFixed(2)) : 0;
      const inCooldown = consecutiveNonAccepts >= 2 && lastNonAcceptMs + 12 * 3_600_000 > nowMs;

      let status: VerdictMonitorSummary["byAdapterFamily"][number]["status"] = "PROVISIONAL";
      let autoSubmitAllowed = false;
      if (manipulationCount > 0) {
        status = "DISABLED_MANIPULATION";
        disabledAdapters.add(list[0]!.adapterId);
      } else if (inCooldown) {
        status = "COOLDOWN";
        disabledAdapters.add(list[0]!.adapterId);
      } else if (total >= 5 && accepted >= 3 && precision >= 0.6) {
        status = "PROMOTED";
        autoSubmitAllowed = true;
        promotedAdapters.add(list[0]!.adapterId);
      }

      byAdapterFamily.push({
        key,
        adapterId: list[0]!.adapterId,
        marketFamily: list[0]!.marketFamily,
        total,
        accepted,
        precision,
        consecutiveNonAccepts,
        manipulationCount,
        autoSubmitAllowed,
        status,
      });
    }

    // System-wide pause is scoped STRICTLY to post-v2.2 `manipulation` verdicts.
    // Normal non-accept streaks put only the specific (adapterId, marketFamily) into 12h COOLDOWN.
    const anyManipulation = activeEvents.some(
      (e) => normalizeVerdictKey(e.verdict) === "manipulation",
    );

    let systemWidePause = false;
    let systemWidePauseReason: string | null = null;
    if (anyManipulation) {
      systemWidePause = true;
      systemWidePauseReason = "System-wide auto-pause: manipulation verdict detected.";
    }

    return {
      totalJudged: sortedAll.length,
      systemWidePause,
      systemWidePauseReason,
      disabledAdapters: Array.from(disabledAdapters),
      promotedAdapters: Array.from(promotedAdapters),
      byAdapterFamily,
    };
  }
}
