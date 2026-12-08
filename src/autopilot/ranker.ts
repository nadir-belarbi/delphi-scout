import type { CompetitionMarket, EvidenceCandidate } from "../types.js";

/**
 * Adapters explicitly disallowed from Live AUTO_SUBMIT until backtested & verified
 * (remain available for manual REVIEW inspection in Control Deck).
 */
export const AUTO_SUBMIT_DISABLED_ADAPTERS = new Set<string>([
  "eia-natgas-storage",
  "usdm-state-drought",
  "wikipedia-siteinfo-articles",
  "software-releases",
  "sejm-budget-2027",
  "bcb-focus-ipca",
  "fide-wc-live",
  "eurostat-ecb-cpi-base-effect",
  "rss-discovery-only",
  "tavily-discovery",
]);

/**
 * Only explicitly verified high-precision adapters (or adapters promoted via VerdictMonitor >= 3/5 accepted)
 * are eligible for unattended live auto-submit.
 */
export const VERIFIED_AUTO_SUBMIT_ADAPTERS = new Set<string>([
  "nws-central-park-nyc",
  "pegelonline-rhine-kaub",
]);

/**
 * High-signal event/scheduled adapters eligible for the Low-Latency Catalyst-Burst Fast-Track:
 * ONLY inside a live Catalyst Burst window, strictly fresh (<=15m or new event), >=5pp shift,
 * zero safety/crowding/velocity blocks, AND fast-path single-model Groq (or deterministic) APPROVE.
 */
export const DUAL_AI_BURST_FAST_TRACK_ADAPTERS = new Set<string>([
  "fide-wc-live",
  "eurostat-ecb-cpi-base-effect",
  "bcb-focus-ipca",
  "openf1-abudhabi",
  "eia-natgas-storage",
  "usdm-state-drought",
  "sejm-budget-2027",
]);

export interface ExpectedGainResult {
  /** True expected log-score information gain in nats (strictly in [0, 1.0]). */
  expectedNats: number;
  /** Composite ranking score combining P(accept), expectedNats, settlement EV, and risk (NOT nats!). */
  priorityScore: number;
  pMarket: number;
  pModel: number;
  pNew: number;
  estimatedAcceptProb: number;
  estimatedSettlementUsd: number;
  categoryMultiplier: number;
  freshnessCappedToReview: boolean;
  secondShotBlocked: boolean;
  autoSubmitDisabledByPolicy: boolean;
  natsSanityFlag: boolean;
  reasons: string[];
}

export interface RankedEvCandidate {
  candidate: EvidenceCandidate;
  market: CompetitionMarket;
  ev: ExpectedGainResult;
  priorSubmissionsOnMarket: number;
}

function clampProb(p: number): number {
  return Math.max(0.02, Math.min(0.98, p));
}

/**
 * Empirical plausibility filter: a single evidence bundle claiming > 1.0 expected nats
 * of log-score gain is treated as suspect and flagged (not a theoretical upper bound on KL divergence).
 */
export function assertValidExpectedNats(nats: number, throwOnInvalid = false): boolean {
  const valid = Number.isFinite(nats) && nats >= 0 && nats <= 1.0;
  if (!valid && throwOnInvalid) {
    throw new Error(`Invalid expectedNats=${nats}: single-bundle expected log-score gain cannot exceed 1.0 nats.`);
  }
  return valid;
}

/**
 * Computes true log-score information gain in nats:
 *   p_new = clamp(p + k * (q - p))
 *   gain  = q * ln(p_new / p) + (1 - q) * ln((1 - p_new) / (1 - p))
 * where p = market implied YES prob, q = model YES prob, k = forecaster responsiveness (default 0.55).
 */
export function computeExpectedLogScoreNats(params: {
  pMarket: number;
  pModel: number;
  kResponsiveness?: number;
}): { expectedNats: number; pNew: number; natsSanityFlag: boolean } {
  const p = clampProb(params.pMarket);
  const q = clampProb(params.pModel);
  const k = Math.max(0.1, Math.min(0.95, params.kResponsiveness ?? 0.55));
  const pNew = clampProb(p + k * (q - p));

  const rawNats = q * Math.log(pNew / p) + (1 - q) * Math.log((1 - pNew) / (1 - p));
  const expectedNats = Number(Math.max(0, rawNats).toFixed(4));
  const natsSanityFlag = !assertValidExpectedNats(expectedNats, false);
  return { expectedNats, pNew: Number(pNew.toFixed(4)), natsSanityFlag };
}

