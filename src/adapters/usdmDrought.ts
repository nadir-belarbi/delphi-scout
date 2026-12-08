import type { CompetitionMarket } from "../types.js";
import { sha1Short, type AdapterRunContext, type EvidenceCard, type PrimaryAdapter } from "./types.js";

const STATE_FIPS: Record<string, { fips: string; abbr: string }> = {
  oklahoma: { fips: "40", abbr: "OK" },
  texas: { fips: "48", abbr: "TX" },
  california: { fips: "06", abbr: "CA" },
  kansas: { fips: "20", abbr: "KS" },
  nebraska: { fips: "31", abbr: "NE" },
};

export const OKLAHOMA_PRECIP_STATIONS: Array<{ name: string; lat: number; lon: number }> = [
  { name: "Oklahoma City", lat: 35.47, lon: -97.52 },
  { name: "Tulsa", lat: 36.15, lon: -95.99 },
  { name: "Lawton", lat: 34.61, lon: -98.39 },
  { name: "Woodward", lat: 36.43, lon: -99.39 },
  { name: "Enid", lat: 36.40, lon: -97.88 },
  { name: "McAlester", lat: 34.93, lon: -95.77 },
];

interface UsdmRow {
  mapDate: string;
  validStart: string;
  validEnd: string;
  d0: number;
  d1: number;
  d2: number;
  d3: number;
  d4: number;
}

export function parseUsdmCsv(csv: string): UsdmRow[] {
  const cleanCsv = csv.replace(/^\uFEFF/, "").trim();
  const lines = cleanCsv.split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) return [];
  const stripCell = (v: string) => v.trim().replace(/^"+|"+$/g, "").trim();
  const header = lines[0]!.split(",").map((h) => stripCell(h).toLowerCase());
  const idx = (name: string) => header.indexOf(name);
  const rows: UsdmRow[] = [];
  for (const line of lines.slice(1)) {
    const c = line.split(",").map(stripCell);
    const d2 = Number(c[idx("d2")]);
    if (!Number.isFinite(d2)) continue;
    rows.push({
      mapDate: c[idx("mapdate")] ?? "",
      validStart: c[idx("validstart")] ?? "",
      validEnd: c[idx("validend")] ?? "",
      d0: Number(c[idx("d0")] ?? 0),
      d1: Number(c[idx("d1")] ?? 0),
      d2,
      d3: Number(c[idx("d3")] ?? 0),
      d4: Number(c[idx("d4")] ?? 0),
    });
  }
  return rows.sort((a, b) => {
    const ta = Date.parse(a.validStart);
    const tb = Date.parse(b.validStart);
    if (Number.isFinite(ta) && Number.isFinite(tb)) return tb - ta;
    return b.validStart.localeCompare(a.validStart);
  });
}

