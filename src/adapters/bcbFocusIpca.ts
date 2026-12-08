import type { CompetitionMarket } from "../types.js";
import { sha1Short, type AdapterRunContext, type EvidenceCard, type PrimaryAdapter } from "./types.js";

const BCB_FOCUS_IPCA_URL =
  "https://olinda.bcb.gov.br/olinda/servico/Expectativas/versao/v1/odata/ExpectativaMercadoMensais?%24top=12&%24filter=Indicador%20eq%20%27IPCA%27%20and%20DataReferencia%20eq%20%2711%2F2026%27&%24orderby=Data%20desc&%24format=json";

interface BcbFocusRow {
  Indicador: string;
  Data: string;
  DataReferencia: string;
  Media: number;
  Mediana: number;
  DesvioPadrao: number;
  Minimo: number;
  Maximo: number;
  numeroRespondentes: number;
  baseCalculo: number;
}

/**
 * Fat-tailed Student-t CDF (df = 5) evaluated via closed-form exact analytical expression:
 * Prevents economist herding from producing overconfident Normal tails on inflation surprises.
 */
export function studentT5Cdf(t: number): number {
  const x = t / Math.sqrt(5);
  const denom = 1 + x * x;
  return 0.5 + (Math.atan(x) + (x / denom) * (1 + (2 / 3) / denom)) / Math.PI;
}

/** Effective dispersion accounting for economist herding + historical IBGE IPCA surprise error (0.12 pp). */
export function computeBcbEffectiveSigma(surveyStdDev: number): number {
  const s = Number.isFinite(surveyStdDev) && surveyStdDev > 0 ? surveyStdDev : 0.06;
  return Number(Math.sqrt(s * s + 0.12 * 0.12).toFixed(4));
}

