/**
 * Deterministic Exact Dynamic-Programming Markov Transition Model for the
 * 2026 FIDE World Chess Championship (14-game classical match, 7.5 points to win).
 *
 * Uses verified classical Elo ratings (Sindarov 2778 vs Gukesh 2714, +64 Elo)
 * plus dynamic White +35 Elo color advantage per remaining round (including official
 * FIDE WC color swap after Game 7: Games 7 & 8 share the same White player, then alternate).
 */

export const FIDE_WC_2026_RATINGS = {
  sindarovElo: 2778,
  gukeshElo: 2714,
  whiteAdvantageElo: 35,
} as const;

export interface FideMatchMarkovInput {
  gukeshScore: number; // e.g., 2.0
  sindarovScore: number; // e.g., 2.0
  gamesPlayed: number; // 0..14
  /** Which player had White in Game 1 ("sindarov" | "gukesh"); default "gukesh" */
  game1White?: "sindarov" | "gukesh";
  sindarovElo?: number;
  gukeshElo?: number;
  whiteAdvantageElo?: number;
  /** Baseline classical WC draw rate at equal Elo (default 0.62) */
  pDraw?: number;
  /** Optional legacy override for symmetric tests */
  pSindarovWin?: number;
  pGukeshWin?: number;
}

export interface FideMatchMarkovResult {
  gamesPlayed: number;
  gukeshScore: number;
  sindarovScore: number;
  sindarovElo: number;
  gukeshElo: number;
  probSindarovLeadsAfterG8Pct: number;
  probSindarovLeadsOrTiedAfterG8Pct: number;
  probGukeshLeadsAfterG8Pct: number;
  probTiedAfterG8Pct: number;
  probDecidedByG14NoTiebreaksPct: number;
  probGukeshWinsMatchPct: number;
  probSindarovWinsMatchPct: number;
  probTiebreaksPct: number;
  sensitivityByDrawRate: Array<{
    drawRate: number;
    probSindarovLeadsG8Pct: number;
    probSindarovLeadsOrTiedG8Pct: number;
    probDecidedG14Pct: number;
  }>;
  csvRows: string[][];
}

/**
 * Standard FIDE WC 14-game color schedule:
 * Games 1..7 alternate starting with game1White; Game 8 repeats Game 7's colors (color swap),
 * then Games 9..14 alternate again.
 */
export function getWhitePlayerForRound(
  round1To14: number,
  game1White: "sindarov" | "gukesh" = "gukesh",
): "sindarov" | "gukesh" {
  const other: "sindarov" | "gukesh" = game1White === "gukesh" ? "sindarov" : "gukesh";
  if (round1To14 <= 7) {
    return round1To14 % 2 === 1 ? game1White : other;
  }
  // Color swap at Game 8 (same White as Game 7, which is game1White)
  return round1To14 % 2 === 0 ? game1White : other;
}

/**
 * Converts Elo difference (including +35 White advantage) and base draw rate into (pSindarovWin, pDraw, pGukeshWin).
 */
export function roundOutcomeProbsFromElo(params: {
  sindarovElo: number;
  gukeshElo: number;
  whitePlayer: "sindarov" | "gukesh";
  whiteAdvantageElo: number;
  baseDrawRate: number;
}): { pSind: number; pDraw: number; pGuk: number } {
  const eloDiffSind =
    params.sindarovElo -
    params.gukeshElo +
    (params.whitePlayer === "sindarov" ? params.whiteAdvantageElo : -params.whiteAdvantageElo);

  // Expected score for Sindarov via standard FIDE Elo logistic formula
  const expSind = 1 / (1 + Math.pow(10, -eloDiffSind / 400));
  // Draw rate tapers gently as Elo mismatch grows
  const drawRate = Math.max(
    0.2,
    Math.min(0.85, params.baseDrawRate * Math.exp(-(eloDiffSind * eloDiffSind) / (2 * 260 * 260))),
  );
  const maxDrawAllowed = 2 * Math.min(expSind, 1 - expSind);
  const pDraw = Math.min(drawRate, maxDrawAllowed);
  const pSind = Math.max(0, expSind - pDraw / 2);
  const pGuk = Math.max(0, 1 - pSind - pDraw);
  return { pSind, pDraw, pGuk };
}

