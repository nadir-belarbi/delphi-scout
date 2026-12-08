import type { CompetitionMarket } from "../types.js";
import { sha1Short, type AdapterRunContext, type EvidenceCard, type PrimaryAdapter } from "./types.js";

const OPENF1_SESSIONS_URL =
  "https://api.openf1.org/v1/sessions?year=2026&country_name=United%20Arab%20Emirates";
export const JOLPICA_F1_QUALIFYING_URL =
  "https://api.jolpi.ca/ergast/f1/current/qualifying.json";

interface OpenF1Session {
  session_key: number;
  session_name: string;
  date_start: string;
  date_end: string;
}

interface OpenF1ResultRow {
  driver_number: number;
  position: number;
  duration?: number | number[];
}

interface JolpicaQualifyingResult {
  number?: string;
  position?: string;
  Driver?: {
    driverId?: string;
    permanentNumber?: string;
    code?: string;
    familyName?: string;
  };
}

interface JolpicaRace {
  season?: string;
  round?: string;
  raceName?: string;
  date?: string;
  Circuit?: {
    circuitId?: string;
    circuitName?: string;
  };
  QualifyingResults?: JolpicaQualifyingResult[];
}

interface JolpicaQualifyingResponse {
  MRData?: {
    RaceTable?: {
      season?: string;
      Races?: JolpicaRace[];
    };
  };
}

interface QualifyingClassification {
  norrisPos: number;
  russellPos: number;
  asOfDate: string;
  sessionTag: string;
  sourceUrl: string;
  publisher: string;
  domain: string;
  sourceLabel: string;
  fallbackUsed: boolean;
}

const NORRIS_NUMBER = 4;
const RUSSELL_NUMBER = 63;

export function estimateYasMarinaAheadProb(norrisGrid: number, russellGrid: number): number {
  const slotAdv = russellGrid - norrisGrid;
  const raw = 0.5 + slotAdv * 0.055;
  return Number((Math.max(0.15, Math.min(0.88, raw)) * 100).toFixed(1));
}

function parseJolpicaDriverPos(
  results: JolpicaQualifyingResult[],
  driverId: string,
  code: string,
  driverNumber: number,
): number | null {
  const numStr = String(driverNumber);
  const match = results.find((r) => {
    const id = (r.Driver?.driverId ?? "").toLowerCase();
    const drvCode = (r.Driver?.code ?? "").toUpperCase();
    const num = (r.number ?? r.Driver?.permanentNumber ?? "").trim();
    return id === driverId || drvCode === code || num === numStr;
  });
  if (!match || !match.position) return null;
  const pos = Number.parseInt(match.position, 10);
  return Number.isFinite(pos) && pos >= 1 && pos <= 24 ? pos : null;
}

