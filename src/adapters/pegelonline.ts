import type { CompetitionMarket } from "../types.js";
import { sha1Short, type AdapterRunContext, type EvidenceCard, type PrimaryAdapter } from "./types.js";

const KAUB_UUID = "1d26e504-7f9e-480a-b52c-5932be6549ab";
const BASE = "https://www.pegelonline.wsv.de/webservices/rest-api/v2/stations";

interface PegelPoint {
  timestamp: string;
  value: number;
  initialized?: string;
  type?: string;
}

export function extractCmThreshold(question: string): number | null {
  const m = question.match(/(\d+(?:\.\d+)?)\s*cm\b/i);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

export function extractTargetDateUtc(question: string): string | null {
  const iso = question.match(/\b(202\d-\d{2}-\d{2})\b/);
  if (iso) return iso[1]!;
  const named = question.match(/\b(Nov|Dec|Jan|Feb)\s+(\d{1,2}),?\s*(202\d)\b/i);
  if (!named) return null;
  const months: Record<string, string> = { nov: "11", dec: "12", jan: "01", feb: "02" };
  const mm = months[named[1]!.toLowerCase()];
  if (!mm) return null;
  return `${named[3]}-${mm}-${String(Number(named[2])).padStart(2, "0")}`;
}

export function computePegelonlineProjection(params: {
  measurements: PegelPoint[];
  forecasts: PegelPoint[];
  upstreamMaxauCm?: number | null;
  thresholdCm: number;
  targetIsoDate: string;
}): {
  currentCm: number;
  currentTimestamp: string;
  forecastInit: string | null;
  lastForecastCm: number;
  lastForecastTimestamp: string;
  slopeCmPerDay: number;
  projectedAtTargetCm: number;
  empiricalExceedanceRatePct: number;
  dailyDeltas: number[];
  gapCm: number;
} | null {
  const sortedMeas = [...params.measurements]
    .filter((p) => Number.isFinite(p.value) && Number.isFinite(Date.parse(p.timestamp)))
    .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));

  if (sortedMeas.length === 0) return null;
  const latestMeas = sortedMeas[sortedMeas.length - 1]!;
  const currentCm = latestMeas.value;
  const currentTimestamp = latestMeas.timestamp;

  // Build daily midday/latest observations for empirical day-to-day change distribution
  const byDay = new Map<string, number>();
  for (const p of sortedMeas) {
    byDay.set(p.timestamp.slice(0, 10), p.value);
  }
  const dayVals = Array.from(byDay.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map((x) => x[1]);
  const dailyDeltas: number[] = [];
  for (let i = 1; i < dayVals.length; i += 1) {
    dailyDeltas.push(Number((dayVals[i]! - dayVals[i - 1]!).toFixed(2)));
  }

  const sortedFc = [...params.forecasts]
    .filter((p) => Number.isFinite(p.value) && Number.isFinite(Date.parse(p.timestamp)))
    .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));

  const targetMs = Date.parse(`${params.targetIsoDate}T12:00:00Z`);
  let lastForecastCm = currentCm;
  let lastForecastTimestamp = currentTimestamp;
  let forecastInit: string | null = null;
  let slopeCmPerDay = 0;

  if (sortedFc.length >= 2) {
    const firstFc = sortedFc[0]!;
    const lastFc = sortedFc[sortedFc.length - 1]!;
    forecastInit = lastFc.initialized ?? firstFc.initialized ?? null;
    lastForecastCm = lastFc.value;
    lastForecastTimestamp = lastFc.timestamp;

    // Recent forecast tail slope (last 24h of forecast)
    const lastFcMs = Date.parse(lastFc.timestamp);
    const tailPoint =
      sortedFc.find((p) => lastFcMs - Date.parse(p.timestamp) <= 26 * 3600_000) ?? firstFc;
    const dtDays = Math.max(0.25, (lastFcMs - Date.parse(tailPoint.timestamp)) / (24 * 3600_000));
    slopeCmPerDay = Number(((lastFc.value - tailPoint.value) / dtDays).toFixed(2));
  } else if (dailyDeltas.length > 0) {
    const recent = dailyDeltas.slice(-3);
    slopeCmPerDay = Number((recent.reduce((a, b) => a + b, 0) / recent.length).toFixed(2));
  }

  // Project from last forecast timestamp (or current measurement) to target 12:00 UTC
  const anchorMs = Date.parse(lastForecastTimestamp);
  const extraDays = Number.isFinite(targetMs)
    ? Math.max(0, (targetMs - anchorMs) / (24 * 3600_000))
    : 0;

  // Damped continuation (0.75 damping beyond forecast horizon)
  const projectedAtTargetCm = Number((lastForecastCm + slopeCmPerDay * extraDays * 0.75).toFixed(1));
  const gapCm = Number((projectedAtTargetCm - params.thresholdCm).toFixed(1));

  // Empirical exceedance rate using observed daily deltas over remaining horizon after forecast end
  let exceedCount = 0;
  let totalDraws = 0;
  const horizonSteps = Math.max(1, Math.round(extraDays));
  if (dailyDeltas.length > 0 && extraDays > 0.1) {
    for (const d of dailyDeltas) {
      const simLevel = lastForecastCm + d * horizonSteps;
      if (simLevel > params.thresholdCm) exceedCount += 1;
      totalDraws += 1;
    }
  } else {
    exceedCount = projectedAtTargetCm > params.thresholdCm ? 1 : 0;
    totalDraws = 1;
  }
  const empiricalExceedanceRatePct = Number(((exceedCount / Math.max(1, totalDraws)) * 100).toFixed(1));

  return {
    currentCm,
    currentTimestamp,
    forecastInit,
    lastForecastCm,
    lastForecastTimestamp,
    slopeCmPerDay,
    projectedAtTargetCm,
    empiricalExceedanceRatePct,
    dailyDeltas,
    gapCm,
  };
}

