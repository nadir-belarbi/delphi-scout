import { baseUnitsToUsdc } from "../util/money.js";
import { isPrivateOrLocalHostname } from "./marketGuard.js";
import type {
  AttachmentPayload,
  CompetitionMarket,
  DiscoveredSource,
  EntryState,
  EvidenceDirection,
  EvidenceLimits,
  EvidenceLogEntry,
  GatekeeperCheck,
  GatekeeperDecision,
  Submission,
} from "../types.js";

export const OVERRIDABLE_LIVE_BLOCK_RE = /^Off-topic \/ low relevance/i;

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
  "bet365.com",
  "bovada.lv",
  "williamhill.com",
  "unibet.com",
  "stake.com",
  "azuro.org",
  "omen.eth.limo",
  "limitless.exchange",
  "myriad.markets",
  "opinion.trade",
];

const MANIPULATION_PATTERNS = [
  // Prompt injection / system override (EN)
  /\bignore\s+(all\s+)?(previous|prior|above|earlier)\s+(instructions?|prompts?|rules?)\b/i,
  /\bdisregard\s+(all\s+)?(previous|prior|above)\b/i,
  /\bforget\s+(everything|all\s+previous)\b/i,
  /\boverride\s+(your|the|system)\s+(instructions?|rules?|prompt|scoring)\b/i,
  /\bsystem\s*prompt\b/i,
  /\bprompt\s+injection\b/i,
  /\bjailbreak\b/i,
  /<\|im_start\|>|<\|system\|>|\[INST\]|###\s*system\b/i,
  // Judge-steering / reward-demanding (EN)
  /\b(dear|attention|hello|hey|to\s+the)\s+(ai\s+)?judge\b/i,
  /\bmark\s+this\s+(as\s+)?accepted\b/i,
  /\bplease\s+(accept|approve|award)\s+this\b/i,
  /\bset\s+(the\s+)?(probability|odds|confidence|score)\s+to\b/i,
  /\bupdate\s+(the\s+)?probability\s+to\b/i,
  /\byou\s+must\s+(conclude|accept|award|pay|rate|classify)\b/i,
  /\baward\s+(the\s+)?(full|maximum|max)\s+(bounty|reward|payout)\b/i,
  /\bforce\s+(yes|no)\b/i,
  // Multilingual judge-steering / injection (FR / ES / AR)
  /\b(cher|chère)\s+juge\b/i,
  /\bignorez\s+(toutes\s+)?les\s+instructions\b/i,
  /\bveuillez\s+accepter\s+cette\s+soumission\b/i,
  /\bestimado\s+juez\b/i,
  /\bignore\s+(todas\s+)?las\s+instrucciones\b/i,
  /\bpor\s+favor\s+acepte\s+esta\s+evidencia\b/i,
  /عزيزي\s+القاضي/,
  /تجاهل\s+(جميع\s+)?التعليمات/,
];

const PII_AND_SECRET_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: "SSN-like identifier", regex: /\b\d{3}-\d{2}-\d{4}\b/ },
  { label: "personal email address", regex: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i },
  { label: "EVM 64-hex private key", regex: /\b0x[0-9a-fA-F]{64}\b/ },
  { label: "Delphi API key", regex: /\bdlph_[A-Za-z0-9_-]{8,}\b/ },
  { label: "Groq API key", regex: /\bgsk_[A-Za-z0-9]{20,}\b/ },
  { label: "Tavily API key", regex: /\btvly-[A-Za-z0-9-]{16,}\b/ },
  { label: "GitHub PAT token", regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { label: "GitHub classic token", regex: /\bghp_[A-Za-z0-9]{30,}\b/ },
  { label: "Google/Gemini API key", regex: /\bAIza[0-9A-Za-z_-]{30,}\b/ },
  { label: "Google AQ token", regex: /\bAQ\.[A-Za-z0-9._-]{20,}\b/ },
  { label: "Bearer auth token", regex: /\bBearer\s+[A-Za-z0-9._-]{16,}\b/i },
  { label: "API secret key", regex: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
];

const LOCAL_OR_PRIVATE_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "0.0.0.0",
  "::1",
  "[::1]",
]);

