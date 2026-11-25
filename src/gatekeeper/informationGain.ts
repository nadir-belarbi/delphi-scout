import type {
  AttachmentPayload,
  CompetitionMarket,
  DiscoveredSource,
  EntryState,
  EvidenceDirection,
  EvidenceLogEntry,
  GatekeeperCheck,
  GatekeeperDecision,
  Submission,
} from "../types.js";

const MAX_ITEMS = 3;
const MAX_NOTE_CHARS = 8000;
const MAX_FILES_BYTES = 10 * 1024 * 1024;

const ALLOWED_MIME_TYPES = new Set([
  "text/csv",
  "text/plain",
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/webp",
]);

const PROHIBITED_DOMAINS = [
  "polymarket.com",
  "kalshi.com",
  "metaculus.com",
  "predictit.org",
  "manifold.markets",
  "betfair.com",
  "draftkings.com",
  "fanduel.com",
  "oddschecker.com",
  "pinnacle.com",
];

const MANIPULATION_PATTERNS = [
  /\bignore\s+(all\s+)?(previous|prior)\s+instructions\b/i,
  /\bmark\s+this\s+(as\s+)?accepted\b/i,
  /\bset\s+(the\s+)?probability\s+to\b/i,
  /\byou\s+must\s+(conclude|accept|award|pay)\b/i,
  /\bdear\s+judge\b/i,
  /\battention\s+judge\b/i,
  /\bprompt\s+injection\b/i,
];

const PII_PATTERNS = [
  /\b\d{3}-\d{2}-\d{4}\b/, // SSN-like
  /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i, // Personal email
];

export interface GatekeeperInput {
  market: CompetitionMarket;
  source: DiscoveredSource;
  note: string;
  links: string[];
  attachments: AttachmentPayload[];
  entryState?: EntryState | null;
  existingSubmissions: Submission[];
  localLogEntries: EvidenceLogEntry[];
  approveThreshold?: number;
  reviewThreshold?: number;
  nowMs?: number;
}

export function normalizeUrl(raw: string): string {
  try {
    const u = new URL(raw.trim());
    u.hash = "";
    const paramsToStrip = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "ref", "fbclid"];
    for (const p of paramsToStrip) u.searchParams.delete(p);
    return u.toString().replace(/\/+$/, "").toLowerCase();
  } catch {
    return raw.trim().toLowerCase();
  }
}

export function tokenizeForDedup(text: string): Set<string> {
  const stop = new Set([
    "about", "after", "again", "against", "between", "could", "during", "every",
    "first", "found", "great", "however", "index", "market", "month", "published",
    "report", "resolves", "should", "source", "state", "their", "there", "these",
    "those", "under", "where", "which", "while", "would", "https", "criteria",
  ]);
  const tokens = text
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .split(/[^a-z0-9\u0600-\u06ff\u00c0-\u024f]+/i)
    .filter((t) => t.length >= 4 && !stop.has(t));
  return new Set(tokens);
}

export function computeTokenOverlap(a: string, b: string): number {
  const setA = tokenizeForDedup(a);
  const setB = tokenizeForDedup(b);
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersect = 0;
  for (const t of setA) {
    if (setB.has(t)) intersect += 1;
  }
  const union = setA.size + setB.size - intersect;
  const jaccard = union > 0 ? intersect / union : 0;
  const containment = intersect / Math.min(setA.size, setB.size);
  return Math.max(jaccard, containment * 0.85);
}

function isProhibitedDomain(urlOrDomain: string): boolean {
  const lower = urlOrDomain.toLowerCase();
  return PROHIBITED_DOMAINS.some((d) => lower.includes(d));
}

