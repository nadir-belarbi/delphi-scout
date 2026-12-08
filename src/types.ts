// ============================================================================
// Verified Types for Gensyn Delphi Evidence Mining Competition
// Cross-checked against:
//   - https://delphi.fyi/v1/openapi.json (OpenAPI 3.1.0, contract v1.0.0)
//   - @gensyn-ai/gensyn-delphi-sdk v2.4.0
//   - https://competition.delphi.fyi/markets.json & starter-agent.ts
//   - https://feedback.delphi.fyi/v1/feedback
// ============================================================================

export type ScoutMode = "demo" | "live";

export type SupportedLanguage = "en" | "ar" | "fr" | "es";

export type EvidenceDirection = "yes" | "no" | "neutral";

export type SubmissionStatus =
  | "queued"
  | "judging"
  | "judged"
  | "rejected"
  | "failed"
  | "unmatched";

export type ZeroPayReason = "daily_cap" | "pot_empty" | "below_minimum";

export type BountyState = "held" | "paid" | "voided" | "none";

export type EntryStateReason =
  | "closed"
  | "blocked"
  | "cap_reached"
  | "rate_limited"
  | "not_open"
  | "terms_not_accepted";

export type EvidenceErrorCode =
  | "invalid_request"
  | "unauthorized"
  | "forbidden"
  | "terms_not_accepted"
  | "not_found"
  | "market_not_found"
  | "not_retryable"
  | "idempotency_conflict"
  | "rate_limited"
  | "cap_reached"
  | "server_error";

export type AccountStandingTier =
  | "blocked"
  | "restricted"
  | "standard"
  | "trusted"
  | "expert"
  | "oracle";

export type RestrictedReason =
  | "low_yield"
  | "negative_reputation"
  | "thresholds_changed";

export interface AccountStanding {
  tier: AccountStandingTier;
  submissionsPerMarket: number;
  restrictedReasons: RestrictedReason[];
  yield: {
    judgedPairs: number;
    windowPairs: number;
    minPairs: number;
    value: number;
    floor: number;
  };
  reputation: {
    settledPairs: number;
    minSettled: number;
    value: number;
    floor: number;
  };
  strikes: {
    inWindow: number;
    windowSeconds: number;
    blockAt: number;
  };
}

export type RateLimitName =
  | "call_rate"
  | "hourly"
  | "bytes_24h"
  | "failed_keys"
  | "retry_backoff";

export type FeedbackArea =
  | "api"
  | "keys"
  | "markets"
  | "judging"
  | "rewards"
  | "docs"
  | "site"
  | "other";

export interface CompetitionMarket {
  address: string;
  appMarketId?: string;
  marketUrl?: string;
  question: string;
  category: string;
  status: "open" | "awaiting_settlement" | "settled" | "expired" | "failed" | string;
  odds: {
    yes: number; // Normalized 0..1
    no: number;  // Normalized 0..1
  };
  closeAt: string | null;
  evidenceCutoffAt: string;
  resolutionCriteria: string;
  dataSources: string[];
  judgmentPotUsdc?: number | null;
  settlementPotUsdc?: number | null;
  regionHint?: string;
  priorityLanguages?: SupportedLanguage[];
  isCompetitionMarket: boolean;
}

export interface EntryState {
  canSubmit: boolean;
  reason?: EntryStateReason;
  remainingOnMarket: number;
  judgementPotRemainingBaseUnits: string;
  restricted?: boolean;
  rateLimit: {
    resetAt: string;
  };
  standing?: AccountStanding;
  requestId?: string;
}

/**
 * Matches OpenAPI 3.1.0 `/v1/limits` (note: SDK 2.4.0 mistypes dailyCapLeft as number,
 * omits `| null` on dailyCapResetAt, and omits submitsPerHour, submissionsPerMarket & standing
 * — we accept both defensively and log schema drift).
 */
export interface EvidenceLimits {
  submitsPerHour?: number;
  submissionsPerMarket?: number;
  submitsLeftThisHour: number;
  hourEndsAt: string;
  dailyCapLeft: string;
  dailyCapResetAt: string | null;
  standing?: AccountStanding;
  requestId?: string;
}

export interface EvidenceTerms {
  version: string;
  url: string;
  acceptedAt: string | null;
  requestId?: string;
}

export interface TermsAcceptance {
  version: string;
  acceptedAt: string;
  requestId?: string;
}

export interface SubmissionFileMeta {
  name: string | null;
  contentType: string;
  sizeBytes: number;
}

export interface SubmissionMarketResult {
  marketAddress: string;
  status: "queued" | "judging" | "accepted" | "not_accepted" | string;
  verdict: string | null;
  reason: string | null;
  bounty: {
    amount: string; // USDC.e base units (6 decimals) as string
    state: BountyState;
  } | null;
  settlementUpTo: string | null; // USDC.e base units (6 decimals) as string
  zeroPayReason?: ZeroPayReason;
}

