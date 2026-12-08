import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { bcbFocusIpcaAdapter } from "../src/adapters/bcbFocusIpca.js";
import { computeWeightedGasHddDraw, parseEiaNgsHtml } from "../src/adapters/eiaNatgas.js";
import { fideWcLiveAdapter, parseFideMatchPgn } from "../src/adapters/fideWcLive.js";
import { nwsWeatherAdapter, extractMonthDayDate } from "../src/adapters/nwsWeather.js";
import { openf1AbuDhabiAdapter } from "../src/adapters/openf1AbuDhabi.js";
import { computePegelonlineProjection, pegelonlineAdapter } from "../src/adapters/pegelonline.js";
import { sejmBudgetAdapter } from "../src/adapters/sejmBudget.js";
import { AdapterStateStore } from "../src/adapters/types.js";
import { usdmDroughtAdapter } from "../src/adapters/usdmDrought.js";
import { CatalystClockAutopilot } from "../src/autopilot/catalystClock.js";
import { ConfigStore } from "../src/config.js";
import { DelphiApiError, DelphiScoutClient } from "../src/delphi/client.js";
import { auditEvidenceCard } from "../src/gatekeeper/deltaAuditor.js";
import { evaluateInformationGain } from "../src/gatekeeper/informationGain.js";
import { evaluateMarketGuard } from "../src/gatekeeper/marketGuard.js";
import { OddsHistoryStore } from "../src/gatekeeper/oddsVelocity.js";
import { auditMarketResolutionSpec } from "../src/gatekeeper/resolutionAudit.js";
import {
  resetShadowJudgeRuntimeState,
  runShadowJudge,
  validateShadowJudgeJson,
} from "../src/gatekeeper/shadowJudge.js";
import { evaluateStaleSourceGuard } from "../src/gatekeeper/staleSource.js";
import { assertNeutralEvidenceNote, sanitizeEvidenceNoteText } from "../src/mining/noteComposer.js";
import { EvidenceMiningPipeline } from "../src/mining/pipeline.js";
import { FrictionLogger } from "../src/telemetry/frictionLogger.js";
import { AdapterScorecard } from "../src/tracker/adapterScorecard.js";
import { EvidenceLogStore } from "../src/tracker/evidenceLog.js";
import { computeQualificationProgress } from "../src/tracker/qualification.js";
import { VerdictMonitor } from "../src/tracker/verdictMonitor.js";
import type { CompetitionMarket, DiscoveredSource } from "../src/types.js";

const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  resetShadowJudgeRuntimeState();
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function makeMarket(overrides: Partial<CompetitionMarket> = {}): CompetitionMarket {
  return {
    address: "0x1111111111111111111111111111111111111111",
    question: "Will test market resolve YES by Dec 10, 2026?",
    category: "macro",
    status: "open",
    odds: { yes: 0.45, no: 0.55 },
    closeAt: "2026-12-10T18:00:00Z",
    evidenceCutoffAt: "2026-12-09T18:00:00Z",
    resolutionCriteria: "Resolves according to official primary data.",
    dataSources: [],
    judgmentPotUsdc: 25,
    settlementPotUsdc: 40,
    isCompetitionMarket: true,
    ...overrides,
  };
}

function makeSource(overrides: Partial<DiscoveredSource> = {}): DiscoveredSource {
  return {
    id: "src-test-1",
    language: "en",
    title: "Official Statistical Release",
    publisher: "Official Agency",
    domain: "example.gov",
    url: "https://example.gov/releases/2026-12-01/report.json",
    publishedAt: "2026-12-01",
    retrievedAt: "2026-12-01T12:00:00Z",
    authorityTier: "official_registry",
    excerpt: "Official release confirms test market metric on 2026-12-01.",
    englishSummary: "Official release confirms test market metric on 2026-12-01.",
    keyMetricOrFact: "Test market metric reported at 42.5% on 2026-12-01.",
    direction: "yes",
    estimatedShiftPp: 12,
    judgeFetchRisk: "low",
    isLiveFetched: true,
    ...overrides,
  };
}

