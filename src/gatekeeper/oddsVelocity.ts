import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { UpperDirection } from "../adapters/types.js";
import type { CompetitionMarket } from "../types.js";

export interface OddsSnapshot {
  at: string;
  marketAddress: string;
  yesProb: number; // 0..1
  potUsdc?: number | null;
}

export interface OddsVelocityResult {
  marketAddress: string;
  currentYesProb: number;
  priorYesProb60m: number | null;
  priorYesProb6h: number | null;
  has60mHistory: boolean;
  /** Signed percentage-point change in YES probability over ~60 minutes */
  deltaProb60mPp: number;
  /** Signed percentage-point change in YES probability over ~6 hours */
  deltaProb6hPp: number;
  /** Number of discrete odds moves (>= 1pp) observed AFTER source asOfDate */
  oddsTicksSinceAsOfDate: number;
  /** Pot drop (USDC) over last 6h if reported by markets.json */
  potDrop6hUsdc: number;
  movedSameDirection: boolean;
  pricedInTriggered: boolean;
  residualGapPp: number;
  decision: "PASS" | "REVIEW";
  reason: string;
}

export class OddsHistoryStore {
  private snapshots = new Map<string, OddsSnapshot[]>();
  private lastWriteMs = new Map<string, number>();

  constructor(private readonly filePath = path.resolve(process.cwd(), "logs", "odds-history.jsonl")) {
    this.load();
  }

  private load(): void {
    if (!existsSync(this.filePath)) return;
    try {
      const lines = readFileSync(this.filePath, "utf8").split(/\r?\n/).filter(Boolean);
      const cutoff = Date.now() - 24 * 3_600_000;
      for (const line of lines.slice(-5000)) {
        try {
          const entry = JSON.parse(line) as OddsSnapshot;
          if (!entry.marketAddress || typeof entry.yesProb !== "number") continue;
          const ms = Date.parse(entry.at);
          if (!Number.isFinite(ms) || ms < cutoff) continue;
          const key = entry.marketAddress.toLowerCase();
          const arr = this.snapshots.get(key) ?? [];
          arr.push(entry);
          this.snapshots.set(key, arr);
        } catch {
          // skip corrupt line
        }
      }
      for (const [key, arr] of this.snapshots.entries()) {
        arr.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
        const newest = arr[arr.length - 1];
        if (newest) {
          const newestMs = Date.parse(newest.at);
          if (Number.isFinite(newestMs)) {
            this.lastWriteMs.set(key, newestMs);
          }
        }
      }
    } catch {
      // resilient
    }
  }

  recordMarkets(markets: CompetitionMarket[], nowMs = Date.now(), minIntervalMs = 4 * 60_000): number {
    let written = 0;
    const nowIso = new Date(nowMs).toISOString();
    const toAppend: string[] = [];

    for (const m of markets) {
      const key = m.address.toLowerCase();
      const prevWrite = this.lastWriteMs.get(key) ?? 0;
      if (nowMs - prevWrite < minIntervalMs) continue;

      const snap: OddsSnapshot = {
        at: nowIso,
        marketAddress: m.address,
        yesProb: Number(m.odds.yes.toFixed(4)),
        potUsdc: typeof m.judgmentPotUsdc === "number" ? m.judgmentPotUsdc : null,
      };
      const arr = this.snapshots.get(key) ?? [];
      arr.push(snap);
      if (arr.length > 300) arr.splice(0, arr.length - 300);
      this.snapshots.set(key, arr);
      this.lastWriteMs.set(key, nowMs);
      toAppend.push(JSON.stringify(snap));
      written += 1;
    }

    if (toAppend.length > 0) {
      try {
        const dir = path.dirname(this.filePath);
        if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
        appendFileSync(this.filePath, `${toAppend.join("\n")}\n`, "utf8");
      } catch {
        // resilient
      }
    }
    return written;
  }

  getHistory(marketAddress: string): OddsSnapshot[] {
    return this.snapshots.get(marketAddress.toLowerCase()) ?? [];
  }

  private findClosest(hist: OddsSnapshot[], nowMs: number, targetMinAgo: number, minAgeMin: number, maxAgeMin: number): OddsSnapshot | null {
    const targetMs = nowMs - targetMinAgo * 60_000;
    let best: OddsSnapshot | null = null;
    let bestDist = Infinity;
    for (const snap of hist) {
      const ms = Date.parse(snap.at);
      if (!Number.isFinite(ms)) continue;
      const ageMin = (nowMs - ms) / 60_000;
      if (ageMin < minAgeMin || ageMin > maxAgeMin) continue;
      const dist = Math.abs(ms - targetMs);
      if (dist < bestDist) {
        bestDist = dist;
        best = snap;
      }
    }
    return best;
  }