export const usdmDroughtAdapter: PrimaryAdapter = {
  id: "usdm-state-drought",
  name: "U.S. Drought Monitor (USDM) + 6-Station Oklahoma Precipitation Fusion",
  archetype: "drought",
  endpoint: "https://usdmdataservices.unl.edu/api/StateStatistics/GetDroughtSeverityStatisticsByAreaPercent + open-meteo precip",
  lastVerified: "2026-11-29",

  matches(market: CompetitionMarket): boolean {
    const text = `${market.question} ${(market.dataSources ?? []).join(" ")}`.toLowerCase();
    return text.includes("usdm") || text.includes("droughtmonitor.unl.edu");
  },

  async fetchEvidence(market: CompetitionMarket, ctx: AdapterRunContext): Promise<EvidenceCard[]> {
    const qLower = market.question.toLowerCase();
    const stateEntry = Object.entries(STATE_FIPS).find(([name]) => qLower.includes(name));
    if (!stateEntry) return [];
    const [stateName, { fips, abbr }] = stateEntry;

    const threshMatch = market.question.match(/(\d+(?:\.\d+)?)\s*%/);
    if (!threshMatch) return [];
    const thresholdPct = Number(threshMatch[1]);
    if (!Number.isFinite(thresholdPct)) return [];

    const now = new Date(ctx.nowMs);
    const start = new Date(ctx.nowMs - 60 * 24 * 3600_000);
    const fmt = (d: Date) => `${d.getUTCMonth() + 1}/${d.getUTCDate()}/${d.getUTCFullYear()}`;
    const url =
      `https://usdmdataservices.unl.edu/api/StateStatistics/GetDroughtSeverityStatisticsByAreaPercent` +
      `?aoi=${fips}&startdate=${fmt(start)}&enddate=${fmt(now)}&statisticsType=1`;

    const res = await ctx
      .fetchFn(url, {
        headers: { "User-Agent": "TriLingualEvidenceScout/1.0", Accept: "text/csv,*/*" },
        signal: AbortSignal.timeout(10_000),
      })
      .catch(() => null);

    if (!res || !res.ok) {
      ctx.logFriction({
        adapterId: this.id,
        marketAddress: market.address,
        endpoint: url,
        status: res?.status ?? 0,
        reason: "USDM StateStatistics API fetch failed",
      });
      return [];
    }

    const csvText = await res.text();
    const rows = parseUsdmCsv(csvText);
    if (rows.length === 0) return [];

    const latest = rows[0]!;
    const prior = rows[1];
    const wowDelta = prior ? Number((latest.d2 - prior.d2).toFixed(2)) : 0;
    const gapPct = Number((latest.d2 - thresholdPct).toFixed(2));
    const asOfDate = latest.validStart || new Date(ctx.nowMs).toISOString().slice(0, 10);
    const nowIso = new Date(ctx.nowMs).toISOString();
    // USDM map valid Tuesday (UTC day 2) officially releases Thursday 08:30 ET (13:30 UTC) = +2 days + 13:30Z
    const validStartMs = Date.parse(`${asOfDate}T00:00:00Z`);
    const validDow = Number.isFinite(validStartMs) ? new Date(validStartMs).getUTCDay() : -1;
    const rawPubMs = Number.isFinite(validStartMs)
      ? validStartMs + (validDow === 2 ? 2 : 0) * 24 * 3_600_000 + (13 * 60 + 30) * 60_000
      : ctx.nowMs;
    const publishedIso = new Date(Math.min(ctx.nowMs, rawPubMs)).toISOString();

    // Compute empirical weekly base rate of unchanged weeks and declines >= |gap| from fetched USDM history
    let unchangedWeeks = 0;
    let declinesGeGap = 0;
    const transitions = Math.max(0, rows.length - 1);
    for (let i = 0; i < transitions; i += 1) {
      const diff = Number((rows[i]!.d2 - rows[i + 1]!.d2).toFixed(2));
      if (Math.abs(diff) < 0.01) unchangedWeeks += 1;
      if (gapPct > 0 && diff <= -gapPct) declinesGeGap += 1;
    }

    // Fuse live Open-Meteo 6-station Oklahoma precipitation (observed + forecast validStart -> validStart + 7d)
    const pStart = latest.validStart || nowIso.slice(0, 10);
    const pStartMs = Date.parse(`${pStart}T00:00:00Z`);
    const pEnd = Number.isFinite(pStartMs)
      ? new Date(pStartMs + 7 * 24 * 3_600_000).toISOString().slice(0, 10)
      : new Date(ctx.nowMs + 7 * 24 * 3_600_000).toISOString().slice(0, 10);

    let precipStations: Array<{ name: string; totalIn: number }> = [];
    let avgPrecipIn: number | null = null;
    if (abbr === "OK") {
      const lats = OKLAHOMA_PRECIP_STATIONS.map((s) => s.lat).join(",");
      const lons = OKLAHOMA_PRECIP_STATIONS.map((s) => s.lon).join(",");
      const pUrl =
        `https://api.open-meteo.com/v1/forecast?latitude=${lats}&longitude=${lons}` +
        `&daily=precipitation_sum&precipitation_unit=inch&timezone=America%2FChicago` +
        `&start_date=${pStart}&end_date=${pEnd}`;
      const pRes = await ctx
        .fetchFn(pUrl, { headers: { "User-Agent": "TriLingualEvidenceScout/1.0" }, signal: AbortSignal.timeout(8_000) })
        .catch(() => null);
      if (pRes && pRes.ok) {
        try {
          const pj = (await pRes.json()) as
            | Array<{ daily?: { precipitation_sum?: number[] } }>
            | { daily?: { precipitation_sum?: number[] } };
          const arr = Array.isArray(pj) ? pj : [pj];
          const validStations: Array<{ name: string; totalIn: number }> = [];
          for (let idx = 0; idx < OKLAHOMA_PRECIP_STATIONS.length; idx += 1) {
            const s = OKLAHOMA_PRECIP_STATIONS[idx]!;
            const sums = (arr[idx]?.daily?.precipitation_sum ?? []).filter(
              (v): v is number => typeof v === "number" && Number.isFinite(v),
            );
            if (sums.length === 0) continue;
            validStations.push({
              name: s.name,
              totalIn: Number(sums.reduce((a, b) => a + b, 0).toFixed(2)),
            });
          }
          if (validStations.length >= 4) {
            precipStations = validStations;
            avgPrecipIn = Number(
              (precipStations.reduce((s, x) => s + x.totalIn, 0) / precipStations.length).toFixed(2),
            );
          }
        } catch {
          precipStations = [];
        }
      }
    }

    // Determine direction & whether candidate must be capped at REVIEW
    // Combine avgPrecipIn with gapPct instead of blindly overwriting direction when baseline is far from threshold
    let direction: EvidenceCard["direction"] = gapPct >= 0 ? "YES" : "NO";
    let forceReview = false;
    let forceReviewReason = "";

    if (avgPrecipIn !== null) {
      if (Math.abs(gapPct) >= 3.0) {
        direction = gapPct >= 0 ? "YES" : "NO";
        if ((gapPct > 0 && avgPrecipIn >= 1.5) || (gapPct < 0 && avgPrecipIn < 0.15)) {
          forceReview = true;
          forceReviewReason = `Oklahoma 6-station rainfall (${avgPrecipIn} in) conflicts with USDM baseline gap (${gapPct} pp) — capped at REVIEW.`;
        }
      } else if (avgPrecipIn < 0.15 && gapPct >= -0.5) {
        direction = "YES";
      } else if (avgPrecipIn >= 0.75 && gapPct <= 1.5) {
        direction = "NO";
      } else {
        forceReview = true;
        forceReviewReason = `Ambiguous Oklahoma 6-station rainfall (${avgPrecipIn} in) near threshold (${latest.d2}% vs ${thresholdPct}%, gap ${gapPct} pp) — capped at REVIEW.`;
      }
    } else if (Math.abs(wowDelta) < 0.01 && Math.abs(gapPct) < 1.0) {
      forceReview = true;
      forceReviewReason = `USDM D2+ is unchanged WoW (${latest.d2}%) within ${Math.abs(gapPct)} pp of threshold without fresh precipitation data — capped at REVIEW.`;
    }

    const csvRows: string[][] = [
      ["valid_start", "valid_end", "state", "d2_severe_plus_pct", "d3_extreme_pct", "d4_exceptional_pct", "gap_vs_threshold_pp"],
      ...rows.slice(0, 8).map((r) => [
        r.validStart,
        r.validEnd,
        abbr,
        String(r.d2),
        String(r.d3),
        String(r.d4),
        String(Number((r.d2 - thresholdPct).toFixed(2))),
      ]),
      ...precipStations.map((st) => [
        pStart,
        pEnd,
        `PRECIP_${st.name.replace(/\s+/g, "_")}`,
        String(st.totalIn),
        "inches_cum_precip",
        "",
        "",
      ]),
    ];

    const stateCap = stateName.charAt(0).toUpperCase() + stateName.slice(1);
    const factText =
      `Official USDM StateStatistics baseline (map valid ${latest.validStart} to ${latest.validEnd}) places ${stateCap} D2+ at ` +
      `${latest.d2}% (D3: ${latest.d3}%, D4: ${latest.d4}%; ${gapPct >= 0 ? "+" : ""}${gapPct} pp vs ${thresholdPct}% threshold; WoW delta ${wowDelta >= 0 ? "+" : ""}${wowDelta} pp; ` +
      `${unchangedWeeks}/${transitions} recent weeks unchanged, ${declinesGeGap}/${transitions} declined >=${Math.max(0, gapPct).toFixed(2)} pp). ` +
      (avgPrecipIn !== null
        ? `Live ${precipStations.length}-station Oklahoma Open-Meteo cumulative precipitation (${pStart}–${pEnd}) averages ${avgPrecipIn} in (${precipStations.map((s) => `${s.name}:${s.totalIn}"`).join(", ")}).`
        : `No fresh physical precipitation feed attached.`);

    const whyNew =
      avgPrecipIn !== null
        ? `Fuses USDM ${latest.validStart} baseline (${latest.d2}%) + historical transition base rates with fresh ${precipStations.length}-station Oklahoma precipitation (${avgPrecipIn} in through ${pEnd}).`
        : `USDM weekly table (${latest.validStart}) shows ${stateCap} D2+ at ${latest.d2}% (${wowDelta >= 0 ? "+" : ""}${wowDelta} pp WoW).`;

    const resolutionRelevance = `Directly evaluates the USDM ${stateCap} D2+ area metric (${latest.d2}% vs ${thresholdPct}% threshold; Dec 1 valid map released Thu Dec 3) with physical precipitation leading indicators.`;

    ctx.stateStore.set({
      adapterId: this.id,
      marketAddress: market.address,
      payloadHash: sha1Short(`${latest.validStart}-${latest.d2}-${avgPrecipIn ?? "na"}`),
      lastNumericValue: latest.d2,
      lastAsOfDate: asOfDate,
      updatedAt: nowIso,
    });

    return [
      {
        marketId: market.address,
        sourceId: `adapter-${this.id}-${sha1Short(`${market.address}-${latest.validStart}-${latest.d2}-${avgPrecipIn ?? "na"}`)}`,
        adapterId: this.id,
        archetype: "drought",
        sourceUrl: url,
        publisher:
          avgPrecipIn !== null
            ? "U.S. Drought Monitor (NDMC) + Open-Meteo 6-Station OK Precip"
            : "U.S. Drought Monitor (NDMC / University of Nebraska-Lincoln)",
        domain: "usdmdataservices.unl.edu",
        language: "en",
        retrievedAt: nowIso,
        factText,
        numericValue: latest.d2,
        unit: "%",
        thresholdValue: thresholdPct,
        asOfDate,
        priorValue: prior?.d2,
        delta: wowDelta,
        direction,
        resolutionRelevance,
        whyNew,
        confidence: forceReview ? 0.54 : Math.abs(gapPct) >= 1 ? 0.78 : 0.65,
        estimatedShiftPp: forceReview ? 4.5 : Number(Math.min(14, Math.max(5.5, 6 + Math.abs(gapPct) * 2)).toFixed(1)),
        rawExcerpt: `USDM ${abbr} ${latest.validStart}: D2=${latest.d2}% (WoW ${wowDelta}pp vs threshold ${thresholdPct}%); OK 6-station precip=${avgPrecipIn ?? "n/a"} in.`,
        stats: {
          publishedIso,
          currentD2Pct: latest.d2,
          priorD2Pct: prior?.d2 ?? latest.d2,
          wowDeltaPp: wowDelta,
          thresholdPct,
          gapPp: gapPct,
          unchangedWeeks,
          declinesGeGap,
          ...(avgPrecipIn !== null ? { avgPrecipIn, freshLeadingIndicator: 1 } : {}),
          ...(forceReview ? { forceReview: 1, forceReviewReason } : {}),
        },
        csvRows,
      },
    ];
  },
};
