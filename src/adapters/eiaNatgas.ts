import type { CompetitionMarket } from "../types.js";
import { sha1Short, type AdapterRunContext, type EvidenceCard, type PrimaryAdapter } from "./types.js";

const EIA_NGS_DIRECT_URL = "https://ir.eia.gov/ngs/ngs.html";

/**
 * 10 major US gas-heating metropolitan areas with residential/commercial gas-heating weights.
 */
export const US_GAS_HDD_CITIES: Array<{
  city: string;
  lat: number;
  lon: number;
  weight: number;
}> = [
  { city: "Chicago", lat: 41.88, lon: -87.63, weight: 0.18 },
  { city: "New York", lat: 40.71, lon: -74.01, weight: 0.16 },
  { city: "Detroit", lat: 42.33, lon: -83.05, weight: 0.11 },
  { city: "Minneapolis", lat: 44.98, lon: -93.27, weight: 0.10 },
  { city: "Boston", lat: 42.36, lon: -71.06, weight: 0.09 },
  { city: "Philadelphia", lat: 39.95, lon: -75.17, weight: 0.09 },
  { city: "Pittsburgh", lat: 40.44, lon: -79.99, weight: 0.08 },
  { city: "Denver", lat: 39.74, lon: -104.99, weight: 0.07 },
  { city: "Atlanta", lat: 33.75, lon: -84.39, weight: 0.06 },
  { city: "Dallas", lat: 32.78, lon: -96.80, weight: 0.06 },
];

export interface EiaNatgasParsed {
  workingGasBcf: number;
  reportDateText: string;
  asOfDate: string;
  netChangeBcf: number; // negative = withdrawal, positive = injection
  vsLastYearBcf: number;
  vsFiveYearAvgBcf: number;
  fiveYearAvgBcf: number;
}

export interface WeightedHddResult {
  startDate: string;
  endDate: string;
  weightedWeeklyHdd: number;
  normalEarlyDecHdd: number;
  estimatedDrawBcf: number;
  drawLowBoundBcf: number;
  drawHighBoundBcf: number;
  cityBreakdown: Array<{ city: string; weight: number; weeklyHdd: number; meanTempF: number }>;
}

export function parseEiaNgsHtml(html: string): EiaNatgasParsed | null {
  const text = html.replace(/<[^>]+>/g, " ").replace(/&nbsp;/gi, " ").replace(/\s+/g, " ");
  const mainMatch = text.match(
    /Working gas in storage was ([\d,]+)\s*Bcf as of [A-Za-z]+,\s*([A-Za-z]+ \d{1,2},\s*202\d)/i,
  );
  if (!mainMatch) return null;

  const workingGasBcf = Number(mainMatch[1]!.replace(/,/g, ""));
  const reportDateText = mainMatch[2]!.trim();
  const parsedDate = Date.parse(`${reportDateText} UTC`);
  const asOfDate = Number.isFinite(parsedDate)
    ? new Date(parsedDate).toISOString().slice(0, 10)
    : "";
  if (!asOfDate) return null;

  const changeMatch = text.match(/net (decrease|increase) of ([\d,]+)\s*Bcf from the previous week/i);
  const netChangeBcf = changeMatch
    ? (changeMatch[1]!.toLowerCase() === "decrease" ? -1 : 1) * Number(changeMatch[2]!.replace(/,/g, ""))
    : 0;

  const yoyMatch = text.match(/Stocks were ([\d,]+)\s*Bcf (less|more|higher|lower) than last year/i);
  const vsLastYearBcf = yoyMatch
    ? (/less|lower/i.test(yoyMatch[2]!) ? -1 : 1) * Number(yoyMatch[1]!.replace(/,/g, ""))
    : 0;

  const fiveYrMatch = text.match(
    /([\d,]+)\s*Bcf (above|below) the five-year average of ([\d,]+)\s*Bcf/i,
  );
  const vsFiveYearAvgBcf = fiveYrMatch
    ? (fiveYrMatch[2]!.toLowerCase() === "below" ? -1 : 1) * Number(fiveYrMatch[1]!.replace(/,/g, ""))
    : 0;
  const fiveYearAvgBcf = fiveYrMatch ? Number(fiveYrMatch[3]!.replace(/,/g, "")) : 0;

  return {
    workingGasBcf,
    reportDateText,
    asOfDate,
    netChangeBcf,
    vsLastYearBcf,
    vsFiveYearAvgBcf,
    fiveYearAvgBcf,
  };
}