export function extractPercentThreshold(question: string): number | null {
  const m = question.match(/(\d+(?:\.\d+)?)\s*%/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

export const bcbFocusIpcaAdapter: PrimaryAdapter = {
  id: "bcb-focus-ipca",
  name: "Banco Central do Brasil (BCB Focus) Fat-Tailed Survey Nowcast",
  archetype: "cpi_macro",
  endpoint: BCB_FOCUS_IPCA_URL,
  lastVerified: "2026-11-29",

  matches(market: CompetitionMarket): boolean {
    const text = `${market.question} ${(market.dataSources ?? []).join(" ")}`.toLowerCase();
    return text.includes("brazil") && text.includes("ipca");
  },

  async fetchEvidence(market: CompetitionMarket, ctx: AdapterRunContext): Promise<EvidenceCard[]> {
    const thresholdPct = extractPercentThreshold(market.question) ?? 0.35;
    // IBGE reports IPCA to 2 decimal places: >= 0.35% resolves YES for latent value >= 0.345%
    const latentThresholdPct = Number((thresholdPct - 0.005).toFixed(3));

    const res = await ctx
      .fetchFn(BCB_FOCUS_IPCA_URL, {
        headers: { "User-Agent": "TriLingualEvidenceScout/1.0", Accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
      })
      .catch(() => null);

    if (!res || !res.ok) {
      ctx.logFriction({
        adapterId: this.id,
        marketAddress: market.address,
        endpoint: BCB_FOCUS_IPCA_URL,
        status: res?.status ?? 0,
        reason: `BCB Focus OData returned HTTP ${res?.status ?? 0}`,
      });
      return [];
    }

    const json = (await res.json()) as { value?: BcbFocusRow[] };
    const rows = Array.isArray(json.value) ? json.value : [];
    const fullPanel = rows.filter((r) => r.baseCalculo === 0);
    const recent5d = rows.filter((r) => r.baseCalculo === 1);
    const latestFull = fullPanel[0];
    const latest5d = recent5d[0];
    if (!latestFull || !Number.isFinite(latestFull.Media) || !Number.isFinite(latestFull.Mediana)) {
      return [];
    }

    // Always anchor on the FULL Focus panel (baseCalculo=0) and record 5d momentum separately
    const prevFull = fullPanel[1];
    const revisionBps =
      prevFull && Number.isFinite(prevFull.Mediana)
        ? Number(((latestFull.Mediana - prevFull.Mediana) * 100).toFixed(1))
        : 0;
    const smallSample = latestFull.numeroRespondentes < 50;

    // Effective sigma = sqrt(sigmaSurvey^2 + 0.12^2) with Student-t(df=5) fat-tailed distribution
    const sigmaEff = computeBcbEffectiveSigma(latestFull.DesvioPadrao);
    // Scale Student-t(df=5) so its variance matches sigmaEff^2 (var(t_5) = 5/3 -> scale = sigmaEff * sqrt(3/5))
    const tScale = sigmaEff * Math.sqrt(3 / 5);
    const probGe = (thr: number) => {
      const latent = thr - 0.005;
      const tStat = (latent - latestFull.Media) / tScale;
      return Number(((1 - studentT5Cdf(tStat)) * 100).toFixed(1));
    };

    const wantsBelow = /\b(?:below|under|less\s+than|lower\s+than)\b|<=?|≤/i.test(market.question);
    const probGeThreshold = probGe(thresholdPct);
    const derivedYesPct = wantsBelow
      ? Number((100 - probGeThreshold).toFixed(1))
      : probGeThreshold;
    const marketYesPct = Math.round(market.odds.yes * 100);
    const edgePp = Number((derivedYesPct - marketYesPct).toFixed(1));
    const direction: EvidenceCard["direction"] = edgePp >= 0 ? "YES" : "NO";

    const ladderThresholds = [0.25, 0.30, thresholdPct, 0.40, 0.45].filter(
      (v, i, a) => a.indexOf(v) === i,
    );
    const ladder = ladderThresholds.map((t) => ({ threshold: t, probGePct: probGe(t) }));

    const nowIso = new Date(ctx.nowMs).toISOString();
    const asOfDate = latestFull.Data.slice(0, 10);
    const surveyDateMs = Date.parse(`${asOfDate}T00:00:00Z`);
    const surveyDow = Number.isFinite(surveyDateMs) ? new Date(surveyDateMs).getUTCDay() : -1;
    // BCB Focus closes Friday (UTC day 5) and publishes Monday 08:25 BRT (11:25 UTC) = +3 days
    const releaseOffsetDays = surveyDow === 5 ? 3 : 0;
    const rawPubMs = Number.isFinite(surveyDateMs)
      ? surveyDateMs + releaseOffsetDays * 24 * 3_600_000 + (11 * 60 + 25) * 60_000
      : ctx.nowMs;
    const publishedIso = new Date(Math.min(ctx.nowMs, rawPubMs)).toISOString();

    const csvRows: string[][] = [
      ["date", "window", "respondents", "mean_pct", "median_pct", "survey_sd", "sigma_eff_t5", "min_pct", "max_pct"],
      ...rows.slice(0, 8).map((r) => [
        r.Data,
        r.baseCalculo === 1 ? "last_5_business_days" : "full_panel_30d",
        String(r.numeroRespondentes),
        String(r.Media),
        String(r.Mediana),
        String(r.DesvioPadrao ?? ""),
        String(sigmaEff),
        String(r.Minimo),
        String(r.Maximo),
      ]),
      ...ladder.map((l) => [
        asOfDate,
        `STUDENT_T5_P_GE_${l.threshold.toFixed(2)}%_LATENT_${(l.threshold - 0.005).toFixed(3)}%`,
        String(latestFull.numeroRespondentes),
        String(l.probGePct),
        "",
        "",
        String(sigmaEff),
        "",
        "",
      ]),
    ];

    const ladderText = ladder
      .map((l) => `P(>=${l.threshold.toFixed(2)}%)=${l.probGePct}%`)
      .join(", ");

    const factText =
      `Survey-based nowcast (NOT an official IBGE print): Banco Central do Brasil (BCB) Focus full-panel OData survey for Nov 2026 IPCA ` +
      `(as of ${asOfDate}, n=${latestFull.numeroRespondentes}) reports median ${latestFull.Mediana.toFixed(2)}% MoM (mean ${latestFull.Media.toFixed(4)}%, ` +
      `revision ${revisionBps >= 0 ? "+" : ""}${revisionBps} bps)` +
      (latest5d ? `; latest 5-day cohort (n=${latest5d.numeroRespondentes}) median is ${latest5d.Mediana.toFixed(2)}%. ` : ". ") +
      `Using a fat-tailed Student-t(df=5) distribution with effective sigma=${sigmaEff} pp (sqrt(survey_sd^2 + 0.12^2)) and IBGE 2-decimal rounding ` +
      `(>=${thresholdPct.toFixed(2)}% => latent >=${latentThresholdPct}%) yields survey-nowcast P=${derivedYesPct}% vs market ${marketYesPct}% YES ` +
      `(${edgePp >= 0 ? "+" : ""}${edgePp} pp). Exceedance ladder: ${ladderText}.`;

    const whyNew = `Full-panel BCB Focus survey-based nowcast (${asOfDate}, n=${latestFull.numeroRespondentes}, Student-t5 sigma_eff=${sigmaEff} pp, IBGE ${latentThresholdPct}% rounding threshold) implies ${derivedYesPct}% YES vs ${marketYesPct}% market.`;

    const resolutionRelevance = `Provides a fat-tailed survey-based nowcast anchored to the full BCB Focus institutional distribution for Nov 2026 IPCA (accounting for IBGE 2-decimal rounding >=${latentThresholdPct}%) ahead of Dec 11 release.`;

    ctx.stateStore.set({
      adapterId: this.id,
      marketAddress: market.address,
      payloadHash: sha1Short(`${asOfDate}-${latestFull.Mediana}-${latestFull.numeroRespondentes}`),
      lastNumericValue: latestFull.Mediana,
      lastAsOfDate: asOfDate,
      updatedAt: nowIso,
    });

    return [
      {
        marketId: market.address,
        sourceId: `adapter-${this.id}-${sha1Short(`${asOfDate}-${latestFull.Mediana}-${latestFull.numeroRespondentes}`)}`,
        adapterId: this.id,
        archetype: "cpi_macro",
        sourceUrl: BCB_FOCUS_IPCA_URL,
        publisher: "Banco Central do Brasil (BCB Focus Survey Nowcast)",
        domain: "olinda.bcb.gov.br",
        language: "en",
        retrievedAt: nowIso,
        factText,
        numericValue: latestFull.Mediana,
        unit: "% MoM",
        thresholdValue: thresholdPct,
        asOfDate,
        delta: edgePp,
        direction,
        resolutionRelevance,
        whyNew,
        confidence: smallSample ? 0.52 : Math.min(0.82, 0.60 + Math.min(0.22, Math.abs(edgePp) / 65)),
        estimatedShiftPp: Number(Math.min(18, Math.max(5.5, Math.abs(edgePp) * 0.5)).toFixed(1)),
        rawExcerpt: `BCB Focus survey-based nowcast IPCA 11/2026 (${asOfDate}, n=${latestFull.numeroRespondentes}): median=${latestFull.Mediana}%, sigma_eff=${sigmaEff}, Student-t5 P(>=${thresholdPct}%)=${derivedYesPct}%.`,
        stats: {
          publishedIso,
          fullMedianPct: latestFull.Mediana,
          recent5dMedianPct: latest5d?.Mediana ?? latestFull.Mediana,
          respondents: latestFull.numeroRespondentes,
          sigmaEff,
          latentThresholdPct,
          derivedYesPct,
          marketYesPct,
          edgePp,
          ...(smallSample ? { forceReview: 1, forceReviewReason: `Small BCB Focus sample (n=${latestFull.numeroRespondentes} < 50).` } : {}),
        },
        csvRows,
      },
    ];
  },
};
