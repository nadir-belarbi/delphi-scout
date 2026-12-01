import { isValidEthAddress } from "../config.js";
import type {
  CompetitionMarket,
  EntryState,
  EvidenceDirection,
  EvidenceLimits,
  EvidenceLogEntry,
  Submission,
} from "../types.js";
import { computeTokenOverlap, normalizeUrl } from "./informationGain.js";

export const MAX_SUBMISSIONS_PER_MARKET = 3;
export const MIN_DISTINCT_MARKETS = 3;
export const MIN_JUDGED_SUBMISSIONS = 10;

export type MarketGuardViolation =
  | "MARKET_CAP_REACHED"
  | "STANCE_CONFLICT"
  | "DUPLICATE_CLAIM";

export interface MarketDiversityStatus {
  distinctMarketsCount: number;
  requiredMarketsCount: number;
  meetsDistinctMarkets: boolean;
  judgedNonManipulationCount: number;
  requiredJudgedCount: number;
  isQualified: boolean;
  coveredMarketAddresses: string[];
  uncoveredCompetitionMarkets: string[];
}

export interface MarketGuardInput {
  marketAddress: string;
  direction: EvidenceDirection;
  note: string;
  links: string[];
  markets: CompetitionMarket[];
  existingSubmissions: Submission[];
  localLogEntries: EvidenceLogEntry[];
  entryState?: EntryState | null;
  limits?: EvidenceLimits | null;
}

export interface MarketGuardDecision {
  allowed: boolean;
  violations: MarketGuardViolation[];
  reasons: string[];
  submissionsUsedOnMarket: number;
  maxSubmissionsOnMarket: number;
  remainingSlotsOnMarket: number;
  lockedStance: "yes" | "no" | null;
  diversity: MarketDiversityStatus;
  prioritizeUncoveredMarket: boolean;
}

export interface WalletBindingResult {
  valid: boolean;
  delphiWallet: string;
  dorahacksWallet: string;
  reason?: string;
}

function inferDirectionFromNote(note: string | null | undefined): "yes" | "no" | null {
  if (!note) return null;
  if (/bearing toward the YES threshold/i.test(note)) return "yes";
  if (/bearing toward the NO outcome/i.test(note)) return "no";
  return null;
}

function isRejectedSubmission(sub: Submission, marketAddrLower: string): boolean {
  if (sub.status === "rejected" || sub.status === "failed") return true;
  const marketEntry = sub.markets.find((sm) => sm.marketAddress.toLowerCase() === marketAddrLower);
  if (!marketEntry) return false;
  const verdictLower = (marketEntry.verdict ?? "").toLowerCase();
  return (
    marketEntry.status === "not_accepted" ||
    (verdictLower.length > 0 && verdictLower !== "accepted")
  );
}

/**
 * Computes competition market diversity (>=3 distinct markets, >=10 judged non-manipulation).
 */
export function computeMarketDiversity(params: {
  markets: CompetitionMarket[];
  existingSubmissions: Submission[];
}): MarketDiversityStatus {
  const compMarkets = new Set(
    params.markets.filter((m) => m.isCompetitionMarket).map((m) => m.address.toLowerCase()),
  );
  const covered = new Set<string>();
  const judgedMarkets = new Set<string>();
  let judgedNonManipulationCount = 0;

  for (const sub of params.existingSubmissions) {
    if (sub.status === "rejected" || sub.status === "failed") continue;
    for (const sm of sub.markets) {
      const addr = sm.marketAddress.toLowerCase();
      if (compMarkets.size > 0 && !compMarkets.has(addr)) continue;
      const verdictLower = (sm.verdict ?? "").toLowerCase();
      if (sm.status === "not_accepted" || verdictLower === "manipulation") continue;
      covered.add(addr);
      if (sub.status === "judged") {
        judgedNonManipulationCount += 1;
        judgedMarkets.add(addr);
      }
    }
  }

  const uncovered = Array.from(compMarkets).filter((addr) => !covered.has(addr));
  const distinctMarketsCount =
    judgedMarkets.size > 0 ? judgedMarkets.size : covered.size;

  return {
    distinctMarketsCount,
    requiredMarketsCount: MIN_DISTINCT_MARKETS,
    meetsDistinctMarkets: distinctMarketsCount >= MIN_DISTINCT_MARKETS,
    judgedNonManipulationCount,
    requiredJudgedCount: MIN_JUDGED_SUBMISSIONS,
    isQualified:
      judgedNonManipulationCount >= MIN_JUDGED_SUBMISSIONS &&
      judgedMarkets.size >= MIN_DISTINCT_MARKETS,
    coveredMarketAddresses: Array.from(covered),
    uncoveredCompetitionMarkets: uncovered,
  };
}