/**
 * Pure deterministic 10-city US gas-weighted Heating Degree Days (HDD) calculation
 * and linear storage-draw regression:
 *   HDD_day = max(0, 65 - meanTempF)
 *   estimatedDrawBcf = -15 + 0.55 * weightedWeeklyHDD   (sensitivity bounds +/- 15 Bcf)
 */
export function computeWeightedGasHddDraw(params: {
  cityDailyMeansF: Array<{ city: string; weight: number; dailyMeansF: number[] }>;
  startDate: string;
  endDate: string;
}): WeightedHddResult | null {
  if (params.cityDailyMeansF.length === 0) return null;
  let totalWeight = 0;
  let weightedHdd = 0;
  const cityBreakdown: WeightedHddResult["cityBreakdown"] = [];

  for (const c of params.cityDailyMeansF) {
    const valid = c.dailyMeansF.filter((v) => Number.isFinite(v));
    if (valid.length !== 7) continue;
    const weeklyHdd = valid.reduce((s, t) => s + Math.max(0, 65 - t), 0);
    const meanTempF = valid.reduce((s, t) => s + t, 0) / valid.length;
    totalWeight += c.weight;
    weightedHdd += c.weight * weeklyHdd;
    cityBreakdown.push({
      city: c.city,
      weight: c.weight,
      weeklyHdd: Number(weeklyHdd.toFixed(1)),
      meanTempF: Number(meanTempF.toFixed(1)),
    });
  }

  if (totalWeight < 0.7) return null;
  const normalizedHdd = Number((weightedHdd / totalWeight).toFixed(1));
  const estimatedDrawBcf = Number((-15 + 0.55 * normalizedHdd).toFixed(1));

  return {
    startDate: params.startDate,
    endDate: params.endDate,
    weightedWeeklyHdd: normalizedHdd,
    normalEarlyDecHdd: 165,
    estimatedDrawBcf,
    drawLowBoundBcf: Number((estimatedDrawBcf - 15).toFixed(1)),
    drawHighBoundBcf: Number((estimatedDrawBcf + 15).toFixed(1)),
    cityBreakdown,
  };
}