export interface Submission {
  id: string;
  createdAt: string;
  agentId: string | null;
  note: string | null;
  links: string[];
  files: SubmissionFileMeta[];
  status: SubmissionStatus;
  code?: string;
  message?: string;
  canRetry?: boolean;
  retryAt?: string;
  judgingEstimateSeconds?: number;
  markets: SubmissionMarketResult[];
  requestId?: string;
}

export interface EvidenceMeta {
  requestId?: string;
  contractVersion?: string;
  rateLimit?: {
    limit: number;
    remaining: number;
    reset: number;
  };
  warnings?: string;
  retryAfterSeconds?: number;
  location?: string;
  latencyMs?: number;
  status?: number;
}

export interface EvidenceResult<T> {
  data: T;
  meta: EvidenceMeta;
}

export interface AttachmentPayload {
  filename: string;
  contentType: "text/csv" | "text/plain" | "application/pdf" | "image/png" | "image/jpeg" | "image/webp";
  content: string | Uint8Array;
  sizeBytes: number;
}

export interface SubmitEvidenceInput {
  marketAddress: string;
  note?: string;
  links?: string[];
  files?: AttachmentPayload[];
  idempotencyKey?: string;
  direction?: EvidenceDirection;
  language?: SupportedLanguage;
  candidateId?: string;
  isFreshOfficialUpdate?: boolean;
}

export interface FeedbackInput {
  wallet: string;
  area: FeedbackArea;
  text: string;
  title?: string;
  marketId?: string;
  submissionId?: string;
  topic?: string;
}

export interface FeedbackEntry {
  id: string;
  createdAt: string;
  wallet?: string;
  area?: FeedbackArea;
  title?: string;
  text?: string;
  marketId?: string;
  submissionId?: string;
  topic?: string;
}

// ============================================================================
// Multilingual Mining & Information-Gain Gatekeeper Types
// ============================================================================

export type SourceAuthorityTier =
  | "official_registry"   // Central banks, statistics bureaus, official gazettes, court dockets, parliament records, regulators
  | "primary_filing"      // Corporate filings, official press releases, standards trackers, GitHub releases
  | "regional_press"      // High-signal non-English local/regional specialist outlets
  | "general_news"        // Mainstream English wire / aggregator (likely already priced by forecaster)
  | "prohibited";         // Prediction market odds, bookmakers, paywalled/unverifiable rumors

export interface MultilingualQuery {
  language: SupportedLanguage;
  query: string;
  targetRegistries: string[];
  rationale: string;
}

export interface DiscoveredSource {
  id: string;
  language: SupportedLanguage;
  title: string;
  originalTitle?: string;
  publisher: string;
  domain: string;
  url: string;
  publishedAt: string; // ISO date or YYYY-MM-DD
  retrievedAt: string; // ISO timestamp
  authorityTier: SourceAuthorityTier;
  excerpt: string;
  englishSummary: string;
  keyMetricOrFact: string;
  calculationWorking?: {
    formula: string;
    inputs: Record<string, string | number>;
    result: string;
    csvRows: string[][];
  };
  direction: EvidenceDirection;
  estimatedShiftPp: number; // Estimated probability shift in percentage points (e.g., +9.5 or -12.0)
  judgeFetchRisk: "low" | "medium" | "high"; // High if JS-rendered / regional WAF -> auto-attach excerpt/CSV!
  isLiveFetched: boolean;
}

export interface GatekeeperCheck {
  name: string;
  passed: boolean;
  severity: "hard" | "soft";
  scoreImpact: number;
  detail: string;
}

export interface GatekeeperDecision {
  verdict: "APPROVE" | "REVIEW" | "BLOCK";
  totalScore: number; // 0..100
  breakdown: {
    authorityScore: number;      // 0..25
    freshnessScore: number;      // 0..18
    multilingualEdgeScore: number; // 0..17
    calculationEdgeScore: number;  // 0..15
    marketEntropyScore: number;    // 0..15
    dedupClearanceScore: number;   // 0..10
  };
  estimatedConfidenceDeltaPp: number;
  expectedValueUsdc: number;
  hardBlocks: string[];
  warnings: string[];
  checks: GatekeeperCheck[];
  bundleItemCount: number; // Must be <= 3 (note + links + files)
}

