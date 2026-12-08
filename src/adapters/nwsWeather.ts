import type { CompetitionMarket } from "../types.js";
import { sha1Short, type AdapterRunContext, type EvidenceCard, type PrimaryAdapter } from "./types.js";

const NWS_NYC_FORECAST_URL = "https://api.weather.gov/gridpoints/OKX/34,38/forecast";
const OPEN_METEO_ENSEMBLE_URL =
  "https://ensemble-api.open-meteo.com/v1/ensemble?latitude=40.7789&longitude=-73.9692&hourly=temperature_2m,temperature_2m_min&models=ecmwf_ifs025,gfs_seamless&timezone=America%2FNew_York&temperature_unit=fahrenheit&forecast_days=14";

/**
 * Seasonal station-specific KNYC (Central Park ASOS) daily-minimum bias lookup (°F).
 * Gridded NWP 1h/3h snapshots run warmer than 24h ASOS CLI lows more strongly in winter radiative nights.
 */
export function getSeasonalKnycBiasF(month1To12: number): number {
  if (month1To12 === 12 || month1To12 === 1 || month1To12 === 2) return -1.0;
  if (month1To12 === 11 || month1To12 === 3) return -0.8;
  if (month1To12 === 4 || month1To12 === 5 || month1To12 === 9 || month1To12 === 10) return -0.6;
  return -0.4;
}

interface NwsPeriod {
  name: string;
  startTime: string;
  endTime: string;
  isDaytime: boolean;
  temperature: number;
  temperatureUnit: string;
  shortForecast?: string;
}

export interface EnsembleModelSummary {
  model: string;
  validMemberCount: number;
  droppedNullMembers: number;
  meanMinF: number;
  p10F: number;
  p50F: number;
  p90F: number;
  rawProbGeThresholdPct: number;
  calibratedProbGeThresholdPct: number;
  memberMinsF: number[];
}

export interface EnsembleExceedanceSummary {
  targetDate: string;
  firstEstTimestamp: string;
  lastEstTimestamp: string;
  thresholdF: number;
  seasonalBiasF: number;
  totalValidMembers: number;
  droppedNullMembers: number;
  /** Effective independent sample size accounting for intra-model correlation (< totalValidMembers). */
  effectiveSampleSize: number;
  models: EnsembleModelSummary[];
  combinedMeanMinF: number;
  combinedP10F: number;
  combinedP50F: number;
  combinedP90F: number;
  rawProbGeThresholdPct: number;
  calibratedProbGeThresholdPct: number;
  exceedanceLadder: Array<{ thresholdF: number; probGePct: number }>;
}

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.round(q * (sorted.length - 1))));
  return Number(sorted[idx]!.toFixed(1));
}

