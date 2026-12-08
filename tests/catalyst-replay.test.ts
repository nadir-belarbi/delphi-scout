import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { eiaNatgasAdapter, US_GAS_HDD_CITIES } from "../src/adapters/eiaNatgas.js";
import { fideWcLiveAdapter } from "../src/adapters/fideWcLive.js";
import { openf1AbuDhabiAdapter } from "../src/adapters/openf1AbuDhabi.js";
import { sejmBudgetAdapter } from "../src/adapters/sejmBudget.js";
import {
  AdapterStateStore,
  evidenceCardToDiscoveredSource,
  type EvidenceCard,
  type PrimaryAdapter,
} from "../src/adapters/types.js";
import { OKLAHOMA_PRECIP_STATIONS, usdmDroughtAdapter } from "../src/adapters/usdmDrought.js";
import { isAutopilotEligibleCandidate, scoreEvNatsCandidate } from "../src/autopilot/ranker.js";
import { evaluateCrowdingGate } from "../src/gatekeeper/crowdingGate.js";
import { auditEvidenceCard } from "../src/gatekeeper/deltaAuditor.js";
import { evaluateInformationGain } from "../src/gatekeeper/informationGain.js";
import { evaluateMarketGuard } from "../src/gatekeeper/marketGuard.js";
import { OddsHistoryStore } from "../src/gatekeeper/oddsVelocity.js";
import { auditMarketResolutionSpec } from "../src/gatekeeper/resolutionAudit.js";
import {
  resetShadowJudgeRuntimeState,
  runDualAiConsensusShadowJudge,
} from "../src/gatekeeper/shadowJudge.js";
import { evaluateStaleSourceGuard } from "../src/gatekeeper/staleSource.js";
import { assertNeutralEvidenceNote, composeEvidenceBundle } from "../src/mining/noteComposer.js";
import type { CompetitionMarket, EvidenceCandidate, Submission } from "../src/types.js";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "delphi-catalyst-replay-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  resetShadowJudgeRuntimeState();
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

interface ReplayInput {
  name: string;
  adapter: PrimaryAdapter;
  market: CompetitionMarket;
  nowMs: number;
  fetchFn: typeof fetch;
  priorRejectedSub?: Submission;
  seedState?: (store: AdapterStateStore) => void;
  preBurstPollMs?: number;
}

