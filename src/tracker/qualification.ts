import type {
  AccountStanding,
  CompetitionMarket,
  EvidenceDirection,
  EvidenceLogEntry,
  MarketSlotSummary,
  QualificationProgress,
  Submission,
} from "../types.js";

const REQUIRED_JUDGED = 10;
const REQUIRED_MARKETS = 3;
const STANDARD_MAX_SLOTS = 3;
const RESTRICTED_MAX_SLOTS = 1;
const USDC_DECIMALS = 1_000_000;

export function baseUnitsToUsdc(baseUnits: string | number | null | undefined): number {
  if (baseUnits === null || baseUnits === undefined || baseUnits === "") return 0;
  const parsed = Number(baseUnits);
  if (!Number.isFinite(parsed)) return 0;
  return parsed / USDC_DECIMALS;
}

/**
 * Computes exact Delphi Agent Arena: Evidence Mining qualification progress:
 * - Minimum 10 judged submissions with verdict !== "manipulation"
 * - Across at least 3 distinct competition markets
 * - Tracks judgment USDC.e (held & paid), settlementUpTo, per-market 3-slot usage,
 *   directional hedge conflicts (both sides cancel out at settlement!), and Standard vs Restricted tier health.
 */
export function computeQualificationProgress(params: {
  submissions: Submission[];
  markets: CompetitionMarket[];
  logEntries?: EvidenceLogEntry[];
  restricted?: boolean;
  standing?: AccountStanding | null;
  nowMs?: number;
}): QualificationProgress {
  const {
    submissions,
    markets,
    logEntries = [],
    restricted = false,
    standing = null,
    nowMs = Date.now(),
  } = params;

  const marketByAddr = new Map<string, CompetitionMarket>();
  for (const m of markets) {
    marketByAddr.set(m.address.toLowerCase(), m);
  }

  const directionBySubmissionId = new Map<string, EvidenceDirection>();
  for (const entry of logEntries) {
    if (entry.id && entry.direction) {
      directionBySubmissionId.set(entry.id, entry.direction);
    }
  }

  const maxSlots = standing
    ? standing.submissionsPerMarket
    : restricted
      ? RESTRICTED_MAX_SLOTS
      : STANDARD_MAX_SLOTS;
  const perMarketMap = new Map<string, MarketSlotSummary>();

  const ensureMarket = (addr: string): MarketSlotSummary => {
    const key = addr.toLowerCase();
    let existing = perMarketMap.get(key);
    if (!existing) {
      const m = marketByAddr.get(key);
      existing = {
        marketAddress: m?.address ?? addr,
        question: m?.question ?? `Market ${addr.slice(0, 10)}...`,
        submissionsUsed: 0,
        maxSlots,
        remainingSlots: maxSlots,
        judgedNonManipulation: 0,
        acceptedCount: 0,
        directionsSubmitted: [],
        hedgeConflict: false,
        judgmentEarnedUsdc: 0,
        settlementUpToUsdc: 0,
      };
      perMarketMap.set(key, existing);
    }
    return existing;
  };

  let judgedNonManipulationCount = 0;
  let acceptedCount = 0;
  let rejectedOrDuplicateCount = 0;
  let manipulationStrikes24h = 0;
  let totalJudgmentUsdc = 0;
  let heldJudgmentUsdc = 0;
  let paidJudgmentUsdc = 0;
  let totalSettlementUpToUsdc = 0;
  const qualifiedMarketSet = new Set<string>();

  for (const sub of submissions) {
    const createdMs = Date.parse(sub.createdAt);
    const within24h = Number.isFinite(createdMs) ? nowMs - createdMs <= 24 * 60 * 60 * 1000 : false;
    const subDirection = directionBySubmissionId.get(sub.id);

    if (sub.status === "rejected") {
      rejectedOrDuplicateCount += 1;
      if (within24h && (sub.code?.includes("screening") || sub.code?.includes("manipulation"))) {
        manipulationStrikes24h += 1;
      }
    }

    const subMarkets = sub.markets ?? [];
    for (const sm of subMarkets) {
      const addrKey = sm.marketAddress.toLowerCase();
      const marketMeta = marketByAddr.get(addrKey);
      const isCompMarket = marketMeta ? marketMeta.isCompetitionMarket : true;
      const slot = ensureMarket(sm.marketAddress);

      slot.submissionsUsed += 1;
      slot.remainingSlots = Math.max(0, slot.maxSlots - slot.submissionsUsed);

      if (subDirection && subDirection !== "neutral" && !slot.directionsSubmitted.includes(subDirection)) {
        slot.directionsSubmitted.push(subDirection);
      }
      if (slot.directionsSubmitted.includes("yes") && slot.directionsSubmitted.includes("no")) {
        slot.hedgeConflict = true;
      }

      const verdictNorm = (sm.verdict ?? "").trim().toLowerCase().replace(/\s+/g, "_");
      const isManipulation = verdictNorm === "manipulation";

      if (isManipulation && within24h) {
        manipulationStrikes24h += 1;
      }

      if (sub.status === "judged" && !isManipulation && isCompMarket) {
        judgedNonManipulationCount += 1;
        slot.judgedNonManipulation += 1;
        qualifiedMarketSet.add(addrKey);
      }

      if (sm.status === "accepted" || verdictNorm === "accepted") {
        acceptedCount += 1;
        slot.acceptedCount += 1;
      } else if (
        verdictNorm === "duplicate" ||
        verdictNorm === "irrelevant" ||
        verdictNorm === "unverifiable" ||
        verdictNorm === "no_information" ||
        isManipulation
      ) {
        rejectedOrDuplicateCount += 1;
      }

      if (sm.bounty && sm.bounty.state !== "voided") {
        const bountyUsdc = baseUnitsToUsdc(sm.bounty.amount);
        totalJudgmentUsdc += bountyUsdc;
        slot.judgmentEarnedUsdc += bountyUsdc;
        if (sm.bounty.state === "held") heldJudgmentUsdc += bountyUsdc;
        if (sm.bounty.state === "paid") paidJudgmentUsdc += bountyUsdc;
      }

      if (sm.settlementUpTo) {
        const settleUsdc = baseUnitsToUsdc(sm.settlementUpTo);
        totalSettlementUpToUsdc += settleUsdc;
        slot.settlementUpToUsdc += settleUsdc;
      }
    }
  }

  // Also include open competition markets with 0 submissions so UI shows all market slot budgets
  for (const m of markets) {
    ensureMarket(m.address);
  }

  const totalJudgedOrRejected = acceptedCount + rejectedOrDuplicateCount;
  const acceptanceRatePercent =
    totalJudgedOrRejected === 0
      ? 100
      : Math.round((acceptedCount / totalJudgedOrRejected) * 100);

  let tierStatus: QualificationProgress["tierStatus"] = "standard";
  if (standing) {
    tierStatus = standing.tier;
  } else if (restricted || (totalJudgedOrRejected >= 4 && acceptanceRatePercent < 40)) {
    tierStatus = "restricted";
  } else if (totalJudgedOrRejected >= 3 && acceptanceRatePercent < 65) {
    tierStatus = "watch";
  }

  const effectiveStrikes = standing
    ? Math.max(manipulationStrikes24h, standing.strikes.inWindow)
    : manipulationStrikes24h;
  const strikesBlockAt = standing?.strikes.blockAt ?? 3;

  const distinctMarketsCount = qualifiedMarketSet.size;
  const isQualified =
    judgedNonManipulationCount >= REQUIRED_JUDGED &&
    distinctMarketsCount >= REQUIRED_MARKETS;

  const subRatio = Math.min(1, judgedNonManipulationCount / REQUIRED_JUDGED);
  const mktRatio = Math.min(1, distinctMarketsCount / REQUIRED_MARKETS);
  const progressPercent = Math.round((subRatio * 0.7 + mktRatio * 0.3) * 100);

  return {
    judgedNonManipulationCount,
    requiredJudgedCount: REQUIRED_JUDGED,
    distinctMarketsCount,
    requiredMarketsCount: REQUIRED_MARKETS,
    isQualified,
    progressPercent,
    totalSubmissions: submissions.length,
    acceptedCount,
    rejectedOrDuplicateCount,
    manipulationStrikes24h: effectiveStrikes,
    strikesBlockAt,
    acceptanceRatePercent,
    tierStatus,
    standing,
    totalJudgmentUsdc: Number(totalJudgmentUsdc.toFixed(4)),
    heldJudgmentUsdc: Number(heldJudgmentUsdc.toFixed(4)),
    paidJudgmentUsdc: Number(paidJudgmentUsdc.toFixed(4)),
    totalSettlementUpToUsdc: Number(totalSettlementUpToUsdc.toFixed(4)),
    perMarket: Array.from(perMarketMap.values()),
  };
}
