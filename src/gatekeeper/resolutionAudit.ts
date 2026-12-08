import type { CompetitionMarket } from "../types.js";

export interface ResolutionSpec {
  marketAddress: string;
  sourceAuthority: string | null;
  metric: string | null;
  threshold: number | null;
  inclusive: boolean;
  /** Effective latent threshold accounting for official rounding (e.g. IPCA 2-decimal >= 0.35 -> 0.345) */
  effectiveLatentThreshold: number | null;
  roundingRule: string;
  targetDate: string | null;
  timezone: string;
  stageType: "forecast" | "preliminary" | "final" | "unknown";
  traps: string[];
  ambiguousFields: string[];
  passed: boolean;
}

/**
 * Extracts and audits the exact resolution wording of a Delphi market before auto-submit.
 * Fail-closed: if required resolution fields are missing or ambiguous, `passed = false` (blocks auto-submit -> REVIEW).
 */
export function auditMarketResolutionSpec(market: CompetitionMarket): ResolutionSpec {
  const q = market.question ?? "";
  const rc = market.resolutionCriteria ?? "";
  const combined = `${q} ${rc} ${(market.dataSources ?? []).join(" ")}`;
  const lower = combined.toLowerCase();

  const traps: string[] = [];
  const ambiguousFields: string[] = [];

  // 1. Source authority
  let sourceAuthority: string | null = null;
  if (/nws|weather\.gov|daily climatological report/i.test(combined)) {
    sourceAuthority = "NWS Daily Climatological Report (KNYC / Central Park)";
    traps.push("Central Park NWS CLI uses Local Standard Time (LST / America/New_York); verify exact 24h min window.");
  } else if (/pegelonline|wsv/i.test(combined)) {
    sourceAuthority = "WSV PEGELONLINE (Rhine Kaub station 25700100, W)";
  } else if (/eia|gas storage/i.test(combined)) {
    sourceAuthority = "EIA Weekly Natural Gas Storage Report";
    traps.push("EIA week-ending date (Friday) differs from release date (following Thursday 10:30 ET).");
  } else if (/usdm|drought monitor/i.test(combined)) {
    sourceAuthority = "U.S. Drought Monitor (NDMC)";
    traps.push("USDM map valid Tuesday date differs from Thursday 8:30 ET release date.");
  } else if (/sejm\.gov\.pl|sejm/i.test(combined)) {
    sourceAuthority = "Sejm RP Official Legislative API (sejm.gov.pl)";
    traps.push("1st-reading opposition rejection motions are NOT final 3rd-reading passage votes.");
  } else if (/ibge|ipca/i.test(combined)) {
    sourceAuthority = "IBGE Official Monthly IPCA Release";
    traps.push("IBGE reports IPCA to 2 decimal places: >= 0.35% resolves YES if latent MoM >= 0.345%.");
  } else if (/wikipedia|siteinfo/i.test(combined)) {
    sourceAuthority = "Wikimedia Siteinfo API (en.wikipedia.org articles)";
    traps.push("Confirm siteinfo `statistics.articles` (content pages), not total pages.");
  } else if (/github\.com\/oven-sh\/bun|oven-sh\/bun/i.test(combined)) {
    sourceAuthority = "GitHub Releases (oven-sh/bun)";
    traps.push("Verify whether a later major/minor tag satisfies `bun-v1.4.6 or later` and exclude prereleases/drafts.");
  } else if (/nodejs\.org\/dist\/index\.json/i.test(combined)) {
    sourceAuthority = "Node.js Official Release Index (nodejs.org/dist/index.json)";
  } else if (/go\.dev\/doc\/devel\/release/i.test(combined)) {
    sourceAuthority = "Go Official Release History (go.dev/doc/devel/release)";
  } else if (/datatracker\.ietf\.org|draft-/i.test(combined)) {
    sourceAuthority = "IETF Datatracker (IESG Ballot)";
  } else if (/destatis|vpi/i.test(combined)) {
    sourceAuthority = "Destatis Preliminary German CPI (VPI)";
  } else if (/fide\.com|fide world championship/i.test(combined)) {
    sourceAuthority = "FIDE Official World Championship Standings (fide.com)";
  } else if (/formula1\.com|abu dhabi gp/i.test(combined)) {
    sourceAuthority = "Formula 1 Official Standings (formula1.com)";
  } else if ((market.dataSources ?? []).length > 0) {
    sourceAuthority = market.dataSources![0]!;
  } else {
    ambiguousFields.push("sourceAuthority");
  }

  // 2. Metric
  let metric: string | null = null;
  if (/minimum temperature/i.test(combined)) metric = "daily_minimum_temperature_F";
  else if (/water level/i.test(combined)) metric = "water_level_W_cm";
  else if (/severe drought|d2\+/i.test(combined)) metric = "drought_D2_plus_area_pct";
  else if (/net withdrawal|gas storage/i.test(combined)) metric = "lower48_net_withdrawal_bcf";
  else if (/ipca/i.test(combined)) metric = "ipca_monthly_change_pct";
  else if (/cpi|vpi|inflation/i.test(combined)) metric = "cpi_annual_rate_pct";
  else if (/deputies vote in favor/i.test(combined)) metric = "sejm_third_reading_yes_votes";
  else if (/articles/i.test(combined)) metric = "wikipedia_siteinfo_articles_count";
  else if (/release|v\d+\.\d+|go \d+\.\d+/i.test(combined)) metric = "official_stable_release_published";
  else if (/discuss/i.test(combined)) metric = "iesg_discuss_recorded";
  else if (/points|tiebreak/i.test(combined)) metric = "fide_match_score_points";
  else if (/standings|finish ahead/i.test(combined)) metric = "f1_championship_standings_rank";
  else ambiguousFields.push("metric");

  // 3. Threshold + inclusive/exclusive + rounding
  const numMatch =
    q.match(/(?:≥|>=|at least|above|more than|under|≤|<=)?\s*([\d,]+(?:\.\d+)?)\s*(?:°?\s*F|cm|%|Bcf|deputies|articles|points)/i) ??
    q.match(/v(\d+\.\d+\.\d+)/i);
  let threshold: number | null = null;
  if (numMatch && numMatch[1]) {
    const cleaned = Number(numMatch[1].replace(/,/g, ""));
    if (Number.isFinite(cleaned)) threshold = cleaned;
  }
  const isLowerBound =
    !/\b(?:below|under|less\s+than|lower\s+than|at\s+most|or\s+lower)\b|<|<=|≤/i.test(q);
  const inclusive =
    !/\b(?:strictly\s+more|strictly\s+less|above|below|under|strictly)\b|[<>](?!=)/i.test(q) ||
    /≥|>=|≤|<=|at\s+least|at\s+most|or\s+higher|or\s+lower|or\s+later|or\s+more/i.test(q);
  // Rounding half-step sign:
  //   >= X (inclusive lower bound) -> X - halfStep;  > X (strict lower bound) -> X + halfStep
  //   <= X (inclusive upper bound) -> X + halfStep;  < X (strict upper bound) -> X - halfStep
  const roundSign = isLowerBound ? (inclusive ? -1 : 1) : inclusive ? 1 : -1;

  let roundingRule = "exact_reported_value";
  let effectiveLatentThreshold = threshold;
  if (lower.includes("ipca") && threshold !== null) {
    roundingRule = "2_decimal_round_half_up";
    effectiveLatentThreshold = Number((threshold + roundSign * 0.005).toFixed(3));
  } else if (lower.includes("minimum temperature") && threshold !== null) {
    roundingRule = "nearest_integer_degree_F_CLI";
    effectiveLatentThreshold = Number((threshold + roundSign * 0.5).toFixed(2));
  } else if (lower.includes("cpi") && threshold !== null) {
    roundingRule = "1_decimal_official_print";
    effectiveLatentThreshold = Number((threshold + roundSign * 0.05).toFixed(3));
  }

  // 4. Target date & timezone
  const MONTH_MAP: Record<string, string> = {
    jan: "01",
    january: "01",
    feb: "02",
    february: "02",
    mar: "03",
    march: "03",
    apr: "04",
    april: "04",
    may: "05",
    jun: "06",
    june: "06",
    jul: "07",
    july: "07",
    aug: "08",
    august: "08",
    sep: "09",
    sept: "09",
    september: "09",
    oct: "10",
    october: "10",
    nov: "11",
    november: "11",
    dec: "12",
    december: "12",
  };
  const dateMatch =
    q.match(/\b(202\d-\d{2}-\d{2})\b/) ??
    q.match(
      /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(\d{1,2}),?\s*(202\d)\b/i,
    );
  let targetDate: string | null = null;
  if (dateMatch) {
    if (dateMatch[0]!.includes("-")) {
      targetDate = dateMatch[1]!;
    } else {
      const mm = MONTH_MAP[dateMatch[1]!.toLowerCase()];
      if (mm) targetDate = `${dateMatch[3]}-${mm}-${String(Number(dateMatch[2])).padStart(2, "0")}`;
    }
  } else if (market.closeAt && Number.isFinite(Date.parse(market.closeAt))) {
    targetDate = market.closeAt.slice(0, 10);
  } else {
    ambiguousFields.push("targetDate");
  }

  let timezone = "UTC";
  if (/central park|nyc|nws/i.test(combined)) timezone = "America/New_York";
  else if (/sejm|destatis|kaub|bundestag|parlament\.ch/i.test(combined)) timezone = "Europe/Berlin";
  else if (/kst|korean/i.test(combined)) timezone = "Asia/Seoul";
  else if (/jst|japan/i.test(combined)) timezone = "Asia/Tokyo";
  else if (/ibge|brazil/i.test(combined)) timezone = "America/Sao_Paulo";

  // 5. Stage type
  let stageType: ResolutionSpec["stageType"] = "final";
  if (/preliminary|flash|first estimate|first-print/i.test(combined)) stageType = "preliminary";
  else if (/forecast/i.test(q)) stageType = "forecast";

  const passed = ambiguousFields.length === 0 && sourceAuthority !== null && metric !== null;

  return {
    marketAddress: market.address,
    sourceAuthority,
    metric,
    threshold,
    inclusive,
    effectiveLatentThreshold,
    roundingRule,
    targetDate,
    timezone,
    stageType,
    traps,
    ambiguousFields,
    passed,
  };
}
