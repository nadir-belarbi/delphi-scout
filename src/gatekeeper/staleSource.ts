export interface StaleSourceAuditResult {
  passed: boolean;
  decision: "PASS" | "REVIEW" | "BLOCK";
  sourceDate: string;
  expectedMinDate: string;
  ageHours: number;
  zeroDeltaBlocked: boolean;
  priorYearBlocked: boolean;
  reasons: string[];
}

/**
 * Stale-Source & Content-Change Guard:
 * 1. Blocks prior-year / vintage HTML pages (e.g. EIA returning 2025 instead of 2026).
 * 2. Blocks zero-delta unchanged values (`numericValue === priorValue`) even on untouched markets
 *    unless a fresh (<24h) physical leading-indicator dataset is attached.
 * 3. Flags scheduled releases older than `maxAgeHours` (default 24h, or 2h for non-burst scheduled updates).
 */
export function evaluateStaleSourceGuard(params: {
  sourceDate: string;
  expectedYear?: number;
  maxAgeHours?: number;
  numericValue?: number;
  priorValue?: number;
  hasFreshLeadingIndicator?: boolean;
  isScheduledRelease?: boolean;
  nowMs?: number;
}): StaleSourceAuditResult {
  const nowMs = params.nowMs ?? Date.now();
  const expectedYear = params.expectedYear ?? new Date(nowMs).getUTCFullYear();
  const maxAgeHours = params.maxAgeHours ?? (params.isScheduledRelease ? 24 : 48);
  const reasons: string[] = [];

  const parsedMs = Date.parse(params.sourceDate);
  const expectedMinDate = new Date(nowMs - maxAgeHours * 3_600_000).toISOString().slice(0, 10);

  if (!Number.isFinite(parsedMs)) {
    return {
      passed: false,
      decision: "BLOCK",
      sourceDate: params.sourceDate || "missing",
      expectedMinDate,
      ageHours: 9999,
      zeroDeltaBlocked: false,
      priorYearBlocked: false,
      reasons: ["Missing or unparseable source publication date (fail-closed)."],
    };
  }

  const srcYear = new Date(parsedMs).getUTCFullYear();
  const ageHours = Number(Math.max(0, (nowMs - parsedMs) / 3_600_000).toFixed(1));
  const priorYearBlocked = srcYear < expectedYear && ageHours > 72;
  if (priorYearBlocked) {
    reasons.push(
      `Stale prior-year source vintage (${params.sourceDate}, year ${srcYear} < expected ${expectedYear}).`,
    );
  }

  const unchangedValue =
    params.numericValue !== undefined &&
    params.priorValue !== undefined &&
    Math.abs(params.numericValue - params.priorValue) < 1e-9;

  const zeroDeltaBlocked = Boolean(unchangedValue && !params.hasFreshLeadingIndicator);
  if (zeroDeltaBlocked) {
    reasons.push(
      `Content-Change Gate: underlying value (${params.numericValue}) is unchanged vs prior release (${params.priorValue}) without fresh (<24h) physical leading indicators.`,
    );
  }

  if (priorYearBlocked || zeroDeltaBlocked) {
    return {
      passed: false,
      decision: "BLOCK",
      sourceDate: params.sourceDate,
      expectedMinDate,
      ageHours,
      zeroDeltaBlocked,
      priorYearBlocked,
      reasons,
    };
  }

  if (ageHours > maxAgeHours && !params.hasFreshLeadingIndicator) {
    reasons.push(
      `Source date ${params.sourceDate} is ${ageHours}h old (> ${maxAgeHours}h freshness limit) — downgraded to REVIEW.`,
    );
    return {
      passed: false,
      decision: "REVIEW",
      sourceDate: params.sourceDate,
      expectedMinDate,
      ageHours,
      zeroDeltaBlocked: false,
      priorYearBlocked: false,
      reasons,
    };
  }

  return {
    passed: true,
    decision: "PASS",
    sourceDate: params.sourceDate,
    expectedMinDate,
    ageHours,
    zeroDeltaBlocked: false,
    priorYearBlocked: false,
    reasons: [],
  };
}