async function fetchJolpicaAbuDhabiQualifying(
  adapterId: string,
  market: CompetitionMarket,
  ctx: AdapterRunContext,
  openf1Status: number,
  openf1Endpoint: string,
): Promise<QualifyingClassification | null> {
  const jolpicaRes = await ctx
    .fetchFn(JOLPICA_F1_QUALIFYING_URL, {
      headers: { "User-Agent": "TriLingualEvidenceScout/1.0", Accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    })
    .catch(() => null);

  const jolpicaStatus = jolpicaRes?.status ?? 0;
  if (!jolpicaRes || !jolpicaRes.ok) {
    ctx.logFriction({
      adapterId,
      marketAddress: market.address,
      endpoint: JOLPICA_F1_QUALIFYING_URL,
      status: jolpicaStatus,
      reason: `Jolpica-F1 fallback failed (HTTP ${jolpicaStatus}) after OpenF1 HTTP ${openf1Status} on ${openf1Endpoint}`,
    });
    return null;
  }

  let body: JolpicaQualifyingResponse;
  try {
    body = (await jolpicaRes.json()) as JolpicaQualifyingResponse;
  } catch {
    ctx.logFriction({
      adapterId,
      marketAddress: market.address,
      endpoint: JOLPICA_F1_QUALIFYING_URL,
      status: jolpicaStatus,
      reason: `Jolpica-F1 fallback returned invalid JSON (HTTP ${jolpicaStatus}) after OpenF1 HTTP ${openf1Status}`,
    });
    return null;
  }

  const races = body.MRData?.RaceTable?.Races ?? [];
  const abuDhabi = races.find((race) => {
    const season = (race.season ?? body.MRData?.RaceTable?.season ?? "").trim();
    if (season !== "2026") return false;
    const isAbuDhabi =
      /abu\s*dhabi/i.test(race.raceName ?? "") ||
      (race.Circuit?.circuitId ?? "").toLowerCase() === "yas_marina";
    return isAbuDhabi;
  });

  const qualiResults = abuDhabi?.QualifyingResults ?? [];
  if (!abuDhabi || qualiResults.length === 0) {
    ctx.logFriction({
      adapterId,
      marketAddress: market.address,
      endpoint: JOLPICA_F1_QUALIFYING_URL,
      status: jolpicaStatus,
      reason: `Jolpica-F1 fallback HTTP ${jolpicaStatus} succeeded after OpenF1 HTTP ${openf1Status}, but 2026 Abu Dhabi Qualifying results are not published yet`,
    });
    return null;
  }

  const norrisPos = parseJolpicaDriverPos(qualiResults, "norris", "NOR", NORRIS_NUMBER);
  const russellPos = parseJolpicaDriverPos(qualiResults, "russell", "RUS", RUSSELL_NUMBER);
  if (norrisPos === null || russellPos === null) {
    ctx.logFriction({
      adapterId,
      marketAddress: market.address,
      endpoint: JOLPICA_F1_QUALIFYING_URL,
      status: jolpicaStatus,
      reason: `Jolpica-F1 fallback HTTP ${jolpicaStatus} missing Norris/Russell qualifying positions`,
    });
    return null;
  }

  ctx.logFriction({
    adapterId,
    marketAddress: market.address,
    endpoint: JOLPICA_F1_QUALIFYING_URL,
    status: jolpicaStatus,
    reason: `Jolpica-F1 fallback HTTP ${jolpicaStatus} succeeded after OpenF1 HTTP ${openf1Status}: Norris P${norrisPos} vs Russell P${russellPos}`,
  });

  const asOfDate =
    typeof abuDhabi.date === "string" && /^\d{4}-\d{2}-\d{2}/.test(abuDhabi.date)
      ? abuDhabi.date.slice(0, 10)
      : new Date(ctx.nowMs).toISOString().slice(0, 10);

  return {
    norrisPos,
    russellPos,
    asOfDate,
    sessionTag: `jolpica-2026-r${abuDhabi.round ?? "abudhabi"}`,
    sourceUrl: JOLPICA_F1_QUALIFYING_URL,
    publisher: "Jolpica-F1 Ergast API (api.jolpi.ca)",
    domain: "api.jolpi.ca",
    sourceLabel: `Jolpica-F1 Qualifying API (round=${abuDhabi.round ?? "abudhabi"}, Abu Dhabi GP Qualifying ${asOfDate})`,
    fallbackUsed: true,
  };
}

function buildQualifyingEvidenceCard(
  adapterId: string,
  market: CompetitionMarket,
  ctx: AdapterRunContext,
  data: QualifyingClassification,
): EvidenceCard[] {
  const derivedYesPct = estimateYasMarinaAheadProb(data.norrisPos, data.russellPos);
  const marketYesPct = Math.round(market.odds.yes * 100);
  const edgePp = Number((derivedYesPct - marketYesPct).toFixed(1));
  const direction: EvidenceCard["direction"] = edgePp >= 0 ? "YES" : "NO";
  const nowIso = new Date(ctx.nowMs).toISOString();

  const csvRows: string[][] = [
    ["driver", "driver_number", "quali_position", "yas_marina_ahead_prob_pct"],
    ["Lando Norris", String(NORRIS_NUMBER), String(data.norrisPos), String(derivedYesPct)],
    [
      "George Russell",
      String(RUSSELL_NUMBER),
      String(data.russellPos),
      String(Number((100 - derivedYesPct).toFixed(1))),
    ],
  ];

  const slotDiff = data.russellPos - data.norrisPos;
  const factText =
    `Official ${data.sourceLabel} classifies ` +
    `Lando Norris (#4) P${data.norrisPos} vs George Russell (#63) P${data.russellPos} (${slotDiff >= 0 ? "+" : ""}${slotDiff} slots for Norris). ` +
    `Yas Marina grid-to-finish conversion implies ${derivedYesPct}% probability Norris finishes ahead vs market ${marketYesPct}% (${edgePp >= 0 ? "+" : ""}${edgePp} pp).`;

  const hash = sha1Short(`${data.sessionTag}-${data.norrisPos}-${data.russellPos}`);
  ctx.stateStore.set({
    adapterId,
    marketAddress: market.address,
    payloadHash: hash,
    lastNumericValue: slotDiff,
    lastAsOfDate: data.asOfDate,
    updatedAt: nowIso,
  });

  return [
    {
      marketId: market.address,
      sourceId: `adapter-${adapterId}-${hash}`,
      adapterId,
      archetype: "elections",
      sourceUrl: data.sourceUrl,
      publisher: data.publisher,
      domain: data.domain,
      language: "en",
      retrievedAt: nowIso,
      factText,
      numericValue: data.norrisPos,
      unit: "grid_position",
      thresholdValue: data.russellPos,
      asOfDate: data.asOfDate,
      delta: edgePp,
      direction,
      resolutionRelevance: `Uses official Abu Dhabi GP qualifying classification (Norris P${data.norrisPos} vs Russell P${data.russellPos}) directly bearing on Dec 6 championship standings.`,
      whyNew: `Brand-new Abu Dhabi GP Qualifying result (${data.fallbackUsed ? "Jolpica-F1 fallback" : "OpenF1"}): Norris P${data.norrisPos} vs Russell P${data.russellPos}.`,
      confidence: 0.76,
      estimatedShiftPp: Number(Math.min(20, Math.max(6.5, Math.abs(edgePp) * 0.65)).toFixed(1)),
      rawExcerpt: `${data.publisher} Abu Dhabi Qualifying (${data.asOfDate}): Norris P${data.norrisPos}, Russell P${data.russellPos}; derived ahead prob=${derivedYesPct}%.`,
      stats: {
        norrisGrid: data.norrisPos,
        russellGrid: data.russellPos,
        derivedYesPct,
        marketYesPct,
        edgePp,
        jolpicaFallback: data.fallbackUsed ? 1 : 0,
      },
      csvRows,
    },
  ];
}

export const openf1AbuDhabiAdapter: PrimaryAdapter = {
  id: "openf1-abudhabi",
  name: "OpenF1 Official Session Result API (Abu Dhabi GP Qualifying)",
  archetype: "elections",
  endpoint: "https://api.openf1.org/v1/session_result?session_key=<quali_key>",
  lastVerified: "2026-12-05",

  matches(market: CompetitionMarket): boolean {
    const text = `${market.question} ${(market.dataSources ?? []).join(" ")}`.toLowerCase();
    return text.includes("abu dhabi") && text.includes("norris") && text.includes("russell");
  },

  async fetchEvidence(market: CompetitionMarket, ctx: AdapterRunContext): Promise<EvidenceCard[]> {
    const sessRes = await ctx
      .fetchFn(OPENF1_SESSIONS_URL, {
        headers: { "User-Agent": "TriLingualEvidenceScout/1.0", Accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
      })
      .catch(() => null);

    const sessStatus = sessRes?.status ?? 0;
    const sessNeedsFallback =
      !sessRes ||
      sessStatus === 401 ||
      sessStatus === 403 ||
      sessStatus === 429 ||
      sessStatus >= 500;
    if (sessNeedsFallback) {
      ctx.logFriction({
        adapterId: this.id,
        marketAddress: market.address,
        endpoint: OPENF1_SESSIONS_URL,
        status: sessStatus,
        reason: `OpenF1 sessions unavailable (HTTP ${sessStatus}); attempting Jolpica-F1 fallback.`,
      });
      const fallback = await fetchJolpicaAbuDhabiQualifying(
        this.id,
        market,
        ctx,
        sessStatus,
        OPENF1_SESSIONS_URL,
      );
      return fallback ? buildQualifyingEvidenceCard(this.id, market, ctx, fallback) : [];
    }

    if (!sessRes.ok) {
      ctx.logFriction({
        adapterId: this.id,
        marketAddress: market.address,
        endpoint: OPENF1_SESSIONS_URL,
        status: sessStatus,
        reason: `OpenF1 Abu Dhabi sessions fetch failed (HTTP ${sessStatus})`,
      });
      return [];
    }

    let sessionsRaw: unknown;
    try {
      sessionsRaw = (await sessRes.json()) as unknown;
    } catch {
      ctx.logFriction({
        adapterId: this.id,
        marketAddress: market.address,
        endpoint: OPENF1_SESSIONS_URL,
        status: sessRes.status,
        reason: "OpenF1 Abu Dhabi sessions returned non-JSON body",
      });
      return [];
    }
    const sessions = Array.isArray(sessionsRaw) ? (sessionsRaw as OpenF1Session[]) : [];
    const quali = sessions.find((s) => /^qualifying$/i.test((s.session_name ?? "").trim()));
    const endMs = quali ? Date.parse(quali.date_end) : Number.NaN;
    if (!quali || !Number.isFinite(endMs) || endMs > ctx.nowMs) {
      ctx.logFriction({
        adapterId: this.id,
        marketAddress: market.address,
        endpoint: OPENF1_SESSIONS_URL,
        status: 200,
        reason: "Abu Dhabi 2026 Qualifying has not completed yet — armed for Sat Dec 5 Catalyst Burst.",
      });
      return [];
    }

    // P0 Fix: Use /v1/session_result (with /v1/position and Jolpica-F1 fallback) instead of empty /v1/starting_grid
    const resultUrl = `https://api.openf1.org/v1/session_result?session_key=${quali.session_key}`;
    const res = await ctx
      .fetchFn(resultUrl, {
        headers: { "User-Agent": "TriLingualEvidenceScout/1.0", Accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
      })
      .catch(() => null);

    // Handle 401/403/429/5xx/network errors by falling back to Jolpica-F1 API
    const resStatus = res?.status ?? 0;
    if (!res || resStatus === 401 || resStatus === 403 || resStatus === 429 || resStatus >= 500) {
      ctx.logFriction({
        adapterId: this.id,
        marketAddress: market.address,
        endpoint: resultUrl,
        status: resStatus,
        reason: `OpenF1 session_result unavailable (HTTP ${resStatus}); attempting Jolpica-F1 fallback.`,
      });
      const fallback = await fetchJolpicaAbuDhabiQualifying(
        this.id,
        market,
        ctx,
        resStatus,
        resultUrl,
      );
      return fallback ? buildQualifyingEvidenceCard(this.id, market, ctx, fallback) : [];
    }

    let rows: OpenF1ResultRow[] = [];
    let usedUrl = resultUrl;
    if (res && res.ok) {
      try {
        const rawRows = (await res.json()) as unknown;
        rows = Array.isArray(rawRows) ? (rawRows as OpenF1ResultRow[]) : [];
      } catch {
        rows = [];
      }
    }
    if (rows.length === 0) {
      const posUrl = `https://api.openf1.org/v1/position?session_key=${quali.session_key}`;
      const posRes = await ctx
        .fetchFn(posUrl, {
          headers: { "User-Agent": "TriLingualEvidenceScout/1.0", Accept: "application/json" },
          signal: AbortSignal.timeout(10_000),
        })
        .catch(() => null);
      if (posRes && (posRes.status === 401 || posRes.status === 403)) {
        ctx.logFriction({
          adapterId: this.id,
          marketAddress: market.address,
          endpoint: posUrl,
          status: posRes.status,
          reason: `OpenF1 position gated (HTTP ${posRes.status}); attempting Jolpica-F1 fallback.`,
        });
        const fallback = await fetchJolpicaAbuDhabiQualifying(
          this.id,
          market,
          ctx,
          posRes.status,
          posUrl,
        );
        return fallback ? buildQualifyingEvidenceCard(this.id, market, ctx, fallback) : [];
      }
      if (posRes && posRes.ok) {
        try {
          usedUrl = posUrl;
          const rawPos = (await posRes.json()) as unknown;
          const allPos = Array.isArray(rawPos) ? (rawPos as OpenF1ResultRow[]) : [];
          const latestByDriver = new Map<number, OpenF1ResultRow>();
          for (const p of allPos) latestByDriver.set(p.driver_number, p);
          rows = Array.from(latestByDriver.values());
        } catch {
          rows = [];
        }
      }
    }

    const norris = rows.find((r) => r.driver_number === NORRIS_NUMBER);
    const russell = rows.find((r) => r.driver_number === RUSSELL_NUMBER);
    if (
      !norris ||
      !russell ||
      typeof norris.position !== "number" ||
      !Number.isFinite(norris.position) ||
      typeof russell.position !== "number" ||
      !Number.isFinite(russell.position)
    ) {
      const fallback = await fetchJolpicaAbuDhabiQualifying(
        this.id,
        market,
        ctx,
        resStatus,
        usedUrl,
      );
      return fallback ? buildQualifyingEvidenceCard(this.id, market, ctx, fallback) : [];
    }

    const asOfDate = quali.date_end.slice(0, 10);
    return buildQualifyingEvidenceCard(this.id, market, ctx, {
      norrisPos: norris.position,
      russellPos: russell.position,
      asOfDate,
      sessionTag: String(quali.session_key),
      sourceUrl: usedUrl,
      publisher: "OpenF1 Official Session Result API (api.openf1.org)",
      domain: "api.openf1.org",
      sourceLabel: `OpenF1 Session Result API (session_key=${quali.session_key}, Abu Dhabi GP Qualifying ${asOfDate})`,
      fallbackUsed: false,
    });
  },
};