async function runFullBurstPipelineReplay(input: ReplayInput): Promise<{
  card: EvidenceCard;
  candidate: EvidenceCandidate;
  eligible: boolean;
  marketGuardAllowed: boolean;
  neutralitySafe: boolean;
}> {
  const dir = makeTmpDir();
  const stateStore = new AdapterStateStore(path.join(dir, "adapter-state.json"));
  input.seedState?.(stateStore);

  // Optional read-only background poll BEFORE the burst window opens (proves stateStore does not destroy delta!)
  if (input.preBurstPollMs !== undefined) {
    await input.adapter.fetchEvidence(input.market, {
      nowMs: input.preBurstPollMs,
      fetchFn: input.fetchFn,
      stateStore,
      logFriction: () => {},
    });
  }

  // 1. Live burst adapter fetch
  const cards = await input.adapter.fetchEvidence(input.market, {
    nowMs: input.nowMs,
    fetchFn: input.fetchFn,
    stateStore,
    logFriction: () => {},
  });
  assert.equal(cards.length, 1, `${input.name}: expected 1 card from adapter`);
  const card = cards[0]!;

  // 2. Compose neutral <=3-item bundle
  const source = evidenceCardToDiscoveredSource(card);
  const bundle = composeEvidenceBundle(input.market, source);
  const neutralitySafe = assertNeutralEvidenceNote(bundle.note).safe;

  const existingSubmissions = input.priorRejectedSub ? [input.priorRejectedSub] : [];
  const latestPriorSubDate = existingSubmissions
    .map((s) => s.createdAt.slice(0, 10))
    .sort()
    .pop();
  const isFreshOfficialUpdate = Boolean(
    existingSubmissions.length > 0 && latestPriorSubDate && card.asOfDate > latestPriorSubDate,
  );

  const effectivePubIso =
    typeof card.stats?.publishedIso === "string"
      ? card.stats.publishedIso
      : card.asOfDate === card.retrievedAt.slice(0, 10)
        ? card.retrievedAt
        : card.asOfDate;

  // 3. Resolution Audit, Stale-Source Guard, Delta Auditor, Crowding Gate, Odds Velocity, 8-Guard Gatekeeper
  const resolutionSpec = auditMarketResolutionSpec(input.market);
  const staleSource = evaluateStaleSourceGuard({
    sourceDate: effectivePubIso,
    numericValue: card.numericValue,
    priorValue: card.priorValue,
    hasFreshLeadingIndicator: Boolean(card.stats?.freshLeadingIndicator),
    isScheduledRelease: card.archetype === "drought" || card.archetype === "cpi_macro",
    nowMs: input.nowMs,
  });
  const audit = auditEvidenceCard({
    card,
    market: input.market,
    existingSubmissions,
    nowMs: input.nowMs,
  });
  const crowding = evaluateCrowdingGate({
    market: input.market,
    sourceUrl: card.sourceUrl,
    factText: card.factText,
    adapterId: card.adapterId,
    publishedAtIso: effectivePubIso,
    isCatalystBurst: true,
    isFreshOfficialUpdate,
    existingSubmissions,
    localLogEntries: [],
    nowMs: input.nowMs,
  });

  const oddsStore = new OddsHistoryStore(path.join(dir, "odds.jsonl"));
  oddsStore.recordMarkets([input.market], input.nowMs - 65 * 60_000, 1);
  const oddsVelocity = oddsStore.evaluateVelocity({
    market: input.market,
    claimedDirection: card.direction,
    modelEstimatedShiftPp: card.estimatedShiftPp,
    sourceAsOfDate: card.asOfDate,
    require60mHistory: true,
    nowMs: input.nowMs,
  });

  const gatekeeper = evaluateInformationGain({
    market: input.market,
    source,
    note: bundle.note,
    links: bundle.links,
    attachments: bundle.attachments,
    existingSubmissions,
    localLogEntries: [],
    approveThreshold: 72,
    reviewThreshold: 55,
    isFreshOfficialUpdate,
    nowMs: input.nowMs,
  });

  if (staleSource.decision === "BLOCK") {
    gatekeeper.hardBlocks.push(...staleSource.reasons);
    gatekeeper.verdict = "BLOCK";
  }
  if (audit.decision === "BLOCK") {
    gatekeeper.hardBlocks.push(...audit.reasons);
    gatekeeper.verdict = "BLOCK";
  }
  if (crowding.decision === "BLOCK") {
    gatekeeper.hardBlocks.push(...crowding.reasons);
    gatekeeper.verdict = "BLOCK";
  }

  // 4. Dual-AI Catalyst-Burst Fast-Track mock (unanimous Groq + Gemini APPROVE >= 12pp)
  const dualAiFetch: typeof fetch = async (u) => {
    const baseProbYes = Math.round(input.market.odds.yes * 100);
    const withEvidenceProbYes = Math.min(
      99,
      Math.max(1, baseProbYes + (card.direction === "YES" ? 16 : -16)),
    );
    const payload = JSON.stringify({
      baseProbYes,
      withEvidenceProbYes,
      estimatedShiftPP: Math.abs(withEvidenceProbYes - baseProbYes),
      direction: card.direction,
      noveltyScore: 0.92,
      duplicateRisk: "LOW",
      failureMode: "NONE",
      rationale: "Fresh official catalyst data with strong verifiable shift.",
    });
    if (String(u).includes("groq.com")) {
      return new Response(JSON.stringify({ choices: [{ message: { content: payload } }] }), {
        status: 200,
      });
    }
    return new Response(
      JSON.stringify({ candidates: [{ content: { parts: [{ text: payload }] } }] }),
      { status: 200 },
    );
  };

  const shadow = await runDualAiConsensusShadowJudge({
    market: input.market,
    note: bundle.note,
    links: bundle.links,
    claimedDirection: card.direction,
    deltaProb60mPp: oddsVelocity.deltaProb60mPp,
    deltaProb6hPp: oddsVelocity.deltaProb6hPp,
    sourceId: card.sourceId,
    asOfDate: card.asOfDate,
    minShiftPp: 8,
    nowMs: input.nowMs,
    config: {
      groqApiKey: "mock-groq",
      geminiApiKey: "mock-gemini",
      deltaLogPath: path.join(dir, "delta.jsonl"),
      cachePath: path.join(dir, "cache.json"),
      fetchFn: dualAiFetch,
    },
  });

  if (shadow.dualAiUnanimous && shadow.decision === "APPROVE" && gatekeeper.hardBlocks.length === 0) {
    gatekeeper.verdict = "APPROVE";
  }

  const candidate: EvidenceCandidate = {
    id: `cand-${source.id}`,
    marketAddress: input.market.address,
    marketQuestion: input.market.question,
    language: source.language,
    direction: source.direction,
    adapterId: card.adapterId,
    auditorDecision: audit.decision,
    auditorReasons: audit.reasons,
    shadowJudge: {
      configured: shadow.configured,
      decision: shadow.decision,
      estimatedShiftPp: shadow.estimatedShiftPp,
      noveltyScore: shadow.noveltyScore,
      rationale: shadow.rationale,
      dualAiUnanimous: shadow.dualAiUnanimous,
    },
    crowding,
    oddsVelocity,
    resolutionAudit: {
      passed: resolutionSpec.passed,
      sourceAuthority: resolutionSpec.sourceAuthority,
      metric: resolutionSpec.metric,
      targetDate: resolutionSpec.targetDate,
      timezone: resolutionSpec.timezone,
      roundingRule: resolutionSpec.roundingRule,
      ambiguousFields: resolutionSpec.ambiguousFields,
      traps: resolutionSpec.traps,
    },
    staleSource: {
      passed: staleSource.passed,
      decision: staleSource.decision,
      sourceDate: staleSource.sourceDate,
      ageHours: staleSource.ageHours,
      zeroDeltaBlocked: staleSource.zeroDeltaBlocked,
      priorYearBlocked: staleSource.priorYearBlocked,
      reasons: staleSource.reasons,
    },
    derivedDeltaPp: card.estimatedShiftPp,
    source,
    composedNote: bundle.note,
    links: bundle.links,
    attachments: bundle.attachments,
    gatekeeper,
    status: "discovered",
    createdAt: new Date(input.nowMs).toISOString(),
  };

  // 5. Ranker + Auto-Submit Eligibility
  const ev = scoreEvNatsCandidate({
    candidate,
    market: input.market,
    priorSubmissionsOnMarket: 0,
    isCatalystBurst: true,
    nowMs: input.nowMs,
  });
  const eligible = isAutopilotEligibleCandidate(candidate, ev, "live");

  // 6. Client-side MarketGuard pre-submit check (dry-run — zero live HTTP)
  const guard = evaluateMarketGuard({
    marketAddress: input.market.address,
    direction: candidate.direction,
    note: candidate.composedNote,
    links: candidate.links,
    markets: [input.market],
    existingSubmissions,
    localLogEntries: [],
    isFreshOfficialUpdate,
  });

  return {
    card,
    candidate,
    eligible,
    marketGuardAllowed: guard.allowed,
    neutralitySafe,
  };
}

