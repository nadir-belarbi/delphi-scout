import type { CompetitionMarket } from "../types.js";

export interface CatalystWindow {
  marketAddress: string;
  question: string;
  archetype: string;
  catalystAt: string;
  hoursUntilCatalyst: number;
  cutoffAt: string;
  hoursUntilCutoff: number;
  entropy: number;
  priorityScore: number;
  recommendedSlotCap: number;
  windowStatus: "PRIME_WINDOW" | "UPCOMING" | "LATE_BUFFER" | "CLOSED";
  note: string;
}

export interface RateBudgetPlan {
  hourlyLimit: number;
  submitsLeftThisHour: number;
  reservedCatalystSlots: number;
  backgroundSweepBudget: number;
  canRunBackgroundSweep: boolean;
  canRunCatalystSubmit: boolean;
}

/**
 * Derives catalyst schedule and priority scores for open Delphi markets:
 *   priority = entropy (20-80% sweet spot) x judgmentPot x catalystProximity x adapterBonus
 * Enforces:
 * - 15-minute cutoff safety buffer
 * - 1 strong bundle per market on first pass (reserves slots 2-3 for genuine updates)
 * - 2 reserved slots/hour for high-priority catalyst/adapter deltas out of the 5/hour cap
 */
export function buildCatalystSchedule(params: {
  markets: CompetitionMarket[];
  matchedAdapterByMarket?: Map<string, string[]>;
  submissionsUsedByMarket?: Map<string, number>;
  nowMs?: number;
}): CatalystWindow[] {
  const {
    markets,
    matchedAdapterByMarket = new Map(),
    submissionsUsedByMarket = new Map(),
    nowMs = Date.now(),
  } = params;

  const windows: CatalystWindow[] = [];

  for (const m of markets) {
    const cutoffMs = Date.parse(m.evidenceCutoffAt);
    const hoursUntilCutoff = Number.isFinite(cutoffMs) ? (cutoffMs - nowMs) / 3600_000 : 72;
    const catalystMs = Number.isFinite(cutoffMs) ? cutoffMs : nowMs + 72 * 3600_000;
    const hoursUntilCatalyst = (catalystMs - nowMs) / 3600_000;

    const p = m.odds.yes;
    const entropy = Number((4 * p * (1 - p)).toFixed(3));
    const inSweetSpot = p >= 0.2 && p <= 0.8;
    const adapters = matchedAdapterByMarket.get(m.address.toLowerCase()) ?? [];
    const hasPrimaryAdapter = adapters.length > 0;
    const usedSlots = submissionsUsedByMarket.get(m.address.toLowerCase()) ?? 0;

    let windowStatus: CatalystWindow["windowStatus"] = "UPCOMING";
    if (m.status !== "open" || hoursUntilCutoff <= 0.25) {
      windowStatus = "CLOSED";
    } else if (hoursUntilCutoff <= 1) {
      windowStatus = "LATE_BUFFER";
    } else if (hoursUntilCutoff <= 96) {
      windowStatus = "PRIME_WINDOW";
    }

    const proximityMultiplier =
      windowStatus === "CLOSED"
        ? 0
        : windowStatus === "PRIME_WINDOW"
          ? 1.5
          : windowStatus === "LATE_BUFFER"
            ? 0.4
            : 1.0;

    const adapterMultiplier = hasPrimaryAdapter ? 8.0 : 0.4;
    const sweetSpotMultiplier = inSweetSpot ? 1.4 : 0.35;
    const potWeight = Math.max(5, Math.min(25, m.judgmentPotUsdc ?? 10));
    // First-slot preference: never spend all 3 slots on one market at once
    const slotFreshnessMultiplier = usedSlots === 0 ? 1.0 : usedSlots === 1 ? 0.45 : 0.15;

    const priorityScore =
      windowStatus === "CLOSED"
        ? 0
        : Number(
            (
              entropy *
              potWeight *
              proximityMultiplier *
              adapterMultiplier *
              sweetSpotMultiplier *
              slotFreshnessMultiplier
            ).toFixed(2),
          );

    const archetype = hasPrimaryAdapter ? adapters[0]! : m.category;
    const recommendedSlotCap = usedSlots === 0 ? 1 : usedSlots === 1 ? 2 : 2;
    const note =
      windowStatus === "CLOSED"
        ? "Cutoff passed or <15m buffer."
        : hasPrimaryAdapter
          ? `Primary adapter [${adapters.join(", ")}] ready; reserve slot #3 for post-update revision.`
          : "No deterministic primary adapter matched (manual research or Tavily only).";

    windows.push({
      marketAddress: m.address,
      question: m.question,
      archetype,
      catalystAt: new Date(catalystMs).toISOString(),
      hoursUntilCatalyst: Number(hoursUntilCatalyst.toFixed(1)),
      cutoffAt: m.evidenceCutoffAt,
      hoursUntilCutoff: Number(hoursUntilCutoff.toFixed(1)),
      entropy,
      priorityScore,
      recommendedSlotCap,
      windowStatus,
      note,
    });
  }

  return windows.sort((a, b) => b.priorityScore - a.priorityScore);
}

/**
 * Hourly token-bucket allocator for Delphi's 5 submissions/hour limit:
 * reserves 2 slots/hour exclusively for primary-adapter catalyst deltas.
 */
export function computeHourlyRateBudget(params: {
  submitsLeftThisHour: number;
  hourlyLimit?: number;
  reservedCatalystSlots?: number;
}): RateBudgetPlan {
  const hourlyLimit = params.hourlyLimit ?? 5;
  const reservedCatalystSlots = Math.min(hourlyLimit, params.reservedCatalystSlots ?? 2);
  const left = Math.max(0, params.submitsLeftThisHour);
  const backgroundSweepBudget = Math.max(0, left - reservedCatalystSlots);

  return {
    hourlyLimit,
    submitsLeftThisHour: left,
    reservedCatalystSlots,
    backgroundSweepBudget,
    canRunBackgroundSweep: backgroundSweepBudget > 0,
    canRunCatalystSubmit: left > 0,
  };
}
