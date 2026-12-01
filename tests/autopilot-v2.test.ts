import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { bcbFocusIpcaAdapter, computeBcbEffectiveSigma } from "../src/adapters/bcbFocusIpca.js";
import { computeWeightedGasHddDraw, eiaNatgasAdapter, parseEiaNgsHtml, US_GAS_HDD_CITIES } from "../src/adapters/eiaNatgas.js";
import { fideWcLiveAdapter, parseFideMatchPgn } from "../src/adapters/fideWcLive.js";
import { computeFideWorldChampionshipMarkov } from "../src/adapters/fideWcMarkov.js";
import { buildGermanLaenderCompositeCard } from "../src/adapters/macroCpi.js";
import { computeOpenMeteoEnsembleExceedance, getSeasonalKnycBiasF, nwsWeatherAdapter } from "../src/adapters/nwsWeather.js";
import { openf1AbuDhabiAdapter } from "../src/adapters/openf1AbuDhabi.js";
import { pegelonlineAdapter } from "../src/adapters/pegelonline.js";
import { sejmBudgetAdapter } from "../src/adapters/sejmBudget.js";
import { softwareReleasesAdapter } from "../src/adapters/softwareReleases.js";
import { AdapterStateStore } from "../src/adapters/types.js";
import { usdmDroughtAdapter } from "../src/adapters/usdmDrought.js";
import { wikipediaStatsAdapter } from "../src/adapters/wikipediaStats.js";
import {
  computeBackoffDelayMs,
  evaluateUpcomingCatalysts,
  FailedSubmitLedger,
  type CatalystCalendarEvent,
} from "../src/autopilot/catalystClock.js";
import {
  assertValidExpectedNats,
  computeCycleSubmissionBudget,
  computeExpectedLogScoreNats,
  isAutopilotEligibleCandidate,
  scoreEvNatsCandidate,
} from "../src/autopilot/ranker.js";
import { evaluateCrowdingGate } from "../src/gatekeeper/crowdingGate.js";
import { auditEvidenceCard } from "../src/gatekeeper/deltaAuditor.js";
import { OddsHistoryStore } from "../src/gatekeeper/oddsVelocity.js";
import { auditMarketResolutionSpec } from "../src/gatekeeper/resolutionAudit.js";
import {
  buildShadowCacheKey,
  getProviderCircuitBreakerState,
  resetShadowJudgeRuntimeState,
  runDualAiConsensusShadowJudge,
  runShadowJudge,
} from "../src/gatekeeper/shadowJudge.js";
import { evaluateStaleSourceGuard } from "../src/gatekeeper/staleSource.js";
import {
  computeDeterministicIdempotencyKey,
  computePayloadContentHash,
} from "../src/mining/pipeline.js";
import { AdapterScorecard } from "../src/tracker/adapterScorecard.js";
import { V22_CUTOFF_ISO, VerdictMonitor } from "../src/tracker/verdictMonitor.js";
import type { CompetitionMarket, EvidenceCandidate, Submission } from "../src/types.js";

function makeMarket(overrides?: Partial<CompetitionMarket>): CompetitionMarket {
  return {
    address: "0x1d93301a27f43e038363fba7b37cf24ba026450a",
    question: "Will Central Park's minimum temperature on Dec 10, 2026 be 38°F or higher per NWS Daily Climatological Report?",
    status: "open",
    resolutionCriteria: "NWS Daily Climatological Report for Central Park (KNYC)",
    category: "weather",
    odds: { yes: 0.47, no: 0.53 },
    closeAt: "2026-12-10T05:00:00Z",
    evidenceCutoffAt: "2026-12-09T05:00:00Z",
    isCompetitionMarket: true,
    judgmentPotUsdc: 20,
    settlementPotUsdc: 15,
    dataSources: ["https://api.weather.gov/gridpoints/OKX/34,38/forecast"],
    ...overrides,
  };
}

function makeCandidate(overrides?: Partial<EvidenceCandidate>): EvidenceCandidate {
  const nowIso = new Date().toISOString();
  return {
    id: "cand-test-1",
    marketAddress: "0x1d93301a27f43e038363fba7b37cf24ba026450a",
    marketQuestion: "Test market",
    language: "en",
    direction: "yes",
    adapterId: "nws-central-park-nyc",
    auditorDecision: "PASS",
    resolutionAudit: {
      passed: true,
      sourceAuthority: "NWS",
      metric: "daily_minimum_temperature_F",
      targetDate: "2026-12-04",
      timezone: "America/New_York",
      roundingRule: "nearest_integer_degree_F_CLI",
      ambiguousFields: [],
      traps: [],
    },
    staleSource: {
      passed: true,
      decision: "PASS",
      sourceDate: nowIso.slice(0, 10),
      ageHours: 1,
      zeroDeltaBlocked: false,
      priorYearBlocked: false,
      reasons: [],
    },
    crowding: {
      decision: "PASS",
      selfCrowdScore: 0,
      externalCrowdRisk: 25,
      selfSubmissions6h: 0,
      uniqueSelfDomains: 0,
      sameUrlWithin12h: false,
      potDepleted: false,
      reasons: [],
    },
    oddsVelocity: {
      deltaProb60mPp: 0,
      deltaProb6hPp: 0,
      has60mHistory: true,
      potDrop6hUsdc: 0,
      pricedInTriggered: false,
      residualGapPp: 14,
      decision: "PASS",
      reason: "Clear",
    },
    derivedDeltaPp: 14,
    source: {
      id: "src-1",
      title: "Ensemble Forecast",
      canonicalUrl: "https://api.weather.gov/gridpoints/OKX/34,38/forecast",
      domain: "api.weather.gov",
      language: "en",
      authorityTier: "official_registry",
      publishedAt: nowIso,
      fetchedAt: nowIso,
      rawExcerpt: "KNYC ensemble",
      englishSummary: "KNYC ensemble",
      keyMetricOrFact: "P(>=38F)=72%",
      direction: "yes",
      requiresAttachmentForJudge: true,
      judgeFetchRisk: "low",
    },
    composedNote: "Structured note",
    links: ["https://api.weather.gov/gridpoints/OKX/34,38/forecast"],
    attachments: [{ filename: "working.csv", contentType: "text/csv", content: "a,b\n1,2", sizeBytes: 7 }],
    gatekeeper: {
      verdict: "APPROVE",
      totalScore: 86,
      breakdown: {
        authorityScore: 24,
        freshnessScore: 16,
        multilingualEdgeScore: 10,
        calculationEdgeScore: 14,
        marketEntropyScore: 14,
        dedupClearanceScore: 8,
      },
      estimatedConfidenceDeltaPp: 14,
      expectedValueUsdc: 6.5,
      hardBlocks: [],
      warnings: [],
      checks: [],
      bundleItemCount: 3,
    },
    status: "discovered",
    createdAt: nowIso,
    ...overrides,
  };
}