/**
 * Calibrated Expected-Value Ranker:
 *   EV = P(accept) * (expectedNats * 100 + P(resolveCorrect) * settlementUsd) - riskPenalty
 * - Never uses `selfCrowd = 0` as a positive confidence signal.
 * - Removes arbitrary 1.5x contrarian boost; retains consensus penalty for >75% / <25% aligned markets.
 * - Penalizes smooth deterministic counters (Wikipedia) by 0.45x so real catalysts always rank higher.
 */
/**
 * Composite heuristic scaling constant converting expected log-score nats into a comparable
 * dimensionless priority unit alongside expected settlement USD (1 nat ≈ 100 priority points).
 */
const NATS_TO_PRIORITY_SCORE_WEIGHT = 100;

export function scoreEvNatsCandidate(params: {
  candidate: EvidenceCandidate;
  market: CompetitionMarket;
  priorSubmissionsOnMarket: number;
  priorDirectionsOnMarket?: string[];
  priorMaxShiftOnMarket?: number;
  isCatalystBurst?: boolean;
  adapterHistoricalPrecision?: number | null;
  promotedAdapters?: Set<string>;
  entryStatePotUsdc?: number | null;
  nowMs?: number;
}): ExpectedGainResult {
  const { candidate, market, priorSubmissionsOnMarket } = params;
  const nowMs = params.nowMs ?? Date.now();
  const reasons: string[] = [];

  const pMarket = clampProb(market.odds.yes);
  const dir = candidate.direction.toUpperCase();

  // Derive pModel honestly from model delta/direction (NaN-guarded and capped at 30pp)
  const rawCandidateShift =
    candidate.shadowJudge && candidate.shadowJudge.configured
      ? candidate.shadowJudge.estimatedShiftPp
      : Math.max(2, candidate.derivedDeltaPp ?? candidate.gatekeeper.estimatedConfidenceDeltaPp);
  const rawShiftPp = Number.isFinite(rawCandidateShift)
    ? Math.min(30, Math.abs(rawCandidateShift))
    : 0;

  const signedShift =
    dir === "NEUTRAL" ? 0 : dir === "NO" ? -Math.abs(rawShiftPp) / 100 : Math.abs(rawShiftPp) / 100;
  const pModel = clampProb(pMarket + signedShift);

  const { expectedNats, pNew, natsSanityFlag } = computeExpectedLogScoreNats({
    pMarket,
    pModel,
    kResponsiveness: 0.55,
  });

  if (natsSanityFlag) {
    reasons.push(`Sanity flag: expectedNats (${expectedNats}) > 1.0 nats.`);
  }

  // Consensus penalty (>75% or <25% aligned) — NO arbitrary 1.5x contrarian boost
  const isExtremeConsensusAligned =
    (pMarket > 0.75 && dir === "YES") || (pMarket < 0.25 && dir === "NO");
  const consensusFactor = isExtremeConsensusAligned ? 0.4 : 1.0;
  if (isExtremeConsensusAligned) {
    reasons.push("Extreme consensus (>75% or <25%) aligned: 0.4x penalty.");
  }

  // Category multiplier: smooth deterministic counters penalized (0.45x)
  const adapterId = candidate.adapterId ?? "unknown";
  let categoryMultiplier = 1.0;
  if (adapterId === "wikipedia-siteinfo-articles") {
    categoryMultiplier = 0.45;
    reasons.push("Smooth deterministic counter (0.45x priority weight).");
  } else if (adapterId === "software-releases") {
    categoryMultiplier = 0.6;
  }

  // Freshness check: date-only ages from 00:00 UTC; unparseable/missing -> Infinity (fail-closed REVIEW cap)
  const rawPub = (candidate.source.publishedAt ?? "").trim();
  const pubMs = rawPub ? Date.parse(rawPub) : Number.NaN;
  const ageMin = Number.isFinite(pubMs)
    ? Math.max(0, (nowMs - pubMs) / 60_000)
    : Number.POSITIVE_INFINITY;
  let freshnessFactor = 1.0;
  let freshnessCappedToReview = false;
  if (ageMin <= 15) {
    freshnessFactor = 1.25;
  } else if (ageMin <= 120) {
    freshnessFactor = 1.0;
  } else if (ageMin <= 360) {
    freshnessFactor = 0.75;
  } else {
    freshnessFactor = 0.45;
    if (!params.isCatalystBurst) {
      freshnessCappedToReview = true;
      reasons.push(
        Number.isFinite(ageMin)
          ? `Source age ${Math.round(ageMin / 60)}h > 6h freshness cap -> REVIEW.`
          : "Source publication date missing/unparseable -> REVIEW.",
      );
    }
  }

  // Calibrated P(accept): empirical adapter precision if available, otherwise conservative prior (0.35..0.65)
  const externalCrowdRisk = candidate.crowding?.externalCrowdRisk ?? 50;
  const priorAccept =
    params.adapterHistoricalPrecision !== null && params.adapterHistoricalPrecision !== undefined
      ? Math.max(0.1, Math.min(0.85, params.adapterHistoricalPrecision))
      : Math.max(0.15, Math.min(0.65, 0.58 - externalCrowdRisk * 0.004));
  const estimatedAcceptProb = Number(priorAccept.toFixed(2));

  // Settlement EV (depends on directional probability resolving correctly; NEUTRAL earns 0 settlement EV!)
  const maxSettlementUsd =
    typeof market.settlementPotUsdc === "number" && Number.isFinite(market.settlementPotUsdc)
      ? Math.max(0, market.settlementPotUsdc)
      : 0;
  const pResolveCorrect = dir === "NO" ? 1 - pModel : dir === "YES" ? pModel : 0;
  const estimatedSettlementUsd =
    dir === "NEUTRAL" ? 0 : Number((pResolveCorrect * maxSettlementUsd).toFixed(2));

  // Pot depletion factor (prefer live entry-state remaining pot; missing pot treated conservatively at 0.5x)
  const potLeft =
    typeof params.entryStatePotUsdc === "number" && Number.isFinite(params.entryStatePotUsdc)
      ? params.entryStatePotUsdc
      : typeof market.judgmentPotUsdc === "number" && Number.isFinite(market.judgmentPotUsdc)
        ? market.judgmentPotUsdc
        : null;
  let potFactor = 1.0;
  if (potLeft === null) {
    potFactor = 0.5;
    reasons.push("Judgment pot metadata missing: conservative 0.5x pot weight.");
  } else if (potLeft < 1) {
    potFactor = 0.1;
  } else if (potLeft < 5) {
    potFactor = 0.5;
  }

  // Risk penalty (velocity priced-in + high external crowding)
  const riskPenalty =
    (candidate.oddsVelocity?.pricedInTriggered ? 5.0 : 0) +
    externalCrowdRisk * 0.05;

  // 2nd-shot catalyst gate (1st shot primary, hold slots 2-3 for genuine >=5pp same-dir catalyst)
  let secondShotBlocked = false;
  if (priorSubmissionsOnMarket > 0) {
    const priorDirs = (params.priorDirectionsOnMarket ?? []).map((d) => d.toUpperCase());
    const oppositePrior =
      (dir === "YES" && priorDirs.includes("NO")) ||
      (dir === "NO" && priorDirs.includes("YES"));
    const prevShift = params.priorMaxShiftOnMarket ?? 0;
    const incrementalShift = rawShiftPp - prevShift;

    if (priorDirs.length === 0 && dir !== "NEUTRAL") {
      secondShotBlocked = true;
      reasons.push("2nd-shot blocked: prior submission stance unknown (fail-closed anti-hedge).");
    } else if (oppositePrior) {
      secondShotBlocked = true;
      reasons.push("2nd-shot blocked: opposing direction would hedge settlement payout.");
    } else if (incrementalShift < 5) {
      secondShotBlocked = true;
      reasons.push(`2nd-shot blocked: requires new catalyst >=5 pp shift (delta ${incrementalShift.toFixed(1)} pp).`);
    }
  }

  // Adapter auto-submit allowlist policy
  const isPromoted = Boolean(params.promotedAdapters?.has(adapterId));
  const autoSubmitDisabledByPolicy =
    AUTO_SUBMIT_DISABLED_ADAPTERS.has(adapterId) && !isPromoted;
  if (autoSubmitDisabledByPolicy) {
    reasons.push(`Auto-submit disabled by policy for '${adapterId}' until verified/promoted (3/5 accepted).`);
  }

  const rawPriority =
    (estimatedAcceptProb * (expectedNats * NATS_TO_PRIORITY_SCORE_WEIGHT + estimatedSettlementUsd) - riskPenalty) *
    consensusFactor *
    freshnessFactor *
    potFactor *
    categoryMultiplier;

  return {
    expectedNats,
    priorityScore: Number.isFinite(rawPriority) ? Number(Math.max(0, rawPriority).toFixed(2)) : 0,
    pMarket: Number(pMarket.toFixed(4)),
    pModel: Number(pModel.toFixed(4)),
    pNew,
    estimatedAcceptProb,
    estimatedSettlementUsd,
    categoryMultiplier,
    freshnessCappedToReview,
    secondShotBlocked,
    autoSubmitDisabledByPolicy,
    natsSanityFlag,
    reasons,
  };
}