function runDp(input: FideMatchMarkovInput, baseDrawRate: number): {
  pSLeads8: number;
  pGLeads8: number;
  pTied8: number;
  pGWins14: number;
  pSWins14: number;
  pTie14: number;
} {
  const sindElo = input.sindarovElo ?? FIDE_WC_2026_RATINGS.sindarovElo;
  const gukElo = input.gukeshElo ?? FIDE_WC_2026_RATINGS.gukeshElo;
  const whiteAdv = input.whiteAdvantageElo ?? FIDE_WC_2026_RATINGS.whiteAdvantageElo;
  const game1White = input.game1White ?? "gukesh";

  const startG = Math.round(input.gukeshScore * 2);
  const startS = Math.round(input.sindarovScore * 2);

  const evolveToGame = (targetGame: number, stopAt15: boolean): Map<string, number> => {
    let dist = new Map<string, number>([[`${startG}:${startS}`, 1.0]]);
    for (let g = input.gamesPlayed; g < targetGame; g += 1) {
      const roundNum = g + 1;
      const probs =
        input.pSindarovWin !== undefined && input.pGukeshWin !== undefined
          ? {
              pSind: input.pSindarovWin,
              pDraw: Math.max(0, 1 - input.pSindarovWin - input.pGukeshWin),
              pGuk: input.pGukeshWin,
            }
          : roundOutcomeProbsFromElo({
              sindarovElo: sindElo,
              gukeshElo: gukElo,
              whitePlayer: getWhitePlayerForRound(roundNum, game1White),
              whiteAdvantageElo: whiteAdv,
              baseDrawRate,
            });

      const next = new Map<string, number>();
      const add = (k: string, p: number) => next.set(k, (next.get(k) ?? 0) + p);
      for (const [k, prob] of dist.entries()) {
        const [gh, sh] = k.split(":").map(Number) as [number, number];
        if (stopAt15 && (gh >= 15 || sh >= 15)) {
          add(k, prob);
          continue;
        }
        add(`${gh + 2}:${sh}`, prob * probs.pGuk);
        add(`${gh + 1}:${sh + 1}`, prob * probs.pDraw);
        add(`${gh}:${sh + 2}`, prob * probs.pSind);
      }
      dist = next;
    }
    return dist;
  };

  const distG8 = evolveToGame(Math.max(input.gamesPlayed, 8), true);
  let pSLeads8 = 0;
  let pGLeads8 = 0;
  let pTied8 = 0;
  for (const [k, prob] of distG8.entries()) {
    const [gh, sh] = k.split(":").map(Number) as [number, number];
    if (sh > gh) pSLeads8 += prob;
    else if (gh > sh) pGLeads8 += prob;
    else pTied8 += prob;
  }

  const distG14 = evolveToGame(14, true);
  let pGWins14 = 0;
  let pSWins14 = 0;
  let pTie14 = 0;
  for (const [k, prob] of distG14.entries()) {
    const [gh, sh] = k.split(":").map(Number) as [number, number];
    if (gh >= 15) pGWins14 += prob;
    else if (sh >= 15) pSWins14 += prob;
    else pTie14 += prob;
  }

  return { pSLeads8, pGLeads8, pTied8, pGWins14, pSWins14, pTie14 };
}

