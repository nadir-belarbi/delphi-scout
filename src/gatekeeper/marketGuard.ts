import { isAutopilotEligibleCandidate, scoreEvNatsCandidate } from "../autopilot/ranker.js";
import { isValidEthAddress } from "../config.js";
import type {
  CompetitionMarket,
  EntryState,
  EvidenceCandidate,
  EvidenceDirection,
  EvidenceLimits,
  EvidenceLogEntry,
  ScoutMode,
  Submission,
} from "../types.js";
import { computeTokenOverlap, normalizeUrl } from "./informationGain.js";

export const MAX_SUBMISSIONS_PER_MARKET = 3;
export const MIN_DISTINCT_MARKETS = 3;
export const MIN_JUDGED_SUBMISSIONS = 10;

export type MarketGuardViolation =
  | "MARKET_CAP_REACHED"
  | "STANCE_CONFLICT"
  | "DUPLICATE_CLAIM"
  | "BARE_LANDING_URL";

export interface BareUrlBlock {
  url: string;
  reason: string;
}

const SPECIFIC_DATE_QUERY_KEY_REGEX =
  /^(?:date|from|to|start|end|year|timestamp|snapshot)$/i;

const SPECIFIC_ID_QUERY_KEY_REGEX =
  /^(?:id|t|doc|item|article|release|version|tag|round|game|station|pegel|gewaesser|product|series|table|report)$/i;

const DATE_SHAPED_VALUE_REGEX =
  /^(?:\d{4}[-/]\d{1,2}(?:[-/]\d{1,2})?|\d{1,2}[-/]\d{1,2}[-/]\d{4}|\d{4}|\d{10,13}|\d{4}-\d{2}-\d{2}T[\d:.+-Z]+)$/i;

export function isPrivateOrLocalHostname(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (
    host === "localhost" ||
    host === "::1" ||
    host === "0.0.0.0" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".localhost")
  ) {
    return true;
  }
  // IPv6 ULA (fc00::/7) or link-local (fe80::/10)
  if (/^(?:fc|fd|fe[89ab])[0-9a-f]{0,2}:/i.test(host)) {
    return true;
  }
  // Decimal or hex integer IP literal (e.g. 2130706433 or 0x7f000001)
  if (/^(?:\d+|0x[0-9a-f]+)$/i.test(host)) {
    return true;
  }
  // IPv4 private / loopback / link-local / CGNAT
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

const GENERIC_PORTAL_SEGMENTS = new Set([
  "press",
  "press-releases",
  "news",
  "news-and-publications",
  "newsroom",
  "media",
  "mediacenter",
  "deliberations",
  "statistics",
  "historical",
  "centralparkhistorical",
  "releases",
  "publications",
  "consumer-price-index.html",
]);

const INDEX_PATH_REGEX =
  /^\/(?:[a-z]{2}\/)?(?:index\.(?:html?|php)|default\.aspx|home(?:\.html?)?)$/i;

const BFS_GENERIC_HOME_REGEX = /^\/bfs\/(?:en|de|fr|it)\/home(?:\/|$)/i;

/**
 * Blocks non-http(s), credentialed, private/local, and bare root/landing/index/portal URLs
 * that lack a specific dated release, article slug, or live API snapshot parameters.
 */
