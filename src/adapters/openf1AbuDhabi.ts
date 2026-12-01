import type { CompetitionMarket } from "../types.js";
import { sha1Short, type AdapterRunContext, type EvidenceCard, type PrimaryAdapter } from "./types.js";

const OPENF1_SESSIONS_URL =
  "https://api.openf1.org/v1/sessions?year=2026&country_name=United%20Arab%20Emirates";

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

const NORRIS_NUMBER = 4;
const RUSSELL_NUMBER = 63;

export function estimateYasMarinaAheadProb(norrisGrid: number, russellGrid: number): number {
  const slotAdv = russellGrid - norrisGrid;
  const raw = 0.5 + slotAdv * 0.055;
  return Number((Math.max(0.15, Math.min(0.88, raw)) * 100).toFixed(1));
}

export const openf1AbuDhabiAdapter: PrimaryAdapter = {
  id: "openf1-abudhabi",
  name: "OpenF1 Official Session Result API (Abu Dhabi GP Qualifying)",
  archetype: "elections",
  endpoint: "https://api.openf1.org/v1/session_result?session_key=<quali_key>",
  lastVerified: "2026-11-29",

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

    if (!sessRes || !sessRes.ok) {
      ctx.logFriction({
        adapterId: this.id,
        marketAddress: market.address,
        endpoint: OPENF1_SESSIONS_URL,
        status: sessRes?.status ?? 0,
        reason: "OpenF1 Abu Dhabi sessions fetch failed",
      });
      return [];
    }

    const sessions = (await sessRes.json()) as OpenF1Session[];
    const quali = sessions.find((s) => /qualifying/i.test(s.session_name));
    if (!quali || Date.parse(quali.date_end) > ctx.nowMs) {
      ctx.logFriction({
        adapterId: this.id,
        marketAddress: market.address,
        endpoint: OPENF1_SESSIONS_URL,
        status: 200,
        reason: "Abu Dhabi 2026 Qualifying has not completed yet — armed for Sat Dec 5 Catalyst Burst.",
      });
      return [];
    }

    // P0 Fix: Use /v1/session_result (with /v1/position fallback) instead of empty /v1/starting_grid
    const resultUrl = `https://api.openf1.org/v1/session_result?session_key=${quali.session_key}`;
    const res = await ctx
      .fetchFn(resultUrl, {
        headers: { "User-Agent": "TriLingualEvidenceScout/1.0", Accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
      })
      .catch(() => null);

    // Handle 401/403 gracefully during active session lock before free-tier unlock
    if (res && (res.status === 401 || res.status === 403)) {
      ctx.logFriction({
        adapterId: this.id,
        marketAddress: market.address,
        endpoint: resultUrl,
        status: res.status,
        reason: "OpenF1 session still gated (401/403); waiting for post-session free-tier unlock.",
      });
      return [];
    }

    let rows: OpenF1ResultRow[] = [];
    let usedUrl = resultUrl;
    if (res && res.ok) {
      rows = ((await res.json()) as OpenF1ResultRow[]) ?? [];
    }
    if (rows.length === 0) {
      const posUrl = `https://api.openf1.org/v1/position?session_key=${quali.session_key}`;
      const posRes = await ctx
        .fetchFn(posUrl, {
          headers: { "User-Agent": "TriLingualEvidenceScout/1.0", Accept: "application/json" },
          signal: AbortSignal.timeout(10_000),
        })
        .catch(() => null);
      if (posRes && posRes.ok) {
        usedUrl = posUrl;
        const allPos = ((await posRes.json()) as OpenF1ResultRow[]) ?? [];
        const latestByDriver = new Map<number, OpenF1ResultRow>();
        for (const p of allPos) latestByDriver.set(p.driver_number, p);
        rows = Array.from(latestByDriver.values());
      }
    }

    const norris = rows.find((r) => r.driver_number === NORRIS_NUMBER);
    const russell = rows.find((r) => r.driver_number === RUSSELL_NUMBER);
    if (!norris || !russell) return [];

    const derivedYesPct = estimateYasMarinaAheadProb(norris.position, russell.position);
    const marketYesPct = Math.round(market.odds.yes * 100);
    const edgePp = Number((derivedYesPct - marketYesPct).toFixed(1));
    const direction: EvidenceCard["direction"] = edgePp >= 0 ? "YES" : "NO";
    const asOfDate = quali.date_end.slice(0, 10);
    const nowIso = new Date(ctx.nowMs).toISOString();

    const csvRows: string[][] = [
      ["driver", "driver_number", "quali_position", "yas_marina_ahead_prob_pct"],
      ["Lando Norris", String(NORRIS_NUMBER), String(norris.position), String(derivedYesPct)],
      ["George Russell", String(RUSSELL_NUMBER), String(russell.position), String(Number((100 - derivedYesPct).toFixed(1)))],
    ];

    const factText =
      `Official OpenF1 Session Result API (session_key=${quali.session_key}, Abu Dhabi GP Qualifying ${asOfDate}) classifies ` +
      `Lando Norris (#4) P${norris.position} vs George Russell (#63) P${russell.position} (${russell.position - norris.position >= 0 ? "+" : ""}${russell.position - norris.position} slots for Norris). ` +
      `Yas Marina grid-to-finish conversion implies ${derivedYesPct}% probability Norris finishes ahead vs market ${marketYesPct}% (${edgePp >= 0 ? "+" : ""}${edgePp} pp).`;

    ctx.stateStore.set({
      adapterId: this.id,
      marketAddress: market.address,
      payloadHash: sha1Short(`${quali.session_key}-${norris.position}-${russell.position}`),
      lastNumericValue: russell.position - norris.position,
      lastAsOfDate: asOfDate,
      updatedAt: nowIso,
    });

    return [
      {
        marketId: market.address,
        sourceId: `adapter-${this.id}-${sha1Short(`${quali.session_key}-${norris.position}-${russell.position}`)}`,
        adapterId: this.id,
        archetype: "elections",
        sourceUrl: usedUrl,
        publisher: "OpenF1 Official Session Result API (api.openf1.org)",
        domain: "api.openf1.org",
        language: "en",
        retrievedAt: nowIso,
        factText,
        numericValue: norris.position,
        unit: "grid_position",
        thresholdValue: russell.position,
        asOfDate,
        delta: edgePp,
        direction,
        resolutionRelevance: `Uses official Abu Dhabi GP qualifying classification (Norris P${norris.position} vs Russell P${russell.position}) directly bearing on Dec 6 championship standings.`,
        whyNew: `Brand-new Abu Dhabi GP Qualifying session_result from OpenF1: Norris P${norris.position} vs Russell P${russell.position}.`,
        confidence: 0.76,
        estimatedShiftPp: Number(Math.min(20, Math.max(6.5, Math.abs(edgePp) * 0.65)).toFixed(1)),
        rawExcerpt: `OpenF1 Abu Dhabi Qualifying (${asOfDate}): Norris P${norris.position}, Russell P${russell.position}; derived ahead prob=${derivedYesPct}%.`,
        stats: {
          norrisGrid: norris.position,
          russellGrid: russell.position,
          derivedYesPct,
          marketYesPct,
          edgePp,
        },
        csvRows,
      },
    ];
  },
};
