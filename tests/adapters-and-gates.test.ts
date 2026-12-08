import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { ietfDatatrackerAdapter } from "../src/adapters/ietfDatatracker.js";
import { computeCpiBaseEffect, computeGermanLaenderComposite } from "../src/adapters/macroCpi.js";
import { nwsWeatherAdapter } from "../src/adapters/nwsWeather.js";
import { computePegelonlineProjection, pegelonlineAdapter } from "../src/adapters/pegelonline.js";
import { PrimaryAdapterRegistry } from "../src/adapters/registry.js";
import { softwareReleasesAdapter } from "../src/adapters/softwareReleases.js";
import { SPAIN_52_PROVINCES, simulateSpainVoxSeats } from "../src/adapters/spainDhondt.js";
import { AdapterStateStore, type EvidenceCard } from "../src/adapters/types.js";
import { usdmDroughtAdapter } from "../src/adapters/usdmDrought.js";
import { wikipediaStatsAdapter } from "../src/adapters/wikipediaStats.js";
import { ConfigStore } from "../src/config.js";
import { DelphiScoutClient } from "../src/delphi/client.js";
import { auditEvidenceCard } from "../src/gatekeeper/deltaAuditor.js";
import { routeShadowJudgeDecision, runShadowJudge } from "../src/gatekeeper/shadowJudge.js";
import { EvidenceMiningPipeline } from "../src/mining/pipeline.js";
import { buildCatalystSchedule, computeHourlyRateBudget } from "../src/scheduler/catalystScheduler.js";
import { FrictionLogger } from "../src/telemetry/frictionLogger.js";
import { EvidenceLogStore } from "../src/tracker/evidenceLog.js";
import { OutcomeFeedbackLoop, shouldPauseAutoSubmitForStanding } from "../src/tracker/outcomeLoop.js";
import type { CompetitionMarket } from "../src/types.js";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const d = mkdtempSync(path.join(os.tmpdir(), "delphi-adapters-test-"));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function makeMarket(overrides: Partial<CompetitionMarket>): CompetitionMarket {
  return {
    address: "0x1caa8ede6a19d50c0984e0b6101ee1cf1be7035d",
    question: "Will the Rhine water level at Kaub (WSV Pegelonline, W) be above 115 cm at 12:00 UTC on Dec 3, 2026?",
    category: "weather_energy_crops",
    status: "open",
    odds: { yes: 0.57, no: 0.43 },
    closeAt: "2026-12-03T12:00:00Z",
    evidenceCutoffAt: "2026-12-02T12:00:00Z",
    resolutionCriteria: "Resolves YES if WSV Pegelonline Kaub W exceeds 115 cm at 12:00 UTC on Dec 3, 2026.",
    dataSources: ["https://pegelonline.wsv.de/gast/pegelinformationen?gewaesser=RHEIN&pegel=KAUB"],
    judgmentPotUsdc: 20,
    settlementPotUsdc: 30,
    isCompetitionMarket: true,
    ...overrides,
  };
}