export function validateEvidenceUrls(links: readonly string[]): {
  valid: boolean;
  blockedUrls: BareUrlBlock[];
} {
  const blockedUrls: BareUrlBlock[] = [];

  for (const raw of links) {
    const trimmed = raw.trim();
    if (!trimmed) continue;

    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch (urlErr) {
      void urlErr;
      blockedUrls.push({ url: trimmed, reason: "Malformed evidence URL." });
      continue;
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      blockedUrls.push({
        url: trimmed,
        reason: `Unsupported URL scheme "${parsed.protocol}" (only http/https allowed).`,
      });
      continue;
    }

    if (parsed.username || parsed.password) {
      blockedUrls.push({
        url: trimmed,
        reason: "URLs containing embedded username/password credentials are prohibited.",
      });
      continue;
    }

    if (isPrivateOrLocalHostname(parsed.hostname)) {
      blockedUrls.push({
        url: trimmed,
        reason: `Private, loopback, or local hostname "${parsed.hostname}" is not publicly verifiable.`,
      });
      continue;
    }

    const hasSpecificQuery = Array.from(parsed.searchParams.entries()).some(([k, v]) => {
      const val = v.trim();
      if (!val) return false;
      if (SPECIFIC_DATE_QUERY_KEY_REGEX.test(k) && DATE_SHAPED_VALUE_REGEX.test(val)) {
        return true;
      }
      if (SPECIFIC_ID_QUERY_KEY_REGEX.test(k)) {
        return true;
      }
      if (/\b202\d[-/]\d{2}[-/]\d{2}\b/.test(val)) {
        return true;
      }
      if (/\.aspx$/i.test(parsed.pathname) && (k.length >= 2 || val.length > 0)) {
        return true;
      }
      return false;
    });
    if (hasSpecificQuery) {
      continue;
    }

    const cleanPath = parsed.pathname.replace(/\/+$/, "") || "/";
    if (cleanPath === "/") {
      blockedUrls.push({
        url: trimmed,
        reason: "Bare root domain lacks a specific dated release, article slug, or API snapshot.",
      });
      continue;
    }

    if (INDEX_PATH_REGEX.test(cleanPath) || BFS_GENERIC_HOME_REGEX.test(cleanPath)) {
      blockedUrls.push({
        url: trimmed,
        reason: "Generic index/home portal URL lacks a specific dated record or API endpoint.",
      });
      continue;
    }

    const segments = cleanPath
      .split("/")
      .filter(Boolean)
      .map((s) => s.toLowerCase());
    const lastSeg = segments[segments.length - 1] ?? "";
    if (
      GENERIC_PORTAL_SEGMENTS.has(lastSeg) &&
      !segments.some((s) => /\b202\d\b/.test(s) || /^v\d+\.\d+/.test(s))
    ) {
      blockedUrls.push({
        url: trimmed,
        reason: `Generic portal/category path ("/${lastSeg}") lacks a specific dated release or snapshot.`,
      });
    }
  }

  return { valid: blockedUrls.length === 0, blockedUrls };
}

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
  isFreshOfficialUpdate?: boolean;
  skipClaimDedup?: boolean;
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
  const verdictNorm = (marketEntry.verdict ?? "").trim().toLowerCase().replace(/\s+/g, "_");
  return (
    marketEntry.status === "not_accepted" ||
    (verdictNorm.length > 0 && verdictNorm !== "accepted")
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
      if (params.markets.length > 0 && !compMarkets.has(addr)) continue;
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
  const distinctMarketsCount = covered.size;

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
  let unknownStance = 0;
  for (const sub of remoteMarketSubs) {
    if (isRejectedSubmission(sub, addrLower)) {
      rejectedIds.add(sub.id);
      continue;
    }
    const dir = localDirectionById.get(sub.id) ?? inferDirectionFromNote(sub.note);
    if (dir) {
      activeStances.add(dir);
    } else {
      unknownStance += 1;
    }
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
  const oppositeStance: "yes" | "no" | null =
    input.direction === "yes" ? "no" : input.direction === "no" ? "yes" : null;

  if (oppositeStance && activeStances.has(oppositeStance)) {
    violations.push("STANCE_CONFLICT");
    reasons.push(
      `Single-side stance lock: market already has active ${oppositeStance.toUpperCase()} evidence; opposing ${input.direction.toUpperCase()} submission would cancel out at settlement.`,
    );
  } else if (unknownStance > 0 && activeStances.size === 0 && input.direction !== "neutral") {
    violations.push("STANCE_CONFLICT");
    reasons.push(
      `Stance unknown for ${unknownStance} active prior submission(s) (no local log); refusing to risk a hedge.`,
    );
  }

  // Claim / URL deduplication (skipped ONLY for confirmed idempotent replays; cap & stance ALWAYS run)
  const candidateLinks = new Set(input.links.map((l) => normalizeUrl(l)).filter(Boolean));
  const trimmedNote = input.note.trim();
  let dupReason: string | null = null;

  if (!input.skipClaimDedup) {
    for (const sub of remoteMarketSubs) {
      if (!input.isFreshOfficialUpdate) {
        for (const prevLink of sub.links ?? []) {
          if (candidateLinks.has(normalizeUrl(prevLink))) {
            dupReason = `Duplicate source URL already submitted on market (${prevLink}).`;
            break;
          }
        }
        if (dupReason) break;
      }
      if (sub.note && trimmedNote) {
        const exactMatch = sub.note.trim() === trimmedNote;
        const highOverlap =
          !input.isFreshOfficialUpdate &&
          !isRejectedSubmission(sub, addrLower) &&
          computeTokenOverlap(trimmedNote, sub.note) >= 0.65;
        if (exactMatch || highOverlap) {
          dupReason = `Duplicate claim overlap with existing submission ${sub.id}.`;
          break;
        }
      }
    }

    if (!dupReason) {
      for (const entry of localMarketSubmits) {
        if (!input.isFreshOfficialUpdate) {
          for (const prevLink of entry.links ?? []) {
            if (candidateLinks.has(normalizeUrl(prevLink))) {
              dupReason = `Duplicate source URL already logged locally (${prevLink}).`;
              break;
            }
          }
          if (dupReason) break;
        }
        const prevText = (entry.note ?? entry.claim ?? "").trim();
        if (prevText && trimmedNote) {
          const exactMatch = prevText === trimmedNote;
          const highOverlap =
            !input.isFreshOfficialUpdate && computeTokenOverlap(trimmedNote, prevText) >= 0.65;
          if (exactMatch || highOverlap) {
            dupReason = `Duplicate claim overlap with local submission log.`;
            break;
          }
        }
      }
    }
  }

  if (dupReason) {
    violations.push("DUPLICATE_CLAIM");
    reasons.push(dupReason);
  }

  const urlCheck = validateEvidenceUrls(input.links);
  if (!urlCheck.valid) {
    violations.push("BARE_LANDING_URL");
    for (const b of urlCheck.blockedUrls) {
      reasons.push(`Bare/landing URL blocked (${b.url}): ${b.reason}`);
    }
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

export interface DryRunCandidateEvaluation {
  candidateId: string;
  marketAddress: string;
  marketQuestion: string;
  adapterId: string;
  direction: EvidenceDirection;
  gatekeeperVerdict: EvidenceCandidate["gatekeeper"]["verdict"];
  gatekeeperScore: number;
  wouldSubmit: boolean;
  guardViolations: MarketGuardViolation[];
  reason: string;
}

export interface DryRunCycleReport {
  dryRun: true;
  mode: ScoutMode;
  modeLabel: string;
  walletValid: boolean;
  walletBindingReason?: string;
  liveSubmissionsSent: 0;
  marketsScanned: number;
  candidatesDiscovered: number;
  eligibleCount: number;
  blockedByMarketGuardCount: number;
  currentDiversity: MarketDiversityStatus;
  projectedDiversity: MarketDiversityStatus;
  meetsDiversityTarget: boolean;
  remainingMarketsNeeded: number;
  evaluations: DryRunCandidateEvaluation[];
}

export interface DryRunCycleDeps {
  mode: ScoutMode;
  walletAddress: string;
  dorahacksWalletAddress?: string;
  runScoutSweep: (opts: {
    autoSubmit: boolean;
    maxPerMarket?: number;
    maxMarkets?: number;
  }) => Promise<{
    marketsScanned: number;
    candidatesDiscovered: number;
    submittedCount: number;
  }>;
  listMarkets: () => Promise<CompetitionMarket[]>;
  listSubmissions: () => Promise<Submission[]>;
  getLimits: () => Promise<EvidenceLimits | null>;
  getCandidates: () => EvidenceCandidate[];
  getLocalLogEntries: () => EvidenceLogEntry[];
  promotedAdapters?: Set<string>;
  isCatalystBurst?: boolean;
  nowMs?: number;
}

/**
 * Executes 1 full evidence mining + MarketGuard evaluation cycle with ZERO live spend
 * and reports market diversity status (>=3 distinct competition markets).
 */
export async function runDryRunCoverageCycle(
  deps: DryRunCycleDeps,
  opts?: { maxPerMarket?: number; maxMarkets?: number },
): Promise<DryRunCycleReport> {
  const sweep = await deps.runScoutSweep({
    autoSubmit: false,
    maxPerMarket: opts?.maxPerMarket ?? 2,
    maxMarkets: opts?.maxMarkets ?? 15,
  });
  if (sweep.submittedCount !== 0) {
    throw new Error("Dry-run safety invariant violated: submittedCount must be 0.");
  }

  const [markets, existingSubmissions, limits] = await Promise.all([
    deps.listMarkets(),
    deps.listSubmissions(),
    deps.getLimits().catch(() => null),
  ]);
  const localLogEntries = deps.getLocalLogEntries();
  const candidates = deps
    .getCandidates()
    .filter((cand) => cand.status !== "dismissed" && cand.status !== "submitted");
  const currentDiversity = computeMarketDiversity({ markets, existingSubmissions });

  if (!currentDiversity.meetsDistinctMarkets) {
    const uncoveredSet = new Set(currentDiversity.uncoveredCompetitionMarkets);
    candidates.sort((a, b) => {
      const aUncovered = uncoveredSet.has(a.marketAddress.toLowerCase()) ? 1 : 0;
      const bUncovered = uncoveredSet.has(b.marketAddress.toLowerCase()) ? 1 : 0;
      if (aUncovered !== bUncovered) return bUncovered - aUncovered;
      return b.gatekeeper.totalScore - a.gatekeeper.totalScore;
    });
  } else {
    candidates.sort((a, b) => b.gatekeeper.totalScore - a.gatekeeper.totalScore);
  }

  const simulatedSubmissions: Submission[] = [...existingSubmissions];
  const simulatedLocalLogs: EvidenceLogEntry[] = [...localLogEntries];
  const evaluations: DryRunCandidateEvaluation[] = [];

  let eligibleCount = 0;
  let blockedByMarketGuardCount = 0;

  for (const cand of candidates) {
    const guard = evaluateMarketGuard({
      marketAddress: cand.marketAddress,
      direction: cand.direction,
      note: cand.composedNote,
      links: cand.links,
      markets,
      existingSubmissions: simulatedSubmissions,
      localLogEntries: simulatedLocalLogs,
      limits,
    });

    const marketObj = markets.find(
      (m) => m.address.toLowerCase() === cand.marketAddress.toLowerCase(),
    );
    const activePriorSubs = existingSubmissions.filter((s) =>
      s.markets.some((m) => {
        if (m.marketAddress.toLowerCase() !== cand.marketAddress.toLowerCase()) return false;
        const v = (m.verdict ?? "").trim().toLowerCase().replace(/\s+/g, "_");
        return m.status !== "not_accepted" && (v.length === 0 || v === "accepted");
      }),
    );
    const activePriorIds = new Set(activePriorSubs.map((s) => s.id));
    const priorDirs = Array.from(
      new Set(
        localLogEntries
          .filter(
            (e) =>
              e.kind === "submit" &&
              e.id &&
              activePriorIds.has(e.id) &&
              (e.direction === "yes" || e.direction === "no"),
          )
          .map((e) => (e.direction === "yes" ? "YES" : "NO")),
      ),
    );
    const priorMaxShift = localLogEntries
      .filter(
        (e) =>
          e.kind === "submit" &&
          e.id &&
          activePriorIds.has(e.id) &&
          typeof e.estimatedShiftPp === "number",
      )
      .reduce((max, e) => Math.max(max, Math.abs(e.estimatedShiftPp ?? 0)), 0);

    const ev = marketObj
      ? scoreEvNatsCandidate({
          candidate: cand,
          market: marketObj,
          priorSubmissionsOnMarket: activePriorSubs.length,
          priorDirectionsOnMarket: priorDirs,
          priorMaxShiftOnMarket: priorMaxShift,
          isCatalystBurst: deps.isCatalystBurst ?? false,
          promotedAdapters: deps.promotedAdapters,
          nowMs: deps.nowMs,
        })
      : null;

    const autopilotEligible = ev
      ? isAutopilotEligibleCandidate(
          cand,
          ev,
          deps.mode,
          deps.promotedAdapters,
          deps.isCatalystBurst ?? false,
        )
      : false;
    const gateApproved =
      cand.gatekeeper.verdict === "APPROVE" && cand.gatekeeper.hardBlocks.length === 0;
    const wouldSubmit = gateApproved && autopilotEligible && guard.allowed;

    if (!guard.allowed && gateApproved && autopilotEligible) {
      blockedByMarketGuardCount += 1;
    }

    let reason = "READY (SIMULATED, not evidence — dry-run projection)";
    if (!gateApproved) {
      reason = cand.gatekeeper.hardBlocks[0] ?? `Gatekeeper ${cand.gatekeeper.verdict} (${cand.gatekeeper.totalScore}/100)`;
    } else if (!autopilotEligible) {
      reason =
        ev?.reasons[0] ??
        `Not eligible under autopilot policy (${cand.adapterId ?? "unknown"})`;
    } else if (!guard.allowed) {
      reason = guard.reasons[0] ?? guard.violations.join(", ");
    }

    if (wouldSubmit) {
      eligibleCount += 1;
      const simId = `dryrun-sim-${cand.id}`;
      simulatedSubmissions.push({
        id: simId,
        createdAt: new Date(deps.nowMs ?? Date.now()).toISOString(),
        agentId: "dry-run-simulator",
        note: cand.composedNote,
        links: cand.links,
        files: [],
        status: "judged",
        markets: [
          {
            marketAddress: cand.marketAddress,
            status: "accepted",
            verdict: "Accepted",
            reason: "SIMULATED, not evidence (dry-run projection)",
            bounty: null,
            settlementUpTo: null,
          },
        ],
      });
      simulatedLocalLogs.push({
        at: new Date(deps.nowMs ?? Date.now()).toISOString(),
        kind: "submit",
        mode: deps.mode,
        agentId: "dry-run-simulator",
        marketAddress: cand.marketAddress,
        direction: cand.direction,
        note: cand.composedNote,
        links: cand.links,
        id: simId,
        status: "judged",
        verdict: "Accepted",
      });
    }

    evaluations.push({
      candidateId: cand.id,
      marketAddress: cand.marketAddress,
      marketQuestion: cand.marketQuestion,
      adapterId: cand.adapterId ?? "unknown",
      direction: cand.direction,
      gatekeeperVerdict: cand.gatekeeper.verdict,
      gatekeeperScore: cand.gatekeeper.totalScore,
      wouldSubmit,
      guardViolations: guard.violations,
      reason,
    });
  }

  const projectedDiversity = computeMarketDiversity({
    markets,
    existingSubmissions: simulatedSubmissions,
  });
  const remainingMarketsNeeded = Math.max(
    0,
    MIN_DISTINCT_MARKETS - projectedDiversity.distinctMarketsCount,
  );

  const delphiWalletTrim = deps.walletAddress.trim();
  const dorahacksWalletTrim = (deps.dorahacksWalletAddress ?? "").trim();
  const hasWalletInput = Boolean(delphiWalletTrim || dorahacksWalletTrim);
  const walletBinding = hasWalletInput
    ? dorahacksWalletTrim
      ? validateWalletBinding(delphiWalletTrim, dorahacksWalletTrim)
      : {
          valid: false,
          delphiWallet: delphiWalletTrim,
          dorahacksWallet: "",
          reason:
            "DoraHacks wallet not provided (set DORAHACKS_WALLET_ADDRESS to verify wallet binding).",
        }
    : null;

  return {
    dryRun: true,
    mode: deps.mode,
    modeLabel:
      deps.mode === "demo"
        ? "Demo Mode (Zero-Key Dry-Run)"
        : "Live Mode (Read-Only Dry-Run)",
    walletValid: walletBinding ? walletBinding.valid : false,
    walletBindingReason: walletBinding?.reason,
    liveSubmissionsSent: 0,
    marketsScanned: sweep.marketsScanned,
    candidatesDiscovered: sweep.candidatesDiscovered,
    eligibleCount,
    blockedByMarketGuardCount,
    currentDiversity,
    projectedDiversity,
    meetsDiversityTarget: projectedDiversity.meetsDistinctMarkets,
    remainingMarketsNeeded,
    evaluations,
  };
}

/**
 * Formats a secret-free dry-run report highlighting zero live spend and >=3 market diversity.
 */
export function formatDryRunReport(report: DryRunCycleReport): string {
  const targetBadge = report.meetsDiversityTarget ? "PASS" : "FAIL";
  const walletLabel = report.walletValid
    ? "YES"
    : report.walletBindingReason?.includes("DoraHacks wallet not provided")
      ? "NO (DoraHacks wallet unset)"
      : report.walletBindingReason
        ? "NO (Wallet binding mismatch)"
        : "NO (Demo/Unset)";
  const lines = [
    `=== DELPHI EVIDENCE SCOUT — ZERO LIVE SPEND DRY-RUN ===`,
    `Mode: ${report.modeLabel} | Live Submissions Sent: ${report.liveSubmissionsSent} | Wallet Valid: ${walletLabel}`,
    `Markets Scanned: ${report.marketsScanned} | Candidates Discovered: ${report.candidatesDiscovered} | Eligible: ${report.eligibleCount} | Guard-Blocked: ${report.blockedByMarketGuardCount}`,
    `Current Diversity:   ${report.currentDiversity.distinctMarketsCount}/${report.currentDiversity.requiredMarketsCount} distinct markets (${report.currentDiversity.judgedNonManipulationCount}/${report.currentDiversity.requiredJudgedCount} judged)`,
    `Projected Diversity (SIMULATED, not evidence): ${report.projectedDiversity.distinctMarketsCount}/${report.projectedDiversity.requiredMarketsCount} distinct markets (${report.projectedDiversity.judgedNonManipulationCount}/${report.projectedDiversity.requiredJudgedCount} judged) | Target >=3 Markets: ${targetBadge} (Remaining Needed: ${report.remainingMarketsNeeded})`,
  ];

  if (!report.walletValid && report.walletBindingReason) {
    lines.push(`Wallet Binding Warning: ${report.walletBindingReason}`);
  }

  if (report.evaluations.length > 0) {
    lines.push("", "Top Candidate Decisions:");
    for (const ev of report.evaluations.slice(0, 10)) {
      const status = ev.wouldSubmit ? "WOULD_SUBMIT" : "SKIPPED";
      const guards = ev.guardViolations.length > 0 ? ` [${ev.guardViolations.join(",")}]` : "";
      lines.push(
        `- [${status}] (${ev.adapterId} | ${ev.direction.toUpperCase()} | ${ev.gatekeeperVerdict} ${ev.gatekeeperScore})${guards} ${ev.marketQuestion.slice(0, 60)} -> ${ev.reason}`,
      );
    }
  }
  return lines.join("\n");
}