export function extractTempThresholdF(question: string): number | null {
  const m = question.match(/(\d+(?:\.\d+)?)\s*°?\s*F\b/i);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

const MONTH_NAME_TO_MM: Record<string, string> = {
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

export function extractMonthDayDate(question: string): string | null {
  const m = question.match(
    /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(\d{1,2}),?\s*(202\d)\b/i,
  );
  if (!m) return null;
  const mm = MONTH_NAME_TO_MM[m[1]!.toLowerCase()];
  if (!mm) return null;
  return `${m[3]}-${mm}-${String(Number(m[2])).padStart(2, "0")}`;
}

/**
 * Computes calibrated America/New_York daily minimum distribution across Open-Meteo ensemble members:
 * - Explicitly drops members with null/undefined/NaN values on the target date (e.g. GFS past Day 10).
 * - Applies seasonal station-specific KNYC ASOS bias + shrinkage toward climatology at longer lead times.
 * - Computes effective sample size `nEff` < raw member count (intra-model correlation rho ≈ 0.35).
 */
export function computeOpenMeteoEnsembleExceedance(params: {
  hourly: Record<string, unknown>;
  targetDate: string;
  thresholdF: number;
  leadDays?: number;
  seasonalBiasF?: number;
}): EnsembleExceedanceSummary | null {
  const times = Array.isArray(params.hourly.time) ? (params.hourly.time as string[]) : [];
  if (times.length === 0) return null;

  // Next local EST date string (YYYY-MM-DD) for preceding-interval `temperature_2m_min` at nextDayT00:00 (covers 21:00-24:00 of targetDate!)
  const nextDateMs = Date.parse(`${params.targetDate}T12:00:00Z`) + 24 * 3_600_000;
  const nextDate = Number.isFinite(nextDateMs)
    ? new Date(nextDateMs).toISOString().slice(0, 10)
    : "";

  // Instantaneous `temperature_2m`: strictly targetDate 00:00..23:59 EST
  const instantDayIndices: number[] = [];
  // Preceding-interval `temperature_2m_min`: EXCLUDE targetDateT00:00 (which is prior day 21:00-00:00!),
  // include targetDateT01:00..23:59 PLUS nextDateT00:00 (covers 21:00-24:00 of targetDate EST)
  const minIntervalIndices: number[] = [];
  for (let i = 0; i < times.length; i += 1) {
    const t = String(times[i] ?? "");
    if (t.startsWith(params.targetDate)) {
      instantDayIndices.push(i);
      if (!t.endsWith("T00:00")) {
        minIntervalIndices.push(i);
      }
    } else if (nextDate && t === `${nextDate}T00:00`) {
      minIntervalIndices.push(i);
    }
  }
  if (instantDayIndices.length < 3 && minIntervalIndices.length < 3) return null;

  const monthNum = Number(params.targetDate.slice(5, 7)) || 12;
  const biasF = params.seasonalBiasF ?? getSeasonalKnycBiasF(monthNum);
  const leadDays = Math.max(0, params.leadDays ?? 4);
  const allKeys = Object.keys(params.hourly);

  // Effective threshold accounting for NWS CLI integer rounding (>= 38°F -> >= 37.5°F)
  const cliLatentThreshold = params.thresholdF - 0.5;
  let usedMinIndices = false;

  const extractModelMembers = (modelTag: string, label: string): EnsembleModelSummary | null => {
    const minKeys = allKeys.filter(
      (k) => k.startsWith("temperature_2m_min") && k.includes(modelTag),
    );
    const t2mKeys = allKeys.filter(
      (k) =>
        k.startsWith("temperature_2m") &&
        !k.startsWith("temperature_2m_min") &&
        k.includes(modelTag),
    );
    const useMin = minKeys.length > 0 && minIntervalIndices.length >= 3;
    const chosenKeys = useMin ? minKeys : t2mKeys;
    const activeIndices = useMin ? minIntervalIndices : instantDayIndices;
    if (chosenKeys.length === 0 || activeIndices.length < 3) return null;
    if (useMin) usedMinIndices = true;

    const rawMins: number[] = [];
    const calMins: number[] = [];
    let droppedNullMembers = 0;

    for (const key of chosenKeys) {
      const arr = params.hourly[key];
      if (!Array.isArray(arr)) {
        droppedNullMembers += 1;
        continue;
      }
      const validDayVals: number[] = [];
      for (const idx of activeIndices) {
        const rawV = arr[idx];
        if (rawV !== null && rawV !== undefined && typeof rawV === "number" && Number.isFinite(rawV)) {
          validDayVals.push(rawV);
        }
      }
      // Require at least half of the day's timestamps to be non-null (filters out truncated GFS Day-11 members!)
      if (validDayVals.length < Math.max(3, Math.floor(activeIndices.length * 0.5))) {
        droppedNullMembers += 1;
        continue;
      }
      const minRaw = Math.min(...validDayVals);
      rawMins.push(Number(minRaw.toFixed(1)));
      calMins.push(Number((minRaw + biasF).toFixed(1)));
    }
    if (calMins.length === 0) return null;

    const sorted = [...calMins].sort((a, b) => a - b);
    const mean = Number((calMins.reduce((s, v) => s + v, 0) / calMins.length).toFixed(1));
    const rawGe = rawMins.filter((v) => v >= params.thresholdF).length;
    const calGe = calMins.filter((v) => v >= cliLatentThreshold).length;

    return {
      model: label,
      validMemberCount: calMins.length,
      droppedNullMembers,
      meanMinF: mean,
      p10F: quantile(sorted, 0.1),
      p50F: quantile(sorted, 0.5),
      p90F: quantile(sorted, 0.9),
      rawProbGeThresholdPct: Number(((rawGe / rawMins.length) * 100).toFixed(1)),
      calibratedProbGeThresholdPct: Number(((calGe / calMins.length) * 100).toFixed(1)),
      memberMinsF: sorted,
    };
  };

  const models = [
    extractModelMembers("ecmwf_ifs025", "ECMWF-IFS-025"),
    extractModelMembers("gfs_seamless", "NOAA-GFS-Seamless"),
  ].filter((m): m is EnsembleModelSummary => m !== null);

  if (models.length === 0) {
    const fallback = extractModelMembers("", "Ensemble");
    if (fallback) models.push(fallback);
  }
  if (models.length === 0) return null;

  const combined = models.flatMap((m) => m.memberMinsF).sort((a, b) => a - b);
  const totalValid = combined.length;
  const droppedNull = models.reduce((s, m) => s + m.droppedNullMembers, 0);

  // Intra-model correlation rho ≈ 0.35 -> nEff_model = N / (1 + (N - 1) * rho)
  const rho = 0.35;
  const effectiveSampleSize = Number(
    models
      .reduce((sum, m) => sum + m.validMemberCount / (1 + Math.max(0, m.validMemberCount - 1) * rho), 0)
      .toFixed(1),
  );

  // Equal-weight model blend (prevents 51-member ECMWF from drowning 31-member GFS) + lead-time shrinkage toward 50%
  const rawBlend =
    models.reduce((s, m) => s + m.rawProbGeThresholdPct, 0) / models.length;
  const calBlend =
    models.reduce((s, m) => s + m.calibratedProbGeThresholdPct, 0) / models.length;
  const shrinkWeight = leadDays <= 3 ? 0.05 : leadDays <= 7 ? 0.12 : 0.25;
  const calibratedProbGeThresholdPct = Number(
    (calBlend * (1 - shrinkWeight) + 50 * shrinkWeight).toFixed(1),
  );

  const combinedMeanMinF = Number((combined.reduce((s, v) => s + v, 0) / totalValid).toFixed(1));
  const probGe = (thr: number) =>
    Number(((combined.filter((v) => v >= thr - 0.5).length / totalValid) * 100).toFixed(1));

  const exceedanceLadder = [-4, -2, 0, 2, 4].map((off) => ({
    thresholdF: Number((params.thresholdF + off).toFixed(1)),
    probGePct: probGe(params.thresholdF + off),
  }));

  const usedIdxList = usedMinIndices ? minIntervalIndices : instantDayIndices;
  const firstEstTimestamp = String(times[usedIdxList[0]!] ?? "");
  const lastEstTimestamp = String(times[usedIdxList[usedIdxList.length - 1]!] ?? "");

  return {
    targetDate: params.targetDate,
    firstEstTimestamp,
    lastEstTimestamp,
    thresholdF: params.thresholdF,
    seasonalBiasF: biasF,
    totalValidMembers: totalValid,
    droppedNullMembers: droppedNull,
    effectiveSampleSize,
    models,
    combinedMeanMinF,
    combinedP10F: quantile(combined, 0.1),
    combinedP50F: quantile(combined, 0.5),
    combinedP90F: quantile(combined, 0.9),
    rawProbGeThresholdPct: Number(rawBlend.toFixed(1)),
    calibratedProbGeThresholdPct,
    exceedanceLadder,
  };
}

export const nwsWeatherAdapter: PrimaryAdapter = {
  id: "nws-central-park-nyc",
  name: "NWS OKX + Calibrated Multi-Model Ensemble (Central Park KNYC)",
  archetype: "weather",
  endpoint: `${NWS_NYC_FORECAST_URL} + ensemble-api.open-meteo.com`,
  lastVerified: "2026-11-29",

  matches(market: CompetitionMarket): boolean {
    const text = `${market.question} ${(market.dataSources ?? []).join(" ")}`.toLowerCase();
    return text.includes("central park") && (text.includes("weather.gov") || text.includes("nws"));
  },

  async fetchEvidence(market: CompetitionMarket, ctx: AdapterRunContext): Promise<EvidenceCard[]> {
    const thresholdF = extractTempThresholdF(market.question);
    const targetDate = extractMonthDayDate(market.question);
    if (thresholdF === null || !targetDate) return [];

    const targetMs = Date.parse(`${targetDate}T12:00:00Z`);
    const leadDays = Number.isFinite(targetMs)
      ? Number(Math.max(0, (targetMs - ctx.nowMs) / (24 * 3_600_000)).toFixed(1))
      : 5;

    const [nwsRes, ensRes] = await Promise.all([
      ctx
        .fetchFn(NWS_NYC_FORECAST_URL, {
          headers: {
            "User-Agent": "TriLingualEvidenceScout/1.0 (contact@delphi.fyi)",
            Accept: "application/geo+json,application/json",
          },
          signal: AbortSignal.timeout(10_000),
        })
        .catch(() => null),
      ctx
        .fetchFn(OPEN_METEO_ENSEMBLE_URL, {
          headers: { "User-Agent": "TriLingualEvidenceScout/1.0", Accept: "application/json" },
          signal: AbortSignal.timeout(10_000),
        })
        .catch(() => null),
    ]);

    let relevantPeriods: NwsPeriod[] = [];
    let nwsUpdated = "";
    if (nwsRes && nwsRes.ok) {
      try {
        const data = (await nwsRes.json()) as {
          properties?: { updateTime?: string; periods?: NwsPeriod[] };
        };
        const periods = data.properties?.periods ?? [];
        nwsUpdated = data.properties?.updateTime ?? "";
        const prevDateMs = Date.parse(`${targetDate}T00:00:00Z`) - 24 * 3600_000;
        const prevDate = new Date(prevDateMs).toISOString().slice(0, 10);
        relevantPeriods = periods.filter((p) => {
          if (p.isDaytime) return false;
          const startDay = p.startTime.slice(0, 10);
          const endDay = (p.endTime ?? "").slice(0, 10);
          return (
            (startDay === prevDate && (!endDay || endDay === targetDate)) ||
            (startDay === targetDate && endDay === targetDate)
          );
        });
      } catch {
        relevantPeriods = [];
      }
    }

    let ensemble: EnsembleExceedanceSummary | null = null;
    if (ensRes && ensRes.ok) {
      try {
        const ensJson = (await ensRes.json()) as { hourly?: Record<string, unknown> };
        if (ensJson.hourly) {
          ensemble = computeOpenMeteoEnsembleExceedance({
            hourly: ensJson.hourly,
            targetDate,
            thresholdF,
            leadDays,
          });
        }
      } catch {
        ensemble = null;
      }
    }

    if (relevantPeriods.length === 0 && !ensemble) {
      ctx.logFriction({
        adapterId: this.id,
        marketAddress: market.address,
        endpoint: NWS_NYC_FORECAST_URL,
        status: nwsRes?.status ?? 0,
        reason: `Target date ${targetDate} outside NWS 7-day horizon and Open-Meteo ensemble unavailable.`,
      });
      return [];
    }

    const nowIso = new Date(ctx.nowMs).toISOString();
    const updated = nwsUpdated || nowIso;
    const asOfDate = updated.slice(0, 10);
    const marketYesPct = Math.round(market.odds.yes * 100);
    const wantsHigher = /or higher|at least|>=|≥|above/i.test(market.question);

    const nwsTemps = relevantPeriods.map((p) => p.temperature).filter((t) => Number.isFinite(t));
    const nwsMinF = nwsTemps.length > 0 ? Math.min(...nwsTemps) : null;
    const nwsMaxF = nwsTemps.length > 0 ? Math.max(...nwsTemps) : null;
    if (nwsMinF === null && !ensemble) return [];

    const primaryMinF = nwsMinF ?? ensemble!.combinedP50F;
    const gapF = Number((primaryMinF - thresholdF).toFixed(1));

    const derivedYesPct = ensemble
      ? wantsHigher
        ? ensemble.calibratedProbGeThresholdPct
        : Number((100 - ensemble.calibratedProbGeThresholdPct).toFixed(1))
      : Number(Math.max(10, Math.min(92, 50 + (wantsHigher ? gapF : -gapF) * 8)).toFixed(1));

    const modelEdgePp = Number((derivedYesPct - marketYesPct).toFixed(1));
    const direction: EvidenceCard["direction"] =
      Math.abs(modelEdgePp) >= 3
        ? modelEdgePp > 0
          ? "YES"
          : "NO"
        : wantsHigher
          ? gapF >= 0
            ? "YES"
            : "NO"
          : gapF >= 0
            ? "NO"
            : "YES";

    // P0: Enforce <= 7 day max lead time for AUTO_SUBMIT!
    const exceedsMaxLead = leadDays > 7.0;

    const csvRows: string[][] = ensemble
      ? [
          ["model", "valid_members", "dropped_null", "mean_min_f", "p10_f", "p50_f", "p90_f", "raw_prob_ge_pct", "cal_prob_ge_pct"],
          ...ensemble.models.map((m) => [
            m.model,
            String(m.validMemberCount),
            String(m.droppedNullMembers),
            String(m.meanMinF),
            String(m.p10F),
            String(m.p50F),
            String(m.p90F),
            String(m.rawProbGeThresholdPct),
            String(m.calibratedProbGeThresholdPct),
          ]),
          [
            `BLEND_NEFF_${ensemble.effectiveSampleSize}`,
            String(ensemble.totalValidMembers),
            String(ensemble.droppedNullMembers),
            String(ensemble.combinedMeanMinF),
            String(ensemble.combinedP10F),
            String(ensemble.combinedP50F),
            String(ensemble.combinedP90F),
            String(ensemble.rawProbGeThresholdPct),
            String(ensemble.calibratedProbGeThresholdPct),
          ],
          [
            `EST_WINDOW_${ensemble.firstEstTimestamp}_TO_${ensemble.lastEstTimestamp}`,
            String(ensemble.totalValidMembers),
            "0",
            String(ensemble.combinedMeanMinF),
            "",
            "",
            "",
            "",
            "",
          ],
          ...ensemble.exceedanceLadder.map((r) => [
            `LADDER_GE_${r.thresholdF}F`,
            String(ensemble!.totalValidMembers),
            "0",
            "",
            "",
            "",
            "",
            "",
            String(r.probGePct),
          ]),
        ]
      : [
          ["period_name", "start_time", "is_daytime", "temp_f", "delta_vs_threshold_f", "short_forecast"],
          ...relevantPeriods.map((p) => [
            p.name,
            p.startTime,
            String(p.isDaytime),
            String(p.temperature),
            String(Number((p.temperature - thresholdF).toFixed(1))),
            p.shortForecast ?? "",
          ]),
        ];

    const ladderText = ensemble
      ? ensemble.exceedanceLadder.map((r) => `P(>=${r.thresholdF}°F)=${r.probGePct}%`).join(", ")
      : "";
    const periodSummary = relevantPeriods
      .map((p) => `${p.name} (${p.startTime.slice(0, 10)}): ${p.temperature}°F`)
      .join("; ");

    const factText = ensemble
      ? `Calibrated Central Park NYC (KNYC, America/New_York LST, lead=${leadDays}d) ensemble for ${targetDate}: ` +
        `${ensemble.totalValidMembers} valid members (dropped ${ensemble.droppedNullMembers} null; effective sample size nEff=${ensemble.effectiveSampleSize}, seasonal KNYC bias ${ensemble.seasonalBiasF}°F) ` +
        `yields P50=${ensemble.combinedP50F}°F (P10=${ensemble.combinedP10F}°F, P90=${ensemble.combinedP90F}°F), ` +
        `raw P(>=${thresholdF}°F)=${ensemble.rawProbGeThresholdPct}%, calibrated P=${derivedYesPct}% vs market ${marketYesPct}% YES ` +
        `(${modelEdgePp >= 0 ? "+" : ""}${modelEdgePp} pp edge). ` +
        (nwsMinF !== null ? `Official NWS OKX/34,38 confirms min ${nwsMinF}°F (${periodSummary}). ` : "") +
        `Exceedance ladder: ${ladderText}.`
      : `Official NWS New York/Upton (OKX gridpoint 34,38 — Central Park) forecast updated ${updated.slice(0, 16)}Z ` +
        `projects a minimum temperature of ${nwsMinF}°F for ${targetDate} (${periodSummary}), ` +
        `which is ${gapF >= 0 ? "+" : ""}${gapF}°F relative to the ${thresholdF}°F resolution threshold.`;

    const whyNew = ensemble
      ? `Calibrated ${ensemble.totalValidMembers}-member (nEff=${ensemble.effectiveSampleSize}) ECMWF/GFS America/New_York temperature_2m_min exceedance distribution: raw ${ensemble.rawProbGeThresholdPct}% -> calibrated ${derivedYesPct}% vs ${marketYesPct}% market (${modelEdgePp >= 0 ? "+" : ""}${modelEdgePp} pp).`
      : `Fresh official NWS operational gridpoint update (${updated.slice(0, 16)}Z) covering ${targetDate} overnight lows (${nwsMinF}°F vs ${thresholdF}°F threshold).`;

    const resolutionRelevance = `Directly forecasts Central Park (KNYC) daily minimum temperature on ${targetDate} (America/New_York LST, NWS CLI integer rounding) against the ${thresholdF}°F threshold.`;

    ctx.stateStore.set({
      adapterId: this.id,
      marketAddress: market.address,
      payloadHash: sha1Short(`${targetDate}-${nwsMinF ?? "na"}-${ensemble?.calibratedProbGeThresholdPct ?? "na"}`),
      lastNumericValue: ensemble ? ensemble.calibratedProbGeThresholdPct : primaryMinF,
      lastAsOfDate: asOfDate,
      updatedAt: nowIso,
    });

    const absEdge = Math.abs(modelEdgePp);
    const confidence = Math.min(0.9, Math.max(0.58, 0.62 + Math.min(0.26, absEdge / 55)));
    const estimatedShiftPp = Number(
      Math.min(24, Math.max(5.5, ensemble ? absEdge * 0.6 + 3 : Math.abs(gapF) * 2.5 + 8)).toFixed(1),
    );

    return [
      {
        marketId: market.address,
        sourceId: `adapter-${this.id}-${sha1Short(`${market.address}-${asOfDate}-${derivedYesPct}-${primaryMinF}`)}`,
        adapterId: this.id,
        archetype: "weather",
        sourceUrl: NWS_NYC_FORECAST_URL,
        publisher:
          nwsMinF !== null && ensemble
            ? "NWS OKX + Calibrated ECMWF/GFS Ensemble"
            : ensemble
              ? "NWS OKX + Open-Meteo Calibrated ECMWF/GFS Ensemble (KNYC)"
              : "National Weather Service (NWS OKX / api.weather.gov)",
        domain: "api.weather.gov",
        language: "en",
        retrievedAt: nowIso,
        factText,
        numericValue: primaryMinF,
        unit: "°F",
        thresholdValue: thresholdF,
        asOfDate,
        delta: modelEdgePp,
        direction,
        resolutionRelevance,
        whyNew,
        confidence,
        estimatedShiftPp,
        rawExcerpt: ensemble
          ? `KNYC ${targetDate} (valid=${ensemble.totalValidMembers}, nEff=${ensemble.effectiveSampleSize}, bias=${ensemble.seasonalBiasF}°F): raw=${ensemble.rawProbGeThresholdPct}%, cal=${ensemble.calibratedProbGeThresholdPct}% vs market ${marketYesPct}%.`
          : `NWS OKX/34,38 updated ${updated}: ${periodSummary} (min ${nwsMinF}°F, max ${nwsMaxF}°F vs ${thresholdF}°F).`,
        stats: {
          forecastMinF: primaryMinF,
          thresholdF,
          gapF,
          leadDays,
          rawProbGePct: ensemble?.rawProbGeThresholdPct ?? derivedYesPct,
          derivedYesPct,
          marketYesPct,
          modelEdgePp,
          ensembleMembers: ensemble?.totalValidMembers ?? 0,
          effectiveSampleSize: ensemble?.effectiveSampleSize ?? 0,
          seasonalBiasF: ensemble?.seasonalBiasF ?? 0,
          ...(exceedsMaxLead
            ? {
                forceReview: 1,
                forceReviewReason: `Weather target ${targetDate} is ${leadDays}d away (>7d max auto-submit lead time) — capped at REVIEW until <=7d.`,
              }
            : {}),
        },
        csvRows,
      },
    ];
  },
};