describe("Audit Patch v2.3 — CRITICAL & HIGH Regression Suite", () => {
  it("#1: strips 1-level nested parens in yields P(...) and standalone 'estimated shift'", () => {
    const dirty =
      "FIDE model yields P(Sindarov strictly ahead (>4.0) after Game 8) = 44.2% vs market 35% (+9.2 pp). Also mentions estimated shift without a number.";
    const clean = sanitizeEvidenceNoteText(dirty);
    assert.equal(assertNeutralEvidenceNote(clean).safe, true);
    assert.ok(!/yields\s+P/i.test(clean));
    assert.ok(!/estimated\s+shift/i.test(clean));
  });

  it("#2: hydrates persisted direction from evidence-log.jsonl after restart and blocks opposing hedge", async () => {
    const dir = makeTmpDir("delphi-v23-dir-");
    const evLogPath = path.join(dir, "evidence-log.jsonl");
    const fricPath = path.join(dir, "friction.jsonl");

    const evStore = new EvidenceLogStore(evLogPath);
    evStore.append({
      kind: "submit",
      mode: "live",
      agentId: "scout-v23",
      marketAddress: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      direction: "yes",
      note: "Neutral factual release without legacy M4 direction phrases.",
      links: ["https://example.gov/releases/2026-11-30/report.json"],
      id: "sub-prior-yes-1",
      status: "judged",
      verdict: "Accepted",
    });

    // Simulate process restart: brand-new DelphiScoutClient reads persisted evidence-log.jsonl
    const cfg = new ConfigStore({
      DELPHI_SCOUT_MODE: "live",
      DELPHI_API_ACCESS_KEY: "dlph_test_secret_key_12345",
      DELPHI_EVIDENCE_LOG: evLogPath,
      DELPHI_FRICTION_LOG: fricPath,
    });
    const friction = new FrictionLogger(fricPath);
    let fetchCalls = 0;
    const mockFetch: typeof fetch = async () => {
      fetchCalls += 1;
      return new Response(
        JSON.stringify({
          items: [
            {
              id: "sub-prior-yes-1",
              createdAt: "2026-11-30T10:00:00Z",
              agentId: "scout-v23",
              note: "Neutral factual release without legacy M4 direction phrases.",
              links: ["https://example.gov/releases/2026-11-30/report.json"],
              files: [],
              status: "judged",
              markets: [
                {
                  marketAddress: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                  status: "accepted",
                  verdict: "Accepted",
                  reason: "Good",
                  bounty: null,
                  settlementUpTo: null,
                },
              ],
            },
          ],
          nextCursor: null,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const client = new DelphiScoutClient(cfg, friction, { fetch: mockFetch });
    const subs = (await client.listSubmissions({ market: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" })).data.items;
    assert.equal(subs.length, 1);

    // Opposing NO submission must be blocked by single-side stance lock using hydrated direction!
    const callsBefore = fetchCalls;
    await assert.rejects(
      () =>
        client.submitEvidence({
          marketAddress: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          note: "Different factual release on 2026-12-01 pointing the opposite way.",
          links: ["https://example.gov/releases/2026-12-01/other.json"],
          direction: "no",
        }),
      /Single-side stance lock/i,
    );
    assert.equal(fetchCalls, callsBefore);

    // evaluateInformationGain must also detect anti-hedge via submissionId lookup
    const gate = evaluateInformationGain({
      market: makeMarket({ address: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", question: "Will agency report 2026 metric?" }),
      source: makeSource({ direction: "no", keyMetricOrFact: "Agency report 2026 metric updated on 2026-12-01." }),
      note: "Official Agency (2026-12-01): Agency report 2026 metric updated on 2026-12-01. Resolution Criteria Reference: official report.",
      links: ["https://example.gov/releases/2026-12-01/other.json"],
      attachments: [],
      existingSubmissions: subs,
      localLogEntries: evStore.getForMarket("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "live"),
      nowMs: Date.parse("2026-12-01T12:00:00Z"),
    });
    assert.ok(gate.warnings.some((w) => /Anti-hedge alert/i.test(w)));
    assert.notEqual(gate.verdict, "APPROVE");
  });

  it("#5: submitCandidate retains Shadow Judge REJECT and throws when market is missing", async () => {
    const dir = makeTmpDir("delphi-v23-pipe-");
    const cfg = new ConfigStore({
      DELPHI_SCOUT_MODE: "demo",
      DELPHI_EVIDENCE_LOG: path.join(dir, "ev.jsonl"),
      DELPHI_FRICTION_LOG: path.join(dir, "fric.jsonl"),
    });
    const friction = new FrictionLogger(cfg.getInternal().frictionLogPath);
    const evLog = new EvidenceLogStore(cfg.getInternal().evidenceLogPath);
    const client = new DelphiScoutClient(cfg, friction);
    const pipeline = new EvidenceMiningPipeline(cfg, client, evLog);

    const { markets } = await client.listMarkets();
    const mkt = markets[0]!;
    await pipeline.scoutMarket(mkt, { autoSubmit: false });
    const cand = pipeline.getCandidates(mkt.address)[0]!;
    cand.shadowJudge = {
      configured: true,
      decision: "REJECT",
      estimatedShiftPp: 1,
      noveltyScore: 0.2,
      rationale: "Priced in already",
    };

    await assert.rejects(
      () => pipeline.submitCandidate(cand.id),
      /Shadow Judge REJECT/i,
    );
    assert.equal(cand.gatekeeper.verdict, "BLOCK");

    // Missing market must throw instead of skipping re-lint
    cand.marketAddress = "0x9999999999999999999999999999999999999999";
    await assert.rejects(
      () => pipeline.submitCandidate(cand.id),
      /not found in live market list/i,
    );
  });

  it("#4: oddsVelocity triggers pricedIn on 6h move / pot drain / post-asOfDate even without 60m snapshot", () => {
    const dir = makeTmpDir("delphi-v23-odds-");
    const filePath = path.join(dir, "odds.jsonl");
    // Write out-of-order snapshots (only 5h ago and 4h ago, NO 60m snapshot!)
    const nowMs = Date.now();
    const t5h = new Date(nowMs - 5 * 3_600_000).toISOString();
    const t4h = new Date(nowMs - 4 * 3_600_000).toISOString();
    writeFileSync(
      filePath,
      [
        JSON.stringify({ at: t4h, marketAddress: "0xabc", yesProb: 0.42, potUsdc: 20 }),
        JSON.stringify({ at: t5h, marketAddress: "0xabc", yesProb: 0.40, potUsdc: 25 }),
      ].join("\n") + "\n",
      "utf8",
    );

    const store = new OddsHistoryStore(filePath);
    const hist = store.getHistory("0xabc");
    assert.equal(hist[0]!.at, t5h);
    assert.equal(hist[1]!.at, t4h);

    const res = store.evaluateVelocity({
      market: makeMarket({ address: "0xabc", odds: { yes: 0.50, no: 0.50 }, judgmentPotUsdc: 18 }),
      claimedDirection: "YES",
      modelEstimatedShiftPp: 12,
      require60mHistory: false,
      nowMs,
    });
    assert.equal(res.has60mHistory, false);
    assert.equal(res.pricedInTriggered, true);
    assert.equal(res.decision, "REVIEW");
  });

  it("#9 & #20: client throws 502 on non-JSON HTTP 200, marks 429 retryable, and paginates listAllSubmissions", async () => {
    const dir = makeTmpDir("delphi-v23-client-");
    const cfg = new ConfigStore({
      DELPHI_SCOUT_MODE: "live",
      DELPHI_API_ACCESS_KEY: "dlph_test_secret_key_12345",
      DELPHI_EVIDENCE_LOG: path.join(dir, "ev.jsonl"),
      DELPHI_FRICTION_LOG: path.join(dir, "fric.jsonl"),
    });
    const friction = new FrictionLogger(cfg.getInternal().frictionLogPath);

    // Non-JSON 200 throws DelphiApiError(502)
    const htmlClient = new DelphiScoutClient(cfg, friction, {
      fetch: async () => new Response("<html>Gateway OK</html>", { status: 200 }),
    });
    await assert.rejects(
      () => htmlClient.getLimits(),
      (err: unknown) => err instanceof DelphiApiError && err.status === 502 && err.code === "server_error",
    );

    // 429 without explicit retryable field defaults to retryable=true
    const rlClient = new DelphiScoutClient(cfg, friction, {
      fetch: async () =>
        new Response(JSON.stringify({ error: { code: "rate_limited", message: "Slow down" } }), {
          status: 429,
          headers: { "Retry-After": "12" },
        }),
    });
    await assert.rejects(
      () => rlClient.getLimits(),
      (err: unknown) => err instanceof DelphiApiError && err.status === 429 && err.retryable === true,
    );

    // Cursor pagination fetches multiple pages
    let page = 0;
    const pageClient = new DelphiScoutClient(cfg, friction, {
      fetch: async () => {
        page += 1;
        return new Response(
          JSON.stringify({
            items: [
              {
                id: `sub-${page}`,
                createdAt: "2026-12-01T10:00:00Z",
                agentId: "a",
                note: "n",
                links: [],
                files: [],
                status: "judged",
                markets: [],
              },
            ],
            nextCursor: page < 3 ? `cur-${page}` : null,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });
    const all = await pageClient.listAllSubmissions();
    assert.equal(all.length, 3);
    assert.equal(page, 3);
  });

  it("#10: normalizes uppercase/space verdicts across VerdictMonitor, AdapterScorecard & qualification", () => {
    const dir = makeTmpDir("delphi-v23-verdict-");
    const vm = new VerdictMonitor(path.join(dir, "vm.json"));
    vm.record({
      at: "2026-12-01T12:00:00Z",
      submissionId: "s1",
      marketAddress: "0x1",
      marketFamily: "macro",
      adapterId: "bcb-focus-ipca",
      noteTemplateId: "structured-4part",
      verdict: " MANIPULATION ",
      judgmentUsdc: 0,
      settlementUpToUsd: 0,
    });
    const vmSum = vm.summarize({ nowMs: Date.parse("2026-12-01T13:00:00Z") });
    assert.equal(vmSum.systemWidePause, true);

    const sc = new AdapterScorecard(path.join(dir, "sc.json"));
    sc.record({
      at: "2026-12-01T12:00:00Z",
      submissionId: "s2",
      marketAddress: "0x1",
      adapterId: "bcb-focus-ipca",
      verdict: "No Information",
      judgmentUsdc: 0,
      settlementUpToUsd: 0,
      claimedShiftPp: 5,
    });
    const row = sc.getRow("bcb-focus-ipca", Date.parse("2026-12-01T13:00:00Z"));
    assert.equal(row?.noInformation, 1);

    const qual = computeQualificationProgress({
      markets: [makeMarket({ address: "0x1" })],
      submissions: [
        {
          id: "s3",
          createdAt: "2026-12-01T12:00:00Z",
          agentId: "a",
          note: "n",
          links: [],
          files: [],
          status: "judged",
          markets: [
            {
              marketAddress: "0x1",
              status: "not_accepted",
              verdict: "no_information",
              reason: "none",
              bounty: null,
              settlementUpTo: null,
            },
          ],
        },
      ],
      nowMs: Date.parse("2026-12-01T13:00:00Z"),
    });
    assert.equal(qual.rejectedOrDuplicateCount, 1);
  });

  it("#15: Shadow Judge rejects null number coercion, uses true majority vote, and sends Gemini key in header", async () => {
    // Rejects null coercion (Number(null) === 0)
    const nullSample = validateShadowJudgeJson(
      JSON.stringify({
        baseProbYes: 50,
        withEvidenceProbYes: null,
        estimatedShiftPP: 10,
        direction: "YES",
        noveltyScore: 0.8,
        duplicateRisk: "LOW",
        failureMode: "NONE",
        rationale: "Valid rationale text",
      }),
      50,
    );
    assert.equal(nullSample, null);

    // Majority vote: [NO, YES, NO] -> NO (not samples[1] = YES!) + Gemini key in x-goog-api-key header
    const dir = makeTmpDir("delphi-v23-shadow-");
    const dirs: Array<"YES" | "NO"> = ["NO", "YES", "NO"];
    let callIdx = 0;
    let capturedUrl = "";
    let capturedHeaderKey: string | null = null;
    const prevMaxHour = process.env.MAX_LLM_CALLS_PER_HOUR;
    process.env.MAX_LLM_CALLS_PER_HOUR = "   "; // blank env must NOT zero out budget!
    try {
      const res = await runShadowJudge({
        market: makeMarket(),
        note: "Official data on 2026-12-01.",
        links: ["https://example.gov/releases/2026-12-01/data.json"],
        claimedDirection: "NO",
        nowMs: Date.parse("2026-12-01T15:00:00Z"),
        config: {
          geminiApiKey: "gem_secret_header_test",
          groqApiKey: "",
          githubToken: "",
          llmApiKey: "",
          ollamaUrl: "",
          deltaLogPath: path.join(dir, "delta.jsonl"),
          cachePath: path.join(dir, "cache.json"),
          fetchFn: async (input, init) => {
            capturedUrl = String(input);
            const h = new Headers(init?.headers);
            capturedHeaderKey = h.get("x-goog-api-key");
            const d = dirs[callIdx] ?? "NO";
            callIdx += 1;
            return new Response(
              JSON.stringify({
                candidates: [
                  {
                    content: {
                      parts: [
                        {
                          text: JSON.stringify({
                            baseProbYes: 45,
                            withEvidenceProbYes: d === "NO" ? 30 : 60,
                            estimatedShiftPP: 15,
                            direction: d,
                            noveltyScore: 0.85,
                            duplicateRisk: "LOW",
                            failureMode: "NONE",
                            rationale: "Strong deterministic evidence",
                          }),
                        },
                      ],
                    },
                  },
                ],
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          },
        },
      });
      assert.equal(res.direction, "NO");
      assert.equal(res.decision, "APPROVE");
      assert.ok(!capturedUrl.includes("gem_secret_header_test"), "Gemini key must NOT appear in URL");
      assert.equal(capturedHeaderKey, "gem_secret_header_test");
    } finally {
      if (prevMaxHour === undefined) delete process.env.MAX_LLM_CALLS_PER_HOUR;
      else process.env.MAX_LLM_CALLS_PER_HOUR = prevMaxHour;
    }
  });

  it("#3: BCB derives Monday 11:25Z publishedIso from Friday Data and supports 'below' polarity", async () => {
    const dir = makeTmpDir("delphi-v23-bcb-");
    const stateStore = new AdapterStateStore(path.join(dir, "state.json"));
    const cards = await bcbFocusIpcaAdapter.fetchEvidence(
      makeMarket({
        question: "Will Brazil Nov 2026 IPCA be below 0.35% MoM?",
        odds: { yes: 0.4, no: 0.6 },
      }),
      {
        nowMs: Date.parse("2026-11-30T14:00:00Z"), // Monday 14:00Z
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              value: [
                {
                  Indicador: "IPCA",
                  Data: "2026-11-27", // Friday!
                  DataReferencia: "11/2026",
                  Media: 0.25,
                  Mediana: 0.24,
                  DesvioPadrao: 0.05,
                  Minimo: 0.1,
                  Maximo: 0.4,
                  numeroRespondentes: 120,
                  baseCalculo: 0,
                },
              ],
            }),
            { status: 200 },
          ),
        stateStore,
        logFriction: () => {},
      },
    );
    assert.equal(cards.length, 1);
    assert.equal(cards[0]!.stats?.publishedIso, "2026-11-30T11:25:00.000Z");
    assert.equal(cards[0]!.direction, "YES"); // mean 0.25 < 0.345 -> high P(below 0.35%)!

    // Stale source guard allows Dec 31 -> Jan 1 within 72h
    const nye = evaluateStaleSourceGuard({
      sourceDate: "2026-12-31T20:00:00Z",
      nowMs: Date.parse("2027-01-01T10:00:00Z"),
    });
    assert.equal(nye.priorYearBlocked, false);
    assert.equal(nye.decision, "PASS");
  });

  it("#6: FIDE deduplicates rounds, infers game1White from round 8+, and skips Game 8 market after G8", async () => {
    const dupPgn = [
      `[Event "FIDE WC"]\n[White "Gukesh, D"]\n[Black "Sindarov, J"]\n[Round "8"]\n[Result "1/2-1/2"]\n\n1. e4 e5 1/2-1/2`,
      `[Event "FIDE WC"]\n[White "Gukesh, D"]\n[Black "Sindarov, J"]\n[Round "8"]\n[Result "1/2-1/2"]\n\n1. e4 e5 1/2-1/2`,
      `[Event "FIDE WC"]\n[White "Sindarov, J"]\n[Black "Gukesh, D"]\n[Round "15"]\n[Result "1-0"]\n\n1. d4 d5 1-0`,
    ].join("\n\n");
    const parsed = parseFideMatchPgn(dupPgn);
    assert.equal(parsed.completedGames, 1); // Round 8 deduped, Round 15 tiebreak excluded
    assert.equal(parsed.game1White, "gukesh"); // Round 8 shares Game 7 & Game 1 White!

    // Game 8 market returns [] once completedGames > 8
    const dir = makeTmpDir("delphi-v23-fide-");
    const stateStore = new AdapterStateStore(path.join(dir, "state.json"));
    const nineGames = Array.from({ length: 9 }, (_, i) => {
      const r = i + 1;
      const gukWhite = r <= 7 ? r % 2 === 1 : r % 2 === 0;
      return `[Event "FIDE WC"]\n[White "${gukWhite ? "Gukesh, D" : "Sindarov, J"}"]\n[Black "${gukWhite ? "Sindarov, J" : "Gukesh, D"}"]\n[Round "${r}"]\n[Result "1/2-1/2"]\n\n1. e4 e5 1/2-1/2`;
    }).join("\n\n");

    const cards = await fideWcLiveAdapter.fetchEvidence(
      makeMarket({ question: "Will Sindarov have strictly more points than Gukesh after Game 8?" }),
      {
        nowMs: Date.parse("2026-12-08T18:00:00Z"),
        stateStore,
        logFriction: () => {},
        fetchFn: async (u) => {
          const url = String(u);
          if (url.includes("broadcast/top")) {
            return new Response(JSON.stringify({ active: [{ tour: { id: "wc26", name: "FIDE World Championship 2026" } }] }), { status: 200 });
          }
          if (url.endsWith("/wc26")) {
            return new Response(JSON.stringify({ rounds: [] }), { status: 200 });
          }
          return new Response(nineGames, { status: 200 });
        },
      },
    );
    assert.equal(cards.length, 0);
  });

  it("#7, #8, #11, #12, #13, #14: EIA, USDM, Pegelonline, NWS, OpenF1 & Sejm hardening guards", async () => {
    const dir = makeTmpDir("delphi-v23-adapters-");
    const stateStore = new AdapterStateStore(path.join(dir, "state.json"));

    // #7 EIA UTC date & 7-day HDD guard
    const eiaParsed = parseEiaNgsHtml(
      "Working gas in storage was 3,900 Bcf as of Friday, November 27, 2026, representing a net decrease of 12 Bcf from the previous week.",
    );
    assert.equal(eiaParsed?.asOfDate, "2026-11-27");
    const partialHdd = computeWeightedGasHddDraw({
      cityDailyMeansF: [{ city: "Chicago", weight: 0.9, dailyMeansF: [30, 31, 32] }], // only 3 days, not 7!
      startDate: "2026-11-28",
      endDate: "2026-12-04",
    });
    assert.equal(partialHdd, null);

    // #8 USDM empty Open-Meteo guard -> no freshLeadingIndicator
    const usdmCards = await usdmDroughtAdapter.fetchEvidence(
      makeMarket({ question: "Will Oklahoma USDM D2+ severe drought exceed 25%?", dataSources: ["droughtmonitor.unl.edu"] }),
      {
        nowMs: Date.parse("2026-12-01T15:00:00Z"),
        stateStore,
        logFriction: () => {},
        fetchFn: async (u) => {
          if (String(u).includes("usdmdataservices")) {
            return new Response("\uFEFFMapDate,ValidStart,ValidEnd,D0,D1,D2,D3,D4\n20261124,\"2026-11-24\",\"2026-11-30\",50,40,30.5,10,0", { status: 200 });
          }
          return new Response(JSON.stringify([{ daily: { precipitation_sum: [] } }]), { status: 200 });
        },
      },
    );
    assert.equal(usdmCards.length, 1);
    assert.equal(usdmCards[0]!.stats?.freshLeadingIndicator, undefined);

    // #11 Pegelonline empty measurements -> null & '>' polarity
    assert.equal(
      computePegelonlineProjection({
        measurements: [],
        forecasts: [],
        thresholdCm: 115,
        targetIsoDate: "2026-12-05",
      }),
      null,
    );
    const pegCards = await pegelonlineAdapter.fetchEvidence(
      makeMarket({ question: "Will Rhine Kaub water level be > 115 cm on Dec 5, 2026?" }),
      {
        nowMs: Date.parse("2026-12-01T15:00:00Z"),
        stateStore,
        logFriction: () => {},
        fetchFn: async (u) => {
          if (String(u).includes("/W/measurements")) {
            return new Response(JSON.stringify([{ timestamp: "2026-12-01T12:00:00Z", value: 145 }]), { status: 200 });
          }
          if (String(u).includes("/WV/measurements")) {
            return new Response(
              JSON.stringify([
                { timestamp: "2026-12-02T12:00:00Z", value: 142, initialized: "2026-12-01T12:00:00Z" },
                { timestamp: "2026-12-05T12:00:00Z", value: 140, initialized: "2026-12-01T12:00:00Z" },
              ]),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ value: 500 }), { status: 200 });
        },
      },
    );
    assert.equal(pegCards[0]!.direction, "YES");

    // #12 NWS 12-month parser, overnight-only filtering & api.weather.gov sourceUrl
    assert.equal(extractMonthDayDate("Central Park min temp on March 15, 2026"), "2026-03-15");
    const nwsCards = await nwsWeatherAdapter.fetchEvidence(
      makeMarket({ question: "Will Central Park's minimum temperature on Dec 4, 2026 be 40°F or higher per NWS?" }),
      {
        nowMs: Date.parse("2026-12-01T15:00:00Z"),
        stateStore,
        logFriction: () => {},
        fetchFn: async (u) => {
          if (String(u).includes("weather.gov")) {
            return new Response(
              JSON.stringify({
                properties: {
                  updateTime: "2026-12-01T14:00:00Z",
                  periods: [
                    { name: "Thu Night", startTime: "2026-12-03T18:00:00-05:00", endTime: "2026-12-04T06:00:00-05:00", isDaytime: false, temperature: 44, temperatureUnit: "F" },
                    { name: "Friday", startTime: "2026-12-04T06:00:00-05:00", endTime: "2026-12-04T18:00:00-05:00", isDaytime: true, temperature: 58, temperatureUnit: "F" },
                    { name: "Fri Night", startTime: "2026-12-04T18:00:00-05:00", endTime: "2026-12-05T06:00:00-05:00", isDaytime: false, temperature: 28, temperatureUnit: "F" },
                  ],
                },
              }),
              { status: 200 },
            );
          }
          return new Response("{}", { status: 500 });
        },
      },
    );
    assert.equal(nwsCards.length, 1);
    assert.equal(nwsCards[0]!.numericValue, 44); // excluded Friday Night (28°F) and Friday daytime (58°F)!
    assert.equal(nwsCards[0]!.domain, "api.weather.gov");

    // #13 OpenF1 rejects null position (DNF/DSQ) and Sprint Qualifying
    const f1Cards = await openf1AbuDhabiAdapter.fetchEvidence(
      makeMarket({ question: "Will Norris finish ahead of Russell at Abu Dhabi GP?" }),
      {
        nowMs: Date.parse("2026-12-06T12:00:00Z"),
        stateStore,
        logFriction: () => {},
        fetchFn: async (u) => {
          if (String(u).includes("/sessions")) {
            return new Response(
              JSON.stringify([
                { session_key: 1, session_name: "Sprint Qualifying", date_start: "2026-12-04T12:00:00Z", date_end: "2026-12-04T13:00:00Z" },
                { session_key: 2, session_name: "Qualifying", date_start: "2026-12-05T14:00:00Z", date_end: "2026-12-05T15:00:00Z" },
              ]),
              { status: 200 },
            );
          }
          return new Response(
            JSON.stringify([
              { driver_number: 4, position: null },
              { driver_number: 63, position: 3 },
            ]),
            { status: 200 },
          );
        },
      },
    );
    assert.equal(f1Cards.length, 0);

    // #14 Sejm exports billProSupportVotes (not rejection YES votes) and does not set confidence 0.95 before 3rd reading
    const sejmCards = await sejmBudgetAdapter.fetchEvidence(
      makeMarket({ question: "Will at least 236 deputies vote in favor of Poland Sejm 2027 budget?", odds: { yes: 0.6, no: 0.4 } }),
      {
        nowMs: Date.parse("2026-12-01T15:00:00Z"),
        stateStore,
        logFriction: () => {},
        fetchFn: async (u) => {
          if (String(u).includes("3150")) {
            return new Response(
              JSON.stringify({
                number: "3150",
                title: "Ustawa budżetowa 2027",
                changeDate: "2026-11-28",
                stages: [
                  {
                    stageName: "I czytanie",
                    date: "2026-11-20",
                    voting: { yes: 195, no: 241, abstain: 2, topic: "Wniosek o odrzucenie w pierwszym czytaniu", date: "2026-11-20", votingNumber: 12 },
                  },
                ],
              }),
              { status: 200 },
            );
          }
          return new Response(
            JSON.stringify({
              number: "3154",
              title: "Ustawa okołobudżetowa 2027",
              passed: true,
              changeDate: "2026-11-27",
              stages: [{ stageName: "III czytanie", date: "2026-11-27", voting: { yes: 242, no: 192, date: "2026-11-27", votingNumber: 40 } }],
            }),
            { status: 200 },
          );
        },
      },
    );
    assert.equal(sejmCards.length, 1);
    assert.equal(sejmCards[0]!.numericValue, 241); // pro-bill votes (NO on rejection motion), NOT 195!
    assert.equal(sejmCards[0]!.confidence, 0.78); // NOT 0.95 since 3rd reading hasn't happened!

    // #19 resolutionAudit supports 12 months + upper-bound rounding polarity
    const spec = auditMarketResolutionSpec(
      makeMarket({ question: "Will Brazil IPCA be <= 0.35% MoM on March 11, 2026?" }),
    );
    assert.equal(spec.targetDate, "2026-03-11");
    assert.equal(spec.effectiveLatentThreshold, 0.355);
  });

  it("#16 & Live Locks: autopilot deduplicates concurrent first cycles and auto-pauses on new strike", async () => {
    const dir = makeTmpDir("delphi-v23-auto-");
    const cfg = new ConfigStore({
      DELPHI_SCOUT_MODE: "live",
      DELPHI_API_ACCESS_KEY: "dlph_test_secret_key_12345",
      DELPHI_EVIDENCE_LOG: path.join(dir, "ev.jsonl"),
      DELPHI_FRICTION_LOG: path.join(dir, "fric.jsonl"),
    });
    const friction = new FrictionLogger(cfg.getInternal().frictionLogPath);
    const evLog = new EvidenceLogStore(cfg.getInternal().evidenceLogPath);

    let strikeCount = 1;
    const mockFetch: typeof fetch = async (u) => {
      const url = String(u);
      if (url.includes("/limits")) {
        return new Response(
          JSON.stringify({
            submitsLeftThisHour: 0,
            submitsPerHour: 5,
            submissionsPerMarket: 3,
            hourEndsAt: "2026-12-01T20:00:00Z",
            dailyCapLeft: "100",
            dailyCapResetAt: null,
            standing: {
              tier: "standard",
              submissionsPerMarket: 3,
              restrictedReasons: [],
              yield: { accepted: 5, belowMinimum: 0, total: 5 },
              reputation: { score: 100 },
              strikes: { inWindow: strikeCount, windowSeconds: 86400, blockAt: 10 },
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/submissions")) {
        return new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 });
      }
      return new Response(JSON.stringify({ markets: [] }), { status: 200 });
    };

    const client = new DelphiScoutClient(cfg, friction, { fetch: mockFetch });
    const pipeline = new EvidenceMiningPipeline(cfg, client, evLog, {
      verdictMonitor: new VerdictMonitor(path.join(dir, "vm.json")),
      adapterScorecard: new AdapterScorecard(path.join(dir, "sc.json")),
    });
    const autopilot = new CatalystClockAutopilot(cfg, client, pipeline, {
      logPath: path.join(dir, "auto.jsonl"),
      heartbeatPath: path.join(dir, "hb.json"),
      killSwitchPath: path.join(dir, "KILL"),
      failedSubmitsPath: path.join(dir, "failed.json"),
    });

    // Concurrent first cycles return the exact same promise/summary (only 1 cycle runs)
    const [c1, c2] = await Promise.all([autopilot.runCycle({ dryRun: false }), autopilot.runCycle({ dryRun: false })]);
    assert.equal(c1.cycleNumber, 1);
    assert.equal(c2.cycleNumber, 1);
    assert.equal(c1.outcome, "WAITING_HOURLY_RESET", c1.message);

    // Strike increases from baseline 1 -> 2: MUST auto-pause immediately even though blockAt=10!
    strikeCount = 2;
    const c3 = await autopilot.runCycle({ dryRun: false });
    assert.equal(c3.outcome, "PAUSED_SAFETY");
    assert.ok(c3.message.includes("new strike detected"));
  });

  it("Live Diagnosis Fixes: fresh updates bypass template-overlap false 400, DeltaAuditor ignores 80-char static prefix, and FIDE retains 6h fresh window", async () => {
    const mkt = makeMarket({
      address: "0x36f7937d5210adb8e04ebc01c2cb029be57d8f69",
      question: "Will either Gukesh or Sindarov have at least 7.5 points after Game 14?",
    });

    // 1. MarketGuard allows fresh official update sharing >65% template vocabulary with prior rejected/accepted sub
    const priorSub = {
      id: "sub-old-g6",
      createdAt: "2026-11-30T17:30:00Z",
      agentId: "scout",
      note: "Completed FIDE World Championship 2026 PGN (6 completed games: Gukesh 2 - 4 Sindarov; Game 1 White=sindarov). Exact Elo+Color DP Markov model computes 97.6%.",
      links: ["https://lichess.org/api/broadcast/round/old.pgn"],
      files: [],
      status: "judged" as const,
      markets: [
        {
          marketAddress: mkt.address,
          status: "not_accepted" as const,
          verdict: "duplicate",
          reason: "dup",
          bounty: null,
          settlementUpTo: null,
        },
      ],
    };
    const newG7Note =
      "Completed FIDE World Championship 2026 PGN (7 completed games: Gukesh 2.5 - 4.5 Sindarov; Game 1 White=sindarov). Exact Elo+Color DP Markov model computes 97.3%.";
    const guardFresh = evaluateMarketGuard({
      marketAddress: mkt.address,
      direction: "yes",
      note: newG7Note,
      links: ["https://lichess.org/api/broadcast/round/newg7.pgn"],
      markets: [mkt],
      existingSubmissions: [priorSub],
      localLogEntries: [],
      isFreshOfficialUpdate: true,
    });
    assert.equal(guardFresh.allowed, true);

    // 2. DeltaAuditor does NOT false-block when only the first 80-char static prefix matches
    const eiaMkt = makeMarket({
      question: "Will EIA weekly gas storage report show a net withdrawal of >=50 Bcf?",
    });
    const audit = auditEvidenceCard({
      card: {
        marketId: eiaMkt.address,
        sourceId: "eia-new",
        adapterId: "eia-natgas-storage",
        archetype: "cpi_macro",
        sourceUrl: "https://ir.eia.gov/ngs/ngs.html",
        publisher: "EIA",
        domain: "ir.eia.gov",
        language: "en",
        retrievedAt: "2026-12-04T07:00:00Z",
        factText:
          "10-city US gas-weighted Heating Degree Days (HDD) model for exact EIA storage week 2026-11-28 to 2026-12-04 computes 145.0 weighted HDD, yielding 64.8 Bcf draw.",
        numericValue: 64.8,
        unit: "Bcf_draw",
        asOfDate: "2026-12-04",
        direction: "YES",
        resolutionRelevance: "Models exact Lower 48 EIA storage week ending Dec 4 vs >=50 Bcf threshold.",
        whyNew: "Updated Dec 4 10-city HDD forecast shifts projected draw to 64.8 Bcf.",
        confidence: 0.72,
        estimatedShiftPp: 10,
        stats: { freshLeadingIndicator: 1 },
        csvRows: [],
      },
      market: eiaMkt,
      existingSubmissions: [
        {
          ...priorSub,
          id: "sub-old-eia",
          note: "10-city US gas-weighted Heating Degree Days (HDD) model for exact EIA storage week 2026-11-28 to 2026-12-04 computes 130.0 weighted HDD, yielding 56.5 Bcf draw.",
        },
      ],
      nowMs: Date.parse("2026-12-04T07:00:00Z"),
    });
    assert.equal(audit.decision, "PASS");

    // 3. FIDE adapter retains freshLeadingIndicator=1 across polls within 6h of first observing Game 8
    const dir = makeTmpDir("delphi-v23-fide-fresh-");
    const stateStore = new AdapterStateStore(path.join(dir, "state.json"));
    stateStore.set({
      adapterId: "fide-wc-live",
      marketAddress: mkt.address,
      lastNumericValue: 7,
      lastAsOfDate: "2026-12-02",
      updatedAt: "2026-12-02T18:30:00Z",
    });
    const eightGamesPgn = Array.from({ length: 8 }, (_, i) => {
      const r = i + 1;
      const gukWhite = r <= 7 ? r % 2 === 1 : r % 2 === 0;
      return `[Event "FIDE WC"]\n[White "${gukWhite ? "Gukesh, D" : "Sindarov, J"}"]\n[Black "${gukWhite ? "Sindarov, J" : "Gukesh, D"}"]\n[Round "${r}"]\n[Result "${r === 8 ? "1-0" : "1/2-1/2"}"]\n\n1. e4 e5 ${r === 8 ? "1-0" : "1/2-1/2"}`;
    }).join("\n\n");
    const mockFideFetch: typeof fetch = async (u) => {
      const url = String(u);
      if (url.includes("broadcast/top")) {
        return new Response(JSON.stringify({ active: [{ tour: { id: "wc26", name: "FIDE World Championship 2026" } }] }), { status: 200 });
      }
      if (url.endsWith("/wc26")) {
        return new Response(JSON.stringify({ rounds: [] }), { status: 200 });
      }
      return new Response(eightGamesPgn, { status: 200 });
    };

    // Poll 1 (background at 16:15Z): observes Game 8 for the first time
    const poll1 = await fideWcLiveAdapter.fetchEvidence(mkt, {
      nowMs: Date.parse("2026-12-03T16:15:00Z"),
      stateStore,
      logFriction: () => {},
      fetchFn: mockFideFetch,
    });
    assert.equal(poll1[0]!.stats.freshLeadingIndicator, 1);

    // Poll 2 (burst opens at 16:30Z, 15m later): MUST STILL have freshLeadingIndicator=1!
    const poll2 = await fideWcLiveAdapter.fetchEvidence(mkt, {
      nowMs: Date.parse("2026-12-03T16:30:00Z"),
      stateStore,
      logFriction: () => {},
      fetchFn: mockFideFetch,
    });
    assert.equal(poll2[0]!.stats.freshLeadingIndicator, 1);
  });
});