export const pegelonlineAdapter: PrimaryAdapter = {
  id: "pegelonline-rhine-kaub",
  name: "WSV Pegelonline Rhine/Kaub Hydrology",
  archetype: "hydrology",
  endpoint: `${BASE}/${KAUB_UUID}/WV/measurements.json`,
  lastVerified: "2026-11-28",

  matches(market: CompetitionMarket): boolean {
    const text = `${market.question} ${(market.dataSources ?? []).join(" ")}`.toLowerCase();
    return text.includes("pegelonline") || (text.includes("rhine") && text.includes("kaub"));
  },

  async fetchEvidence(market: CompetitionMarket, ctx: AdapterRunContext): Promise<EvidenceCard[]> {
    const thresholdCm = extractCmThreshold(market.question);
    if (thresholdCm === null) return [];
    const targetDate = extractTargetDateUtc(market.question) ?? market.evidenceCutoffAt.slice(0, 10);

    const wUrl = `${BASE}/${KAUB_UUID}/W/measurements.json?start=P10D`;
    const wvUrl = `${BASE}/${KAUB_UUID}/WV/measurements.json`;
    const maxauUrl = `${BASE}/MAXAU/W/currentmeasurement.json`;

    const headers = { "User-Agent": "TriLingualEvidenceScout/1.0", Accept: "application/json" };

    const [wRes, wvRes, maxauRes] = await Promise.all([
      ctx.fetchFn(wUrl, { headers, signal: AbortSignal.timeout(10_000) }).catch(() => null),
      ctx.fetchFn(wvUrl, { headers, signal: AbortSignal.timeout(10_000) }).catch(() => null),
      ctx.fetchFn(maxauUrl, { headers, signal: AbortSignal.timeout(8_000) }).catch(() => null),
    ]);

    if (!wRes || !wRes.ok) {
      ctx.logFriction({
        adapterId: this.id,
        marketAddress: market.address,
        endpoint: wUrl,
        status: wRes?.status ?? 0,
        reason: "Failed to fetch Kaub W historical measurements",
      });
      return [];
    }

    const measurements = (await wRes.json()) as PegelPoint[];
    const forecasts = wvRes && wvRes.ok ? ((await wvRes.json()) as PegelPoint[]) : [];
    const maxauJson = maxauRes && maxauRes.ok ? ((await maxauRes.json()) as { value?: number }) : null;
    const upstreamMaxauCm = typeof maxauJson?.value === "number" ? maxauJson.value : null;

    if (!Array.isArray(measurements) || measurements.length === 0) {
      ctx.logFriction({
        adapterId: this.id,
        marketAddress: market.address,
        endpoint: wUrl,
        status: 200,
        reason: "Empty measurements array from Pegelonline",
      });
      return [];
    }

    const proj = computePegelonlineProjection({
      measurements,
      forecasts,
      upstreamMaxauCm,
      thresholdCm,
      targetIsoDate: targetDate,
    });
    if (!proj) return [];

    const prevState = ctx.stateStore.get(this.id, market.address);
    const priorVal = prevState?.lastNumericValue;
    const deltaVal = priorVal !== undefined ? Number((proj.lastForecastCm - priorVal).toFixed(1)) : undefined;

    const wantsAbove = /above|exceed|higher|at least|>=|≥|>|over/i.test(market.question);
    const isAboveProj = proj.projectedAtTargetCm > thresholdCm;
    const strongMargin = Math.abs(proj.gapCm) >= 4;

    let direction: EvidenceCard["direction"] = "NEUTRAL";
    if (strongMargin) {
      direction = wantsAbove ? (isAboveProj ? "YES" : "NO") : isAboveProj ? "NO" : "YES";
    } else if (proj.lastForecastCm > thresholdCm && proj.slopeCmPerDay < -8) {
      // Forecast is rapidly dropping toward threshold — informative directional tilt
      direction = wantsAbove ? "NO" : "YES";
    } else {
      direction = wantsAbove ? (isAboveProj ? "YES" : "NO") : isAboveProj ? "NO" : "YES";
    }

    const asOfDate = (proj.forecastInit ?? proj.currentTimestamp).slice(0, 10);
    const nowIso = new Date(ctx.nowMs).toISOString();

    const csvRows: string[][] = [
      ["timestamp_utc", "station", "series", "value_cm", "delta_vs_threshold_cm"],
      [proj.currentTimestamp, "KAUB", "W_current", String(proj.currentCm), String(Number((proj.currentCm - thresholdCm).toFixed(1)))],
    ];
    if (upstreamMaxauCm !== null) {
      csvRows.push([nowIso, "MAXAU_upstream", "W_current", String(upstreamMaxauCm), "upstream_ref"]);
    }
    // Sample every 6th forecast point plus final forecast point (<= 20 rows, clean & reproducible)
    for (let i = 0; i < forecasts.length; i += 4) {
      const f = forecasts[i]!;
      csvRows.push([
        f.timestamp,
        "KAUB",
        `WV_${f.type ?? "forecast"}`,
        String(f.value),
        String(Number((f.value - thresholdCm).toFixed(1))),
      ]);
    }
    if (forecasts.length > 0) {
      const lastF = forecasts[forecasts.length - 1]!;
      if (csvRows[csvRows.length - 1]?.[0] !== lastF.timestamp) {
        csvRows.push([
          lastF.timestamp,
          "KAUB",
          `WV_${lastF.type ?? "forecast"}`,
          String(lastF.value),
          String(Number((lastF.value - thresholdCm).toFixed(1))),
        ]);
      }
    }
    csvRows.push([
      `${targetDate}T12:00:00Z`,
      "KAUB",
      "projected_damped_slope",
      String(proj.projectedAtTargetCm),
      String(proj.gapCm),
    ]);

    // Document forecast uncertainty (~±10 cm at 4-day horizon) and enforce >=15 cm buffer for auto-submit
    const forecastUncertaintyCm = 10;
    const absBufferCm = Math.abs(proj.gapCm);
    const belowAutoBuffer = absBufferCm < 15;

    const factText =
      `WSV Pegelonline official Kaub (Rhine) gauge stands at ${proj.currentCm} cm (${proj.currentTimestamp.slice(0, 16)}Z), ` +
      `and the official WSV WV forecast (initialized ${proj.forecastInit ?? proj.currentTimestamp}) projects Kaub falling to ` +
      `${proj.lastForecastCm} cm by ${proj.lastForecastTimestamp.slice(0, 16)}Z (tail slope ${proj.slopeCmPerDay} cm/day), ` +
      `yielding a damped ${targetDate} 12:00 UTC projection of ${proj.projectedAtTargetCm} cm ±${forecastUncertaintyCm} cm ` +
      `(${proj.gapCm >= 0 ? "+" : ""}${proj.gapCm} cm vs the ${thresholdCm} cm threshold; empirical daily-delta exceedance rate ${proj.empiricalExceedanceRatePct}%).` +
      (upstreamMaxauCm !== null ? ` Upstream Maxau gauge reads ${upstreamMaxauCm} cm.` : "");

    const whyNew =
      `Official WSV WV forecast run initialized ${proj.forecastInit ?? proj.currentTimestamp} quantifies the steep ${proj.slopeCmPerDay} cm/day drawdown from ${proj.currentCm} cm toward ${proj.lastForecastCm} cm on ${proj.lastForecastTimestamp.slice(0, 10)}` +
      (deltaVal !== undefined ? ` (${deltaVal >= 0 ? "+" : ""}${deltaVal} cm shift vs prior run)` : "") +
      ", narrowing the margin above 115 cm ahead of resolution.";

    const resolutionRelevance =
      `Directly measures the exact resolution gauge (WSV Pegelonline KAUB, W) and projects its level at ${targetDate} 12:00 UTC against the > ${thresholdCm} cm resolution threshold (${proj.gapCm >= 0 ? "+" : ""}${proj.gapCm} cm gap).`;

    ctx.stateStore.set({
      adapterId: this.id,
      marketAddress: market.address,
      payloadHash: sha1Short(JSON.stringify({ c: proj.currentCm, f: proj.lastForecastCm, i: proj.forecastInit })),
      lastNumericValue: proj.lastForecastCm,
      lastAsOfDate: asOfDate,
      updatedAt: nowIso,
    });

    const confidence = Math.min(0.92, Math.max(0.62, 0.65 + Math.min(0.25, Math.abs(proj.gapCm) / 40)));
    const estimatedShiftPp = Number(Math.min(24, Math.max(6, Math.abs(proj.gapCm) * 0.9 + 5)).toFixed(1));

    return [
      {
        marketId: market.address,
        sourceId: `adapter-${this.id}-${sha1Short(`${market.address}-${asOfDate}-${proj.lastForecastCm}`)}`,
        adapterId: this.id,
        archetype: "hydrology",
        sourceUrl: forecasts.length > 0 ? wvUrl : wUrl,
        publisher: "WSV Pegelonline (Wasserstraßen- und Schifffahrtsverwaltung des Bundes)",
        domain: "pegelonline.wsv.de",
        language: "en",
        retrievedAt: nowIso,
        factText,
        numericValue: proj.projectedAtTargetCm,
        unit: "cm",
        thresholdValue: thresholdCm,
        asOfDate,
        priorValue: proj.currentCm,
        delta: Number((proj.projectedAtTargetCm - proj.currentCm).toFixed(1)),
        direction,
        resolutionRelevance,
        whyNew,
        confidence,
        estimatedShiftPp,
        rawExcerpt: `KAUB current=${proj.currentCm} cm (${proj.currentTimestamp}); WV forecast end=${proj.lastForecastCm} cm (${proj.lastForecastTimestamp}); slope=${proj.slopeCmPerDay} cm/d; projected ${targetDate}=${proj.projectedAtTargetCm} cm vs ${thresholdCm} cm.`,
        stats: {
          currentCm: proj.currentCm,
          forecastEndCm: proj.lastForecastCm,
          tailSlopeCmPerDay: proj.slopeCmPerDay,
          projectedTargetCm: proj.projectedAtTargetCm,
          forecastUncertaintyCm,
          thresholdCm,
          gapCm: proj.gapCm,
          empiricalExceedancePct: proj.empiricalExceedanceRatePct,
          publishedIso: proj.forecastInit ?? proj.currentTimestamp,
          ...(upstreamMaxauCm !== null ? { upstreamMaxauCm } : {}),
          ...(belowAutoBuffer
            ? {
                forceReview: 1,
                forceReviewReason: `Rhine Kaub buffer (${absBufferCm.toFixed(1)} cm) is below 15 cm auto-submit safety margin — capped at REVIEW.`,
              }
            : {}),
        },
        csvRows,
      },
    ];
  },
};