describe("Autopilot v2.1 — Audit-Hardened Gates, Real Nats, Adapters & Verdict Monitor", () => {
  it("enforces real expectedNats <= 1.0 sanity check, disables unverified auto-submit adapters, and ranks real catalysts above Wikipedia", () => {
    assert.equal(assertValidExpectedNats(0.12), true);
    assert.equal(assertValidExpectedNats(1.5), false);
    assert.throws(() => assertValidExpectedNats(168.25, true));

    const kl = computeExpectedLogScoreNats({ pMarket: 0.5, pModel: 0.59, kResponsiveness: 0.55 });
    assert.ok(kl.expectedNats > 0 && kl.expectedNats < 0.05);
    assert.equal(kl.natsSanityFlag, false);

    // Unverified adapters MUST be blocked from live auto-submit by policy
    for (const badId of [
      "eia-natgas-storage",
      "usdm-state-drought",
      "wikipedia-siteinfo-articles",
      "software-releases",
      "sejm-budget-2027",
    ]) {
      const c = makeCandidate({ adapterId: badId });
      const ev = scoreEvNatsCandidate({ candidate: c, market: makeMarket(), priorSubmissionsOnMarket: 0 });
      assert.equal(ev.autoSubmitDisabledByPolicy, true);
      assert.equal(isAutopilotEligibleCandidate(c, ev, "live"), false);
    }

    // Smooth counter (Wikipedia) ranks below NWS weather catalyst at equal shift
    const wikiEv = scoreEvNatsCandidate({
      candidate: makeCandidate({ adapterId: "wikipedia-siteinfo-articles", derivedDeltaPp: 14 }),
      market: makeMarket({ odds: { yes: 0.5, no: 0.5 } }),
      priorSubmissionsOnMarket: 0,
    });
    const nwsEv = scoreEvNatsCandidate({
      candidate: makeCandidate({ adapterId: "nws-central-park-nyc", derivedDeltaPp: 14 }),
      market: makeMarket({ odds: { yes: 0.5, no: 0.5 } }),
      priorSubmissionsOnMarket: 0,
    });
    assert.ok(nwsEv.priorityScore > wikiEv.priorityScore);

    // Hourly 2/5 burst slot discipline
    assert.equal(computeCycleSubmissionBudget({ submitsLeftThisHour: 2, maxSubmitPerCycle: 2, isCatalystBurst: false }), 0);
    assert.equal(computeCycleSubmissionBudget({ submitsLeftThisHour: 2, maxSubmitPerCycle: 2, isCatalystBurst: true }), 2);
  });

  it("audits resolution specs (IPCA 0.345 rounding, ambiguous fields) and blocks stale prior-year / zero-delta sources", () => {
    const ipcaSpec = auditMarketResolutionSpec(
      makeMarket({
        question: "Will IBGE report Brazil's Nov 2026 IPCA monthly change at ≥0.35% (2 decimals) in its Dec 11, 2026 release?",
        dataSources: ["https://sidra.ibge.gov.br"],
      }),
    );
    assert.equal(ipcaSpec.passed, true);
    assert.equal(ipcaSpec.effectiveLatentThreshold, 0.345);

    const ambigSpec = auditMarketResolutionSpec(
      makeMarket({
        question: "Will something interesting happen soon?",
        resolutionCriteria: "TBD",
        dataSources: [],
        closeAt: "",
      }),
    );
    assert.equal(ambigSpec.passed, false);
    assert.ok(ambigSpec.ambiguousFields.length >= 2);

    // Stale prior-year EIA page blocked
    const staleYear = evaluateStaleSourceGuard({
      sourceDate: "2025-12-26",
      expectedYear: 2026,
      nowMs: Date.parse("2026-11-29T00:00:00Z"),
    });
    assert.equal(staleYear.decision, "BLOCK");
    assert.equal(staleYear.priorYearBlocked, true);

    // Zero-delta unchanged USDM row blocked
    const zeroDelta = evaluateStaleSourceGuard({
      sourceDate: "2026-11-24",
      numericValue: 61.63,
      priorValue: 61.63,
      hasFreshLeadingIndicator: false,
      isScheduledRelease: true,
      nowMs: Date.parse("2026-11-29T00:00:00Z"),
    });
    assert.equal(zeroDelta.decision, "BLOCK");
    assert.equal(zeroDelta.zeroDeltaBlocked, true);

    // Delta Auditor also rejects zero-delta >24h USDM card
    const auditZero = auditEvidenceCard({
      card: {
        marketId: "0x1",
        sourceId: "s1",
        adapterId: "usdm-state-drought",
        archetype: "drought",
        sourceUrl: "https://usdmdataservices.unl.edu/api/test",
        publisher: "USDM",
        domain: "usdmdataservices.unl.edu",
        language: "en",
        retrievedAt: "2026-11-29T00:00:00Z",
        factText: "Official USDM places Oklahoma D2+ at 61.63% unchanged vs prior week.",
        numericValue: 61.63,
        priorValue: 61.63,
        asOfDate: "2026-11-24",
        direction: "YES",
        resolutionRelevance: "Directly evaluates USDM Oklahoma D2+ against 61.5% threshold.",
        whyNew: "Weekly USDM table check for Oklahoma D2+.",
        confidence: 0.7,
        estimatedShiftPp: 8,
        stats: {},
        csvRows: [],
      },
      market: makeMarket({ question: "Will USDM Oklahoma show 61.5%+ D2+?" }),
      nowMs: Date.parse("2026-11-29T00:00:00Z"),
    });
    assert.equal(auditZero.decision, "BLOCK");
  });

  it("separates selfCrowd from externalCrowdRisk and enforces multi-window OddsVelocity + 60m history fail-closed", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "delphi-vel-"));
    try {
      const mkt = makeMarket({ odds: { yes: 0.42, no: 0.58 }, judgmentPotUsdc: 20 });
      const crowd = evaluateCrowdingGate({
        market: mkt,
        sourceUrl: "https://en.wikipedia.org/w/api.php",
        factText: "Wikipedia count",
        adapterId: "wikipedia-siteinfo-articles",
        publishedAtIso: "2026-11-29T00:00:00Z",
        existingSubmissions: [],
        localLogEntries: [],
        nowMs: Date.parse("2026-11-29T05:00:00Z"),
      });
      assert.equal(crowd.selfCrowdScore, 0);
      assert.ok(crowd.externalCrowdRisk >= 50);
      assert.equal(crowd.decision, "REVIEW"); // >2h on high-obviousness source

      // OddsVelocity fail-closed when <60m history exists
      const store = new OddsHistoryStore(path.join(tmpDir, "odds.jsonl"));
      const t0 = Date.parse("2026-11-29T10:00:00Z");
      store.recordMarkets([mkt], t0, 0);
      const noHist = store.evaluateVelocity({
        market: mkt,
        claimedDirection: "YES",
        modelEstimatedShiftPp: 12,
        require60mHistory: true,
        nowMs: t0 + 5 * 60_000,
      });
      assert.equal(noHist.has60mHistory, false);
      assert.equal(noHist.decision, "REVIEW");

      // Pot depletion + 6h move triggers circuit breaker
      const t6h = t0 + 6 * 3_600_000;
      const movedMkt = makeMarket({ odds: { yes: 0.49, no: 0.51 }, judgmentPotUsdc: 12 });
      store.recordMarkets([makeMarket({ odds: { yes: 0.43, no: 0.57 }, judgmentPotUsdc: 18 })], t6h - 55 * 60_000, 0);
      const vel = store.evaluateVelocity({
        market: movedMkt,
        claimedDirection: "YES",
        modelEstimatedShiftPp: 16,
        nowMs: t6h,
      });
      assert.equal(vel.potDrop6hUsdc, 8);
      assert.equal(vel.pricedInTriggered, true);
      assert.equal(vel.decision, "REVIEW");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("handles Catalyst Clock playing-day dates, widened windows, Retry-After 429 backoff, and atomic persistence", () => {
    const events: CatalystCalendarEvent[] = [
      {
        id: "fide-playing",
        label: "FIDE",
        adapterIds: ["fide-wc-live"],
        recurrence: "dates",
        datesUtc: ["2026-11-29", "2026-12-02"],
        utcHour: 16,
        utcMinute: 30,
        windowBeforeSec: 120,
        windowAfterSec: 14400,
      },
    ];
    const inPlay = evaluateUpcomingCatalysts(events, Date.parse("2026-11-29T17:00:00Z"));
    assert.equal(inPlay[0]!.inBurstNow, true);

    const restDay = evaluateUpcomingCatalysts(events, Date.parse("2026-12-01T17:00:00Z"));
    assert.equal(restDay[0]!.inBurstNow, false);
    assert.equal(restDay[0]!.triggerAtUtc, "2026-12-02T16:30:00.000Z");

    const retry429 = computeBackoffDelayMs({
      baseMs: 30_000,
      consecutiveErrors: 1,
      retryAfterSeconds: 45,
      randomFn: () => 0.5,
    });
    assert.ok(retry429 >= 45_000 && retry429 <= 48_000);

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "delphi-atomic-"));
    try {
      const store = new AdapterStateStore(path.join(tmpDir, "adapter-state.json"));
      store.set({ adapterId: "a", marketAddress: "0x1", etag: '"e1"', updatedAt: new Date().toISOString() });
      const reloaded = new AdapterStateStore(path.join(tmpDir, "adapter-state.json"));
      assert.equal(reloaded.get("a", "0x1")?.etag, '"e1"');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("hardens EIA (10-city HDD, rejects prior-year HTML), NWS (seasonal bias, nEff < raw, drops null GFS, >7d REVIEW), BCB (Student-t + 0.345), OpenF1 (/session_result), Wiki, Bun, Sejm, German Länder & FIDE PGN", async () => {
    // 1. EIA 10-city HDD calculation & prior-year rejection
    const hdd = computeWeightedGasHddDraw({
      cityDailyMeansF: US_GAS_HDD_CITIES.map((c) => ({
        city: c.city,
        weight: c.weight,
        dailyMeansF: [38, 39, 40, 41, 42, 40, 39], // ~25 HDD/day = 175 weekly HDD
      })),
      startDate: "2026-11-28",
      endDate: "2026-12-04",
    });
    assert.ok(hdd);
    assert.ok(hdd.weightedWeeklyHdd > 170 && hdd.weightedWeeklyHdd < 180);
    assert.equal(hdd.estimatedDrawBcf, Number((-15 + 0.55 * hdd.weightedWeeklyHdd).toFixed(1)));

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "delphi-adp-"));
    try {
      const stateStore = new AdapterStateStore(path.join(tmpDir, "st.json"));
      const eiaStale = await eiaNatgasAdapter.fetchEvidence(
        makeMarket({ question: "Will EIA weekly gas storage show >= 50 Bcf withdrawal?" }),
        {
          fetchFn: async () =>
            new Response(
              "Working gas in storage was 3,500 Bcf as of Friday, December 26, 2025, according to EIA estimates. This represents a net decrease of 24 Bcf from the previous week.",
              { status: 200 },
            ),
          stateStore,
          logFriction: () => {},
          nowMs: Date.parse("2026-11-29T00:00:00Z"),
        },
      );
      assert.equal(eiaStale.length, 0); // Prior-year vintage blocked!

      // 2. NWS seasonal bias, nEff < raw, drops null Day-11 GFS members, caps >7d at REVIEW
      assert.notEqual(getSeasonalKnycBiasF(12), getSeasonalKnycBiasF(7));
      const ens = computeOpenMeteoEnsembleExceedance({
        hourly: {
          time: ["2026-12-10T00:00", "2026-12-10T06:00", "2026-12-10T12:00", "2026-12-10T18:00"],
          temperature_2m_min_member01_ecmwf_ifs025_ensemble: [42, 40, 48, 45],
          temperature_2m_min_member02_ecmwf_ifs025_ensemble: [39, 36, 44, 41],
          temperature_2m_min_member03_ecmwf_ifs025_ensemble: [41, 39, 46, 42],
          temperature_2m_min_member01_gfs_seamless: [null, null, null, null], // GFS Day-11 null dropped!
        },
        targetDate: "2026-12-10",
        thresholdF: 38,
        leadDays: 11,
      });
      assert.ok(ens);
      assert.equal(ens.totalValidMembers, 3);
      assert.equal(ens.effectiveSampleSize < ens.totalValidMembers, true);

      const nwsDay11 = await nwsWeatherAdapter.fetchEvidence(
        makeMarket({ question: "Will Central Park's minimum temperature on Dec 10, 2026 be 38°F or higher per NWS?" }),
        {
          fetchFn: async (u) => {
            if (String(u).includes("ensemble-api")) {
              return new Response(
                JSON.stringify({
                  hourly: {
                    time: ["2026-12-10T00:00", "2026-12-10T06:00", "2026-12-10T12:00", "2026-12-10T18:00"],
                    temperature_2m_min_member01_ecmwf_ifs025_ensemble: [34, 33, 40, 38],
                    temperature_2m_min_member02_ecmwf_ifs025_ensemble: [35, 34, 41, 39],
                  },
                }),
                { status: 200 },
              );
            }
            return new Response(JSON.stringify({ properties: { periods: [] } }), { status: 200 });
          },
          stateStore,
          logFriction: () => {},
          nowMs: Date.parse("2026-11-29T00:00:00Z"),
        },
      );
      assert.equal(nwsDay11.length, 1);
      assert.equal(nwsDay11[0]!.stats.forceReview, 1);

      // 3. BCB Focus effective sigma sqrt(sd^2 + 0.12^2) + Student-t + 0.345 rounding
      const sig = computeBcbEffectiveSigma(0.06);
      assert.equal(sig, Number(Math.sqrt(0.06 * 0.06 + 0.12 * 0.12).toFixed(4)));
      const bcbCards = await bcbFocusIpcaAdapter.fetchEvidence(
        makeMarket({ question: "Will IBGE report Brazil's Nov 2026 IPCA monthly change at ≥0.35%?", odds: { yes: 0.36, no: 0.64 } }),
        {
          fetchFn: async () =>
            new Response(
              JSON.stringify({
                value: [
                  { Indicador: "IPCA", Data: "2026-11-28", DataReferencia: "11/2026", Media: 0.38, Mediana: 0.38, DesvioPadrao: 0.06, Minimo: 0.2, Maximo: 0.55, numeroRespondentes: 140, baseCalculo: 0 },
                ],
              }),
              { status: 200 },
            ),
          stateStore,
          logFriction: () => {},
          nowMs: Date.parse("2026-11-29T00:00:00Z"),
        },
      );
      assert.equal(bcbCards[0]!.stats.latentThresholdPct, 0.345);
      assert.ok(bcbCards[0]!.factText.toLowerCase().includes("survey-based nowcast"));

      // 4. OpenF1 uses /v1/session_result (not /starting_grid)
      let hitSessionResult = false;
      const f1Cards = await openf1AbuDhabiAdapter.fetchEvidence(
        makeMarket({ question: "Will Lando Norris finish ahead of George Russell after Abu Dhabi GP?" }),
        {
          fetchFn: async (u) => {
            const urlStr = String(u);
            if (urlStr.includes("/sessions")) {
              return new Response(JSON.stringify([{ session_key: 9999, session_name: "Qualifying", date_start: "2026-12-05T14:00:00Z", date_end: "2026-12-05T15:00:00Z" }]), { status: 200 });
            }
            if (urlStr.includes("/session_result")) {
              hitSessionResult = true;
              return new Response(JSON.stringify([{ driver_number: 4, position: 1 }, { driver_number: 63, position: 5 }]), { status: 200 });
            }
            return new Response("[]", { status: 200 });
          },
          stateStore,
          logFriction: () => {},
          nowMs: Date.parse("2026-12-05T15:10:00Z"),
        },
      );
      assert.equal(hitSessionResult, true);
      assert.equal(f1Cards.length, 1);

      // 5. Wikipedia already-above-threshold skipped; Bun without RC -> REVIEW; Sejm pre-3rd-reading -> REVIEW
      const wikiDone = await wikipediaStatsAdapter.fetchEvidence(
        makeMarket({ question: "Will English Wikipedia siteinfo API show ≥7,275,500 articles?" }),
        {
          fetchFn: async () => new Response(JSON.stringify({ query: { statistics: { articles: 7_280_000 } } }), { status: 200 }),
          stateStore,
          logFriction: () => {},
          nowMs: Date.parse("2026-11-29T00:00:00Z"),
        },
      );
      assert.equal(wikiDone.length, 0);

      const bunNoRc = await softwareReleasesAdapter.fetchEvidence(
        makeMarket({ question: "Will oven-sh/bun publish a GitHub release tagged bun-v1.4.6 or later?", dataSources: ["https://github.com/oven-sh/bun/releases"] }),
        {
          fetchFn: async (u) => {
            if (String(u).includes("/compare/")) return new Response(JSON.stringify({ ahead_by: 42 }), { status: 200 });
            return new Response(
              JSON.stringify([
                { tag_name: "bun-v1.4.5", published_at: "2026-11-26T00:00:00Z", prerelease: false, draft: false, html_url: "https://github.com/oven-sh/bun/releases/tag/bun-v1.4.5" },
                { tag_name: "bun-v1.4.4", published_at: "2026-11-18T00:00:00Z", prerelease: false, draft: false, html_url: "https://github.com/oven-sh/bun/releases/tag/bun-v1.4.4" },
              ]),
              { status: 200 },
            );
          },
          stateStore,
          logFriction: () => {},
          nowMs: Date.parse("2026-11-29T00:00:00Z"),
        },
      );
      assert.equal(bunNoRc[0]!.stats.forceReview, 1);

      const sejmPending = await sejmBudgetAdapter.fetchEvidence(
        makeMarket({ question: "Will at least 236 deputies vote in favor of Poland's 2027 budget bill in Sejm?", odds: { yes: 0.59, no: 0.41 } }),
        {
          fetchFn: async (u) => {
            if (String(u).includes("3150")) {
              return new Response(JSON.stringify({ number: "3150", title: "Budzet 2027", passed: false, changeDate: "2026-11-24", stages: [{ stageName: "Komisja", date: "2026-11-18" }] }), { status: 200 });
            }
            return new Response(JSON.stringify({ number: "3154", title: "Okolobudzetowa", passed: true, changeDate: "2026-11-27", stages: [] }), { status: 200 });
          },
          stateStore,
          logFriction: () => {},
          nowMs: Date.parse("2026-11-29T00:00:00Z"),
        },
      );
      assert.equal(sejmPending[0]!.stats.forceReview, 1);

      // 6. USDM unchanged baseline without precip -> REVIEW
      const usdmUnchanged = await usdmDroughtAdapter.fetchEvidence(
        makeMarket({ question: "Will the USDM map valid Dec 1, 2026 show 61.5%+ of Oklahoma in D2+?" }),
        {
          fetchFn: async (u) => {
            if (String(u).includes("open-meteo")) return new Response("err", { status: 500 });
            return new Response(
              "MapDate,ValidStart,ValidEnd,D0,D1,D2,D3,D4\n20261124,2026-11-24,2026-11-30,90,80,61.63,20,2\n20261117,2026-11-17,2026-11-23,90,80,61.63,20,2",
              { status: 200 },
            );
          },
          stateStore,
          logFriction: () => {},
          nowMs: Date.parse("2026-11-29T00:00:00Z"),
        },
      );
      assert.equal(usdmUnchanged[0]!.stats.forceReview, 1);

      // 7. German 6-Länder composite decoupled from Eurostat 2026-10
      const laenderCard = buildGermanLaenderCompositeCard({
        market: makeMarket({ question: "Will Destatis preliminary German CPI Nov 2026 be 2.8% or higher?", odds: { yes: 0.58, no: 0.42 } }),
        prints: [
          { state: "NRW", yoyPct: 3.0, momPct: 0.1, asOfDate: "2026-11-30" },
          { state: "Bavaria", yoyPct: 2.9, momPct: 0.0, asOfDate: "2026-11-30" },
          { state: "Baden-Wuerttemberg", yoyPct: 3.0, momPct: 0.1, asOfDate: "2026-11-30" },
          { state: "Hesse", yoyPct: 2.9, momPct: 0.0, asOfDate: "2026-11-30" },
        ],
      });
      assert.ok(laenderCard);
      assert.equal(laenderCard.direction, "YES");

      // 8. FIDE PGN parser + Markov DP
      const pgn = `[Event "FIDE WC 2026"]\n[Round "5"]\n[White "Sindarov, Javokhir"]\n[Black "Gukesh D"]\n[Result "1-0"]\n\n1. e4 e5 1-0\n\n[Event "FIDE WC 2026"]\n[Round "6"]\n[White "Gukesh D"]\n[Black "Sindarov, Javokhir"]\n[Result "*"]\n\n1. d4 *`;
      const parsedFide = parseFideMatchPgn(pgn);
      assert.equal(parsedFide.completedGames, 1);
      assert.equal(parsedFide.sindarovScore, 1);
      const mkv = computeFideWorldChampionshipMarkov({ gukeshScore: 2, sindarovScore: 3, gamesPlayed: 5 });
      assert.ok(mkv.probSindarovLeadsAfterG8Pct > 65);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("cools down only offending adapter after 2 post-cutoff non-accepts, pauses system-wide ONLY on manipulation, and ignores legacy pre-v2.2 verdicts", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "delphi-vm-"));
    try {
      const vm = new VerdictMonitor(path.join(tmpDir, "vm.json"));
      const nowMs = Date.parse("2026-11-29T12:00:00Z");

      // Legacy pre-v2.2 verdicts (< V22_CUTOFF_ISO) MUST NOT trigger cooldown or systemWidePause
      vm.record({ at: "2026-11-28T18:00:00Z", submissionId: "legacy1", marketAddress: "0x1", marketFamily: "hydrology", adapterId: "nws-central-park-nyc", noteTemplateId: "t1", verdict: "manipulation", judgmentUsdc: 0, settlementUpToUsd: 0 });
      vm.record({ at: "2026-11-28T19:00:00Z", submissionId: "legacy2", marketAddress: "0x1", marketFamily: "hydrology", adapterId: "nws-central-park-nyc", noteTemplateId: "t1", verdict: "duplicate", judgmentUsdc: 0, settlementUpToUsd: 0 });
      const legacySummary = vm.summarize({ nowMs });
      assert.equal(legacySummary.systemWidePause, false);
      assert.ok(!legacySummary.disabledAdapters.includes("nws-central-park-nyc"));

      // 2 post-cutoff non-accepts cool down ONLY pegelonline-rhine-kaub (NO system-wide pause)
      vm.record({ at: V22_CUTOFF_ISO, submissionId: "s1", marketAddress: "0x1", marketFamily: "hydrology", adapterId: "pegelonline-rhine-kaub", noteTemplateId: "t1", verdict: "duplicate", judgmentUsdc: 0, settlementUpToUsd: 0 });
      vm.record({ at: "2026-11-29T10:00:00Z", submissionId: "s2", marketAddress: "0x1", marketFamily: "hydrology", adapterId: "pegelonline-rhine-kaub", noteTemplateId: "t1", verdict: "no_information", judgmentUsdc: 0, settlementUpToUsd: 0 });

      const summary = vm.summarize({ nowMs });
      assert.ok(summary.disabledAdapters.includes("pegelonline-rhine-kaub"));
      assert.equal(summary.systemWidePause, false);

      // Post-cutoff manipulation DOES trigger system-wide pause
      vm.record({ at: "2026-11-29T11:00:00Z", submissionId: "s3", marketAddress: "0x2", marketFamily: "weather", adapterId: "nws-central-park-nyc", noteTemplateId: "t1", verdict: "manipulation", judgmentUsdc: 0, settlementUpToUsd: 0 });
      const manipSummary = vm.summarize({ nowMs });
      assert.equal(manipSummary.systemWidePause, true);

      // AdapterScorecard also enforces 12h cooldown
      const sc = new AdapterScorecard(path.join(tmpDir, "sc.json"));
      sc.record({ at: "2026-11-29T09:00:00Z", submissionId: "s1", marketAddress: "0x1", adapterId: "pegelonline-rhine-kaub", verdict: "duplicate", judgmentUsdc: 0, settlementUpToUsd: 0, claimedShiftPp: 8 });
      sc.record({ at: "2026-11-29T10:00:00Z", submissionId: "s2", marketAddress: "0x1", adapterId: "pegelonline-rhine-kaub", verdict: "no_information", judgmentUsdc: 0, settlementUpToUsd: 0, claimedShiftPp: 7 });
      assert.equal(sc.getRow("pegelonline-rhine-kaub", nowMs)?.calibratedStatus, "COOLDOWN");

      // Parse EIA HTML sanity
      const eiaOk = parseEiaNgsHtml("Working gas in storage was 3,858 Bcf as of Friday, November 20, 2026, according to EIA estimates. This represents a net decrease of 24 Bcf from the previous week.");
      assert.equal(eiaOk?.workingGasBcf, 3858);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("P0 Hardening Patch v2.2.1 — EST Slicing, FIDE Elo, Shadow Judge Breaker/Budget, Idempotency/Dead-Letter & Policies", () => {
  it("P0-1: excludes Open-Meteo T00:00 backward-window (prior day) and slices strictly on EST calendar day", () => {
    const mockHourly = {
      time: [
        "2026-12-03T18:00",
        "2026-12-04T00:00", // Covers Dec 3 18:00..24:00 EST -> MUST be excluded for temperature_2m_min!
        "2026-12-04T06:00",
        "2026-12-04T12:00",
        "2026-12-04T18:00",
        "2026-12-05T00:00", // Covers Dec 4 18:00..24:00 EST -> MUST be included for temperature_2m_min!
      ],
      temperature_2m_min_member01: [18, 20, 36, 42, 38, 34],
      temperature_2m_min_member02: [19, 21, 37, 43, 39, 35],
    };
    const res = computeOpenMeteoEnsembleExceedance({
      hourly: mockHourly,
      targetDate: "2026-12-04",
      thresholdF: 35,
      leadDays: 5,
      seasonalBiasF: 0,
    });
    assert.ok(res);
    assert.equal(res.firstEstTimestamp, "2026-12-04T06:00");
    assert.equal(res.lastEstTimestamp, "2026-12-05T00:00");
    // Dec 4 min must be ~34.5°F (NOT 20.5°F from the excluded 2026-12-04T00:00 Dec-3 bucket!)
    assert.ok(res.combinedMeanMinF > 33 && res.combinedMeanMinF < 36, `Expected ~34.5F, got ${res.combinedMeanMinF}`);
  });

  it("P0-2: computes FIDE Markov with Sindarov 2778 vs Gukesh 2714 + White +35 Elo & sensitivity table", () => {
    const mkv = computeFideWorldChampionshipMarkov({
      gukeshScore: 2,
      sindarovScore: 2,
      gamesPlayed: 4,
      sindarovElo: 2778,
      gukeshElo: 2714,
      game1White: "gukesh",
    });
    assert.notEqual(mkv.probSindarovLeadsAfterG8Pct, 33.9);
    assert.ok(
      mkv.probSindarovLeadsAfterG8Pct > 40 && mkv.probSindarovLeadsAfterG8Pct < 65,
      `Expected Sindarov lead prob in (40, 65) given +64 Elo, got ${mkv.probSindarovLeadsAfterG8Pct}`,
    );
    assert.equal(mkv.sensitivityByDrawRate.length, 4);
    assert.ok(mkv.probSindarovLeadsOrTiedAfterG8Pct > mkv.probSindarovLeadsAfterG8Pct);
  });

  it("P0-3: Shadow Judge rejects plain-text HTTP 200 'OK', trips 30-min breaker, invalidates cache, and enforces token budget", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "delphi-sj-"));
    try {
      resetShadowJudgeRuntimeState();
      const market = makeMarket({ odds: { yes: 0.45, no: 0.55 } });
      const nowMs = Date.parse("2026-11-29T12:00:00Z");

      // 1. Plain-text "OK" HTTP 200 must fail schema validation and trip 30-min provider circuit breaker
      let callCount = 0;
      const okTextFetch: typeof fetch = async () => {
        callCount += 1;
        return new Response("OK", { status: 200, headers: { "Content-Type": "text/plain" } });
      };
      const res1 = await runShadowJudge({
        market,
        note: "NWS Central Park Dec 4 min temp 34F.",
        links: ["https://api.weather.gov/gridpoints/OKX/33,37/forecast"],
        claimedDirection: "YES",
        sourceId: "nws-test",
        asOfDate: "2026-11-29",
        contentHash: "hash-a",
        nowMs,
        config: {
          geminiApiKey: "",
          groqApiKey: "",
          githubToken: "ghp_mock_token",
          cachePath: path.join(tmpDir, "cache.json"),
          deltaLogPath: path.join(tmpDir, "deltas.jsonl"),
          fetchFn: okTextFetch,
        },
      });
      assert.equal(res1.decision, "REVIEW");
      assert.ok(getProviderCircuitBreakerState("github-models", nowMs) !== null);
      assert.equal(callCount, 1);

      // 2. Cache key invalidation on asOfDate, contentHash, and 10pp odds shift
      const k1 = buildShadowCacheKey({ marketAddress: market.address, sourceId: "s1", asOfDate: "2026-11-29", contentHash: "h1", noteHash: "n1", marketYesProb: 0.45 });
      const kDate = buildShadowCacheKey({ marketAddress: market.address, sourceId: "s1", asOfDate: "2026-11-30", contentHash: "h1", noteHash: "n1", marketYesProb: 0.45 });
      const kHash = buildShadowCacheKey({ marketAddress: market.address, sourceId: "s1", asOfDate: "2026-11-29", contentHash: "h2", noteHash: "n1", marketYesProb: 0.45 });
      const kOdds = buildShadowCacheKey({ marketAddress: market.address, sourceId: "s1", asOfDate: "2026-11-29", contentHash: "h1", noteHash: "n1", marketYesProb: 0.55 });
      assert.notEqual(k1, kDate);
      assert.notEqual(k1, kHash);
      assert.notEqual(k1, kOdds);

      // 3. Token budget enforcement (maxCallsPerHour = 1)
      resetShadowJudgeRuntimeState();
      const validJsonFetch: typeof fetch = async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    baseProbYes: 45,
                    withEvidenceProbYes: 62,
                    estimatedShiftPP: 17,
                    direction: "YES",
                    noveltyScore: 0.85,
                    duplicateRisk: "LOW",
                    failureMode: "NONE",
                    rationale: "Fresh deterministic ensemble model update shows clear upward shift.",
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );

      const firstBudgetCall = await runShadowJudge({
        market,
        note: "Note 1",
        links: ["https://api.weather.gov/gridpoints/OKX/33,37/forecast"],
        claimedDirection: "YES",
        sourceId: "s-budget-1",
        asOfDate: "2026-11-29",
        contentHash: "h-b1",
        nowMs,
        config: {
          geminiApiKey: "",
          groqApiKey: "gsk_mock",
          githubToken: "",
          maxCallsPerHour: 1,
          maxCallsPerDay: 10,
          cachePath: path.join(tmpDir, "cache2.json"),
          deltaLogPath: path.join(tmpDir, "deltas2.jsonl"),
          fetchFn: validJsonFetch,
        },
      });
      assert.equal(firstBudgetCall.decision, "APPROVE");

      const secondBudgetCall = await runShadowJudge({
        market,
        note: "Note 2",
        links: ["https://api.weather.gov/gridpoints/OKX/33,37/forecast"],
        claimedDirection: "YES",
        sourceId: "s-budget-2",
        asOfDate: "2026-11-29",
        contentHash: "h-b2",
        nowMs: nowMs + 1000,
        config: {
          geminiApiKey: "",
          groqApiKey: "gsk_mock",
          githubToken: "",
          maxCallsPerHour: 1,
          maxCallsPerDay: 10,
          cachePath: path.join(tmpDir, "cache2.json"),
          deltaLogPath: path.join(tmpDir, "deltas2.jsonl"),
          fetchFn: validJsonFetch,
        },
      });
      assert.equal(secondBudgetCall.provider, "budget-guard");
      assert.equal(secondBudgetCall.decision, "REVIEW");
    } finally {
      resetShadowJudgeRuntimeState();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("P0-4: generates deterministic Idempotency-Key and enforces dead-letter (4xx), 60m cooldown (2x 5xx), and 429 exemption", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "delphi-dl-"));
    try {
      const h1 = computePayloadContentHash("Fact A", ["https://example.gov/1"], []);
      const h1Same = computePayloadContentHash("Fact A", ["https://example.gov/1"], []);
      const h2 = computePayloadContentHash("Fact B", ["https://example.gov/1"], []);
      const k1 = computeDeterministicIdempotencyKey("0xabc", h1);
      const k1Same = computeDeterministicIdempotencyKey("0xABC", h1Same);
      const k2 = computeDeterministicIdempotencyKey("0xabc", h2);
      assert.equal(k1, k1Same);
      assert.notEqual(k1, k2);
      assert.match(k1, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

      const ledgerPath = path.join(tmpDir, "failed-submits.json");
      const ledger = new FailedSubmitLedger(ledgerPath);
      const nowMs = Date.parse("2026-11-29T12:00:00Z");

      // 429 is NOT counted as a candidate failure
      const r429 = ledger.recordFailure({ marketAddress: "0x1", payloadHash: "h429", idempotencyKey: k1, statusCode: 429, errorMessage: "rate limit", nowMs });
      assert.equal(r429, null);
      assert.equal(ledger.canAttempt("0x1", "h429", nowMs).allowed, true);

      // 400 -> permanently dead
      ledger.recordFailure({ marketAddress: "0x1", payloadHash: "h400", idempotencyKey: k1, statusCode: 400, errorMessage: "bad request", nowMs });
      assert.equal(ledger.canAttempt("0x1", "h400", nowMs).allowed, false);
      assert.equal(ledger.getRecord("0x1", "h400")?.status, "dead");

      // 500 x1 -> retrying; 500 x2 -> 60m cooldown
      ledger.recordFailure({ marketAddress: "0x2", payloadHash: "h500", idempotencyKey: k2, statusCode: 500, errorMessage: "server err", nowMs });
      assert.equal(ledger.canAttempt("0x2", "h500", nowMs + 1000).allowed, true);
      ledger.recordFailure({ marketAddress: "0x2", payloadHash: "h500", idempotencyKey: k2, statusCode: 502, errorMessage: "bad gateway", nowMs: nowMs + 2000 });
      assert.equal(ledger.canAttempt("0x2", "h500", nowMs + 30 * 60_000).allowed, false);
      assert.equal(ledger.canAttempt("0x2", "h500", nowMs + 61 * 60_000).allowed, true);

      // Reload from disk verifies atomic persistence
      const reloaded = new FailedSubmitLedger(ledgerPath);
      assert.equal(reloaded.getRecord("0x1", "h400")?.status, "dead");
      assert.equal(reloaded.getRecord("0x2", "h500")?.status, "cooldown");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("P0-5: caps Rhine <15cm buffer at REVIEW and blocks eurostat/fide/bcb from unattended auto-submit", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "delphi-p05-"));
    try {
      const rhineMarket = makeMarket({
        address: "0xrhine",
        question: "Will the Rhine River water level at Kaub be at or above 115 cm on Dec 3, 2026 at 12:00 UTC?",
        resolutionCriteria: "Pegelonline WSV Kaub station water level in cm.",
        odds: { yes: 0.57, no: 0.43 },
      });
      // Forecast 106 cm -> only 9 cm below 115 cm (< 15 cm buffer!) -> MUST set forceReview = 1 -> Delta Auditor REVIEW
      const tightFetch: typeof fetch = async (input) => {
        const u = String(input);
        if (u.includes("/W/measurements.json")) {
          return new Response(JSON.stringify([{ timestamp: "2026-11-29T06:00:00+01:00", value: 120 }]), { status: 200 });
        }
        if (u.includes("/WV/measurements.json")) {
          return new Response(
            JSON.stringify([
              { initialized: "2026-11-29T07:00:00+01:00", timestamp: "2026-11-29T07:00:00+01:00", value: 120, type: "forecast" },
              { initialized: "2026-11-29T07:00:00+01:00", timestamp: "2026-12-03T12:00:00+01:00", value: 106, type: "estimate" },
            ]),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ timestamp: "2026-11-29T07:00:00+01:00", value: 400 }), { status: 200 });
      };
      const cards = await pegelonlineAdapter.fetchEvidence(rhineMarket, {
        fetchFn: tightFetch,
        stateStore: new AdapterStateStore(path.join(tmpDir, "s.json")),
        logFriction: () => {},
        nowMs: Date.parse("2026-11-29T09:00:00Z"),
      });
      assert.equal(cards.length, 1);
      assert.equal(cards[0]!.stats?.forceReview, 1);
      const audit = auditEvidenceCard({ card: cards[0]!, market: rhineMarket, nowMs: Date.parse("2026-11-29T09:00:00Z") });
      assert.equal(audit.decision, "REVIEW");

      // Policy allowlist check: eurostat-ecb-cpi-base-effect, fide-wc-live, bcb-focus-ipca MUST NOT auto-submit without unanimous dual-AI burst fast-track
      for (const adapterId of ["eurostat-ecb-cpi-base-effect", "fide-wc-live", "bcb-focus-ipca"]) {
        const cand = makeCandidate({ adapterId });
        const ev = scoreEvNatsCandidate({ candidate: cand, market: rhineMarket, priorSubmissionsOnMarket: 0 });
        assert.equal(ev.autoSubmitDisabledByPolicy, true, `Expected ${adapterId} disabled by policy`);
        assert.equal(isAutopilotEligibleCandidate(cand, ev, "live"), false, `Expected ${adapterId} ineligible for live auto-submit`);
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("Dual-AI Catalyst-Burst Fast-Track: approves ONLY on unanimous Groq+Gemini >=8pp consensus and fails closed on disagreement", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "delphi-dual-"));
    try {
      resetShadowJudgeRuntimeState();
      const market = makeMarket({
        address: "0xfide",
        question: "After Game 8, will Sindarov have strictly more points than Gukesh?",
        odds: { yes: 0.61, no: 0.39 },
      });
      const nowMs = Date.parse("2026-11-29T18:00:00Z");

      // 1. Unanimous APPROVE from BOTH Groq and Gemini in parallel
      const unanimousFetch: typeof fetch = async (input) => {
        const url = String(input);
        const payload = JSON.stringify({
          baseProbYes: 61,
          withEvidenceProbYes: 76,
          estimatedShiftPP: 15,
          direction: "YES",
          noveltyScore: 0.9,
          duplicateRisk: "LOW",
          failureMode: "NONE",
          rationale: "Game 5 decisive win for Sindarov moves Markov lead prob by +15pp.",
        });
        if (url.includes("generativelanguage.googleapis.com")) {
          return new Response(
            JSON.stringify({ candidates: [{ content: { parts: [{ text: payload }] } }] }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ choices: [{ message: { content: payload } }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      };

      const resOk = await runDualAiConsensusShadowJudge({
        market,
        note: "FIDE WC Game 5 ended 1-0 for Sindarov (3-2).",
        links: ["https://lichess.org/broadcast/fide-wc"],
        claimedDirection: "YES",
        sourceId: "fide-g5",
        asOfDate: "2026-11-29",
        contentHash: "g5-win",
        minShiftPp: 8,
        nowMs,
        config: {
          groqApiKey: "gsk_mock",
          geminiApiKey: "AIza_mock",
          cachePath: path.join(tmpDir, "cache.json"),
          deltaLogPath: path.join(tmpDir, "deltas.jsonl"),
          fetchFn: unanimousFetch,
        },
      });
      assert.equal(resOk.decision, "APPROVE");
      assert.equal(resOk.dualAiUnanimous, true);

      const fideCand = makeCandidate({
        adapterId: "fide-wc-live",
        auditorDecision: "REVIEW",
        shadowJudge: {
          configured: true,
          decision: "APPROVE",
          estimatedShiftPp: 15,
          noveltyScore: 0.9,
          rationale: resOk.rationale,
          dualAiUnanimous: true,
        },
      });
      const fideEv = scoreEvNatsCandidate({ candidate: fideCand, market, priorSubmissionsOnMarket: 0, isCatalystBurst: true });
      assert.equal(isAutopilotEligibleCandidate(fideCand, fideEv, "live"), true);

      // Non-fast-track adapter (software-releases) MUST STILL be blocked even if dualAiUnanimous=true
      const swCand = makeCandidate({ ...fideCand, adapterId: "software-releases" });
      const swEv = scoreEvNatsCandidate({ candidate: swCand, market, priorSubmissionsOnMarket: 0, isCatalystBurst: true });
      assert.equal(isAutopilotEligibleCandidate(swCand, swEv, "live"), false);

      // 2. Disagreement (Groq APPROVE, Gemini REJECT) -> MUST fail closed to REVIEW!
      resetShadowJudgeRuntimeState();
      const splitFetch: typeof fetch = async (input) => {
        const url = String(input);
        if (url.includes("generativelanguage.googleapis.com")) {
          const rej = JSON.stringify({
            baseProbYes: 61,
            withEvidenceProbYes: 63,
            estimatedShiftPP: 2,
            direction: "NEUTRAL",
            noveltyScore: 0.2,
            duplicateRisk: "HIGH",
            failureMode: "NO_INFORMATION",
            rationale: "Insufficient shift.",
          });
          return new Response(
            JSON.stringify({ candidates: [{ content: { parts: [{ text: rej }] } }] }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        const ok = JSON.stringify({
          baseProbYes: 61,
          withEvidenceProbYes: 75,
          estimatedShiftPP: 14,
          direction: "YES",
          noveltyScore: 0.9,
          duplicateRisk: "LOW",
          failureMode: "NONE",
          rationale: "Big shift.",
        });
        return new Response(
          JSON.stringify({ choices: [{ message: { content: ok } }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      };

      const resSplit = await runDualAiConsensusShadowJudge({
        market,
        note: "FIDE WC Game 5 update.",
        links: ["https://lichess.org/broadcast/fide-wc"],
        claimedDirection: "YES",
        sourceId: "fide-g5-split",
        asOfDate: "2026-11-29",
        contentHash: "g5-split",
        minShiftPp: 8,
        nowMs,
        config: {
          groqApiKey: "gsk_mock",
          geminiApiKey: "AIza_mock",
          cachePath: path.join(tmpDir, "cache2.json"),
          deltaLogPath: path.join(tmpDir, "deltas2.jsonl"),
          fetchFn: splitFetch,
        },
      });
      assert.equal(resSplit.decision, "REVIEW");
      assert.equal(resSplit.dualAiUnanimous, false);
    } finally {
      resetShadowJudgeRuntimeState();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("FIDE Live Adapter aborts fail-closed when any finished Lichess round fetch fails (prevents partial-score corruption)", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "delphi-fide-partial-"));
    try {
      const market = makeMarket({
        address: "0xfide-partial",
        question: "After Game 8, will Sindarov have strictly more points than Gukesh in the FIDE World Championship?",
        odds: { yes: 0.61, no: 0.39 },
      });
      const partialFailFetch: typeof fetch = async (input) => {
        const url = String(input);
        if (url.includes("/broadcast/top")) {
          return new Response(
            JSON.stringify({ active: [{ tour: { id: "tour1", name: "FIDE World Chess Championship 2026" } }] }),
            { status: 200 },
          );
        }
        if (url.endsWith("/broadcast/tour1")) {
          return new Response(
            JSON.stringify({
              rounds: [
                { id: "r1", name: "Game 1", finished: true },
                { id: "r2", name: "Game 2", finished: true },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.includes("/round/r1.pgn")) {
          return new Response('[White "Gukesh"]\n[Black "Sindarov"]\n[Result "1/2-1/2"]\n1. e4 e5 1/2-1/2', { status: 200 });
        }
        // Simulate Lichess 429 on round 2 -> MUST abort and return [] instead of emitting corrupted 1-game score!
        return new Response("Too Many Requests", { status: 429 });
      };

      const cards = await fideWcLiveAdapter.fetchEvidence(market, {
        fetchFn: partialFailFetch,
        stateStore: new AdapterStateStore(path.join(tmpDir, "state.json")),
        logFriction: () => {},
        nowMs: Date.parse("2026-11-29T19:00:00Z"),
      });
      assert.equal(cards.length, 0);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