export function computeFideWorldChampionshipMarkov(
  input: FideMatchMarkovInput,
): FideMatchMarkovResult {
  const baseDraw = input.pDraw ?? 0.62;
  const sindElo = input.sindarovElo ?? FIDE_WC_2026_RATINGS.sindarovElo;
  const gukElo = input.gukeshElo ?? FIDE_WC_2026_RATINGS.gukeshElo;
  const whiteAdv = input.whiteAdvantageElo ?? FIDE_WC_2026_RATINGS.whiteAdvantageElo;

  const main = runDp(input, baseDraw);
  const sensitivityByDrawRate = [0.55, 0.62, 0.70, 0.80].map((dr) => {
    const s = runDp(input, dr);
    return {
      drawRate: dr,
      probSindarovLeadsG8Pct: Number((s.pSLeads8 * 100).toFixed(1)),
      probSindarovLeadsOrTiedG8Pct: Number(((s.pSLeads8 + s.pTied8) * 100).toFixed(1)),
      probDecidedG14Pct: Number(((s.pGWins14 + s.pSWins14) * 100).toFixed(1)),
    };
  });

  const csvRows: string[][] = [
    ["horizon", "outcome", "probability_pct", "model_params"],
    [
      "After_Game_8",
      "Sindarov_strictly_ahead",
      (main.pSLeads8 * 100).toFixed(2),
      `score=${input.gukeshScore}-${input.sindarovScore} after G${input.gamesPlayed}; Elo=${sindElo} vs ${gukElo}; White=+${whiteAdv}; baseDraw=${baseDraw}`,
    ],
    ["After_Game_8", "Tied", (main.pTied8 * 100).toFixed(2), "exact_DP_Markov_Elo_Color"],
    ["After_Game_8", "Gukesh_strictly_ahead", (main.pGLeads8 * 100).toFixed(2), "exact_DP_Markov_Elo_Color"],
    [
      "After_Game_14",
      "Decided_No_Tiebreaks_Ge_7.5",
      ((main.pGWins14 + main.pSWins14) * 100).toFixed(2),
      "exact_DP_Markov_Elo_Color",
    ],
    ["After_Game_14", "Gukesh_reaches_7.5", (main.pGWins14 * 100).toFixed(2), "exact_DP_Markov_Elo_Color"],
    ["After_Game_14", "Sindarov_reaches_7.5", (main.pSWins14 * 100).toFixed(2), "exact_DP_Markov_Elo_Color"],
    ["After_Game_14", "Tiebreaks_7_to_7", (main.pTie14 * 100).toFixed(2), "exact_DP_Markov_Elo_Color"],
    ...sensitivityByDrawRate.map((s) => [
      `Sensitivity_Draw_${Math.round(s.drawRate * 100)}%`,
      "Sindarov_leads_G8 / Decided_G14",
      `${s.probSindarovLeadsG8Pct}% / ${s.probDecidedG14Pct}%`,
      "draw_rate_sensitivity",
    ]),
  ];

  return {
    gamesPlayed: input.gamesPlayed,
    gukeshScore: input.gukeshScore,
    sindarovScore: input.sindarovScore,
    sindarovElo: sindElo,
    gukeshElo: gukElo,
    probSindarovLeadsAfterG8Pct: Number((main.pSLeads8 * 100).toFixed(1)),
    probSindarovLeadsOrTiedAfterG8Pct: Number(((main.pSLeads8 + main.pTied8) * 100).toFixed(1)),
    probGukeshLeadsAfterG8Pct: Number((main.pGLeads8 * 100).toFixed(1)),
    probTiedAfterG8Pct: Number((main.pTied8 * 100).toFixed(1)),
    probDecidedByG14NoTiebreaksPct: Number(((main.pGWins14 + main.pSWins14) * 100).toFixed(1)),
    probGukeshWinsMatchPct: Number((main.pGWins14 * 100).toFixed(1)),
    probSindarovWinsMatchPct: Number((main.pSWins14 * 100).toFixed(1)),
    probTiebreaksPct: Number((main.pTie14 * 100).toFixed(1)),
    sensitivityByDrawRate,
    csvRows,
  };
}