describe("Primary-Source Adapters, Delta Auditor, Shadow Judge, Scheduler & Outcome Loop", () => {
  it("computes Pegelonline Kaub forecast drawdown, CSV, and passes Delta Auditor", async () => {
    const dir = makeTmpDir();
    const market = makeMarket({});
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/W/measurements.json")) {
        return new Response(
          JSON.stringify([
            { timestamp: "2026-11-25T12:00:00+01:00", value: 195 },
            { timestamp: "2026-11-26T12:00:00+01:00", value: 189 },
            { timestamp: "2026-11-27T12:00:00+01:00", value: 184 },
            { timestamp: "2026-11-28T12:00:00+01:00", value: 181 },
          ]),
          { status: 200 },
        );
      }
      if (url.includes("/WV/measurements.json")) {
        return new Response(
          JSON.stringify([
            { initialized: "2026-11-28T07:00:00+01:00", timestamp: "2026-11-28T07:00:00+01:00", value: 181, type: "forecast" },
            { initialized: "2026-11-28T07:00:00+01:00", timestamp: "2026-12-01T07:00:00+01:00", value: 118, type: "estimate" },
            { initialized: "2026-11-28T07:00:00+01:00", timestamp: "2026-12-03T07:00:00+01:00", value: 96, type: "estimate" },
          ]),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ timestamp: "2026-11-28T22:45:00+01:00", value: 446 }), { status: 200 });
    };

    const cards = await pegelonlineAdapter.fetchEvidence(market, {
      fetchFn: mockFetch,
      stateStore: new AdapterStateStore(path.join(dir, "state.json")),
      logFriction: () => {},
      nowMs: Date.parse("2026-11-28T22:00:00Z"),
    });

    assert.equal(cards.length, 1);
    const card = cards[0]!;
    assert.equal(card.adapterId, "pegelonline-rhine-kaub");
    assert.ok(card.csvRows.length >= 4);
    assert.equal(card.unit, "cm");
    assert.ok(typeof card.numericValue === "number");

    const audit = auditEvidenceCard({
      card,
      market,
      nowMs: Date.parse("2026-11-28T22:00:00Z"),
    });
    assert.equal(audit.decision, "PASS");

    const proj = computePegelonlineProjection({
      measurements: [
        { timestamp: "2026-11-27T12:00:00Z", value: 184 },
        { timestamp: "2026-11-28T12:00:00Z", value: 181 },
      ],
      forecasts: [
        { initialized: "2026-11-28T07:00:00Z", timestamp: "2026-12-01T07:00:00Z", value: 138 },
        { initialized: "2026-11-28T07:00:00Z", timestamp: "2026-12-02T07:00:00Z", value: 124 },
      ],
      thresholdCm: 115,
      targetIsoDate: "2026-12-03",
    });
    assert.ok(proj.slopeCmPerDay < 0);
    assert.ok(proj.projectedAtTargetCm < 124);
  });

  it("handles IETF Datatracker ETag caching, strips PII emails, and builds revision CSV", async () => {
    const dir = makeTmpDir();
    const market = makeMarket({
      address: "0xda5d046f5bac4bbfa5abe32bc52787725548d4ee",
      question: "Will any IESG member record a DISCUSS on draft-ietf-mpls-mna-ioam in the IETF Datatracker by 2026-12-03 23:59 UTC?",
      dataSources: ["https://datatracker.ietf.org/doc/draft-ietf-mpls-mna-ioam/"],
    });

    let calls = 0;
    const mockFetch: typeof fetch = async (_url, init) => {
      calls += 1;
      const h = (init?.headers ?? {}) as Record<string, string>;
      if (h["If-None-Match"] === '"etag-rev-21"') {
        return new Response(null, { status: 304 });
      }
      return new Response(
        JSON.stringify({
          name: "draft-ietf-mpls-mna-ioam",
          rev: "21",
          pages: 30,
          time: "2026-11-27 15:58:14",
          iesg_state: "IESG Evaluation",
          ad: "Jim Guichard <james.n.guichard@futurewei.com>",
          shepherd: "Adrian Farrel <adrian@olddog.co.uk>",
          rev_history: [
            { name: "draft-ietf-mpls-mna-ioam", rev: "20", published: "2026-11-26T15:40:49Z", url: "/20/", pages: 30 },
            { name: "draft-ietf-mpls-mna-ioam", rev: "21", published: "2026-11-27T15:58:14Z", url: "/21/", pages: 30 },
          ],
        }),
        { status: 200, headers: { ETag: '"etag-rev-21"' } },
      );
    };

    const stateStore = new AdapterStateStore(path.join(dir, "ietf-state.json"));
    const first = await ietfDatatrackerAdapter.fetchEvidence(market, {
      fetchFn: mockFetch,
      stateStore,
      logFriction: () => {},
      nowMs: Date.parse("2026-11-28T22:00:00Z"),
    });
    assert.equal(first.length, 1);
    assert.ok(!first[0]!.factText.includes("@"), "Emails must be stripped to prevent PII Gatekeeper block");
    assert.equal(first[0]!.direction, "YES");

    // Second call sends If-None-Match and returns [] on 304
    const second = await ietfDatatrackerAdapter.fetchEvidence(market, {
      fetchFn: mockFetch,
      stateStore,
      logFriction: () => {},
      nowMs: Date.parse("2026-11-28T22:05:00Z"),
    });
    assert.equal(calls, 2);
    assert.equal(second.length, 0);
  });

  it("computes NWS weather, USDM drought, Wikipedia velocity, and GitHub release cadence cleanly", async () => {
    const dir = makeTmpDir();
    const stateStore = new AdapterStateStore(path.join(dir, "multi.json"));
    const nowMs = Date.parse("2026-11-28T22:00:00Z");

    // NWS Central Park Dec 4
    const nwsMkt = makeMarket({
      address: "0x1d93301a27f43e038363fba7b37cf24ba026450a",
      question: "Will Central Park's minimum temperature on Dec 4, 2026 be 46°F or higher per the NWS Daily Climatological Report for NYC?",
      dataSources: ["https://forecast.weather.gov/product.php?site=NWS&product=CLI&issuedby=NYC"],
    });
    const nwsCards = await nwsWeatherAdapter.fetchEvidence(nwsMkt, {
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            properties: {
              updateTime: "2026-11-28T19:16:33+00:00",
              periods: [
                { name: "Thursday Night", startTime: "2026-12-03T18:00:00-05:00", endTime: "2026-12-04T06:00:00-05:00", isDaytime: false, temperature: 48, temperatureUnit: "F" },
                { name: "Friday", startTime: "2026-12-04T06:00:00-05:00", endTime: "2026-12-04T18:00:00-05:00", isDaytime: true, temperature: 60, temperatureUnit: "F" },
              ],
            },
          }),
          { status: 200 },
        ),
      stateStore,
      logFriction: () => {},
      nowMs,
    });
    assert.equal(nwsCards.length, 1);
    assert.equal(nwsCards[0]!.direction, "YES");
    assert.equal(nwsCards[0]!.numericValue, 48);

    // USDM Oklahoma
    const usdmMkt = makeMarket({
      address: "0xc7f86bbf5c3e046906ee01778e3f2a2330cf3d77",
      question: "Will the USDM map valid Dec 1, 2026 show 61.5%+ of Oklahoma in severe drought (D2+)?",
      dataSources: ["https://droughtmonitor.unl.edu/CurrentMap/StateDroughtMonitor.aspx?OK"],
    });
    const usdmCards = await usdmDroughtAdapter.fetchEvidence(usdmMkt, {
      fetchFn: async () =>
        new Response(
          "MapDate,StateAbbreviation,None,D0,D1,D2,D3,D4,ValidStart,ValidEnd,StatisticFormatID\n20261124,OK,3.14,96.86,84.56,61.63,20.05,2.92,2026-11-24,2026-11-30,1\n20261117,OK,3.14,96.86,84.59,61.63,20.05,2.87,2026-11-17,2026-11-23,1\n",
          { status: 200 },
        ),
      stateStore,
      logFriction: () => {},
      nowMs,
    });
    assert.equal(usdmCards.length, 1);
    assert.equal(usdmCards[0]!.numericValue, 61.63);
    assert.equal(usdmCards[0]!.direction, "YES");

    // Wikipedia
    const wikiMkt = makeMarket({
      address: "0x7a17b76f7f000000000000000000000000000001",
      question: "Will English Wikipedia siteinfo API show ≥7,275,500 articles at 12:00 UTC on Dec 10, 2026?",
      closeAt: "2026-12-10T12:00:00Z",
      dataSources: ["https://en.wikipedia.org/w/api.php?action=query&meta=siteinfo&siprop=statistics&format=json"],
    });
    const wikiCards = await wikipediaStatsAdapter.fetchEvidence(wikiMkt, {
      fetchFn: async (u) => {
        if (String(u).includes("wikipedia.org")) {
          return new Response(JSON.stringify({ query: { statistics: { articles: 7270668 } } }), { status: 200 });
        }
        return new Response(
          JSON.stringify({ items: [{ results: [{ timestamp: "2026-11-26T00:00:00Z", new_pages: 820 }] }] }),
          { status: 200 },
        );
      },
      stateStore,
      logFriction: () => {},
      nowMs,
    });
    assert.equal(wikiCards.length, 1);
    assert.equal(wikiCards[0]!.numericValue, 7270668);

    // GitHub releases (oven-sh/bun)
    const bunMkt = makeMarket({
      address: "0x921e39354e4bfc18251ad1b1c80eec1a3940ab82",
      question: "Will oven-sh/bun publish a GitHub release tagged bun-v1.4.6 or later between Nov 28 and Dec 11, 2026 (UTC)?",
      closeAt: "2026-12-11T00:00:00Z",
      dataSources: ["https://github.com/oven-sh/bun/releases"],
    });
    const bunCards = await softwareReleasesAdapter.fetchEvidence(bunMkt, {
      fetchFn: async () =>
        new Response(
          JSON.stringify([
            { tag_name: "bun-v1.4.5", published_at: "2026-11-24T12:00:00Z", prerelease: false, draft: false, html_url: "https://github.com/oven-sh/bun/releases/tag/bun-v1.4.5" },
            { tag_name: "bun-v1.4.4", published_at: "2026-11-16T12:00:00Z", prerelease: false, draft: false, html_url: "https://github.com/oven-sh/bun/releases/tag/bun-v1.4.4" },
            { tag_name: "bun-v1.4.3", published_at: "2026-11-08T12:00:00Z", prerelease: false, draft: false, html_url: "https://github.com/oven-sh/bun/releases/tag/bun-v1.4.3" },
          ]),
          { status: 200 },
        ),
      stateStore,
      logFriction: () => {},
      nowMs,
    });
    assert.equal(bunCards.length, 1);
    assert.equal(bunCards[0]!.numericValue, 8); // 8-day median cadence
    assert.equal(bunCards[0]!.direction, "YES");
  });

  it("computes German Länder weighted CPI composite, CPI base effects, and seeded 52-province Spain D'Hondt Monte Carlo", () => {
    const composite = computeGermanLaenderComposite([
      { state: "NRW", yoyPct: 2.9, momPct: 0.1, asOfDate: "2026-11-30" },
      { state: "Bavaria", yoyPct: 2.8, momPct: 0.0, asOfDate: "2026-11-30" },
      { state: "Hesse", yoyPct: 2.7, momPct: -0.1, asOfDate: "2026-11-30" },
    ]);
    assert.ok(composite.weightedYoYPct > 2.8 && composite.weightedYoYPct < 2.9);
    assert.ok(composite.csvRows.length === 5);

    const base = computeCpiBaseEffect({
      yearAgoIndex: 114.11,
      priorMonthIndex: 117.42,
      thresholdYoYPct: 2.8,
      historicalSameMonthMoMPcts: [0.1, 0.2, -0.2, 0.3],
    });
    assert.ok(base.requiredMoMPct < 0);
    assert.equal(base.historicalExceedanceRatePct, 75);

    // Exact 350 Spanish Congress seats across 52 provinces
    assert.equal(SPAIN_52_PROVINCES.length, 52);
    assert.equal(SPAIN_52_PROVINCES.reduce((s, p) => s + p.seats, 0), 350);

    const simA = simulateSpainVoxSeats({
      nationalPoll: { pp: 33.5, psoe: 28.0, vox: 16.5, sumar: 9.0, other: 13.0 },
      targetSeatsThreshold: 60,
      runs: 1000,
      seed: 42,
    });
    const simB = simulateSpainVoxSeats({
      nationalPoll: { pp: 33.5, psoe: 28.0, vox: 16.5, sumar: 9.0, other: 13.0 },
      targetSeatsThreshold: 60,
      runs: 1000,
      seed: 42,
    });
    assert.equal(simA.meanSeats, simB.meanSeats, "Seeded Monte Carlo must be deterministic");
    assert.ok(simA.meanSeats > 30 && simA.meanSeats < 120);
  });

  it("Delta Auditor blocks missing date/numeric value, generic relevance, stale date, and RSS headlines", () => {
    const market = makeMarket({});
    const baseCard: EvidenceCard = {
      marketId: market.address,
      sourceId: "card-1",
      adapterId: "pegelonline-rhine-kaub",
      archetype: "hydrology",
      sourceUrl: "https://pegelonline.wsv.de/test",
      publisher: "WSV",
      domain: "pegelonline.wsv.de",
      language: "en",
      retrievedAt: "2026-11-28T22:00:00Z",
      factText: "Official Kaub forecast shows 124 cm on 2026-12-02 vs 115 cm threshold.",
      numericValue: 124,
      unit: "cm",
      asOfDate: "2026-11-28",
      direction: "YES",
      resolutionRelevance: "Compares official WSV Kaub W forecast (124 cm) directly against the > 115 cm resolution threshold.",
      whyNew: "New 2026-11-28 07:00 forecast run projects a -14 cm/day drawdown.",
      confidence: 0.78,
      estimatedShiftPp: 10,
      stats: { projected: 124 },
      csvRows: [["k", "v"], ["cm", "124"]],
    };

    assert.equal(auditEvidenceCard({ card: baseCard, market, nowMs: Date.parse("2026-11-28T22:00:00Z") }).decision, "PASS");

    const noNum = auditEvidenceCard({ card: { ...baseCard, numericValue: undefined }, market });
    assert.equal(noNum.decision, "BLOCK");
    assert.ok(noNum.missingFields.includes("numericValue"));

    const genericRel = auditEvidenceCard({
      card: { ...baseCard, resolutionRelevance: "This is relevant to the market." },
      market,
    });
    assert.equal(genericRel.decision, "BLOCK");

    const stale = auditEvidenceCard({
      card: { ...baseCard, asOfDate: "2026-08-01" },
      market,
      nowMs: Date.parse("2026-11-28T22:00:00Z"),
    });
    assert.equal(stale.decision, "BLOCK");

    const rssCard = auditEvidenceCard({
      card: { ...baseCard, archetype: "news_fallback", adapterId: "rss-discovery-only" },
      market,
    });
    assert.equal(rssCard.decision, "BLOCK");
  });

  it("Shadow Judge routes APPROVE / REVIEW / REJECT cleanly and degrades to SKIPPED_NO_LLM without keys", async () => {
    assert.equal(
      routeShadowJudgeDecision({
        estimatedShiftPp: 8,
        direction: "YES",
        claimedDirection: "YES",
        noveltyScore: 0.85,
        duplicateRisk: "LOW",
        failureMode: "NONE",
      }),
      "APPROVE",
    );
    assert.equal(
      routeShadowJudgeDecision({
        estimatedShiftPp: 4,
        direction: "YES",
        claimedDirection: "YES",
        noveltyScore: 0.8,
        duplicateRisk: "LOW",
        failureMode: "NONE",
      }),
      "REVIEW",
    );
    assert.equal(
      routeShadowJudgeDecision({
        estimatedShiftPp: 9,
        direction: "NO",
        claimedDirection: "YES",
        noveltyScore: 0.9,
        duplicateRisk: "LOW",
        failureMode: "NONE",
      }),
      "REJECT",
    );

    const skipped = await runShadowJudge({
      market: makeMarket({}),
      note: "Test note",
      links: ["https://pegelonline.wsv.de/test"],
      claimedDirection: "YES",
      config: { geminiApiKey: "", groqApiKey: "", githubToken: "", llmApiKey: "", ollamaUrl: "" },
    });
    assert.equal(skipped.decision, "SKIPPED_NO_LLM");
  });

  it("Catalyst Scheduler reserves 2/5 hourly catalyst slots and Outcome Loop quarantines noisy RSS domains", () => {
    const budget = computeHourlyRateBudget({ submitsLeftThisHour: 5, hourlyLimit: 5, reservedCatalystSlots: 2 });
    assert.equal(budget.reservedCatalystSlots, 2);
    assert.equal(budget.backgroundSweepBudget, 3);

    const schedule = buildCatalystSchedule({
      markets: [makeMarket({})],
      matchedAdapterByMarket: new Map([[makeMarket({}).address.toLowerCase(), ["pegelonline-rhine-kaub"]]]),
      nowMs: Date.parse("2026-11-28T22:00:00Z"),
    });
    assert.equal(schedule[0]!.recommendedSlotCap, 1);

    const dir = makeTmpDir();
    const loop = new OutcomeFeedbackLoop(path.join(dir, "verdicts.jsonl"), path.join(dir, "quarantine.json"));
    loop.recordOutcome({
      submissionId: "s1",
      marketId: "0x1",
      archetype: "news_fallback",
      adapterId: "rss-discovery-only",
      sourceDomain: "noisyblog.example.com",
      isPrimaryAdapter: false,
      noteTemplateId: "4-part-v1",
      verdict: "NO_INFORMATION",
      reason: "Too vague",
      rewardUsdc: 0,
      strikes: 0,
    });
    loop.recordOutcome({
      submissionId: "s2",
      marketId: "0x2",
      archetype: "news_fallback",
      adapterId: "rss-discovery-only",
      sourceDomain: "noisyblog.example.com",
      isPrimaryAdapter: false,
      noteTemplateId: "4-part-v1",
      verdict: "IRRELEVANT",
      reason: "Off topic",
      rewardUsdc: 0,
      strikes: 0,
    });
    assert.equal(loop.isDomainQuarantined("noisyblog.example.com"), true);

    const pause = shouldPauseAutoSubmitForStanding({
      tier: "restricted",
      submissionsPerMarket: 1,
      restrictedReasons: ["low_yield"],
      yield: { judgedPairs: 5, windowPairs: 20, minPairs: 5, value: 0.01, floor: 0.02 },
      reputation: { settledPairs: 0, minSettled: 5, value: 0, floor: -0.05 },
      strikes: { inWindow: 0, windowSeconds: 86400, blockAt: 10 },
    });
    assert.equal(pause.pause, true);
  });

  it("dry-run integration never submits RSS headlines as final evidence", async () => {
    const dir = makeTmpDir();
    const config = new ConfigStore({
      DELPHI_SCOUT_MODE: "live",
      DELPHI_API_ACCESS_KEY: "dlph_test_key",
      ENABLE_LIVE_WEB_FETCH: "false",
      DELPHI_EVIDENCE_LOG: path.join(dir, "ev.jsonl"),
      DELPHI_FRICTION_LOG: path.join(dir, "fr.jsonl"),
    });
    let postCalled = false;
    const mockDelphiFetch: typeof fetch = async (input, init) => {
      if (init?.method === "POST") postCalled = true;
      const u = String(input);
      if (u.endsWith("/markets.json")) {
        return new Response(
          JSON.stringify([
            makeMarket({
              address: "0x9999999999999999999999999999999999999999",
              question: "Will generic unadapted political rumor happen before Dec 9, 2026?",
              evidenceCutoffAt: new Date(Date.now() + 72 * 3_600_000).toISOString(),
              closeAt: new Date(Date.now() + 96 * 3_600_000).toISOString(),
              dataSources: ["https://example.org/news"],
            }),
          ]),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ submitsLeftThisHour: 5, hourEndsAt: "2026-11-29T00:00:00Z", dailyCapLeft: "50000000", dailyCapResetAt: null }), { status: 200 });
    };

    const friction = new FrictionLogger(config.getInternal().frictionLogPath);
    const evLog = new EvidenceLogStore(config.getInternal().evidenceLogPath);
    const client = new DelphiScoutClient(config, friction, { fetch: mockDelphiFetch });
    const pipeline = new EvidenceMiningPipeline(config, client, evLog, {
      adapterRegistry: new PrimaryAdapterRegistry({
        statePath: path.join(dir, "state.json"),
        frictionPath: path.join(dir, "af.jsonl"),
      }),
      outcomeLoop: new OutcomeFeedbackLoop(path.join(dir, "v.jsonl"), path.join(dir, "q.json")),
    });

    const dryRun = await pipeline.runDryRunReport();
    assert.equal(postCalled, false, "Dry-run must NEVER issue a POST submission");
    assert.equal(dryRun.rows.length, 1);
    assert.equal(dryRun.rows[0]!.wouldSubmit, false);
    assert.match(dryRun.rows[0]!.reason, /NO_PRIMARY_SOURCE/);
  });
});