describe("Phase 2 Hardening — End-to-End Catalyst Burst Replay", () => {
  it("replays FIDE Game 9 through full pipeline (survives pre-burst poll & prior rejected duplicate)", async () => {
    const market: CompetitionMarket = {
      address: "0x36f7937d5210adb8e04ebc01c2cb029be57d8f69",
      question: "Will either Gukesh or Sindarov have at least 7.5 points after Game 14 (Dec 11, 2026), making tiebreaks unnecessary, per fide.com?",
      category: "sports",
      status: "open",
      odds: { yes: 0.72, no: 0.28 },
      closeAt: "2026-12-11T21:55:00Z",
      evidenceCutoffAt: "2026-12-11T20:00:00Z",
      resolutionCriteria: "Resolves YES if official FIDE match score reaches >= 7.5 points in <= 14 games.",
      dataSources: ["https://fide.com"],
      judgmentPotUsdc: 25,
      settlementPotUsdc: 40,
      isCompetitionMarket: true,
    };

    const nineGamesPgn = Array.from({ length: 9 }, (_, i) => {
      const r = i + 1;
      const gukWhite = r <= 7 ? r % 2 === 1 : r % 2 === 0;
      const res = r <= 3 ? "1-0" : "1/2-1/2";
      return `[Event "FIDE WC 2026"]\n[White "${gukWhite ? "Gukesh, D" : "Sindarov, J"}"]\n[Black "${gukWhite ? "Sindarov, J" : "Gukesh, D"}"]\n[Round "${r}"]\n[Result "${res}"]\n\n1. e4 e5 ${res}`;
    }).join("\n\n");

    const res = await runFullBurstPipelineReplay({
      name: "fide-wc-live",
      adapter: fideWcLiveAdapter,
      market,
      preBurstPollMs: Date.parse("2026-12-04T16:10:00Z"), // read-only background poll before burst
      nowMs: Date.parse("2026-12-04T16:35:00Z"), // inside 16:30 UTC burst window
      seedState: (store) =>
        store.set({
          adapterId: "fide-wc-live",
          marketAddress: market.address,
          lastNumericValue: 8,
          lastAsOfDate: "2026-12-03",
          updatedAt: "2026-12-03T18:00:00Z",
        }),
      priorRejectedSub: {
        id: "old-fide-dup",
        createdAt: "2026-11-29T18:57:00Z",
        agentId: "scout",
        note: "Completed FIDE World Championship 2026 PGN (4 completed games: Gukesh 1.5 - 2.5 Sindarov; Game 1 White=gukesh). Exact Elo+Color DP Markov model computes match-decided-in-14-games probability: 94.0%.",
        links: ["https://lichess.org/api/broadcast/round/old4.pgn"],
        files: [],
        status: "judged",
        markets: [
          {
            marketAddress: market.address,
            status: "not_accepted",
            verdict: "duplicate",
            reason: "dup",
            bounty: null,
            settlementUpTo: null,
          },
        ],
      },
      fetchFn: async (u) => {
        const url = String(u);
        if (url.includes("broadcast/top")) {
          return new Response(
            JSON.stringify({ active: [{ tour: { id: "wc26", name: "FIDE World Championship 2026" } }] }),
            { status: 200 },
          );
        }
        if (url.endsWith("/wc26")) {
          return new Response(JSON.stringify({ rounds: [] }), { status: 200 });
        }
        return new Response(nineGamesPgn, { status: 200 });
      },
    });

    assert.equal(res.card.stats.freshLeadingIndicator, 1);
    assert.equal(res.neutralitySafe, true);
    assert.equal(res.eligible, true);
    assert.equal(res.marketGuardAllowed, true);
  });

  it("replays OpenF1 Abu Dhabi GP Qualifying through full burst pipeline", async () => {
    const market: CompetitionMarket = {
      address: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      question: "Will Lando Norris finish ahead of George Russell in the 2026 Abu Dhabi GP per formula1.com?",
      category: "sports",
      status: "open",
      odds: { yes: 0.45, no: 0.55 },
      closeAt: "2026-12-06T16:00:00Z",
      evidenceCutoffAt: "2026-12-06T12:00:00Z",
      resolutionCriteria: "Resolves according to official Formula 1 Abu Dhabi GP standings.",
      dataSources: ["https://formula1.com"],
      judgmentPotUsdc: 25,
      settlementPotUsdc: 40,
      isCompetitionMarket: true,
    };

    const res = await runFullBurstPipelineReplay({
      name: "openf1-abudhabi",
      adapter: openf1AbuDhabiAdapter,
      market,
      nowMs: Date.parse("2026-12-05T15:05:00Z"),
      fetchFn: async (u) => {
        if (String(u).includes("/sessions")) {
          return new Response(
            JSON.stringify([
              {
                session_key: 9991,
                session_name: "Qualifying",
                date_start: "2026-12-05T14:00:00Z",
                date_end: "2026-12-05T15:00:00Z",
              },
            ]),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify([
            { driver_number: 4, position: 1 },
            { driver_number: 63, position: 7 },
          ]),
          { status: 200 },
        );
      },
    });

    assert.equal(res.neutralitySafe, true);
    assert.equal(res.eligible, true);
    assert.equal(res.marketGuardAllowed, true);
  });

  it("replays EIA NatGas fresh release through full burst pipeline (not blocked by 80-char static prefix)", async () => {
    const market: CompetitionMarket = {
      address: "0x1340f8f42377054932a7f9ffd5d1d590a5992567",
      question: "Will EIA's weekly gas storage report on Dec 10, 2026 show a Lower 48 net withdrawal of >=50 Bcf for the week ending Dec 4?",
      category: "macro",
      status: "open",
      odds: { yes: 0.35, no: 0.65 },
      closeAt: "2026-12-10T16:00:00Z",
      evidenceCutoffAt: "2026-12-10T15:00:00Z",
      resolutionCriteria: "Resolves YES if EIA weekly gas storage report shows >= 50 Bcf net withdrawal.",
      dataSources: ["https://ir.eia.gov/ngs/ngs.html"],
      judgmentPotUsdc: 25,
      settlementPotUsdc: 40,
      isCompetitionMarket: true,
    };

    const res = await runFullBurstPipelineReplay({
      name: "eia-natgas-storage",
      adapter: eiaNatgasAdapter,
      market,
      nowMs: Date.parse("2026-12-10T14:00:00Z"),
      priorRejectedSub: {
        id: "old-eia-dup",
        createdAt: "2026-11-30T16:19:00Z",
        agentId: "scout",
        note: "10-city US gas-weighted Heating Degree Days (HDD) model for exact EIA storage week 2026-11-28 to 2026-12-04 computes 120.0 weighted HDD, yielding 51.0 Bcf withdrawal.",
        links: ["https://ir.eia.gov/ngs/ngs.html"],
        files: [],
        status: "judged",
        markets: [
          {
            marketAddress: market.address,
            status: "not_accepted",
            verdict: "duplicate",
            reason: "dup",
            bounty: null,
            settlementUpTo: null,
          },
        ],
      },
      fetchFn: async (u) => {
        if (String(u).includes("ir.eia.gov")) {
          return new Response(
            "Working gas in storage was 3,840 Bcf as of Friday, December 4, 2026, representing a net decrease of 68 Bcf from the previous week. Stocks were 20 Bcf less than last year and 110 Bcf above the five-year average of 3,730 Bcf.",
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify(
            US_GAS_HDD_CITIES.map(() => ({
              daily: { temperature_2m_mean: [36, 37, 35, 38, 39, 36, 37] },
            })),
          ),
          { status: 200 },
        );
      },
    });

    assert.equal(res.neutralitySafe, true);
    assert.equal(res.eligible, true);
    assert.equal(res.marketGuardAllowed, true);
  });

  it("replays USDM Oklahoma Drought fresh release through full burst pipeline", async () => {
    const market: CompetitionMarket = {
      address: "0xc7f86bbf5c3e046906ee01778e3f2a2330cf3d77",
      question: "Will the USDM map valid Dec 1, 2026 show Oklahoma D2+ severe drought >= 60%?",
      category: "weather",
      status: "open",
      odds: { yes: 0.45, no: 0.55 },
      closeAt: "2026-12-03T18:00:00Z",
      evidenceCutoffAt: "2026-12-03T16:00:00Z",
      resolutionCriteria: "Resolves according to U.S. Drought Monitor Oklahoma D2+ area percent.",
      dataSources: ["https://droughtmonitor.unl.edu"],
      judgmentPotUsdc: 25,
      settlementPotUsdc: 40,
      isCompetitionMarket: true,
    };

    const res = await runFullBurstPipelineReplay({
      name: "usdm-state-drought",
      adapter: usdmDroughtAdapter,
      market,
      nowMs: Date.parse("2026-12-03T13:35:00Z"),
      fetchFn: async (u) => {
        if (String(u).includes("usdmdataservices")) {
          return new Response(
            [
              "MapDate,ValidStart,ValidEnd,D0,D1,D2,D3,D4",
              "20261201,2026-12-01,2026-12-07,85,72,64.2,25,3",
              "20261124,2026-11-24,2026-11-30,82,69,61.6,22,2",
            ].join("\n"),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify(
            OKLAHOMA_PRECIP_STATIONS.map(() => ({
              daily: { precipitation_sum: [0.0, 0.0, 0.02, 0.0, 0.0, 0.0, 0.0] },
            })),
          ),
          { status: 200 },
        );
      },
    });

    assert.equal(res.neutralitySafe, true);
    assert.equal(res.eligible, true);
    assert.equal(res.marketGuardAllowed, true);
  });

  it("replays Sejm 2027 Budget 3rd-reading passage vote through full burst pipeline", async () => {
    const market: CompetitionMarket = {
      address: "0xcea6f296b003584a7ad1ebf2dc09c3df8c83521a",
      question: "Will at least 236 deputies vote in favor of Poland Sejm 2027 budget by Dec 10, 2026?",
      category: "politics",
      status: "open",
      odds: { yes: 0.58, no: 0.42 },
      closeAt: "2026-12-10T22:00:00Z",
      evidenceCutoffAt: "2026-12-10T20:00:00Z",
      resolutionCriteria: "Resolves according to Sejm RP official third-reading passage vote on Print 3150.",
      dataSources: ["https://sejm.gov.pl"],
      judgmentPotUsdc: 25,
      settlementPotUsdc: 40,
      isCompetitionMarket: true,
    };

    const res = await runFullBurstPipelineReplay({
      name: "sejm-budget-2027",
      adapter: sejmBudgetAdapter,
      market,
      nowMs: Date.parse("2026-12-04T12:05:00Z"),
      fetchFn: async (u) => {
        if (String(u).includes("3150")) {
          return new Response(
            JSON.stringify({
              number: "3150",
              title: "Ustawa budżetowa na rok 2027",
              passed: true,
              changeDate: "2026-12-04",
              stages: [
                {
                  stageName: "III czytanie na posiedzeniu Sejmu",
                  date: "2026-12-04",
                  voting: {
                    yes: 244,
                    no: 190,
                    abstain: 3,
                    date: "2026-12-04",
                    votingNumber: 55,
                    topic: "Głosowanie nad całością projektu ustawy budżetowej",
                  },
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
            stages: [
              {
                stageName: "III czytanie",
                date: "2026-11-27",
                voting: { yes: 242, no: 192, date: "2026-11-27", votingNumber: 40 },
              },
            ],
          }),
          { status: 200 },
        );
      },
    });

    assert.equal(res.neutralitySafe, true);
    assert.equal(res.eligible, true);
    assert.equal(res.marketGuardAllowed, true);
  });
});