  /**
   * Multi-Window Odds-Velocity Gate (60m + 6h + post-asOfDate ticks + pot depletion):
   * - Fail-closed option (`require60mHistory`): when true and <60m baseline exists, returns REVIEW.
   * - Downgrades APPROVE -> REVIEW if deltaProb60m >= 5pp OR deltaProb6h >= 6pp in same direction
   *   (unless residualGap >= 8pp AND pot didn't heavily drain), or if >= 2 discrete moves happened after source asOfDate.
   */
  evaluateVelocity(params: {
    market: CompetitionMarket;
    claimedDirection: UpperDirection;
    modelEstimatedShiftPp: number;
    sourceAsOfDate?: string;
    require60mHistory?: boolean;
    nowMs?: number;
  }): OddsVelocityResult {
    const nowMs = params.nowMs ?? Date.now();
    const currentYes = params.market.odds.yes;
    const hist = this.getHistory(params.market.address);

    const snap60m = this.findClosest(hist, nowMs, 60, 15, 120);
    const snap6h = this.findClosest(hist, nowMs, 360, 120, 480);

    // Count discrete odds moves >= 1 pp after source asOfDate
    let oddsTicksSinceAsOfDate = 0;
    const asOfMs = params.sourceAsOfDate ? Date.parse(params.sourceAsOfDate) : NaN;
    if (Number.isFinite(asOfMs)) {
      const after = hist.filter((s) => Date.parse(s.at) >= asOfMs);
      for (let i = 1; i < after.length; i += 1) {
        if (Math.abs(after[i]!.yesProb - after[i - 1]!.yesProb) >= 0.01) {
          oddsTicksSinceAsOfDate += 1;
        }
      }
    }

    const potNow = typeof params.market.judgmentPotUsdc === "number" ? params.market.judgmentPotUsdc : null;
    const potPrior = snap6h?.potUsdc ?? snap60m?.potUsdc ?? null;
    const potDrop6hUsdc =
      potNow !== null && potPrior !== null ? Number(Math.max(0, potPrior - potNow).toFixed(2)) : 0;

    const deltaProb60mPp = snap60m ? Number(((currentYes - snap60m.yesProb) * 100).toFixed(1)) : 0;
    const deltaProb6hPp = snap6h
      ? Number(((currentYes - snap6h.yesProb) * 100).toFixed(1))
      : deltaProb60mPp;

    const moved60mSame =
      Boolean(snap60m) &&
      ((params.claimedDirection === "YES" && deltaProb60mPp >= 5) ||
        (params.claimedDirection === "NO" && deltaProb60mPp <= -5));
    const moved6hSame =
      Boolean(snap6h) &&
      ((params.claimedDirection === "YES" && deltaProb6hPp >= 6) ||
        (params.claimedDirection === "NO" && deltaProb6hPp <= -6));

    const movedSameDirection = moved60mSame || moved6hSame;
    const sameDirMoveAbs = movedSameDirection
      ? Math.max(Math.abs(moved60mSame ? deltaProb60mPp : 0), Math.abs(moved6hSame ? deltaProb6hPp : 0))
      : 0;
    const residualGapPp = Number(Math.max(0, params.modelEstimatedShiftPp - sameDirMoveAbs).toFixed(1));

    const postAsOfTriggered = oddsTicksSinceAsOfDate >= 2;
    const potDrainConfirmed = potDrop6hUsdc >= 2;

    if (!snap60m) {
      if ((moved6hSame && (residualGapPp < 8 || potDrainConfirmed)) || potDrainConfirmed || postAsOfTriggered) {
        return {
          marketAddress: params.market.address,
          currentYesProb: currentYes,
          priorYesProb60m: null,
          priorYesProb6h: snap6h?.yesProb ?? null,
          has60mHistory: false,
          deltaProb60mPp: 0,
          deltaProb6hPp,
          oddsTicksSinceAsOfDate,
          potDrop6hUsdc,
          movedSameDirection: moved6hSame,
          pricedInTriggered: true,
          residualGapPp,
          decision: "REVIEW",
          reason: `Odds-Velocity Circuit Breaker (no 60m snap): 6h Δ=${deltaProb6hPp}pp, post-asOf ticks=${oddsTicksSinceAsOfDate}, potDrop=$${potDrop6hUsdc} (residual ${residualGapPp}pp) -> REVIEW.`,
        };
      }
      return {
        marketAddress: params.market.address,
        currentYesProb: currentYes,
        priorYesProb60m: null,
        priorYesProb6h: snap6h?.yesProb ?? null,
        has60mHistory: false,
        deltaProb60mPp: 0,
        deltaProb6hPp,
        oddsTicksSinceAsOfDate,
        potDrop6hUsdc,
        movedSameDirection: false,
        pricedInTriggered: false,
        residualGapPp: params.modelEstimatedShiftPp,
        decision: params.require60mHistory ? "REVIEW" : "PASS",
        reason: params.require60mHistory
          ? "Fail-closed: <60m odds history recorded so far; downgraded to REVIEW until velocity baseline builds."
          : "No 60m odds baseline yet; recording current odds snapshot.",
      };
    }

    if ((movedSameDirection && (residualGapPp < 8 || potDrainConfirmed)) || postAsOfTriggered) {
      return {
        marketAddress: params.market.address,
        currentYesProb: currentYes,
        priorYesProb60m: snap60m.yesProb,
        priorYesProb6h: snap6h?.yesProb ?? null,
        has60mHistory: true,
        deltaProb60mPp,
        deltaProb6hPp,
        oddsTicksSinceAsOfDate,
        potDrop6hUsdc,
        movedSameDirection,
        pricedInTriggered: true,
        residualGapPp,
        decision: "REVIEW",
        reason: `Odds-Velocity Circuit Breaker: 60m Δ=${deltaProb60mPp}pp, 6h Δ=${deltaProb6hPp}pp, post-asOf ticks=${oddsTicksSinceAsOfDate}, potDrop=$${potDrop6hUsdc} (residual ${residualGapPp}pp) -> REVIEW.`,
      };
    }

    return {
      marketAddress: params.market.address,
      currentYesProb: currentYes,
      priorYesProb60m: snap60m.yesProb,
      priorYesProb6h: snap6h?.yesProb ?? null,
      has60mHistory: true,
      deltaProb60mPp,
      deltaProb6hPp,
      oddsTicksSinceAsOfDate,
      potDrop6hUsdc,
      movedSameDirection,
      pricedInTriggered: false,
      residualGapPp,
      decision: "PASS",
      reason: `Velocity clear (60m Δ=${deltaProb60mPp}pp, 6h Δ=${deltaProb6hPp}pp, potDrop=$${potDrop6hUsdc}).`,
    };
  }
}
