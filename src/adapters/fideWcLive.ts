import type { CompetitionMarket } from "../types.js";
import { computeFideWorldChampionshipMarkov } from "./fideWcMarkov.js";
import { sha1Short, type AdapterRunContext, type EvidenceCard, type PrimaryAdapter } from "./types.js";

const LICHESS_BROADCAST_TOP_URL = "https://lichess.org/api/broadcast/top";

export interface ParsedFideMatchState {
  completedGames: number;
  gukeshScore: number;
  sindarovScore: number;
  lastRound: number;
  game1White: "sindarov" | "gukesh";
}

/**
 * Parses completed PGN games for Gukesh vs Sindarov, strictly ignoring ongoing `*` games,
 * and infers Game 1 White player from the PGN tags for exact round-by-round color parity.
 */
export function parseFideMatchPgn(pgn: string): ParsedFideMatchState {
  const games = pgn.split(/\n\s*\n(?=\[Event\s)/);
  const byRound = new Map<number, { gukeshPts: number; sindarovPts: number }>();
  let game1White: "sindarov" | "gukesh" = "gukesh";
  let game1WhiteFromRound1 = false;
  let game1WhiteInferred = false;

  for (const g of games) {
    const white = (g.match(/\[White\s+"([^"]+)"\]/i)?.[1] ?? "").toLowerCase();
    const black = (g.match(/\[Black\s+"([^"]+)"\]/i)?.[1] ?? "").toLowerCase();
    const result = g.match(/\[Result\s+"([^"]+)"\]/i)?.[1] ?? "*";
    const round = Number(g.match(/\[Round\s+"(\d+)/i)?.[1] ?? 0);

    const involvesPair =
      (white.includes("gukesh") && black.includes("sindarov")) ||
      (white.includes("sindarov") && black.includes("gukesh"));
    if (!involvesPair) continue;
    if (!Number.isInteger(round) || round < 1 || round > 14) continue;

    const roundWhite: "sindarov" | "gukesh" = white.includes("sindarov") ? "sindarov" : "gukesh";
    const other: "sindarov" | "gukesh" = roundWhite === "gukesh" ? "sindarov" : "gukesh";
    if (round === 1) {
      game1White = roundWhite;
      game1WhiteFromRound1 = true;
      game1WhiteInferred = true;
    } else if (!game1WhiteFromRound1 && !game1WhiteInferred) {
      // Infer Game 1 White from any round 1..14 using official FIDE color-swap parity (swap at Game 8)
      if (round <= 7) {
        game1White = round % 2 === 1 ? roundWhite : other;
      } else {
        game1White = round % 2 === 0 ? roundWhite : other;
      }
      game1WhiteInferred = true;
    }

    if (result !== "1-0" && result !== "0-1" && result !== "1/2-1/2") continue;
    if (byRound.has(round)) continue;

    const gukeshWhite = white.includes("gukesh");
    let gukeshPts = 0;
    let sindarovPts = 0;
    if (result === "1/2-1/2") {
      gukeshPts = 0.5;
      sindarovPts = 0.5;
    } else if (result === "1-0") {
      if (gukeshWhite) gukeshPts = 1;
      else sindarovPts = 1;
    } else if (result === "0-1") {
      if (gukeshWhite) sindarovPts = 1;
      else gukeshPts = 1;
    }
    byRound.set(round, { gukeshPts, sindarovPts });
  }

  let gukeshScore = 0;
  let sindarovScore = 0;
  let lastRound = 0;
  for (const [round, pts] of byRound.entries()) {
    gukeshScore += pts.gukeshPts;
    sindarovScore += pts.sindarovPts;
    if (round > lastRound) lastRound = round;
  }

  return {
    completedGames: byRound.size,
    gukeshScore,
    sindarovScore,
    lastRound,
    game1White,
  };
}

export const fideWcLiveAdapter: PrimaryAdapter = {
  id: "fide-wc-live",
  name: "Lichess Official Broadcast PGN + FIDE World Championship Exact Markov DP",
  archetype: "elections",
  endpoint: LICHESS_BROADCAST_TOP_URL,
  lastVerified: "2026-11-29",

  matches(market: CompetitionMarket): boolean {
    const q = market.question.toLowerCase();
    return q.includes("gukesh") && q.includes("sindarov");
  },

  async fetchEvidence(market: CompetitionMarket, ctx: AdapterRunContext): Promise<EvidenceCard[]> {
    const topRes = await ctx
      .fetchFn(LICHESS_BROADCAST_TOP_URL, {
        headers: { "User-Agent": "TriLingualEvidenceScout/1.0", Accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
      })
      .catch(() => null);

    if (!topRes || !topRes.ok) {
      ctx.logFriction({
        adapterId: this.id,
        marketAddress: market.address,
        endpoint: LICHESS_BROADCAST_TOP_URL,
        status: topRes?.status ?? 0,
        reason: `Lichess broadcast/top returned HTTP ${topRes?.status ?? 0}`,
      });
      return [];
    }

    const topJson = (await topRes.json()) as {
      active?: Array<{ tour?: { id?: string; name?: string; slug?: string } }>;
      upcoming?: Array<{ tour?: { id?: string; name?: string; slug?: string } }>;
      past?: { currentPageResults?: Array<{ tour?: { id?: string; name?: string; slug?: string } }> };
    };
    const pool = [
      ...(topJson.active ?? []),
      ...(topJson.upcoming ?? []),
      ...(topJson.past?.currentPageResults ?? []),
    ];
    const matchTour = pool.find((item) => {
      const txt = `${item.tour?.name ?? ""} ${item.tour?.slug ?? ""}`.toLowerCase();
      return /world\s+(?:chess\s+)?championship/i.test(txt) || (txt.includes("gukesh") && txt.includes("sindarov"));
    });

    if (!matchTour?.tour?.id) {
      ctx.logFriction({
        adapterId: this.id,
        marketAddress: market.address,
        endpoint: LICHESS_BROADCAST_TOP_URL,
        status: 200,
        reason: "FIDE World Championship broadcast not currently listed on Lichess top broadcasts.",
      });
      return [];
    }

    // Fetch tournament rounds and combine PGNs of all finished rounds
    const tourUrl = `https://lichess.org/api/broadcast/${matchTour.tour.id}`;
    const tourRes = await ctx
      .fetchFn(tourUrl, {
        headers: { "User-Agent": "TriLingualEvidenceScout/1.0", Accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
      })
      .catch(() => null);

    let combinedPgn = "";
    let sourcePgnUrl = tourUrl;
    let expectedFinishedRounds = 0;
    if (tourRes && tourRes.ok) {
      const tourJson = (await tourRes.json()) as {
        rounds?: Array<{ id: string; name: string; finished?: boolean }>;
      };
      const finishedRounds = (tourJson.rounds ?? []).filter((r) => {
        if (!r.finished) return false;
        const name = (r.name ?? "").toLowerCase();
        if (/rest\s*day|opening|closing|ceremony|tiebreak|rapid|blitz|armageddon/i.test(name)) {
          return false;
        }
        const roundMatch = name.match(/(?:round|game)\s*(\d+)/i) ?? name.match(/\b(\d+)\b/);
        if (roundMatch) {
          const num = Number(roundMatch[1]);
          return Number.isInteger(num) && num >= 1 && num <= 14;
        }
        return true;
      });
      expectedFinishedRounds = finishedRounds.length;

      // Fetch finished rounds sequentially to avoid Lichess 429s; FAIL CLOSED if ANY round fails!
      const pgnParts: string[] = [];
      for (const r of finishedRounds) {
        const rRes = await ctx
          .fetchFn(`https://lichess.org/api/broadcast/round/${r.id}.pgn`, {
            headers: { "User-Agent": "TriLingualEvidenceScout/1.0", Accept: "application/x-chess-pgn,text/plain" },
            signal: AbortSignal.timeout(8_000),
          })
          .catch(() => null);
        if (!rRes || !rRes.ok) {
          ctx.logFriction({
            adapterId: this.id,
            marketAddress: market.address,
            endpoint: `https://lichess.org/api/broadcast/round/${r.id}.pgn`,
            status: rRes?.status ?? 0,
            reason: `Incomplete Lichess PGN fetch (round ${r.id} returned HTTP ${rRes?.status ?? 0}); aborting to prevent corrupted score.`,
          });
          return [];
        }
        const txt = (await rRes.text()).trim();
        if (!txt) {
          ctx.logFriction({
            adapterId: this.id,
            marketAddress: market.address,
            endpoint: `https://lichess.org/api/broadcast/round/${r.id}.pgn`,
            status: 200,
            reason: `Empty Lichess PGN for finished round ${r.id}; aborting to prevent corrupted score.`,
          });
          return [];
        }
        pgnParts.push(txt);
      }

      combinedPgn = pgnParts.join("\n\n");
      if (finishedRounds.length > 0) {
        sourcePgnUrl = `https://lichess.org/api/broadcast/round/${finishedRounds[finishedRounds.length - 1]!.id}.pgn`;
      }
    }

    if (!combinedPgn) {
      const pgnUrl = `https://lichess.org/api/broadcast/${matchTour.tour.id}.pgn`;
      const pgnRes = await ctx
        .fetchFn(pgnUrl, {
          headers: { "User-Agent": "TriLingualEvidenceScout/1.0", Accept: "application/x-chess-pgn,text/plain" },
          signal: AbortSignal.timeout(10_000),
        })
        .catch(() => null);
      if (!pgnRes || !pgnRes.ok) return [];
      combinedPgn = await pgnRes.text();
      sourcePgnUrl = pgnUrl;
    }

    const state = parseFideMatchPgn(combinedPgn);
    if (state.completedGames === 0) return [];
    if (expectedFinishedRounds > 0 && state.completedGames < expectedFinishedRounds) {
      ctx.logFriction({
        adapterId: this.id,
        marketAddress: market.address,
        endpoint: sourcePgnUrl,
        status: 200,
        reason: `Parsed only ${state.completedGames}/${expectedFinishedRounds} finished rounds; aborting to prevent partial-score corruption.`,
      });
      return [];
    }

    const prevState = ctx.stateStore.get(this.id, market.address);
    // Monotonic guard: a match's completed game count can NEVER decrease!
    if (prevState?.lastNumericValue !== undefined && state.completedGames < prevState.lastNumericValue) {
      ctx.logFriction({
        adapterId: this.id,
        marketAddress: market.address,
        endpoint: sourcePgnUrl,
        status: 200,
        reason: `Completed game count regressed (${state.completedGames} < prior ${prevState.lastNumericValue}); aborting.`,
      });
      return [];
    }
    const sameGameCount = prevState?.lastNumericValue === state.completedGames;
    const strictlyNewGameCompleted =
      prevState?.lastNumericValue !== undefined && state.completedGames > prevState.lastNumericValue;
    const firstObservedAt =
      !prevState || strictlyNewGameCompleted
        ? new Date(ctx.nowMs).toISOString()
        : prevState.firstObservedAt ?? prevState.updatedAt;
    const firstObservedMs = Date.parse(firstObservedAt);
    const recentlyObservedNewGame =
      sameGameCount &&
      Boolean(prevState?.firstObservedAt) &&
      Number.isFinite(firstObservedMs) &&
      ctx.nowMs - firstObservedMs <= 6 * 3_600_000;
    const isFreshGameUpdate = strictlyNewGameCompleted || recentlyObservedNewGame;
    const unchangedGames = sameGameCount && !recentlyObservedNewGame;

    const markov = computeFideWorldChampionshipMarkov({
      gukeshScore: state.gukeshScore,
      sindarovScore: state.sindarovScore,
      gamesPlayed: state.completedGames,
      game1White: state.game1White,
    });

    const isGame8Market = /game\s*8/i.test(market.question);
    if (isGame8Market && state.completedGames > 8) {
      return [];
    }
    const wantsStrictLead = /strictly more|strictly ahead|more points than/i.test(market.question);
    const derivedYesPct = isGame8Market
      ? wantsStrictLead
        ? markov.probSindarovLeadsAfterG8Pct
        : markov.probSindarovLeadsOrTiedAfterG8Pct
      : markov.probDecidedByG14NoTiebreaksPct;
    const marketYesPct = Math.round(market.odds.yes * 100);
    const edgePp = Number((derivedYesPct - marketYesPct).toFixed(1));
    const direction: EvidenceCard["direction"] = edgePp >= 0 ? "YES" : "NO";
    const nowIso = new Date(ctx.nowMs).toISOString();
    const asOfDate = nowIso.slice(0, 10);

    // Check draw-rate sensitivity robustness: abstain (REVIEW) if direction flips across 55%..80% draw rates
    const pickSensProb = (s: (typeof markov.sensitivityByDrawRate)[number]): number =>
      isGame8Market
        ? wantsStrictLead
          ? s.probSindarovLeadsG8Pct
          : s.probSindarovLeadsOrTiedG8Pct
        : s.probDecidedG14Pct;
    const sensProbs = markov.sensitivityByDrawRate.map(pickSensProb);
    const allSameSide = sensProbs.every((p) => (direction === "YES" ? p > marketYesPct : p < marketYesPct));
    const sensText = markov.sensitivityByDrawRate
      .map((s) => `d=${Math.round(s.drawRate * 100)}%:${pickSensProb(s)}%`)
      .join(", ");

    ctx.stateStore.set({
      adapterId: this.id,
      marketAddress: market.address,
      payloadHash: sha1Short(`${state.completedGames}-${state.gukeshScore}-${state.sindarovScore}`),
      lastNumericValue: state.completedGames,
      lastAsOfDate: asOfDate,
      firstObservedAt,
      updatedAt: nowIso,
    });

    return [
      {
        marketId: market.address,
        sourceId: `adapter-${this.id}-${sha1Short(`${market.address}-G${state.completedGames}-${state.gukeshScore}-${state.sindarovScore}`)}`,
        adapterId: this.id,
        archetype: "elections",
        sourceUrl: sourcePgnUrl,
        publisher: "Lichess Official FIDE Broadcast + Exact Markov DP",
        domain: "lichess.org",
        language: "en",
        retrievedAt: nowIso,
        factText:
          `Completed FIDE World Championship 2026 PGN (${state.completedGames} completed games: Gukesh ${state.gukeshScore} – ${state.sindarovScore} Sindarov; Game 1 White=${state.game1White}). ` +
          `Exact Elo+Color DP Markov model (Sindarov ${markov.sindarovElo} vs Gukesh ${markov.gukeshElo}, +35 Elo White, FIDE G7/G8 color swap) computes ` +
          (isGame8Market
            ? `after-Game-8 probability for Sindarov ${wantsStrictLead ? "strictly ahead, >4.0 pts" : "ahead or tied, >=4.0 pts"}: ${derivedYesPct}%`
            : `match-decided-in-14-games probability, >=7.5 pts with no tiebreaks: ${derivedYesPct}%`) +
          ` (draw-rate sensitivity: ${sensText}).`,
        numericValue: state.completedGames,
        unit: "completed_games",
        asOfDate,
        priorValue: prevState?.lastNumericValue,
        delta: edgePp,
        direction,
        resolutionRelevance: `Exact Elo+Color DP Markov transition calculation from verified completed FIDE WC game results (Gukesh ${state.gukeshScore}–${state.sindarovScore} Sindarov after G${state.completedGames}, Sindarov 2778 vs Gukesh 2714).`,
        whyNew: `Live Lichess PGN update through Game ${state.completedGames} (${state.gukeshScore}–${state.sindarovScore}) recomputes Elo+Color Markov probability (${derivedYesPct}% vs ${marketYesPct}% market; ${sensText}).`,
        confidence: unchangedGames || !allSameSide ? 0.54 : 0.76,
        estimatedShiftPp: Number(Math.min(20, Math.max(5.5, Math.abs(edgePp) * 0.6)).toFixed(1)),
        rawExcerpt: `FIDE WC G${state.completedGames}: Gukesh ${state.gukeshScore} - ${state.sindarovScore} Sindarov (2778 vs 2714); Markov=${derivedYesPct}% vs market ${marketYesPct}% (${sensText}).`,
        stats: {
          completedGames: state.completedGames,
          gukeshScore: state.gukeshScore,
          sindarovScore: state.sindarovScore,
          sindarovElo: markov.sindarovElo,
          gukeshElo: markov.gukeshElo,
          derivedYesPct,
          marketYesPct,
          directionRobustAcrossDrawRates: String(allSameSide),
          freshLeadingIndicator: isFreshGameUpdate ? 1 : 0,
          forceReview: 1,
          forceReviewReason: unchangedGames
            ? "Completed game count unchanged since last check; waiting for next game completion."
            : !allSameSide
              ? "FIDE Markov direction flips across 55%..80% draw-rate sensitivity — manual REVIEW required."
              : "FIDE adapter held in manual REVIEW until verified on live Game 5 completion.",
        },
        csvRows: markov.csvRows,
      },
    ];
  },
};
