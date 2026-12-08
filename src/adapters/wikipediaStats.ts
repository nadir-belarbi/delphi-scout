import type { CompetitionMarket } from "../types.js";
import { sha1Short, type AdapterRunContext, type EvidenceCard, type PrimaryAdapter } from "./types.js";

const WIKI_SITEINFO_URL =
  "https://en.wikipedia.org/w/api.php?action=query&meta=siteinfo&siprop=statistics&format=json";

export function extractArticleThreshold(question: string): number | null {
  const m = question.match(/(\d{1,3}(?:,\d{3})+|\d{6,})\s*articles?/i);
  if (!m) return null;
  const n = Number(m[1]!.replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
}

export const wikipediaStatsAdapter: PrimaryAdapter = {
  id: "wikipedia-siteinfo-articles",
  name: "English Wikipedia Siteinfo & New-Article Rate",
  archetype: "wikipedia_metrics",
  endpoint: WIKI_SITEINFO_URL,
  lastVerified: "2026-11-28",

  matches(market: CompetitionMarket): boolean {
    const text = `${market.question} ${(market.dataSources ?? []).join(" ")}`.toLowerCase();
    return text.includes("wikipedia") && (text.includes("siteinfo") || text.includes("articles"));
  },

  async fetchEvidence(market: CompetitionMarket, ctx: AdapterRunContext): Promise<EvidenceCard[]> {
    const threshold = extractArticleThreshold(market.question);
    if (threshold === null) return [];

    const headers = { "User-Agent": "TriLingualEvidenceScout/1.0 (https://delphi.fyi)", Accept: "application/json" };
    const siteRes = await ctx
      .fetchFn(WIKI_SITEINFO_URL, { headers, signal: AbortSignal.timeout(10_000) })
      .catch(() => null);

    if (!siteRes || !siteRes.ok) {
      ctx.logFriction({
        adapterId: this.id,
        marketAddress: market.address,
        endpoint: WIKI_SITEINFO_URL,
        status: siteRes?.status ?? 0,
        reason: "Wikipedia siteinfo API fetch failed",
      });
      return [];
    }

    const siteJson = (await siteRes.json()) as {
      query?: { statistics?: { articles?: number; pages?: number; edits?: number; activeusers?: number } };
    };
    const currentArticles = siteJson.query?.statistics?.articles;
    if (typeof currentArticles !== "number" || !Number.isFinite(currentArticles)) return [];

    // Fetch Wikimedia official daily net new content pages over last 14 days for empirical daily velocity
    const endDate = new Date(ctx.nowMs - 24 * 3600_000);
    const startDate = new Date(ctx.nowMs - 15 * 24 * 3600_000);
    const ymd = (d: Date) => d.toISOString().slice(0, 10).replace(/-/g, "");
    const rateUrl = `https://wikimedia.org/api/rest_v1/metrics/edited-pages/new/en.wikipedia/all-editor-types/content/daily/${ymd(startDate)}/${ymd(endDate)}`;
    const rateRes = await ctx
      .fetchFn(rateUrl, { headers, signal: AbortSignal.timeout(8_000) })
      .catch(() => null);

    let dailyCreationRates: Array<{ day: string; created: number }> = [];
    if (rateRes && rateRes.ok) {
      try {
        const rj = (await rateRes.json()) as {
          items?: Array<{ results?: Array<{ timestamp?: string; new_pages?: number }> }>;
        };
        dailyCreationRates = (rj.items?.[0]?.results ?? [])
          .filter((x) => typeof x.new_pages === "number" && x.timestamp)
          .map((x) => ({ day: String(x.timestamp).slice(0, 10), created: x.new_pages! }));
      } catch {
        dailyCreationRates = [];
      }
    }

    // Target resolution time (Dec 10, 2026 12:00 UTC or market.closeAt)
    const rawCloseMs = market.closeAt ? Date.parse(market.closeAt) : Number.NaN;
    const rawCutoffMs = Date.parse(market.evidenceCutoffAt);
    const targetMs = Number.isFinite(rawCloseMs)
      ? rawCloseMs
      : Number.isFinite(rawCutoffMs)
        ? rawCutoffMs + 24 * 3600_000
        : ctx.nowMs + 7 * 24 * 3600_000;
    const daysRemaining = Math.max(0.1, (targetMs - ctx.nowMs) / (24 * 3600_000));
    const gapArticles = threshold - currentArticles;

    // P0: If Wikipedia is already at/above the threshold, return BLOCK/skip so we don't submit redundant evidence
    if (gapArticles <= 0) {
      ctx.logFriction({
        adapterId: this.id,
        marketAddress: market.address,
        endpoint: WIKI_SITEINFO_URL,
        status: 200,
        reason: `Wikipedia articles (${currentArticles}) already >= threshold (${threshold}); skipping already-crossed market.`,
      });
      return [];
    }

    const requiredNetPerDay = Number((gapArticles / daysRemaining).toFixed(1));

    // Use 7-day MEDIAN (robust against bot bursts / single-day spikes)
    const recent7 = dailyCreationRates.slice(-7).map((r) => r.created).sort((a, b) => a - b);
    const medianGrossPerDay =
      recent7.length > 0
        ? Number(
            (recent7.length % 2 === 1
              ? recent7[Math.floor(recent7.length / 2)]!
              : (recent7[recent7.length / 2 - 1]! + recent7[recent7.length / 2]!) / 2
            ).toFixed(1),
          )
        : null;
    // Historical en.wiki deletion/redirect attrition is ~35-45% of gross new content pages (conservative net factor ~0.58)
    const estNetPerDay = medianGrossPerDay !== null ? Number((medianGrossPerDay * 0.58).toFixed(1)) : 450;
    const projectedTotal = Math.round(currentArticles + estNetPerDay * daysRemaining);
    const projectedMargin = projectedTotal - threshold;
    // Normal en.wiki net variance is ~380..540 net articles/day — cap inside normal variance at REVIEW
    const withinNormalVariance = requiredNetPerDay >= 350 && requiredNetPerDay <= 560;

    const nowIso = new Date(ctx.nowMs).toISOString();
    const asOfDate = nowIso.slice(0, 10);
    const direction: EvidenceCard["direction"] = projectedMargin >= 0 ? "YES" : "NO";

    const csvRows: string[][] = [
      ["metric", "value", "unit", "source"],
      ["current_articles", String(currentArticles), "articles", "en.wikipedia.org/w/api.php (content articles)"],
      ["target_threshold", String(threshold), "articles", "delphi_criteria"],
      ["articles_needed", String(gapArticles), "articles", "threshold - current"],
      ["days_remaining", daysRemaining.toFixed(2), "days", "target_utc - retrieved_utc"],
      ["required_net_per_day", String(requiredNetPerDay), "articles/day", "articles_needed / days_remaining"],
      ...(medianGrossPerDay !== null
        ? [
            ["observed_7d_median_gross_per_day", String(medianGrossPerDay), "pages/day", "wikimedia.org/api/rest_v1"],
            ["estimated_net_per_day_58pct", String(estNetPerDay), "articles/day", "7d_median_gross * 0.58"],
          ]
        : []),
      ["projected_total_at_resolution", String(projectedTotal), "articles", "current + est_net * days"],
    ];

    const factText =
      `English Wikipedia's live siteinfo API reports ${currentArticles.toLocaleString("en-US")} content articles on ${asOfDate} (${nowIso.slice(11, 16)} UTC), ` +
      `leaving a gap of ${gapArticles.toLocaleString("en-US")} articles over ${daysRemaining.toFixed(2)} days to reach the ${threshold.toLocaleString("en-US")} threshold ` +
      `— requiring ${requiredNetPerDay} net new articles/day` +
      (medianGrossPerDay !== null
        ? ` (Wikimedia's 7-day median new-content-page rate is ${medianGrossPerDay}/day gross, ~${estNetPerDay}/day net after deletions, projecting ${projectedTotal.toLocaleString("en-US")} articles, margin ${projectedMargin >= 0 ? "+" : ""}${projectedMargin}).`
        : `.`);

    const whyNew = `Live timestamped siteinfo content-article count (${currentArticles.toLocaleString("en-US")}) paired with exact remaining-horizon required velocity (${requiredNetPerDay} net/day)${medianGrossPerDay !== null ? ` and Wikimedia 7-day median creation rate (${medianGrossPerDay}/day gross)` : ""}.`;

    const resolutionRelevance = `Queries the exact official resolution endpoint (en.wikipedia.org/w/api.php?action=query&meta=siteinfo&siprop=statistics — content articles field) and calculates the net article growth rate required to reach ≥${threshold.toLocaleString("en-US")} articles at resolution.`;

    ctx.stateStore.set({
      adapterId: this.id,
      marketAddress: market.address,
      payloadHash: sha1Short(`${asOfDate}-${currentArticles}`),
      lastNumericValue: currentArticles,
      lastAsOfDate: asOfDate,
      updatedAt: nowIso,
    });

    return [
      {
        marketId: market.address,
        sourceId: `adapter-${this.id}-${sha1Short(`${market.address}-${asOfDate}-${currentArticles}`)}`,
        adapterId: this.id,
        archetype: "wikipedia_metrics",
        sourceUrl: medianGrossPerDay !== null ? rateUrl : WIKI_SITEINFO_URL,
        publisher: "Wikimedia Foundation / English Wikipedia API",
        domain: medianGrossPerDay !== null ? "wikimedia.org" : "en.wikipedia.org",
        language: "en",
        retrievedAt: nowIso,
        factText,
        numericValue: currentArticles,
        unit: "articles",
        thresholdValue: threshold,
        asOfDate,
        delta: -gapArticles,
        direction,
        resolutionRelevance,
        whyNew,
        confidence: withinNormalVariance ? 0.54 : Math.min(0.82, Math.max(0.6, 0.62 + Math.min(0.2, Math.abs(projectedMargin) / 4000))),
        estimatedShiftPp: withinNormalVariance ? 4.5 : Number(Math.min(14, Math.max(5.5, Math.abs(projectedMargin) / 300 + 4)).toFixed(1)),
        rawExcerpt: `en.wikipedia articles=${currentArticles}; threshold=${threshold}; needed=${gapArticles} in ${daysRemaining.toFixed(2)}d (${requiredNetPerDay}/day vs 7d median net ~${estNetPerDay}/day); projected=${projectedTotal}.`,
        stats: {
          currentArticles,
          threshold,
          gapArticles,
          daysRemaining: Number(daysRemaining.toFixed(2)),
          requiredNetPerDay,
          ...(medianGrossPerDay !== null ? { medianGrossPerDay } : {}),
          projectedTotal,
          projectedMargin,
          ...(withinNormalVariance
            ? {
                forceReview: 1,
                forceReviewReason: `Required Wikipedia net pace (${requiredNetPerDay}/day) falls within normal variance (350-560/day) — capped at REVIEW.`,
              }
            : {}),
        },
        csvRows,
      },
    ];
  },
};