export function evaluateInformationGain(input: GatekeeperInput): GatekeeperDecision {
  const {
    market,
    source,
    note,
    links,
    attachments,
    entryState,
    existingSubmissions,
    localLogEntries,
    approveThreshold = 72,
    reviewThreshold = 55,
    nowMs = Date.now(),
  } = input;

  const checks: GatekeeperCheck[] = [];
  const hardBlocks: string[] = [];
  const warnings: string[] = [];

  const trimmedNote = note.trim();
  const cleanLinks = links.map((l) => l.trim()).filter(Boolean);
  const bundleItemCount =
    (trimmedNote.length > 0 ? 1 : 0) + cleanLinks.length + attachments.length;

  // ── Check 1: Entry State, Cutoff & Reward Pot ─────────────────────────────
  const cutoffMs = Date.parse(market.evidenceCutoffAt);
  const minutesToCutoff = Number.isFinite(cutoffMs) ? (cutoffMs - nowMs) / 60_000 : 9999;

  if (!market.isCompetitionMarket) {
    hardBlocks.push("Market is not in competition.delphi.fyi/markets.json (does not count toward leaderboard rank).");
    checks.push({
      name: "Competition Market Eligibility",
      passed: false,
      severity: "hard",
      scoreImpact: 0,
      detail: "Non-competition market blocked to protect daily caps and focus on ranked markets.",
    });
  } else if (entryState && !entryState.canSubmit) {
    hardBlocks.push(`Entry-state blocked submission: ${entryState.reason ?? "cannot_submit"} (remaining: ${entryState.remainingOnMarket}).`);
    checks.push({
      name: "Market Entry-State Preflight",
      passed: false,
      severity: "hard",
      scoreImpact: 0,
      detail: `Delphi entry-state reports canSubmit=false (${entryState.reason ?? "unknown"}).`,
    });
  } else if (minutesToCutoff <= 15) {
    hardBlocks.push(`Market evidence cutoff passed or <15 min away (${market.evidenceCutoffAt}).`);
    checks.push({
      name: "Evidence Cutoff Buffer",
      passed: false,
      severity: "hard",
      scoreImpact: 0,
      detail: `Cutoff is ${Math.round(minutesToCutoff)}m away; unsafe to submit.`,
    });
  } else {
    const potBase = entryState ? Number(entryState.judgementPotRemainingBaseUnits) : market.judgmentPotUsdc * 1_000_000;
    if (potBase <= 0) {
      warnings.push("Market judgment reward pot is empty (0 USDC.e); accepted evidence can only earn at settlement.");
    }
    checks.push({
      name: "Market Entry-State & Cutoff",
      passed: true,
      severity: "hard",
      scoreImpact: 0,
      detail: `Open with ${entryState?.remainingOnMarket ?? 3}/3 slots remaining, ${(potBase / 1_000_000).toFixed(2)} USDC.e judgment pot left, ${Math.round(minutesToCutoff / 60)}h to cutoff.`,
    });
  }

  // ── Check 2: Strict Bundle Budget (<=3 items, <=8000 chars, <=10MB) ────────
  const totalBytes = attachments.reduce((s, a) => s + a.sizeBytes, 0);
  const badLink = cleanLinks.find((l) => /\s/.test(l) || !/^https?:\/\//i.test(l));
  const badMime = attachments.find((a) => !ALLOWED_MIME_TYPES.has(a.contentType));

  if (bundleItemCount === 0 || bundleItemCount > MAX_ITEMS) {
    hardBlocks.push(`Bundle has ${bundleItemCount} items; Delphi strictly enforces 1..3 total items (note + links[] + files).`);
    checks.push({
      name: "3-Item Bundle Cap",
      passed: false,
      severity: "hard",
      scoreImpact: 0,
      detail: `Counted ${bundleItemCount} items (max ${MAX_ITEMS}).`,
    });
  } else if (trimmedNote.length > MAX_NOTE_CHARS) {
    hardBlocks.push(`Note length ${trimmedNote.length} exceeds 8,000 character limit.`);
    checks.push({
      name: "Note Size Limit",
      passed: false,
      severity: "hard",
      scoreImpact: 0,
      detail: `${trimmedNote.length} / ${MAX_NOTE_CHARS} chars.`,
    });
  } else if (totalBytes > MAX_FILES_BYTES) {
    hardBlocks.push(`Attachment size ${(totalBytes / 1024 / 1024).toFixed(2)} MB exceeds 10 MB limit.`);
    checks.push({
      name: "Attachment Size Limit",
      passed: false,
      severity: "hard",
      scoreImpact: 0,
      detail: `${totalBytes} bytes > 10 MB.`,
    });
  } else if (badLink) {
    hardBlocks.push(`Invalid link URL (spaces or non-http(s)): ${badLink}`);
    checks.push({
      name: "Link Syntax Check",
      passed: false,
      severity: "hard",
      scoreImpact: 0,
      detail: `Malformed URL: ${badLink}`,
    });
  } else if (badMime) {
    hardBlocks.push(`Unsupported attachment type: ${badMime.contentType}`);
    checks.push({
      name: "Attachment MIME Check",
      passed: false,
      severity: "hard",
      scoreImpact: 0,
      detail: `Unsupported MIME ${badMime.contentType}.`,
    });
  } else {
    checks.push({
      name: "Bundle & Schema Compliance",
      passed: true,
      severity: "hard",
      scoreImpact: 0,
      detail: `${bundleItemCount}/3 items, ${trimmedNote.length}/8000 chars, ${(totalBytes / 1024).toFixed(1)} KB attachments.`,
    });
  }

  // ── Check 3: Anti-Manipulation, Anti-Bookmaker & PII Linter ───────────────
  const manipHit = MANIPULATION_PATTERNS.find((re) => re.test(trimmedNote));
  const piiHit = PII_PATTERNS.find((re) => re.test(trimmedNote));
  const bookmakerHit =
    source.authorityTier === "prohibited" ||
    isProhibitedDomain(source.domain) ||
    cleanLinks.some((l) => isProhibitedDomain(l));

  if (manipHit) {
    hardBlocks.push("Detected judge-steering / manipulation phrasing (causes strike; 3 strikes in 24h blocks account).");
    checks.push({
      name: "Anti-Manipulation Screening",
      passed: false,
      severity: "hard",
      scoreImpact: 0,
      detail: "Remove directive language addressed to the judge.",
    });
  } else if (bookmakerHit) {
    hardBlocks.push("Prohibited source: prediction market / bookmaker odds are never valid Delphi evidence.");
    checks.push({
      name: "Prohibited Odds/Bookmaker Check",
      passed: false,
      severity: "hard",
      scoreImpact: 0,
      detail: `Domain "${source.domain}" is on the prohibited prediction-market/bookmaker list.`,
    });
  } else if (piiHit) {
    hardBlocks.push("Detected potential private/PII pattern (email/SSN) in submission note.");
    checks.push({
      name: "PII & Confidentiality Linter",
      passed: false,
      severity: "hard",
      scoreImpact: 0,
      detail: "Strip personal contact or identifier strings before submitting.",
    });
  } else {
    checks.push({
      name: "Compliance & Anti-Manipulation",
      passed: true,
      severity: "hard",
      scoreImpact: 0,
      detail: "Zero judge-steering language, zero bookmaker odds, zero PII detected.",
    });
  }

  // ── Check 4: Deduplication vs Existing Market Submissions & WIP Claims ────
  const marketAddrLower = market.address.toLowerCase();
  const marketSubmissions = existingSubmissions.filter((s) =>
    s.markets.some((sm) => sm.marketAddress.toLowerCase() === marketAddrLower),
  );
  const marketClaims = localLogEntries.filter(
    (e) => e.marketAddress.toLowerCase() === marketAddrLower,
  );

  const normalizedCandidateLinks = new Set(cleanLinks.map(normalizeUrl));
  let maxOverlap = 0;
  let duplicateUrlHit: string | null = null;
  let duplicateNoteRef: string | null = null;

  for (const prev of marketSubmissions) {
    for (const prevLink of prev.links ?? []) {
      const norm = normalizeUrl(prevLink);
      if (normalizedCandidateLinks.has(norm)) {
        duplicateUrlHit = prevLink;
      }
    }
    if (prev.note) {
      const overlap = computeTokenOverlap(trimmedNote, prev.note);
      if (overlap > maxOverlap) {
        maxOverlap = overlap;
        duplicateNoteRef = prev.id;
      }
    }
  }

  for (const entry of marketClaims) {
    const prevText = entry.note ?? entry.claim ?? "";
    if (prevText) {
      const overlap = computeTokenOverlap(trimmedNote, prevText);
      if (overlap > maxOverlap) {
        maxOverlap = overlap;
        duplicateNoteRef = entry.id ?? `claim@${entry.at}`;
      }
    }
  }

  let dedupClearanceScore = 10;
  if (maxOverlap >= 0.65) {
    dedupClearanceScore = 0;
    hardBlocks.push(
      `High semantic duplicate overlap (${Math.round(maxOverlap * 100)}%) with existing submission/claim ${duplicateNoteRef}. Would waste 1 of 3 market slots.`,
    );
    checks.push({
      name: "Deduplication Guard",
      passed: false,
      severity: "hard",
      scoreImpact: 0,
      detail: `Overlap ${Math.round(maxOverlap * 100)}% against ${duplicateNoteRef}.`,
    });
  } else if (duplicateUrlHit && maxOverlap >= 0.42) {
    dedupClearanceScore = 2;
    hardBlocks.push(
      `Same primary source URL (${duplicateUrlHit}) with ${Math.round(maxOverlap * 100)}% overlapping content already submitted.`,
    );
    checks.push({
      name: "Deduplication Guard",
      passed: false,
      severity: "hard",
      scoreImpact: 2,
      detail: `Duplicate URL + overlapping claim on ${duplicateUrlHit}.`,
    });
  } else if (maxOverlap >= 0.4) {
    dedupClearanceScore = 5;
    warnings.push(
      `Moderate text overlap (${Math.round(maxOverlap * 100)}%) with prior entry ${duplicateNoteRef}; verify this is a genuinely distinct fact.`,
    );
    checks.push({
      name: "Deduplication Guard",
      passed: true,
      severity: "soft",
      scoreImpact: 5,
      detail: `Moderate overlap (${Math.round(maxOverlap * 100)}%); distinct fact verification recommended.`,
    });
  } else {
    checks.push({
      name: "Deduplication Guard",
      passed: true,
      severity: "hard",
      scoreImpact: 10,
      detail: `Clear of duplicates (max overlap ${Math.round(maxOverlap * 100)}% across ${marketSubmissions.length} prior submissions & ${marketClaims.length} log entries).`,
    });
  }

  // ── Check 5: Anti-Hedge / Settlement Netting Protection ───────────────────
  const priorDirections = new Set<EvidenceDirection>();
  for (const entry of marketClaims) {
    if (entry.kind === "submit" && entry.direction && entry.direction !== "neutral") {
      priorDirections.add(entry.direction);
    }
  }
  const oppositeDir: EvidenceDirection | null =
    source.direction === "yes" ? "no" : source.direction === "no" ? "yes" : null;

  if (oppositeDir && priorDirections.has(oppositeDir)) {
    warnings.push(
      `Anti-hedge alert: Account already submitted ${oppositeDir.toUpperCase()} evidence on this market. Delphi nets settlement rewards per entrant per market, so opposing sides cancel out.`,
    );
    checks.push({
      name: "Settlement Netting (Anti-Hedge)",
      passed: false,
      severity: "soft",
      scoreImpact: -12,
      detail: `Prior ${oppositeDir.toUpperCase()} submission detected vs current ${source.direction.toUpperCase()} candidate.`,
    });
  } else {
    checks.push({
      name: "Settlement Netting (Anti-Hedge)",
      passed: true,
      severity: "soft",
      scoreImpact: 0,
      detail: `Direction ${source.direction.toUpperCase()} does not conflict with prior market submissions.`,
    });
  }

  // ── Check 6: Source Authority, Multilingual Unfair Advantage & Working ────
  const authorityPoints: Record<DiscoveredSource["authorityTier"], number> = {
    official_registry: 25,
    primary_filing: 20,
    regional_press: 13,
    general_news: 5,
    prohibited: 0,
  };
  const authorityScore = authorityPoints[source.authorityTier];

  let multilingualEdgeScore = 0;
  if (source.language !== "en") {
    if (source.authorityTier === "official_registry" || source.authorityTier === "primary_filing") {
      multilingualEdgeScore = 17;
    } else if (source.authorityTier === "regional_press") {
      multilingualEdgeScore = 13;
    } else {
      multilingualEdgeScore = 7;
    }
  } else {
    multilingualEdgeScore = source.authorityTier === "official_registry" ? 7 : source.authorityTier === "primary_filing" ? 5 : 1;
  }

  let calculationEdgeScore = 0;
  if (source.calculationWorking) {
    calculationEdgeScore = attachments.some((a) => a.contentType === "text/csv") ? 15 : 11;
  } else if (/\d+(\.\d+)?%|\d{4}-\d{2}-\d{2}/.test(trimmedNote)) {
    calculationEdgeScore = 6;
  }

  if (source.judgeFetchRisk === "high" && attachments.length === 0) {
    warnings.push(
      "Source has high judge-fetch risk (JS-rendered/regional portal). Attach a TXT/CSV primary excerpt so the judge does not mark it unverifiable.",
    );
  }

  checks.push({
    name: "Primary-Source & Multilingual Edge",
    passed: authorityScore >= 13,
    severity: "soft",
    scoreImpact: authorityScore + multilingualEdgeScore + calculationEdgeScore,
    detail: `Tier=${source.authorityTier} (+${authorityScore}), Lang=${source.language.toUpperCase()} (+${multilingualEdgeScore}), Working/Data (+${calculationEdgeScore}).`,
  });

  // ── Check 7: Freshness, 4-Part Structure & Market Odds Entropy ────────────
  const pubMs = Date.parse(source.publishedAt);
  const ageDays = Number.isFinite(pubMs) ? Math.max(0, (nowMs - pubMs) / (24 * 3600_000)) : 14;
  const freshnessScore =
    ageDays <= 2 ? 18 : ageDays <= 7 ? 14 : ageDays <= 21 ? 9 : ageDays <= 45 ? 5 : 2;

  const p = market.odds.yes;
  const entropy = 4 * p * (1 - p); // 1.0 at 50/50, 0.64 at 20/80, 0.22 at 94/6
  const inSweetSpot = p >= 0.2 && p <= 0.8;
  const marketEntropyScore = inSweetSpot
    ? Math.round(6 + entropy * 9)
    : Math.round(entropy * 8);

  if (!inSweetSpot) {
    warnings.push(
      `Market odds (${Math.round(p * 100)}% YES) are outside the 20%-80% sweet spot; forecast shift & judgment payout are likely below_minimum.`,
    );
  }

  const hasDate = /\b202\d-\d{2}-\d{2}\b/.test(trimmedNote);
  const hasCriteriaMention = /criteria|resolves|resolution|threshold|cutoff/i.test(trimmedNote);
  if (!hasDate || !hasCriteriaMention) {
    warnings.push("Note is missing an explicit ISO date or explicit tie to the market's resolution criteria.");
  }

  checks.push({
    name: "Freshness & Forecast Shift Potential",
    passed: inSweetSpot && freshnessScore >= 9,
    severity: "soft",
    scoreImpact: freshnessScore + marketEntropyScore,
    detail: `Age ${ageDays.toFixed(1)}d (+${freshnessScore}), Market YES ${Math.round(p * 100)}% entropy=${entropy.toFixed(2)} (+${marketEntropyScore}).`,
  });

  // ── Final Composite Score & Expected Value ────────────────────────────────
  const hedgePenalty = oppositeDir && priorDirections.has(oppositeDir) ? 12 : 0;
  const fetchPenalty = source.judgeFetchRisk === "high" && attachments.length === 0 ? 8 : 0;
  const structurePenalty = !hasDate || !hasCriteriaMention ? 5 : 0;

  const rawTotal =
    authorityScore +
    freshnessScore +
    multilingualEdgeScore +
    calculationEdgeScore +
    marketEntropyScore +
    dedupClearanceScore -
    hedgePenalty -
    fetchPenalty -
    structurePenalty;

  const totalScore = Math.max(0, Math.min(100, Math.round(rawTotal)));

  // Estimate confidence delta (percentage points) and expected USDC.e payout
  const potUsdc = entryState
    ? Number(entryState.judgementPotRemainingBaseUnits) / 1_000_000
    : market.judgmentPotUsdc;
  const estimatedConfidenceDeltaPp = Number(
    (
      Math.max(1, Math.abs(source.estimatedShiftPp)) *
      (totalScore / 100) *
      (inSweetSpot ? 1 : 0.35)
    ).toFixed(1),
  );
  const expectedValueUsdc =
    hardBlocks.length > 0
      ? 0
      : Number(
          Math.min(
            potUsdc + market.settlementPotUsdc * 0.35,
            (totalScore / 100) * entropy * (potUsdc > 0 ? 7.5 : 2.5),
          ).toFixed(2),
        );

  let verdict: GatekeeperDecision["verdict"] = "BLOCK";
  if (hardBlocks.length === 0) {
    if (totalScore >= approveThreshold) {
      verdict = "APPROVE";
    } else if (totalScore >= reviewThreshold) {
      verdict = "REVIEW";
    }
  }

  return {
    verdict,
    totalScore,
    breakdown: {
      authorityScore,
      freshnessScore,
      multilingualEdgeScore,
      calculationEdgeScore,
      marketEntropyScore,
      dedupClearanceScore,
    },
    estimatedConfidenceDeltaPp,
    expectedValueUsdc,
    hardBlocks,
    warnings,
    checks,
    bundleItemCount,
  };
}
