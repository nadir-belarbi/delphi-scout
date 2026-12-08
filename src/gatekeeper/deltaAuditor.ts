import type { EvidenceCard } from "../adapters/types.js";
import type { CompetitionMarket, Submission } from "../types.js";

export interface DeltaAuditResult {
  decision: "PASS" | "REVIEW" | "BLOCK";
  reasons: string[];
  missingFields: string[];
}

const GENERIC_RELEVANCE_PATTERNS = [
  /^this\s+(is|record\s+is)\s+relevant\s+to\s+the\s+market\.?$/i,
  /^relevant\s+to\s+the\s+resolution\s+criteria\.?$/i,
  /^bears\s+directly\s+on\s+the\s+primary-source\s+condition/i,
  /^important\s+for\s+this\s+market\.?$/i,
];

export function isNumericThresholdMarket(market: CompetitionMarket): boolean {
  return /\d+(?:\.\d+)?\s*(%|cm|°f|°c|seats|articles|bcf|mt|million|deputies|\+|≥|>=|<=|≤)/i.test(
    market.question,
  );
}

/**
 * Deterministic Delta & Resolution Auditor — runs BEFORE the 8-guard Gatekeeper.
 * Guarantees every evidence bundle is dated, quantitative (when required),
 * explicitly tied to resolution criteria, non-generic, and never an RSS headline.
 */
export function auditEvidenceCard(params: {
  card: EvidenceCard;
  market: CompetitionMarket;
  existingSubmissions?: Submission[];
  marketCreatedAt?: string;
  nowMs?: number;
}): DeltaAuditResult {
  const { card, market, existingSubmissions = [], marketCreatedAt, nowMs = Date.now() } = params;
  const reasons: string[] = [];
  const missingFields: string[] = [];

  // 1. Required fields check
  if (!card.sourceUrl || !/^https?:\/\//i.test(card.sourceUrl.trim())) {
    missingFields.push("sourceUrl");
    reasons.push("Missing valid http(s) sourceUrl.");
  }
  if (!card.asOfDate || !Number.isFinite(Date.parse(card.asOfDate))) {
    missingFields.push("asOfDate");
    reasons.push("Missing or invalid ISO asOfDate.");
  }
  if (!card.factText || card.factText.trim().length < 25) {
    missingFields.push("factText");
    reasons.push("Missing substantive factText (>= 25 chars).");
  }
  if (!card.resolutionRelevance || card.resolutionRelevance.trim().length < 20) {
    missingFields.push("resolutionRelevance");
    reasons.push("Missing explicit resolutionRelevance.");
  }

  // 2. Reject bare RSS headlines as final evidence
  if (card.archetype === "news_fallback" || card.adapterId.includes("rss")) {
    reasons.push("RSS headline fallback cannot be submitted as final primary evidence.");
  }

  // 3. Stale date check (older than market creation or > 30 days old)
  const asOfMs = Date.parse(card.asOfDate);
  if (Number.isFinite(asOfMs)) {
    if (marketCreatedAt && Number.isFinite(Date.parse(marketCreatedAt))) {
      const createdMs = Date.parse(marketCreatedAt);
      if (asOfMs < createdMs - 30 * 24 * 3600_000) {
        reasons.push(`asOfDate (${card.asOfDate}) is substantially older than market creation (${marketCreatedAt.slice(0, 10)}).`);
      }
    }
    const ageDays = (nowMs - asOfMs) / (24 * 3600_000);
    if (ageDays > 45) {
      reasons.push(`asOfDate (${card.asOfDate}) is ${Math.round(ageDays)} days old (stale).`);
    }
  }

  // 4. Numeric-threshold markets MUST carry a concrete numericValue
  const numericMarket = isNumericThresholdMarket(market);
  if (numericMarket && (card.numericValue === undefined || !Number.isFinite(card.numericValue))) {
    missingFields.push("numericValue");
    reasons.push("Numeric-threshold market requires a concrete numericValue.");
  }

  // 5. Reject generic resolutionRelevance boilerplate
  const relTrim = (card.resolutionRelevance ?? "").trim();
  if (relTrim && GENERIC_RELEVANCE_PATTERNS.some((re) => re.test(relTrim))) {
    reasons.push("resolutionRelevance is generic boilerplate; must specify the exact threshold, clause, or metric.");
  }

  // 6. Reject empty or non-explanatory whyNew
  if (!card.whyNew || card.whyNew.trim().length < 18) {
    missingFields.push("whyNew");
    reasons.push("whyNew must explain what changed versus prior value, prior forecast, or current odds.");
  }

  // 7. Reject if exact factText already appears in resolutionCriteria or prior submissions
  const fullFactNorm = card.factText.trim().toLowerCase();
  const criteriaPrefix = fullFactNorm.slice(0, 80);
  if (criteriaPrefix.length >= 25) {
    if (market.resolutionCriteria.toLowerCase().includes(criteriaPrefix)) {
      reasons.push("Fact already appears verbatim in market resolutionCriteria.");
    }
    const dupSub = existingSubmissions.find((s) =>
      (s.note ?? "").toLowerCase().includes(fullFactNorm),
    );
    if (dupSub) {
      reasons.push(`Fact already appears in existing submission ${dupSub.id}.`);
    }
  }

  // 7b. Hard Zero-Delta / Staleness Block: scheduled release unchanged vs prior AND >24h old without fresh leading indicator
  const scheduledArchetypes = new Set(["drought", "cpi_macro"]);
  if (
    scheduledArchetypes.has(card.archetype) &&
    Number.isFinite(asOfMs) &&
    nowMs - asOfMs > 24 * 3_600_000 &&
    card.priorValue !== undefined &&
    card.numericValue !== undefined &&
    Math.abs(card.numericValue - card.priorValue) < 1e-9 &&
    !card.stats?.freshLeadingIndicator
  ) {
    reasons.push(
      `Zero-delta stale scheduled release (${card.asOfDate}, value=${card.numericValue} unchanged vs prior=${card.priorValue}, >24h old without fresh leading indicator).`,
    );
  }

  // 7c. Reject uncalibrated hardcoded offset heuristics
  if (card.stats?.usesHardcodedHeuristic === 1 || card.stats?.usesHardcodedHeuristic === "true") {
    reasons.push("Projection relies on an uncalibrated hardcoded offset heuristic; replace with real physical/statistical inputs.");
  }

  if (reasons.length > 0 || missingFields.length > 0) {
    return { decision: "BLOCK", reasons, missingFields };
  }

  // 8. Adapter-declared forceReview flag (e.g., >7d weather lead, missing RC, ambiguous parliamentary stage)
  if (card.stats?.forceReview === 1 || card.stats?.forceReview === "true") {
    return {
      decision: "REVIEW",
      reasons: [String(card.stats?.forceReviewReason || "Adapter capped candidate at REVIEW for manual verification.")],
      missingFields: [],
    };
  }

  // 8. Neutral direction on binary numeric-threshold market -> REVIEW (blocks auto-submit)
  if (card.direction === "NEUTRAL" && numericMarket) {
    return {
      decision: "REVIEW",
      reasons: ["Direction is NEUTRAL on a binary numeric-threshold market; manual review required before submitting."],
      missingFields: [],
    };
  }

  if (card.confidence < 0.55) {
    return {
      decision: "REVIEW",
      reasons: [`Low card confidence (${(card.confidence * 100).toFixed(0)}% < 55%).`],
      missingFields: [],
    };
  }

  return { decision: "PASS", reasons: [], missingFields: [] };
}