export interface EvidenceCandidate {
  id: string;
  marketAddress: string;
  marketQuestion: string;
  language: SupportedLanguage;
  direction: EvidenceDirection;
  adapterId?: string;
  auditorDecision?: "PASS" | "REVIEW" | "BLOCK";
  auditorReasons?: string[];
  shadowJudge?: {
    configured: boolean;
    decision: string;
    estimatedShiftPp: number;
    noveltyScore: number;
    rationale: string;
    dualAiUnanimous?: boolean;
    fastTrackApproved?: boolean;
  };
  crowding?: {
    decision: "PASS" | "REVIEW" | "BLOCK";
    selfCrowdScore: number;
    externalCrowdRisk: number;
    selfSubmissions6h: number;
    uniqueSelfDomains: number;
    sameUrlWithin12h: boolean;
    potDepleted: boolean;
    reasons: string[];
  };
  oddsVelocity?: {
    deltaProb60mPp: number;
    deltaProb6hPp: number;
    has60mHistory: boolean;
    potDrop6hUsdc: number;
    pricedInTriggered: boolean;
    residualGapPp: number;
    decision: "PASS" | "REVIEW";
    reason: string;
  };
  resolutionAudit?: {
    passed: boolean;
    sourceAuthority: string | null;
    metric: string | null;
    targetDate: string | null;
    timezone: string;
    roundingRule: string;
    ambiguousFields: string[];
    traps: string[];
  };
  staleSource?: {
    passed: boolean;
    decision: "PASS" | "REVIEW" | "BLOCK";
    sourceDate: string;
    ageHours: number;
    zeroDeltaBlocked: boolean;
    priorYearBlocked: boolean;
    reasons: string[];
  };
  derivedDeltaPp?: number;
  expectedNats?: number;
  priorityScore?: number;
  source: DiscoveredSource;
  composedNote: string;
  links: string[];
  attachments: AttachmentPayload[];
  gatekeeper: GatekeeperDecision;
  status: "discovered" | "approved" | "submitted" | "dismissed";
  submissionId?: string;
  createdAt: string;
}

export interface EvidenceLogEntry {
  at: string;
  kind: "claim" | "submit" | "no_answer" | "result";
  mode: ScoutMode;
  agentId: string | null;
  marketAddress: string;
  language?: SupportedLanguage;
  direction?: EvidenceDirection;
  claim?: string;
  note?: string;
  links?: string[];
  files?: string[];
  idempotencyKey?: string;
  id?: string | null;
  status?: string;
  verdict?: string | null;
  bountyBaseUnits?: string | null;
  estimatedShiftPp?: number;
  code?: string | null;
}

export interface ApiFrictionEvent {
  at: string;
  mode: ScoutMode;
  method: string;
  endpoint: string;
  status: number;
  latencyMs: number;
  requestId?: string;
  contractVersion?: string;
  errorCode?: string;
  errorMessage?: string;
  errorField?: string | null;
  rateLimitLimit?: number;
  rateLimitRemaining?: number;
  rateLimitReset?: number;
  warnings?: string;
  schemaEdgeCase?: string;
  category: "ok" | "latency" | "rate_limit" | "schema_drift" | "warning" | "error";
  suggestedFeedbackArea?: FeedbackArea;
}

export interface MarketSlotSummary {
  marketAddress: string;
  question: string;
  submissionsUsed: number;
  maxSlots: number;
  remainingSlots: number;
  judgedNonManipulation: number;
  acceptedCount: number;
  directionsSubmitted: EvidenceDirection[];
  hedgeConflict: boolean;
  judgmentEarnedUsdc: number;
  settlementUpToUsdc: number;
}

export interface QualificationProgress {
  judgedNonManipulationCount: number;
  requiredJudgedCount: number; // 10
  distinctMarketsCount: number;
  requiredMarketsCount: number; // 3
  isQualified: boolean;
  progressPercent: number;
  totalSubmissions: number;
  acceptedCount: number;
  rejectedOrDuplicateCount: number;
  manipulationStrikes24h: number;
  strikesBlockAt: number;
  acceptanceRatePercent: number;
  tierStatus: "standard" | "watch" | "restricted" | "blocked" | "trusted" | "expert" | "oracle";
  standing?: AccountStanding | null;
  totalJudgmentUsdc: number;
  heldJudgmentUsdc: number;
  paidJudgmentUsdc: number;
  totalSettlementUpToUsdc: number;
  perMarket: MarketSlotSummary[];
}

export interface ScoutRuntimeConfig {
  mode: ScoutMode;
  hasApiKey: boolean;
  apiKeyPreview: string; // Masked preview only, e.g. "dlph_***...9a1b" or ""
  walletAddress: string;
  agentId: string;
  agentHarness: string;
  agentModel: string;
  evidenceBaseUrl: string;
  competitionSiteUrl: string;
  delphiApiBaseUrl: string;
  feedbackBaseUrl: string;
  acceptTermsVersion: string;
  gatekeeperApproveThreshold: number;
  gatekeeperReviewThreshold: number;
  enableLiveWebFetch: boolean;
  hasTavilyKey: boolean;
  hasBraveKey: boolean;
  port: number;
  host: string;
  evidenceLogPath: string;
  frictionLogPath: string;
}