/**
 * Enforces competition guardrails: <=3 submissions/market, single-side stance lock,
 * claim/URL deduplication, and >=3 distinct competition market diversity awareness.
 */
export function evaluateMarketGuard(input: MarketGuardInput): MarketGuardDecision {
  const addrLower = input.marketAddress.toLowerCase();
  const violations: MarketGuardViolation[] = [];
  const reasons: string[] = [];

  const remoteMarketSubs = input.existingSubmissions.filter((sub) =>
    sub.markets.some((sm) => sm.marketAddress.toLowerCase() === addrLower),
  );
  const remoteSubIds = new Set(remoteMarketSubs.map((s) => s.id));

  const localMarketSubmits = input.localLogEntries.filter(
    (entry) =>
      entry.marketAddress.toLowerCase() === addrLower &&
      entry.kind === "submit" &&
      (!entry.id || !remoteSubIds.has(entry.id)),
  );

  const standingLimit =
    input.entryState?.standing?.submissionsPerMarket ??
    input.limits?.standing?.submissionsPerMarket ??
    input.limits?.submissionsPerMarket ??
    MAX_SUBMISSIONS_PER_MARKET;
  const maxSubmissionsOnMarket = Math.max(
    0,
    Math.min(MAX_SUBMISSIONS_PER_MARKET, standingLimit),
  );

  const submissionsUsedOnMarket = remoteMarketSubs.length + localMarketSubmits.length;
  const entryRemaining = input.entryState?.remainingOnMarket;
  const remainingSlotsOnMarket =
    entryRemaining !== undefined
      ? Math.max(0, Math.min(entryRemaining, maxSubmissionsOnMarket - submissionsUsedOnMarket))
      : Math.max(0, maxSubmissionsOnMarket - submissionsUsedOnMarket);

  if (
    submissionsUsedOnMarket >= maxSubmissionsOnMarket ||
    (input.entryState !== undefined && input.entryState !== null && remainingSlotsOnMarket <= 0)
  ) {
    violations.push("MARKET_CAP_REACHED");
    reasons.push(
      `Market submission cap reached (${submissionsUsedOnMarket}/${maxSubmissionsOnMarket} used, remaining=${remainingSlotsOnMarket}).`,
    );
  }

  // Single-side stance lock: ignore rejected/not_accepted entries
  const localDirectionById = new Map<string, "yes" | "no">();
  for (const entry of input.localLogEntries) {
    if (entry.id && (entry.direction === "yes" || entry.direction === "no")) {
      localDirectionById.set(entry.id, entry.direction);
    }
  }

  const activeStances = new Set<"yes" | "no">();
  const rejectedIds = new Set<string>();
  for (const sub of remoteMarketSubs) {
    if (isRejectedSubmission(sub, addrLower)) {
      rejectedIds.add(sub.id);
      continue;
    }
    const dir = localDirectionById.get(sub.id) ?? inferDirectionFromNote(sub.note);
    if (dir) activeStances.add(dir);
  }
  for (const entry of localMarketSubmits) {
    if (entry.id && rejectedIds.has(entry.id)) continue;
    if (entry.verdict && entry.verdict.toLowerCase() !== "accepted") continue;
    if (entry.direction === "yes" || entry.direction === "no") {
      activeStances.add(entry.direction);
    }
  }

  const lockedStance: "yes" | "no" | null =
    activeStances.size === 1 ? Array.from(activeStances)[0]! : null;

  if (
    lockedStance &&
    (input.direction === "yes" || input.direction === "no") &&
    input.direction !== lockedStance
  ) {
    violations.push("STANCE_CONFLICT");
    reasons.push(
      `Single-side stance lock: market already has active ${lockedStance.toUpperCase()} evidence; opposing ${input.direction.toUpperCase()} submission would cancel out at settlement.`,
    );
  }

  // Claim / URL deduplication
  const candidateLinks = new Set(input.links.map((l) => normalizeUrl(l)).filter(Boolean));
  const trimmedNote = input.note.trim();
  let dupReason: string | null = null;

  for (const sub of remoteMarketSubs) {
    for (const prevLink of sub.links ?? []) {
      if (candidateLinks.has(normalizeUrl(prevLink))) {
        dupReason = `Duplicate source URL already submitted on market (${prevLink}).`;
        break;
      }
    }
    if (dupReason) break;
    if (sub.note && trimmedNote) {
      if (sub.note.trim() === trimmedNote || computeTokenOverlap(trimmedNote, sub.note) >= 0.65) {
        dupReason = `Duplicate claim overlap with existing submission ${sub.id}.`;
        break;
      }
    }
  }

  if (!dupReason) {
    for (const entry of localMarketSubmits) {
      for (const prevLink of entry.links ?? []) {
        if (candidateLinks.has(normalizeUrl(prevLink))) {
          dupReason = `Duplicate source URL already logged locally (${prevLink}).`;
          break;
        }
      }
      if (dupReason) break;
      const prevText = (entry.note ?? entry.claim ?? "").trim();
      if (prevText && trimmedNote) {
        if (prevText === trimmedNote || computeTokenOverlap(trimmedNote, prevText) >= 0.65) {
          dupReason = `Duplicate claim overlap with local submission log.`;
          break;
        }
      }
    }
  }

  if (dupReason) {
    violations.push("DUPLICATE_CLAIM");
    reasons.push(dupReason);
  }

  const diversity = computeMarketDiversity({
    markets: input.markets,
    existingSubmissions: input.existingSubmissions,
  });
  const prioritizeUncoveredMarket =
    !diversity.meetsDistinctMarkets &&
    diversity.coveredMarketAddresses.includes(addrLower) &&
    diversity.uncoveredCompetitionMarkets.length > 0;

  return {
    allowed: violations.length === 0,
    violations,
    reasons,
    submissionsUsedOnMarket,
    maxSubmissionsOnMarket,
    remainingSlotsOnMarket,
    lockedStance,
    diversity,
    prioritizeUncoveredMarket,
  };
}

/**
 * Verifies Delphi Mainnet 0x wallet matches DoraHacks registration wallet (case-insensitive).
 */
export function validateWalletBinding(
  delphiWallet: string,
  dorahacksWallet: string,
): WalletBindingResult {
  const d = delphiWallet.trim();
  const h = dorahacksWallet.trim();
  if (!isValidEthAddress(d)) {
    return {
      valid: false,
      delphiWallet: d,
      dorahacksWallet: h,
      reason: "Delphi wallet address is missing or not a valid 0x-prefixed 40-hex EVM address.",
    };
  }
  if (!isValidEthAddress(h)) {
    return {
      valid: false,
      delphiWallet: d,
      dorahacksWallet: h,
      reason: "DoraHacks wallet address is missing or not a valid 0x-prefixed 40-hex EVM address.",
    };
  }
  if (d.toLowerCase() !== h.toLowerCase()) {
    return {
      valid: false,
      delphiWallet: d,
      dorahacksWallet: h,
      reason: "Wallet mismatch: Delphi wallet and DoraHacks wallet must be identical.",
    };
  }
  return { valid: true, delphiWallet: d, dorahacksWallet: h };
}