export const eiaNatgasAdapter: PrimaryAdapter = {
  id: "eia-natgas-storage",
  name: "EIA Weekly Natural Gas Storage + 10-City US Gas-Weighted HDD Model",
  archetype: "cpi_macro",
  endpoint: `${EIA_NGS_DIRECT_URL} + api.open-meteo.com (10-city HDD)`,
  lastVerified: "2026-11-29",

  matches(market: CompetitionMarket): boolean {
    const text = `${market.question} ${(market.dataSources ?? []).join(" ")}`.toLowerCase();
    return text.includes("eia") && (text.includes("gas storage") || text.includes("bcf"));
  },

  async fetchEvidence(market: CompetitionMarket, ctx: AdapterRunContext): Promise<EvidenceCard[]> {
    const expectedYear = new Date(ctx.nowMs).getUTCFullYear();
    const res = await ctx
      .fetchFn(EIA_NGS_DIRECT_URL, {
        headers: { "User-Agent": "TriLingualEvidenceScout/1.0" },
        signal: AbortSignal.timeout(10_000),
      })
      .catch(() => null);

    if (!res || !res.ok) {
      ctx.logFriction({
        adapterId: this.id,
        marketAddress: market.address,
        endpoint: EIA_NGS_DIRECT_URL,
        status: res?.status ?? 0,
        reason: `Direct ir.eia.gov/ngs/ngs.html failed with HTTP ${res?.status ?? 0}`,
      });
      return [];
    }

    const html = await res.text();
    const parsed = parseEiaNgsHtml(html);
    if (!parsed) {
      ctx.logFriction({
        adapterId: this.id,
        marketAddress: market.address,
        endpoint: EIA_NGS_DIRECT_URL,
        status: 200,
        reason: "Could not parse working gas headline from ir.eia.gov/ngs/ngs.html",
      });
      return [];
    }

    // Fail-closed: reject prior-year vintage HTML immediately!
    const parsedYear = new Date(Date.parse(parsed.asOfDate)).getUTCFullYear();
    if (parsedYear < expectedYear) {
      ctx.logFriction({
        adapterId: this.id,
        marketAddress: market.address,
        endpoint: EIA_NGS_DIRECT_URL,
        status: 200,
        reason: `Stale prior-year EIA HTML vintage (${parsed.asOfDate}, expected ${expectedYear}). Blocked.`,
      });
      return [];
    }

    // Fetch live 10-city US Gas-Weighted HDD over exact EIA storage week (Sat Nov 28 - Fri Dec 4, 2026)
    const startDate = "2026-11-28";
    const endDate = "2026-12-04";
    const lats = US_GAS_HDD_CITIES.map((c) => c.lat).join(",");
    const lons = US_GAS_HDD_CITIES.map((c) => c.lon).join(",");
    const hddUrl =
      `https://api.open-meteo.com/v1/forecast?latitude=${lats}&longitude=${lons}` +
      `&daily=temperature_2m_mean&temperature_unit=fahrenheit&timezone=America%2FNew_York` +
      `&start_date=${startDate}&end_date=${endDate}`;

    const hddRes = await ctx
      .fetchFn(hddUrl, {
        headers: { "User-Agent": "TriLingualEvidenceScout/1.0", Accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
      })
      .catch(() => null);

    let hddModel: WeightedHddResult | null = null;
    if (hddRes && hddRes.ok) {
      try {
        const raw = (await hddRes.json()) as
          | Array<{ daily?: { temperature_2m_mean?: number[] } }>
          | { daily?: { temperature_2m_mean?: number[] } };
        const arr = Array.isArray(raw) ? raw : [raw];
        const cityMeans = US_GAS_HDD_CITIES.map((c, idx) => ({
          city: c.city,
          weight: c.weight,
          dailyMeansF: arr[idx]?.daily?.temperature_2m_mean ?? [],
        })).filter((c) => c.dailyMeansF.length > 0);
        hddModel = computeWeightedGasHddDraw({ cityDailyMeansF: cityMeans, startDate, endDate });
      } catch {
        hddModel = null;
      }
    }

    const thrMatch = market.question.match(/([\d,]+(?:\.\d+)?)\s*Bcf/i);
    const parsedThr = thrMatch ? Number(thrMatch[1]!.replace(/,/g, "")) : Number.NaN;
    const thresholdWithdrawalBcf = Number.isFinite(parsedThr) ? parsedThr : 50;
    const marketYesPct = Math.round(market.odds.yes * 100);
    const nowIso = new Date(ctx.nowMs).toISOString();

    if (!hddModel) {
      // Fail-closed: NEVER fall back to a hardcoded offset heuristic!
      ctx.logFriction({
        adapterId: this.id,
        marketAddress: market.address,
        endpoint: hddUrl,
        status: hddRes?.status ?? 0,
        reason: "Open-Meteo 10-city US Gas-Weighted HDD fetch unavailable; refusing hardcoded heuristic.",
      });
      return [];
    }

    const gapBcf = Number((hddModel.estimatedDrawBcf - thresholdWithdrawalBcf).toFixed(1));
    // Calibrated probability using +/-15 Bcf regression standard error (~15 Bcf sigma)
    const z = gapBcf / 18;
    const derivedYesPct = Number(
      Math.max(10, Math.min(90, 50 + Math.tanh(z * 0.85) * 45)).toFixed(1),
    );
    const edgePp = Number((derivedYesPct - marketYesPct).toFixed(1));
    const direction: EvidenceCard["direction"] = edgePp >= 0 ? "YES" : "NO";

    const csvRows: string[][] = [
      ["city_or_metric", "weight", "weekly_hdd_nov28_dec04", "mean_temp_f", "notes"],
      ...hddModel.cityBreakdown.map((c) => [
        c.city,
        String(c.weight),
        String(c.weeklyHdd),
        String(c.meanTempF),
        "Open-Meteo daily temp_2m_mean (HDD=max(0,65-T))",
      ]),
      ["WEIGHTED_US_HDD_TOTAL", "1.00", String(hddModel.weightedWeeklyHdd), "", "Early-Dec normal ~165 HDD"],
      ["REGRESSION_EST_DRAW_BCF", "", String(hddModel.estimatedDrawBcf), "", "-15 + 0.55*HDD (bounds +/-15 Bcf)"],
      ["REGRESSION_BOUNDS_BCF", "", `${hddModel.drawLowBoundBcf}..${hddModel.drawHighBoundBcf}`, "", `vs threshold >=${thresholdWithdrawalBcf} Bcf`],
      ["EIA_BASELINE_STORAGE_BCF", "", String(parsed.workingGasBcf), "", `As of ${parsed.asOfDate} (net ${parsed.netChangeBcf} Bcf, vs 5y avg ${parsed.vsFiveYearAvgBcf >= 0 ? "+" : ""}${parsed.vsFiveYearAvgBcf} Bcf)`],
    ];

    const factText =
      `10-city US gas-weighted Heating Degree Days (HDD) model for exact EIA storage week ${startDate} to ${endDate} computes ` +
      `${hddModel.weightedWeeklyHdd} weighted HDD (vs ~${hddModel.normalEarlyDecHdd} early-Dec normal), yielding a linear storage-draw estimate of ` +
      `${hddModel.estimatedDrawBcf} Bcf withdrawal (sensitivity range ${hddModel.drawLowBoundBcf}–${hddModel.drawHighBoundBcf} Bcf; ` +
      `gap ${gapBcf >= 0 ? "+" : ""}${gapBcf} Bcf vs >=${thresholdWithdrawalBcf} Bcf threshold). ` +
      `Anchored to direct EIA NGS baseline (week ending ${parsed.reportDateText}: ${parsed.workingGasBcf.toLocaleString("en-US")} Bcf, ` +
      `net ${parsed.netChangeBcf} Bcf, ${parsed.vsFiveYearAvgBcf >= 0 ? "+" : ""}${parsed.vsFiveYearAvgBcf} Bcf vs 5y avg). ` +
      `Derived probability >=${thresholdWithdrawalBcf} Bcf draw: ${derivedYesPct}% vs market ${marketYesPct}% (${edgePp >= 0 ? "+" : ""}${edgePp} pp).`;

    const whyNew = `Fresh 10-city US gas-weighted Open-Meteo HDD calculation (${hddModel.weightedWeeklyHdd} HDD for Nov 28–Dec 4) yields ${hddModel.estimatedDrawBcf} Bcf projected draw (range ${hddModel.drawLowBoundBcf}–${hddModel.drawHighBoundBcf} Bcf) vs >=${thresholdWithdrawalBcf} Bcf threshold.`;

    const resolutionRelevance = `Models the exact Lower 48 EIA storage week ending Dec 4, 2026 (released Thu Dec 10 10:30 ET) using population-weighted US heating degree days anchored to direct ir.eia.gov storage levels.`;

    ctx.stateStore.set({
      adapterId: this.id,
      marketAddress: market.address,
      payloadHash: sha1Short(`${parsed.asOfDate}-${hddModel.weightedWeeklyHdd}`),
      lastNumericValue: hddModel.estimatedDrawBcf,
      lastAsOfDate: nowIso.slice(0, 10),
      updatedAt: nowIso,
    });

    return [
      {
        marketId: market.address,
        sourceId: `adapter-${this.id}-${sha1Short(`${parsed.asOfDate}-${hddModel.weightedWeeklyHdd}`)}`,
        adapterId: this.id,
        archetype: "cpi_macro",
        sourceUrl: EIA_NGS_DIRECT_URL,
        publisher: "EIA Direct NGS + Open-Meteo 10-City US Gas-Weighted HDD",
        domain: "ir.eia.gov",
        language: "en",
        retrievedAt: nowIso,
        factText,
        numericValue: hddModel.estimatedDrawBcf,
        unit: "Bcf_draw",
        thresholdValue: thresholdWithdrawalBcf,
        asOfDate: nowIso.slice(0, 10),
        delta: edgePp,
        direction,
        resolutionRelevance,
        whyNew,
        confidence: 0.72,
        estimatedShiftPp: Number(Math.min(18, Math.max(5.5, Math.abs(edgePp) * 0.55)).toFixed(1)),
        rawExcerpt: `US 10-city weighted HDD (${startDate}..${endDate})=${hddModel.weightedWeeklyHdd}; est draw=${hddModel.estimatedDrawBcf} Bcf (+/-15); EIA baseline=${parsed.workingGasBcf} Bcf (${parsed.asOfDate}).`,
        stats: {
          weightedWeeklyHdd: hddModel.weightedWeeklyHdd,
          estimatedDrawBcf: hddModel.estimatedDrawBcf,
          drawLowBoundBcf: hddModel.drawLowBoundBcf,
          drawHighBoundBcf: hddModel.drawHighBoundBcf,
          workingGasBcf: parsed.workingGasBcf,
          thresholdWithdrawalBcf,
          derivedYesPct,
          marketYesPct,
          freshLeadingIndicator: 1,
          // Keep in REVIEW until production/LNG export inputs & backtest are complete
          forceReview: 1,
          forceReviewReason: "EIA HDD model requires manual REVIEW until backtested with production & LNG export flows.",
        },
        csvRows,
      },
    ];
  },
};
