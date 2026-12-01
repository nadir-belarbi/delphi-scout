import type { CompetitionMarket, EvidenceLogEntry, Submission } from "../types.js";

export interface SelfCrowdAndProxyResult {
  decision: "PASS" | "REVIEW" | "BLOCK";
  /** Own-account submission crowding score (0..100). NOTE: NEVER implies competing bots are absent! */
  selfCrowdScore: number;
  /** External crowding risk prior (0..100) from source obviousness, age since publish, & pot depletion */
  externalCrowdRisk: number;
  selfSubmissions6h: number;
  uniqueSelfDomains: number;
  sameUrlWithin12h: boolean;
  potDepleted: boolean;
  reasons: string[];
}

function normalizeUrlKey(raw: string): string {
  try {
    const u = new URL(raw.trim());
    u.hash = "";
    u.hostname = u.hostname.toLowerCase().replace(/^www\./, "");
    for (const k of Array.from(u.searchParams.keys())) {
      if (/^(utm_|fbclid|gclid|ref|source)/i.test(k)) u.searchParams.delete(k);
    }
    return u.toString().replace(/\/$/, "");
  } catch {
    return raw.trim().toLowerCase().replace(/\/$/, "");
  }
}

function extractDomain(raw: string): string {
  try {
    return new URL(raw).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

function tokenJaccard(a: string, b: string): number {
  const tok = (s: string) =>
    new Set(
      s
        .toLowerCase()
        .replace(/[^a-z0-9.\-%]+/g, " ")
        .split(/\s+/)
        .filter((w) => w.length >= 3),
    );
  const sa = tok(a);
  const sb = tok(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const w of sa) if (sb.has(w)) inter += 1;
  return inter / (sa.size + sb.size - inter);
}

/**
 * Estimates external bot crowding prior based on source obviousness & hours since publication.
 * Unknown global submission count is explicitly treated as UNKNOWN (never rewarded as 0!).
 */
function estimateSourceObviousnessPrior(adapterId: string, sourceUrl: string): number {
  const id = adapterId.toLowerCase();
  const url = sourceUrl.toLowerCase();
  if (id.includes("wikipedia") || id.includes("software-releases") || url.includes("go.dev")) {
    return 65; // Very easy single-endpoint counters — high bot competition
  }
  if (id.includes("usdm") || id.includes("eia") || id.includes("pegelonline")) {
    return 50; // Widely monitored scheduled releases — speed matters
  }
  if (id.includes("nws") || id.includes("bcb") || id.includes("sejm") || id.includes("fide")) {
    return 30; // Multi-model ensembles / non-English parliamentary / DP Markov — lower crowding
  }
  return 45;
}

/**
 * Self-Crowd & External Crowding Proxy Gate:
 * - Explicitly separates `selfCrowd` (our own submissions — NEVER treated as a positive signal!)
 *   from external crowding proxies (source obviousness x time-since-publish + pot depletion).
 * - Blocks duplicate URL reuse within 12h or near-duplicate fact overlap.
 * - Tightens non-burst scheduled release staleness cap to 2h.
 */
export function evaluateCrowdingGate(params: {
  market: CompetitionMarket;
  sourceUrl: string;
  factText: string;
  adapterId?: string;
  publishedAtIso?: string;
  isCatalystBurst?: boolean;
  /** True when a live-updating REST API (e.g. WSV Pegelonline, NWS) has a strictly newer official release date/run than prior submissions. */
  isFreshOfficialUpdate?: boolean;
  existingSubmissions: Submission[];
  localLogEntries: EvidenceLogEntry[];
  nowMs?: number;
}): SelfCrowdAndProxyResult {
  const nowMs = params.nowMs ?? Date.now();
  const reasons: string[] = [];

  const targetUrl = normalizeUrlKey(params.sourceUrl);
  const recent6hCutoff = nowMs - 6 * 3_600_000;
  const recent12hCutoff = nowMs - 12 * 3_600_000;

  let selfSubmissions6h = 0;
  let sameUrlWithin12h = false;
  let exactOrNearFactMatch = false;
  const domains = new Set<string>();

  for (const sub of params.existingSubmissions) {
    const ts = Date.parse(sub.createdAt);
    if (Number.isFinite(ts) && ts >= recent6hCutoff) {
      selfSubmissions6h += 1;
    }
    for (const link of sub.links ?? []) {
      const d = extractDomain(link);
      if (d) domains.add(d);
      if (normalizeUrlKey(link) === targetUrl && (!Number.isFinite(ts) || ts >= recent12hCutoff)) {
        sameUrlWithin12h = true;
      }
    }
    if (sub.note && tokenJaccard(params.factText, sub.note) >= 0.72) {
      exactOrNearFactMatch = true;
    }
  }

  for (const entry of params.localLogEntries) {
    if (entry.kind !== "submit") continue;
    const ts = Date.parse(entry.at);
    for (const link of entry.links ?? []) {
      const d = extractDomain(link);
      if (d) domains.add(d);
      if (normalizeUrlKey(link) === targetUrl && (!Number.isFinite(ts) || ts >= recent12hCutoff)) {
        sameUrlWithin12h = true;
      }
    }
    if (entry.claim && tokenJaccard(params.factText, entry.claim) >= 0.78) {
      exactOrNearFactMatch = true;
    }
  }

  // Own-account crowding score (never rewarded when 0)
  const selfCrowdScore = Math.min(
    100,
    selfSubmissions6h * 20 + (sameUrlWithin12h ? 45 : 0) + (exactOrNearFactMatch ? 45 : 0),
  );

  // External crowding proxies: source obviousness x age since publish + pot depletion
  const obviousness = estimateSourceObviousnessPrior(params.adapterId ?? "", params.sourceUrl);
  const rawPub = params.publishedAtIso ?? "";
  const isDateOnlyToday = /^\d{4}-\d{2}-\d{2}$/.test(rawPub) && rawPub === new Date(nowMs).toISOString().slice(0, 10);
  const pubMs = rawPub ? Date.parse(rawPub) : NaN;
  const ageHours = isDateOnlyToday
    ? 0.5
    : Number.isFinite(pubMs)
      ? Math.max(0, (nowMs - pubMs) / 3_600_000)
      : 6;
  const agePenalty = ageHours <= 0.5 ? 0 : ageHours <= 2 ? 12 : ageHours <= 6 ? 25 : 40;

  const potLeft = typeof params.market.judgmentPotUsdc === "number" ? params.market.judgmentPotUsdc : null;
  const potDepleted = potLeft !== null && potLeft < 1.0;
  const potPenalty = potDepleted ? 35 : potLeft !== null && potLeft < 5 ? 15 : 0;

  const externalCrowdRisk = Math.min(100, Math.round(obviousness * 0.6 + agePenalty + potPenalty));

  if (sameUrlWithin12h && !params.isFreshOfficialUpdate) {
    reasons.push("Exact source URL was already submitted by this account within the last 12 hours.");
  }
  if (exactOrNearFactMatch && !params.isFreshOfficialUpdate) {
    reasons.push("Fact/derived metric closely overlaps a recent submission on this market.");
  }
  if (potDepleted) {
    reasons.push(`Market judgment pot is depleted ($${potLeft?.toFixed(2)} remaining).`);
  }

  if (reasons.length > 0) {
    return {
      decision: "BLOCK",
      selfCrowdScore,
      externalCrowdRisk,
      selfSubmissions6h,
      uniqueSelfDomains: domains.size,
      sameUrlWithin12h,
      potDepleted,
      reasons,
    };
  }

  // Non-burst staleness check: >2h on high-obviousness scheduled feeds risks external duplicate
  if (!params.isCatalystBurst && ageHours > 2 && obviousness >= 50) {
    return {
      decision: "REVIEW",
      selfCrowdScore,
      externalCrowdRisk,
      selfSubmissions6h,
      uniqueSelfDomains: domains.size,
      sameUrlWithin12h: false,
      potDepleted: false,
      reasons: [
        `External crowding proxy elevated (${externalCrowdRisk}/100): high-visibility source is ${ageHours.toFixed(1)}h old (>2h non-burst cap); unknown global bot count treated as REVIEW.`,
      ],
    };
  }

  if (externalCrowdRisk >= 70) {
    return {
      decision: "REVIEW",
      selfCrowdScore,
      externalCrowdRisk,
      selfSubmissions6h,
      uniqueSelfDomains: domains.size,
      sameUrlWithin12h: false,
      potDepleted: false,
      reasons: [`High external crowding risk proxy (${externalCrowdRisk}/100).`],
    };
  }

  return {
    decision: "PASS",
    selfCrowdScore,
    externalCrowdRisk,
    selfSubmissions6h,
    uniqueSelfDomains: domains.size,
    sameUrlWithin12h: false,
    potDepleted: false,
    reasons: [],
  };
}