export function isAutopilotEligibleCandidate(
  candidate: EvidenceCandidate,
  ev: ExpectedGainResult,
  mode: "demo" | "live",
  promotedAdapters?: Set<string>,
  isCatalystBurst = true,
): boolean {
  if (candidate.status === "submitted" || candidate.status === "dismissed") return false;
  if (candidate.gatekeeper.verdict !== "APPROVE") return false;
  if (candidate.gatekeeper.hardBlocks.length > 0) return false;
  if (ev.secondShotBlocked || ev.natsSanityFlag) return false;

  if (mode === "live") {
    const adapterId = candidate.adapterId ?? "";
    const fastTracked = Boolean(
      isCatalystBurst &&
        DUAL_AI_BURST_FAST_TRACK_ADAPTERS.has(adapterId) &&
        candidate.shadowJudge?.configured === true &&
        candidate.shadowJudge.decision === "APPROVE" &&
        (candidate.shadowJudge.fastTrackApproved === true ||
          candidate.shadowJudge.dualAiUnanimous === true),
    );
    const allowedByPolicy =
      VERIFIED_AUTO_SUBMIT_ADAPTERS.has(adapterId) ||
      Boolean(promotedAdapters?.has(adapterId)) ||
      fastTracked;
    if (!allowedByPolicy || (ev.autoSubmitDisabledByPolicy && !fastTracked)) return false;
    if (
      candidate.auditorDecision &&
      candidate.auditorDecision !== "PASS" &&
      !(fastTracked && candidate.auditorDecision === "REVIEW")
    ) {
      return false;
    }
    if (!candidate.resolutionAudit?.passed) return false;
    if (candidate.staleSource && candidate.staleSource.decision !== "PASS") return false;
    if (candidate.crowding && candidate.crowding.decision !== "PASS") return false;
    if (candidate.oddsVelocity && candidate.oddsVelocity.decision !== "PASS") return false;
    if (candidate.shadowJudge?.configured && candidate.shadowJudge.decision !== "APPROVE") {
      return false;
    }
    if (ev.freshnessCappedToReview) return false;
  }
  return true;
}

/**
 * Enforces hard hourly quota discipline:
 * Reserves 2 of 5 hourly slots strictly for Catalyst Burst alerts!
 */
export function computeCycleSubmissionBudget(params: {
  submitsLeftThisHour: number;
  maxSubmitPerCycle: number;
  isCatalystBurst: boolean;
  reservedCatalystSlots?: number;
}): number {
  const submitsLeft = Number.isFinite(params.submitsLeftThisHour)
    ? Math.max(0, Math.floor(params.submitsLeftThisHour))
    : 0;
  const maxPerCycle = Number.isFinite(params.maxSubmitPerCycle)
    ? Math.max(0, Math.floor(params.maxSubmitPerCycle))
    : 0;
  const reserved = Number.isFinite(params.reservedCatalystSlots ?? 2)
    ? Math.max(0, Math.floor(params.reservedCatalystSlots ?? 2))
    : 2;
  if (submitsLeft <= 0 || maxPerCycle <= 0) return 0;
  if (params.isCatalystBurst) {
    return Math.min(maxPerCycle, submitsLeft);
  }
  const availableForBackground = Math.max(0, submitsLeft - reserved);
  return Math.min(maxPerCycle, availableForBackground);
}