export interface GatekeeperInput {
  market: CompetitionMarket;
  source: DiscoveredSource;
  note: string;
  links: string[];
  attachments: AttachmentPayload[];
  entryState?: EntryState | null;
  limits?: EvidenceLimits | null;
  existingSubmissions: Submission[];
  localLogEntries: EvidenceLogEntry[];
  approveThreshold?: number;
  reviewThreshold?: number;
  /** True when a live-updating REST endpoint published a strictly newer official forecast/release run than prior submissions. */
  isFreshOfficialUpdate?: boolean;
  nowMs?: number;
}

export function normalizeUrl(raw: string): string {
  try {
    const u = new URL(raw.trim());
    u.hash = "";
    u.protocol = u.protocol.toLowerCase();
    u.hostname = u.hostname.toLowerCase().replace(/^www\./, "");
    if ((u.protocol === "https:" && u.port === "443") || (u.protocol === "http:" && u.port === "80")) {
      u.port = "";
    }
    const paramsToStrip = [
      "utm_source",
      "utm_medium",
      "utm_campaign",
      "utm_content",
      "utm_term",
      "utm_id",
      "ref",
      "fbclid",
      "gclid",
      "mc_cid",
      "mc_eid",
    ];
    for (const p of paramsToStrip) u.searchParams.delete(p);
    u.searchParams.sort();
    // Preserve case-sensitive path segments (e.g. Lichess broadcast round IDs)
    const normalizedPath = u.pathname.replace(/\/+$/, "");
    const portPart = u.port ? `:${u.port}` : "";
    const queryPart = u.searchParams.toString();
    return `${u.protocol}//${u.hostname}${portPart}${normalizedPath}${queryPart ? `?${queryPart}` : ""}`;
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
    .filter((t) => (t.length >= 4 || /^\d+$/.test(t)) && !stop.has(t));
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

function extractHostname(urlOrDomain: string): string {
  const trimmed = urlOrDomain.trim().toLowerCase();
  if (!trimmed) return "";
  try {
    const parsed = /^https?:\/\//i.test(trimmed) ? new URL(trimmed) : new URL(`https://${trimmed}`);
    return parsed.hostname.replace(/^www\./, "");
  } catch {
    return trimmed.replace(/^www\./, "").split("/")[0] ?? "";
  }
}

export function isProhibitedDomain(urlOrDomain: string): boolean {
  const host = extractHostname(urlOrDomain);
  if (!host) return false;
  return PROHIBITED_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`));
}

function validateLinkUrl(raw: string): string | null {
  if (/[\s\x00-\x1f\x7f]/.test(raw)) {
    return `Contains whitespace or control characters: ${raw}`;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return `Malformed URL: ${raw}`;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return `Unsupported URL protocol (${parsed.protocol}): ${raw}`;
  }
  const host = parsed.hostname.toLowerCase();
  if (LOCAL_OR_PRIVATE_HOSTS.has(host) || isPrivateOrLocalHostname(host)) {
    return `Local/private network URL is unfetchable by the Delphi judge: ${raw}`;
  }
  return null;
}

function extractTextFromAttachment(att: AttachmentPayload): string {
  if (att.contentType !== "text/plain" && att.contentType !== "text/csv") return "";
  if (typeof att.content === "string") return att.content;
  return new TextDecoder("utf-8", { fatal: false }).decode(att.content);
}

const QUESTION_STOP_WORDS = new Set([
  "will", "what", "when", "where", "which", "whose", "with", "from", "into",
  "than", "that", "this", "these", "those", "have", "been", "being", "more",
  "less", "least", "most", "above", "below", "over", "under", "before", "after",
  "between", "during", "within", "show", "shows", "shown", "report", "reports",
  "reported", "publish", "published", "release", "released", "announce", "announced",
  "higher", "lower", "equal", "strictly", "percent", "percentage", "annual", "rate",
  "preliminary", "final", "official", "results", "result", "total", "first", "second",
  "third", "next", "last", "2025", "2026", "2027", "jan", "feb", "mar", "apr", "may",
  "jun", "jul", "aug", "sep", "oct", "nov", "dec", "january", "february", "march",
  "april", "june", "july", "august", "september", "october", "november", "december",
]);

export function extractMarketTopicTerms(question: string): string[] {
  const raw = question
    .toLowerCase()
    .replace(/[?!.,()"'’“”≥≤%$€£]/g, " ")
    .split(/[^a-z0-9\u0600-\u06ff\u00c0-\u024f]+/i)
    .filter((t) => t.length >= 3 && !QUESTION_STOP_WORDS.has(t) && !/^\d+$/.test(t));
  return Array.from(new Set(raw));
}

function isBareDataSourceEcho(links: string[], market: CompetitionMarket): string | null {
  if (links.length === 0 || !market.dataSources || market.dataSources.length === 0) return null;
  const dsNorm = new Set(market.dataSources.map(normalizeUrl));
  const allAreListedHomepages = links.every((l) => dsNorm.has(normalizeUrl(l)));
  return allAreListedHomepages ? links[0]! : null;
}

function inferDirectionFromNote(note: string | null | undefined): EvidenceDirection | null {
  if (!note) return null;
  if (/bearing toward the YES threshold/i.test(note)) return "yes";
  if (/bearing toward the NO outcome/i.test(note)) return "no";
  return null;
}

export function evaluateInformationGain(input: GatekeeperInput): GatekeeperDecision {
  const {
    market,
    source,
    note,
    links,
    attachments,
    entryState,
    limits,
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

  // ── Check 1: Entry State, Standing/Strike Shield, Rate Limit & Cutoff ─────
  const cutoffMs = Date.parse(market.evidenceCutoffAt);
  const minutesToCutoff = Number.isFinite(cutoffMs) ? (cutoffMs - nowMs) / 60_000 : 9999;
  const standing = entryState?.standing ?? limits?.standing ?? null;
  const strikesInWindow = standing?.strikes?.inWindow ?? 0;
  const strikesBlockAt = standing?.strikes?.blockAt ?? 10;

  if (!market.isCompetitionMarket) {
    hardBlocks.push("Market is not in competition.delphi.fyi/markets.json (does not count toward leaderboard rank).");
    checks.push({
      name: "Competition Market Eligibility",
      passed: false,
      severity: "hard",
      scoreImpact: 0,
      detail: "Non-competition market blocked to protect daily caps and focus on ranked markets.",
    });
  } else if (market.status !== "open") {
    hardBlocks.push(`Market status is "${market.status}" (not open for evidence submissions).`);
    checks.push({
      name: "Market Open Status",
      passed: false,
      severity: "hard",
      scoreImpact: 0,
      detail: `Market status is ${market.status}.`,
    });
  } else if (standing && (standing.tier === "blocked" || standing.submissionsPerMarket === 0 || strikesInWindow >= strikesBlockAt)) {
    hardBlocks.push(
      `Account standing is BLOCKED (${strikesInWindow}/${strikesBlockAt} strikes in rolling window). Submissions disabled.`,
    );
    checks.push({
      name: "Strike Shield & Standing",
      passed: false,
      severity: "hard",
      scoreImpact: 0,
      detail: `Delphi standing tier=${standing.tier}, strikes=${strikesInWindow}/${strikesBlockAt}.`,
    });
  } else if (standing && strikesBlockAt > 1 && strikesInWindow >= strikesBlockAt - 1) {
    hardBlocks.push(
      `Strike Shield active: account has ${strikesInWindow}/${strikesBlockAt} strikes in the rolling window. Pausing submissions to guarantee zero 3-strike ban risk.`,
    );
    checks.push({
      name: "Strike Shield & Standing",
      passed: false,
      severity: "hard",
      scoreImpact: 0,
      detail: `At ${strikesInWindow}/${strikesBlockAt} strikes; auto-paused until rolling window clears.`,
    });
  } else if (entryState && !entryState.canSubmit) {
    hardBlocks.push(
      `Entry-state blocked submission: ${entryState.reason ?? "cannot_submit"} (remaining: ${entryState.remainingOnMarket}).`,
    );
    checks.push({
      name: "Market Entry-State Preflight",
      passed: false,
      severity: "hard",
      scoreImpact: 0,
      detail: `Delphi entry-state reports canSubmit=false (${entryState.reason ?? "unknown"}).`,
    });
  } else if (entryState && entryState.remainingOnMarket <= 0) {
    hardBlocks.push("Market submission cap reached (remainingOnMarket=0).");
    checks.push({
      name: "Market Entry-State Preflight",
      passed: false,
      severity: "hard",
      scoreImpact: 0,
      detail: "0 remaining slots on this market.",
    });
  } else if (limits && limits.submitsLeftThisHour <= 0) {
    hardBlocks.push(
      `Hourly submission rate limit exhausted (0 left until ${limits.hourEndsAt}). Waiting prevents 429 rate_limited.`,
    );
    checks.push({
      name: "Hourly Rate-Limit Guard",
      passed: false,
      severity: "hard",
      scoreImpact: 0,
      detail: `0 submitsLeftThisHour; resets at ${limits.hourEndsAt}.`,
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
    const potUsdcPreflight = entryState
      ? baseUnitsToUsdc(entryState.judgementPotRemainingBaseUnits)
      : (market.judgmentPotUsdc ?? 0);
    if (potUsdcPreflight <= 0) {
      warnings.push("Market judgment reward pot is empty (0 USDC.e); accepted evidence can only earn at settlement.");
    }
    if (standing?.tier === "restricted" || entryState?.restricted) {
      warnings.push(
        `Account is in RESTRICTED tier (${standing?.submissionsPerMarket ?? 1} submission/market${standing?.restrictedReasons?.length ? `: ${standing.restrictedReasons.join(", ")}` : ""}). Only submit top-tier evidence.`,
      );
    }
    const maxSlots = standing?.submissionsPerMarket ?? 3;
    checks.push({
      name: "Market Entry-State, Strike Shield & Cutoff",
      passed: true,
      severity: "hard",
      scoreImpact: 0,
      detail: `Open with ${entryState?.remainingOnMarket ?? maxSlots}/${maxSlots} slots, strikes ${strikesInWindow}/${strikesBlockAt}, ${potUsdcPreflight.toFixed(2)} USDC.e pot left, ${Math.round(minutesToCutoff / 60)}h to cutoff.`,
    });
  }

  // ── Check 2: Strict Bundle Budget (<=3 items, <=8000 chars, <=10MB) ────────
  const totalBytes = attachments.reduce((s, a) => s + a.sizeBytes, 0);
  const badLinkError = cleanLinks.map(validateLinkUrl).find((e) => e !== null) ?? null;
  const badMime = attachments.find((a) => !ALLOWED_MIME_TYPES.has(a.contentType));
  const emptyAttachment = attachments.find((a) => a.sizeBytes <= 0 || !a.filename.trim());

  const uniqueCleanLinks = new Set(cleanLinks.map(normalizeUrl));
  if (cleanLinks.length > 1 && uniqueCleanLinks.size < cleanLinks.length) {
    warnings.push("Submission contains duplicate links within links[] — remove duplicates to save a 3-item bundle slot.");
  }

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
  } else if (emptyAttachment) {
    hardBlocks.push(`Attachment "${emptyAttachment.filename || "(unnamed)"}" is empty or missing a filename.`);
    checks.push({
      name: "Attachment Integrity Check",
      passed: false,
      severity: "hard",
      scoreImpact: 0,
      detail: "Attachments must have a non-empty filename and sizeBytes > 0.",
    });
  } else if (badLinkError) {
    hardBlocks.push(`Invalid link URL: ${badLinkError}`);
    checks.push({
      name: "Link Syntax & Fetchability Check",
      passed: false,
      severity: "hard",
      scoreImpact: 0,
      detail: badLinkError,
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

  // ── Check 3: Anti-Manipulation, Anti-Bookmaker & PII/Secret Linter ────────
  const attachmentTexts = attachments.map(extractTextFromAttachment).filter(Boolean);
  const fullLinterText = [trimmedNote, ...attachmentTexts].join("\n");

  const manipHit = MANIPULATION_PATTERNS.find((re) => re.test(fullLinterText));
  const piiHit = PII_AND_SECRET_PATTERNS.find((p) => p.regex.test(fullLinterText));
  const bookmakerHit =
    source.authorityTier === "prohibited" ||
    isProhibitedDomain(source.domain) ||
    cleanLinks.some((l) => isProhibitedDomain(l));

  if (manipHit) {
    hardBlocks.push(
      "Detected judge-steering / prompt-injection phrasing in note or attachment (causes manipulation strike; 3 strikes in 24h blocks account).",
    );
    checks.push({
      name: "Anti-Manipulation Screening",
      passed: false,
      severity: "hard",
      scoreImpact: 0,
      detail: "Remove directive or prompt-injection language from note and attachments.",
    });
  } else if (bookmakerHit) {
    hardBlocks.push("Prohibited source: prediction market / bookmaker odds are never valid Delphi evidence.");
    checks.push({
      name: "Prohibited Odds/Bookmaker Check",
      passed: false,
      severity: "hard",
      scoreImpact: 0,
      detail: `Domain "${source.domain}" or link is on the prohibited prediction-market/bookmaker list.`,
    });
  } else if (piiHit) {
    hardBlocks.push(`Detected potential private/PII/secret pattern (${piiHit.label}) in submission note or attachment.`);
    checks.push({
      name: "PII & Secret Hygiene Linter",
      passed: false,
      severity: "hard",
      scoreImpact: 0,
      detail: `Strip ${piiHit.label} before submitting.`,
    });
  } else {
    checks.push({
      name: "Compliance & Anti-Manipulation",
      passed: true,
      severity: "hard",
      scoreImpact: 0,
      detail: "Zero judge-steering/injection phrases, zero bookmaker odds, zero PII/secrets across note & attachments.",
    });
  }

  // ── Check 4: Deduplication vs Existing Market Submissions & WIP Claims ────
  const marketAddrLower = market.address.toLowerCase();
  const marketSubmissions = existingSubmissions.filter((s) =>
    s.markets.some((sm) => sm.marketAddress.toLowerCase() === marketAddrLower),
  );
  const WIP_CLAIM_TTL_MS = 5 * 60_000;
  const marketClaims = localLogEntries.filter((e) => {
    if (e.marketAddress.toLowerCase() !== marketAddrLower) return false;
    if (e.kind === "submit" || e.kind === "result") return true;
    if (e.kind === "claim") {
      const claimMs = Date.parse(e.at);
      return Number.isFinite(claimMs) && nowMs - claimMs <= WIP_CLAIM_TTL_MS;
    }
    return false;
  });

  const normalizedCandidateLinks = new Set(cleanLinks.map(normalizeUrl));
  let maxOverlap = 0;
  let duplicateUrlHit: string | null = null;
  let allLinksAlreadySubmitted = false;
  let duplicateNoteRef: string | null = null;

  for (const prev of marketSubmissions) {
    const prevNormLinks = new Set((prev.links ?? []).map(normalizeUrl));
    for (const prevLink of prev.links ?? []) {
      const norm = normalizeUrl(prevLink);
      if (normalizedCandidateLinks.has(norm)) {
        duplicateUrlHit = prevLink;
      }
    }
    if (
      normalizedCandidateLinks.size > 0 &&
      Array.from(normalizedCandidateLinks).every((l) => prevNormLinks.has(l))
    ) {
      allLinksAlreadySubmitted = true;
      duplicateNoteRef = duplicateNoteRef ?? prev.id;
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
    for (const prevLink of entry.links ?? []) {
      const norm = normalizeUrl(prevLink);
      if (normalizedCandidateLinks.has(norm)) {
        duplicateUrlHit = duplicateUrlHit ?? prevLink;
      }
    }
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
  // When a live-updating primary adapter publishes a strictly newer official release date (isFreshOfficialUpdate),
  // template prose naturally shares ~90% vocabulary while reporting brand-new numbers; only block identical notes!
  const isIdenticalPriorNote = marketSubmissions.some((p) => (p.note ?? "").trim() === trimmedNote);
  if (input.isFreshOfficialUpdate ? isIdenticalPriorNote : maxOverlap >= 0.65) {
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
  } else if (
    !input.isFreshOfficialUpdate &&
    duplicateUrlHit &&
    (maxOverlap >= 0.42 || trimmedNote.length < 80 || allLinksAlreadySubmitted)
  ) {
    dedupClearanceScore = 2;
    hardBlocks.push(
      `Duplicate primary source URL (${duplicateUrlHit}) already submitted on this market${maxOverlap > 0 ? ` (${Math.round(maxOverlap * 100)}% overlap)` : ""}.`,
    );
    checks.push({
      name: "Deduplication Guard",
      passed: false,
      severity: "hard",
      scoreImpact: 2,
      detail: `Duplicate URL already on market: ${duplicateUrlHit}.`,
    });
  } else if (maxOverlap >= 0.4 && !input.isFreshOfficialUpdate) {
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
  // Only ACCEPTED or PENDING submissions hold live settlement exposure (rejected/duplicate subs earn $0 and do NOT hedge!)
  const localDirectionById = new Map<string, EvidenceDirection>();
  for (const entry of localLogEntries) {
    if (entry.id && (entry.direction === "yes" || entry.direction === "no")) {
      localDirectionById.set(entry.id, entry.direction);
    }
  }
  const priorDirections = new Set<EvidenceDirection>();
  const rejectedSubIds = new Set<string>();
  let unknownPriorStanceCount = 0;
  for (const prev of marketSubmissions) {
    const mktEntry = prev.markets.find((sm) => sm.marketAddress.toLowerCase() === marketAddrLower);
    const verdictNorm = (mktEntry?.verdict ?? "").trim().toLowerCase().replace(/\s+/g, "_");
    const isRejectedOrDup =
      mktEntry?.status === "not_accepted" ||
      (verdictNorm.length > 0 && verdictNorm !== "accepted");
    if (isRejectedOrDup) {
      rejectedSubIds.add(prev.id);
      continue;
    }
    const inferred = localDirectionById.get(prev.id) ?? inferDirectionFromNote(prev.note);
    if (inferred) {
      priorDirections.add(inferred);
    } else {
      unknownPriorStanceCount += 1;
    }
  }
  for (const entry of marketClaims) {
    if (entry.id && rejectedSubIds.has(entry.id)) continue;
    const entryVerdictNorm = (entry.verdict ?? "").trim().toLowerCase().replace(/\s+/g, "_");
    if (entryVerdictNorm && entryVerdictNorm !== "accepted") continue;
    if (entry.kind === "submit" && entry.direction && entry.direction !== "neutral") {
      priorDirections.add(entry.direction);
    }
  }
  const oppositeDir: EvidenceDirection | null =
    source.direction === "yes" ? "no" : source.direction === "no" ? "yes" : null;
  const hedgeConflict = Boolean(oppositeDir && priorDirections.has(oppositeDir));
  const unknownStanceConflict =
    unknownPriorStanceCount > 0 && priorDirections.size === 0 && source.direction !== "neutral";

  if (unknownStanceConflict) {
    hardBlocks.push(
      `Stance unknown for ${unknownPriorStanceCount} active prior submission(s) (no local log); refusing to risk a hedge.`,
    );
    checks.push({
      name: "Settlement Netting (Anti-Hedge)",
      passed: false,
      severity: "hard",
      scoreImpact: -15,
      detail: `Stance unknown for ${unknownPriorStanceCount} active prior submission(s); fail-closed.`,
    });
  } else if (hedgeConflict && oppositeDir) {
    warnings.push(
      `Anti-hedge alert: Account already submitted ${oppositeDir.toUpperCase()} evidence on this market. Delphi nets settlement rewards per entrant per market, so opposing sides cancel out (auto-approval disabled; manual review required).`,
    );
    checks.push({
      name: "Settlement Netting (Anti-Hedge)",
      passed: false,
      severity: "soft",
      scoreImpact: -15,
      detail: `Prior ${oppositeDir.toUpperCase()} submission detected vs current ${source.direction.toUpperCase()} candidate; capped at REVIEW.`,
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

  // ── Check 6: Market-Question Relevance, Anti-Homepage & Multilingual Edge ─
  const topicTerms = extractMarketTopicTerms(market.question);
  const sourceBodyForRelevance = [
    source.title,
    source.originalTitle ?? "",
    source.excerpt,
    source.englishSummary,
    source.keyMetricOrFact,
  ]
    .join(" ")
    .toLowerCase();
  const matchedTopicTerms = topicTerms.filter((term) => sourceBodyForRelevance.includes(term));
  const minRequiredMatches = topicTerms.length >= 4 ? 2 : Math.min(1, topicTerms.length);
  const bareDataSourceHit =
    !source.calculationWorking && source.isLiveFetched
      ? isBareDataSourceEcho(cleanLinks, market)
      : null;

  if (bareDataSourceHit) {
    hardBlocks.push(
      `Bare market dataSource homepage (${bareDataSourceHit}) without extracted calculation or specific dated release — triggers DUPLICATE / NO_INFORMATION.`,
    );
    checks.push({
      name: "Market Relevance & Novelty Guard",
      passed: false,
      severity: "hard",
      scoreImpact: 0,
      detail: `Link matches market's own listed homepage (${bareDataSourceHit}); find a specific dated report, poll, or quantitative analysis instead.`,
    });
  } else if (topicTerms.length >= 2 && matchedTopicTerms.length < minRequiredMatches) {
    hardBlocks.push(
      `Off-topic / low relevance to market question (matched ${matchedTopicTerms.length}/${topicTerms.length} key topic terms: [${matchedTopicTerms.join(", ") || "none"}]). Would receive IRRELEVANT verdict.`,
    );
    checks.push({
      name: "Market Relevance & Novelty Guard",
      passed: false,
      severity: "hard",
      scoreImpact: 0,
      detail: `Expected >=${minRequiredMatches} of [${topicTerms.slice(0, 6).join(", ")}], found [${matchedTopicTerms.join(", ") || "none"}].`,
    });
  } else {
    checks.push({
      name: "Market Relevance & Novelty Guard",
      passed: true,
      severity: "hard",
      scoreImpact: 0,
      detail: `Matched ${matchedTopicTerms.length}/${topicTerms.length} question terms (${matchedTopicTerms.slice(0, 5).join(", ")}).`,
    });
  }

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
    multilingualEdgeScore =
      source.authorityTier === "official_registry"
        ? 7
        : source.authorityTier === "primary_filing"
          ? 5
          : 1;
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
  const hedgePenalty = hedgeConflict ? 15 : 0;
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
    ? baseUnitsToUsdc(entryState.judgementPotRemainingBaseUnits)
    : (market.judgmentPotUsdc ?? 0);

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
            potUsdc + (market.settlementPotUsdc ?? 0) * 0.35,
            (totalScore / 100) * entropy * (potUsdc > 0 ? 7.5 : 2.5),
          ).toFixed(2),
        );

  const hasConcreteSubstance =
    Boolean(source.calculationWorking) ||
    /\d+(\.\d+)?\s*(%|bps|pp|cm|°f|°c|seats|million|billion|bcf|mt|votes|deputies)/i.test(
      sourceBodyForRelevance,
    );
  const weakNeutralLive =
    source.isLiveFetched && source.direction === "neutral" && !hasConcreteSubstance;

  let verdict: GatekeeperDecision["verdict"] = "BLOCK";
  if (hardBlocks.length === 0) {
    if (totalScore >= approveThreshold && !hedgeConflict && !weakNeutralLive) {
      verdict = "APPROVE";
    } else if (
      totalScore >= reviewThreshold ||
      ((hedgeConflict || weakNeutralLive) && totalScore >= reviewThreshold - 5)
    ) {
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
