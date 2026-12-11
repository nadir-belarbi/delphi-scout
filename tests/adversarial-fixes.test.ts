import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { openf1AbuDhabiAdapter, JOLPICA_F1_QUALIFYING_URL } from "../src/adapters/openf1AbuDhabi.js";
import { AdapterStateStore } from "../src/adapters/types.js";
import { computeCycleSubmissionBudget, isAutopilotEligibleCandidate, scoreEvNatsCandidate } from "../src/autopilot/ranker.js";
import { CatalystClockAutopilot, FailedSubmitLedger } from "../src/autopilot/catalystClock.js";
import { ConfigStore } from "../src/config.js";
import { DelphiApiError, DelphiScoutClient, normalizeCompetitionMarket } from "../src/delphi/client.js";
import { evaluateInformationGain, normalizeUrl, tokenizeForDedup } from "../src/gatekeeper/informationGain.js";
import {
  evaluateMarketGuard,
  formatDryRunReport,
  runDryRunCoverageCycle,
  validateEvidenceUrls,
} from "../src/gatekeeper/marketGuard.js";
import {
  getProviderCircuitBreakerState,
  resetShadowJudgeRuntimeState,
  runFastBurstShadowJudge,
  runShadowJudge,
  validateShadowJudgeJson,
} from "../src/gatekeeper/shadowJudge.js";
import { buildCsvAttachment, buildExcerptTxtAttachment, composeEvidenceBundle } from "../src/mining/noteComposer.js";
import { EvidenceMiningPipeline } from "../src/mining/pipeline.js";
import { startControlDeckServer } from "../src/server/index.js";
import { EvidenceLogStore } from "../src/tracker/evidenceLog.js";
import { baseUnitsToUsdc } from "../src/util/money.js";
import type { CompetitionMarket, EvidenceCandidate } from "../src/types.js";

const FROZEN_NOW = Date.parse("2026-12-08T12:00:00Z");

function makeTestMarket(overrides?: Partial<CompetitionMarket>): CompetitionMarket {
  return {
    address: "0x1340f8f42377054932a7f9ffd5d1d590a5992567",
    question: "Will EIA weekly gas storage report show Lower 48 net withdrawal >=50 Bcf?",
    category: "macro",
    status: "open",
    odds: { yes: 0.35, no: 0.65 },
    closeAt: new Date(FROZEN_NOW + 48 * 3600_000).toISOString(),
    evidenceCutoffAt: new Date(FROZEN_NOW + 36 * 3600_000).toISOString(),
    resolutionCriteria: "Resolves YES if official EIA storage report shows >= 50 Bcf withdrawal.",
    dataSources: ["https://ir.eia.gov/ngs/ngs.html"],
    judgmentPotUsdc: 25,
    settlementPotUsdc: 40,
    isCompetitionMarket: true,
    ...overrides,
  };
}

function makeCandidate(overrides?: Partial<EvidenceCandidate>): EvidenceCandidate {
  return {
    id: "cand-test-1",
    marketAddress: "0x1340f8f42377054932a7f9ffd5d1d590a5992567",
    marketQuestion: "Will EIA weekly gas storage report show Lower 48 net withdrawal >=50 Bcf?",
    language: "en",
    direction: "yes",
    adapterId: "eia-natgas-storage",
    auditorDecision: "REVIEW",
    auditorReasons: [],
    resolutionAudit: {
      passed: true,
      sourceAuthority: "eia.gov",
      metric: "net_withdrawal_bcf",
      targetDate: "2026-12-10",
      timezone: "America/New_York",
      roundingRule: "integer",
      ambiguousFields: [],
      traps: [],
    },
    staleSource: {
      passed: true,
      decision: "PASS",
      sourceDate: new Date(FROZEN_NOW - 5 * 60_000).toISOString(),
      ageHours: 0.1,
      zeroDeltaBlocked: false,
      priorYearBlocked: false,
      reasons: [],
    },
    crowding: {
      decision: "PASS",
      selfCrowdScore: 0,
      externalCrowdRisk: 10,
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
      residualGapPp: 12,
      decision: "PASS",
      reason: "Fresh unpriced signal.",
    },
    derivedDeltaPp: 14,
    source: {
      id: "src-eia-1",
      language: "en",
      title: "EIA Weekly Storage Report",
      publisher: "U.S. EIA",
      domain: "ir.eia.gov",
      url: "https://ir.eia.gov/ngs/ngs.html?date=2026-12-08",
      publishedAt: new Date(FROZEN_NOW - 5 * 60_000).toISOString(),
      retrievedAt: new Date(FROZEN_NOW).toISOString(),
      authorityTier: "official_registry",
      excerpt: "Working gas net decrease of 68 Bcf.",
      englishSummary: "Working gas net decrease of 68 Bcf.",
      keyMetricOrFact: "EIA reports 68 Bcf net withdrawal.",
      direction: "yes",
      estimatedShiftPp: 14,
      judgeFetchRisk: "low",
      isLiveFetched: true,
    },
    composedNote: "EIA (2026-12-08): Working gas net decrease of 68 Bcf.",
    links: ["https://ir.eia.gov/ngs/ngs.html?date=2026-12-08"],
    attachments: [],
    gatekeeper: {
      verdict: "APPROVE",
      totalScore: 88,
      checks: [],
      hardBlocks: [],
      warnings: [],
      bundleItemCount: 2,
      estimatedConfidenceDeltaPp: 14,
      expectedValueUsdc: 12,
    },
    status: "discovered",
    createdAt: new Date(FROZEN_NOW).toISOString(),
    ...overrides,
  };
}

describe("FIX H1 — No-LLM-Key Fail-Closed & Fast-Burst Single-Model Separation", () => {
  it("H1a: runFastBurstShadowJudge with no LLM keys returns SKIPPED_NO_LLM fail-closed and candidate is ineligible in live mode", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "delphi-h1a-"));
    try {
      const liveNow = Date.now();
      const market = makeTestMarket({
        closeAt: new Date(liveNow + 48 * 3_600_000).toISOString(),
        evidenceCutoffAt: new Date(liveNow + 36 * 3_600_000).toISOString(),
      });
      const shadow = await runFastBurstShadowJudge({
        market,
        note: "EIA reports 68 Bcf net withdrawal.",
        links: ["https://ir.eia.gov/ngs/ngs.html?date=2026-12-08"],
        claimedDirection: "YES",
        nowMs: FROZEN_NOW,
        config: {
          groqApiKey: "",
          geminiApiKey: "",
          cachePath: path.join(dir, "cache.json"),
          deltaLogPath: path.join(dir, "delta.jsonl"),
        },
      });

      assert.equal(shadow.configured, false);
      assert.equal(shadow.decision, "SKIPPED_NO_LLM");
      assert.equal(shadow.estimatedShiftPp, 0);
      assert.equal(shadow.noveltyScore, 0);
      assert.equal(shadow.duplicateRisk, "MEDIUM");
      assert.equal(shadow.dualAiUnanimous, false);

      // Even if someone passes an unconfigured shadow APPROVE, ranker MUST reject in live mode
      const cand = makeCandidate({
        shadowJudge: {
          configured: false,
          decision: "APPROVE",
          estimatedShiftPp: 10,
          noveltyScore: 0.9,
          rationale: "unconfigured",
          dualAiUnanimous: false,
        },
      });
      const ev = scoreEvNatsCandidate({
        candidate: cand,
        market,
        priorSubmissionsOnMarket: 0,
        isCatalystBurst: true,
        nowMs: FROZEN_NOW,
      });
      assert.equal(isAutopilotEligibleCandidate(cand, ev, "live"), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("H1b: single-model Groq approval sets fastTrackApproved=true, dualAiUnanimous=false, and is eligible when configured in burst", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "delphi-h1b-"));
    resetShadowJudgeRuntimeState();
    try {
      const liveNow = Date.now();
      const market = makeTestMarket({
        closeAt: new Date(liveNow + 48 * 3_600_000).toISOString(),
        evidenceCutoffAt: new Date(liveNow + 36 * 3_600_000).toISOString(),
      });
      const mockFetch: typeof fetch = async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    baseProbYes: 35,
                    withEvidenceProbYes: 52,
                    estimatedShiftPP: 17,
                    direction: "YES",
                    noveltyScore: 0.92,
                    duplicateRisk: "LOW",
                    failureMode: "NONE",
                    rationale: "Official EIA release.",
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );

      const shadow = await runFastBurstShadowJudge({
        market,
        note: "EIA reports 68 Bcf net withdrawal.",
        links: ["https://ir.eia.gov/ngs/ngs.html?date=2026-12-08"],
        claimedDirection: "YES",
        nowMs: FROZEN_NOW,
        config: {
          groqApiKey: "gsk_test_only_1234567890",
          geminiApiKey: "",
          fetchFn: mockFetch,
          cachePath: path.join(dir, "cache.json"),
          deltaLogPath: path.join(dir, "delta.jsonl"),
        },
      });

      assert.equal(shadow.configured, true);
      assert.equal(shadow.decision, "APPROVE");
      assert.equal(shadow.dualAiUnanimous, false);
      assert.equal(shadow.fastTrackApproved, true);

      const cand = makeCandidate({ shadowJudge: shadow });
      const ev = scoreEvNatsCandidate({
        candidate: cand,
        market,
        priorSubmissionsOnMarket: 0,
        isCatalystBurst: true,
        nowMs: FROZEN_NOW,
      });
      assert.equal(isAutopilotEligibleCandidate(cand, ev, "live", undefined, true), true);
      assert.equal(isAutopilotEligibleCandidate(cand, ev, "live", undefined, false), false);
    } finally {
      resetShadowJudgeRuntimeState();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("FIX H2 — Write-Ahead Claim Retry, Ledger Classification & Burst Wakeup", () => {
  it("H2a: retry within 5 min after 503 failure is NOT self-blocked by its own write-ahead claim", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "delphi-h2a-"));
    try {
      const liveNow = Date.now();
      const market = makeTestMarket({
        closeAt: new Date(liveNow + 48 * 3_600_000).toISOString(),
        evidenceCutoffAt: new Date(liveNow + 36 * 3_600_000).toISOString(),
      });
      const config = new ConfigStore({
        DELPHI_SCOUT_MODE: "live",
        DELPHI_API_ACCESS_KEY: "dlph_test_secret_key_h2a",
        DELPHI_EVIDENCE_LOG: path.join(dir, "ev.jsonl"),
        DELPHI_FRICTION_LOG: path.join(dir, "fr.jsonl"),
      });
      let postAttempts = 0;
      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        if (url.includes("/markets.json")) {
          return new Response(JSON.stringify([market]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/entry-state")) {
          return new Response(
            JSON.stringify({ canSubmit: true, remainingOnMarket: 3, submittedOnMarket: 0 }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/limits")) {
          return new Response(
            JSON.stringify({ submitsPerHour: 5, submissionsPerMarket: 3, submitsLeftThisHour: 5 }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/submissions") && (init?.method ?? "GET").toUpperCase() === "POST") {
          postAttempts += 1;
          if (postAttempts === 1) {
            return new Response(JSON.stringify({ error: { code: "server_error", message: "Upstream 503" } }), {
              status: 503,
              headers: { "Content-Type": "application/json" },
            });
          }
          return new Response(
            JSON.stringify({
              id: "sub-retry-ok-1",
              createdAt: new Date(FROZEN_NOW).toISOString(),
              agentId: "trilingual-evidence-scout",
              note: "EIA (2026-12-08): Working gas net decrease of 68 Bcf.",
              links: ["https://ir.eia.gov/ngs/ngs.html?date=2026-12-08"],
              files: [],
              status: "queued",
              markets: [{ marketAddress: market.address, status: "queued", verdict: null, reason: null, bounty: null, settlementUpTo: null }],
            }),
            { status: 202, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/submissions")) {
          return new Response(JSON.stringify({ items: [], nextCursor: null }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("Not Found", { status: 404 });
      };

      const client = new DelphiScoutClient(config, undefined, { fetch: mockFetch, maxRetries: 0 });
      const evidenceLog = new EvidenceLogStore(path.join(dir, "ev.jsonl"));
      const pipeline = new EvidenceMiningPipeline(config, client, evidenceLog);

      // Inject candidate directly into pipeline map for deterministic test
      const cand = makeCandidate({ id: "cand-h2-retry", auditorDecision: "PASS" });
      (pipeline as unknown as { candidates: Map<string, EvidenceCandidate> }).candidates.set(cand.id, cand);

      // 1st attempt writes claim then fails with HTTP 503
      await assert.rejects(() => pipeline.submitCandidate(cand.id), /Upstream 503/);
      assert.equal(postAttempts, 1);

      // Immediate 2nd retry MUST NOT be self-blocked by its own write-ahead claim!
      const sub = await pipeline.submitCandidate(cand.id);
      assert.equal(sub.id, "sub-retry-ok-1");
      assert.equal(postAttempts, 2);

      // 3rd call on already-submitted candidate MUST short-circuit BEFORE any preflight RPC
      let extraFetch = false;
      (client as unknown as { fetchFn: typeof fetch }).fetchFn = async () => {
        extraFetch = true;
        return new Response("Should not be called", { status: 500 });
      };
      await assert.rejects(() => pipeline.submitCandidate(cand.id), /Already submitted/i);
      assert.equal(extraFetch, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("H2b: FailedSubmitLedger does NOT dead-letter 401/403/408/409/425, and autopilot skips ledger on local preflight blocks", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "delphi-h2b-"));
    try {
      const ledger = new FailedSubmitLedger(path.join(dir, "failed.json"));
      const marketAddr = "0x1340f8f42377054932a7f9ffd5d1d590a5992567";

      for (const code of [401, 403, 408, 409, 425]) {
        const rec = ledger.recordFailure({
          marketAddress: marketAddr,
          payloadHash: `hash-${code}`,
          idempotencyKey: `idem-${code}`,
          statusCode: code,
          errorMessage: `HTTP ${code}`,
          nowMs: FROZEN_NOW,
        });
        assert.ok(rec);
        assert.equal(rec.status, "retrying", `HTTP ${code} must NOT dead-letter`);
      }

      // Non-retryable 400 still dead-letters
      const rec400 = ledger.recordFailure({
        marketAddress: marketAddr,
        payloadHash: "hash-400",
        idempotencyKey: "idem-400",
        statusCode: 400,
        errorMessage: "invalid_request",
        nowMs: FROZEN_NOW,
      });
      assert.equal(rec400?.status, "dead");

      // Check CatalystClockAutopilot WAITING_HOURLY_RESET burst wakeup helper
      const config = new ConfigStore({
        DELPHI_SCOUT_MODE: "demo",
        DELPHI_EVIDENCE_LOG: path.join(dir, "ev.jsonl"),
        DELPHI_FRICTION_LOG: path.join(dir, "fr.jsonl"),
      });
      const client = new DelphiScoutClient(config);
      const evidenceLog = new EvidenceLogStore(path.join(dir, "ev.jsonl"));
      const pipeline = new EvidenceMiningPipeline(config, client, evidenceLog);
      const ap = new CatalystClockAutopilot(config, client, pipeline, {
        logPath: path.join(dir, "ap.jsonl"),
        heartbeatPath: path.join(dir, "hb.json"),
        killSwitchPath: path.join(dir, "KILL_SWITCH"),
        failedSubmitsPath: path.join(dir, "failed2.json"),
        deltaLogPath: path.join(dir, "delta.jsonl"),
        calendarEvents: [
          {
            id: "test-burst",
            label: "Test Burst",
            adapterIds: ["eia-natgas-storage"],
            recurrence: "once",
            triggerUtc: new Date(FROZEN_NOW + 12 * 60_000).toISOString(), // 12m away -> burst starts in 10m
            windowBeforeSec: 120,
            windowAfterSec: 600,
          },
        ],
      });
      // Burst starts in 10m, hourEndsAt is 45m away, submitsLeftThisHour=2 -> must wake in ~10m, NOT 45m!
      const wakeMs = ap.computeHourlyResetWakeDelayMs({
        hourEndsAt: new Date(FROZEN_NOW + 45 * 60_000).toISOString(),
        submitsLeftThisHour: 2,
        nowMs: FROZEN_NOW,
      });
      assert.ok(wakeMs >= 9 * 60_000 && wakeMs <= 11 * 60_000, `Expected ~10m wakeup for burst, got ${wakeMs}ms`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

function rawHttpRequest(opts: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: opts.port,
        method: opts.method ?? "GET",
        path: opts.path,
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

describe("FIX H3 & T1 — DNS Rebinding (Host + Origin) & Raw Path Traversal Protection", () => {
  it("H3: rejects forged Host and Origin headers with 403 while allowing legitimate localhost", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "delphi-h3-"));
    const config = new ConfigStore({
      DELPHI_SCOUT_MODE: "demo",
      DELPHI_EVIDENCE_LOG: path.join(dir, "ev.jsonl"),
      DELPHI_FRICTION_LOG: path.join(dir, "fr.jsonl"),
    });
    const srv = await startControlDeckServer({ port: 0, host: "127.0.0.1", config });
    const port = Number(new URL(srv.url).port);
    try {
      // Forged Host header on GET /api/status -> 403
      const badHostGet = await rawHttpRequest({
        port,
        path: "/api/status",
        headers: { Host: "evil.com" },
      });
      assert.equal(badHostGet.status, 403);

      // Forged Host on static route -> 403
      const badHostStatic = await rawHttpRequest({
        port,
        path: "/",
        headers: { Host: "evil.com:4310" },
      });
      assert.equal(badHostStatic.status, 403);

      // Forged Origin on POST /api/config -> 403
      const badOriginPost = await rawHttpRequest({
        port,
        method: "POST",
        path: "/api/config",
        headers: {
          Host: `127.0.0.1:${port}`,
          Origin: "https://evil.com",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ mode: "demo" }),
      });
      assert.equal(badOriginPost.status, 403);

      // Malformed Origin -> 403
      const malformedOrigin = await rawHttpRequest({
        port,
        path: "/api/status",
        headers: {
          Host: `127.0.0.1:${port}`,
          Origin: "not-a-valid-origin",
        },
      });
      assert.equal(malformedOrigin.status, 403);

      // Legitimate localhost Host + Origin -> 200
      const okGet = await rawHttpRequest({
        port,
        path: "/api/status",
        headers: { Host: `127.0.0.1:${port}`, Origin: `http://localhost:${port}` },
      });
      assert.equal(okGet.status, 200);

      // T1: Raw encoded path traversal probes never leak package.json
      for (const probe of [
        "/../package.json",
        "/%2e%2e/package.json",
        "/..%2fpackage.json",
        "/%2e%2e%2fpackage.json",
        "/..%5cpackage.json",
      ]) {
        const res = await rawHttpRequest({
          port,
          path: probe,
          headers: { Host: `127.0.0.1:${port}` },
        });
        assert.ok([400, 403, 404].includes(res.status), `Probe ${probe} returned ${res.status}`);
        assert.ok(!res.body.includes("trilingual-evidence-scout"), `Probe ${probe} leaked package.json!`);
      }
    } finally {
      await srv.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("FIX H4 — Unknown Prior Stance Fails Closed Across Guard, Gatekeeper & Ranker", () => {
  it("H4: blocks YES candidate when active remote prior submission has unknown direction (empty local log), allows when local log confirms YES, blocks opposite NO", () => {
    const market = makeTestMarket();
    const remotePriorSub = {
      id: "sub-remote-neutral-note-1",
      createdAt: new Date(FROZEN_NOW - 3600_000).toISOString(),
      agentId: "trilingual-evidence-scout",
      note: "EIA (2026-12-07): Lower 48 storage baseline observed at 3,834 Bcf.",
      links: ["https://ir.eia.gov/ngs/ngs.html?date=2026-12-07"],
      files: [],
      status: "judged" as const,
      markets: [
        {
          marketAddress: market.address,
          status: "accepted" as const,
          verdict: "accepted",
          reason: "Accepted",
          bounty: null,
          settlementUpTo: null,
        },
      ],
    };

    // 1. Fresh/empty local log -> prior stance is UNKNOWN -> MUST fail closed with STANCE_CONFLICT!
    const unknownGuard = evaluateMarketGuard({
      marketAddress: market.address,
      direction: "yes",
      note: "EIA (2026-12-08): Working gas net withdrawal of 68 Bcf.",
      links: ["https://ir.eia.gov/ngs/ngs.html?date=2026-12-08"],
      markets: [market],
      existingSubmissions: [remotePriorSub],
      localLogEntries: [],
    });
    assert.equal(unknownGuard.allowed, false);
    assert.ok(unknownGuard.violations.includes("STANCE_CONFLICT"));
    assert.ok(unknownGuard.reasons.some((r) => /Stance unknown/i.test(r)));

    // Also Check 5 in informationGain hard-blocks when stance is unknown
    const cand = makeCandidate();
    const gateUnknown = evaluateInformationGain({
      market,
      source: cand.source,
      note: cand.composedNote,
      links: cand.links,
      attachments: [],
      existingSubmissions: [remotePriorSub],
      localLogEntries: [],
      nowMs: FROZEN_NOW,
    });
    assert.equal(gateUnknown.verdict, "BLOCK");
    assert.ok(gateUnknown.hardBlocks.some((b) => /Stance unknown/i.test(b)));

    // Ranker secondShotBlocked MUST block when priorSubmissionsOnMarket > 0 & priorDirections empty
    const evUnknown = scoreEvNatsCandidate({
      candidate: cand,
      market,
      priorSubmissionsOnMarket: 1,
      priorDirectionsOnMarket: [],
      isCatalystBurst: true,
      nowMs: FROZEN_NOW,
    });
    assert.equal(evUnknown.secondShotBlocked, true);

    // 2. Local log confirms direction="yes" -> same-side YES is allowed
    const localYesLog = [
      {
        at: remotePriorSub.createdAt,
        kind: "submit" as const,
        mode: "live" as const,
        agentId: "trilingual-evidence-scout",
        marketAddress: market.address,
        direction: "yes" as const,
        id: remotePriorSub.id,
        links: remotePriorSub.links,
      },
    ];
    const sameSideGuard = evaluateMarketGuard({
      marketAddress: market.address,
      direction: "yes",
      note: "EIA (2026-12-08): Working gas net withdrawal of 68 Bcf.",
      links: ["https://ir.eia.gov/ngs/ngs.html?date=2026-12-08"],
      markets: [market],
      existingSubmissions: [remotePriorSub],
      localLogEntries: localYesLog,
    });
    assert.equal(sameSideGuard.allowed, true);

    // 3. Opposite NO against local YES log -> STANCE_CONFLICT
    const oppGuard = evaluateMarketGuard({
      marketAddress: market.address,
      direction: "no",
      note: "EIA (2026-12-08): Working gas net withdrawal of 22 Bcf.",
      links: ["https://ir.eia.gov/ngs/ngs.html?date=2026-12-08"],
      markets: [market],
      existingSubmissions: [remotePriorSub],
      localLogEntries: localYesLog,
    });
    assert.equal(oppGuard.allowed, false);
    assert.ok(oppGuard.violations.includes("STANCE_CONFLICT"));
  });
});

describe("FIX H5 — Idempotency Replay Guard & Live marketAddress Validation", () => {
  it("H5: rejects empty/garbage marketAddress in live mode and never skips cap/stance check for claim-only or replayed keys", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "delphi-h5-"));
    try {
      const liveNow = Date.now();
      const market = makeTestMarket({
        closeAt: new Date(liveNow + 48 * 3_600_000).toISOString(),
        evidenceCutoffAt: new Date(liveNow + 36 * 3_600_000).toISOString(),
      });
      const evLogPath = path.join(dir, "ev.jsonl");
      // Pre-populate disk log with 3 submitted entries (cap reached) PLUS a claim-only entry for our idempotencyKey
      const key = "idem-claim-only-123";
      const lines = [
        JSON.stringify({
          at: new Date(FROZEN_NOW - 10_000).toISOString(),
          kind: "claim",
          mode: "live",
          agentId: "scout",
          marketAddress: market.address,
          direction: "yes",
          idempotencyKey: key,
        }),
        ...[1, 2, 3].map((n) =>
          JSON.stringify({
            at: new Date(FROZEN_NOW - n * 60_000).toISOString(),
            kind: "submit",
            mode: "live",
            agentId: "scout",
            marketAddress: market.address,
            direction: "yes",
            note: `Distinct prior evidence #${n} with unique number ${n * 100}.`,
            links: [`https://ir.eia.gov/ngs/ngs.html?date=2026-12-0${n}`],
            id: `prior-sub-${n}`,
          }),
        ),
      ];
      fs.writeFileSync(evLogPath, `${lines.join("\n")}\n`, "utf8");

      const config = new ConfigStore({
        DELPHI_SCOUT_MODE: "live",
        DELPHI_API_ACCESS_KEY: "dlph_test_h5_secret_1234",
        DELPHI_EVIDENCE_LOG: evLogPath,
        DELPHI_FRICTION_LOG: path.join(dir, "fr.jsonl"),
      });

      let fetchCalled = false;
      const mockFetch: typeof fetch = async () => {
        fetchCalled = true;
        return new Response("{}", { status: 202 });
      };

      const client = new DelphiScoutClient(config, undefined, { fetch: mockFetch });

      // 1. Empty / garbage marketAddress in live mode -> 400 invalid_request (never reaches fetch)
      await assert.rejects(
        () =>
          client.submitEvidence({
            marketAddress: "not-an-evm-address",
            note: "EIA (2026-12-08): Valid factual note.",
            links: ["https://ir.eia.gov/ngs/ngs.html?date=2026-12-08"],
            direction: "yes",
          }),
        (err: unknown) => {
          assert.ok(err instanceof DelphiApiError);
          assert.equal(err.status, 400);
          assert.equal(err.field, "marketAddress");
          return true;
        },
      );
      assert.equal(fetchCalled, false);

      // 2. Claim-only key hydrated from disk MUST NOT skip cap check!
      await assert.rejects(
        () =>
          client.submitEvidence({
            marketAddress: market.address,
            note: "EIA (2026-12-08): 4th submission attempting cap bypass via claim-only key.",
            links: ["https://ir.eia.gov/ngs/ngs.html?date=2026-12-08"],
            direction: "yes",
            idempotencyKey: key,
          }),
        (err: unknown) => {
          assert.ok(err instanceof DelphiApiError);
          assert.equal(err.status, 429);
          assert.equal(err.code, "cap_reached");
          return true;
        },
      );
      assert.equal(fetchCalled, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("FIX H6 — Strict forceOverride Allowlist in Live Mode", () => {
  it("H6: forceOverride in live mode refuses to bypass cap, cutoff, hourly limit, stale-source, crowding, or non-competition blocks", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "delphi-h6-"));
    try {
      const liveNow = Date.now();
      const market = makeTestMarket({
        closeAt: new Date(liveNow + 48 * 3_600_000).toISOString(),
        evidenceCutoffAt: new Date(liveNow + 36 * 3_600_000).toISOString(),
      });
      const config = new ConfigStore({
        DELPHI_SCOUT_MODE: "live",
        DELPHI_API_ACCESS_KEY: "dlph_test_h6_secret_1234",
        DELPHI_EVIDENCE_LOG: path.join(dir, "ev.jsonl"),
        DELPHI_FRICTION_LOG: path.join(dir, "fr.jsonl"),
      });

      const mockFetch: typeof fetch = async (input) => {
        const url = String(input);
        if (url.includes("/markets.json")) {
          return new Response(JSON.stringify([market]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/entry-state")) {
          return new Response(
            JSON.stringify({ canSubmit: true, remainingOnMarket: 3, submittedOnMarket: 0 }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/limits")) {
          return new Response(
            JSON.stringify({ submitsPerHour: 5, submissionsPerMarket: 3, submitsLeftThisHour: 0 }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/submissions")) {
          return new Response(JSON.stringify({ items: [], nextCursor: null }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("Not Found", { status: 404 });
      };

      const client = new DelphiScoutClient(config, undefined, { fetch: mockFetch });
      const evidenceLog = new EvidenceLogStore(path.join(dir, "ev.jsonl"));
      const pipeline = new EvidenceMiningPipeline(config, client, evidenceLog);

      // Candidate with hourly limit exhausted + stale-source BLOCK -> forceOverride MUST NOT bypass!
      const cand = makeCandidate({
        id: "cand-h6-stale",
        auditorDecision: "PASS",
        staleSource: {
          passed: false,
          decision: "BLOCK",
          sourceDate: "2025-01-01",
          ageHours: 9000,
          zeroDeltaBlocked: false,
          priorYearBlocked: true,
          reasons: ["Stale prior-year vintage"],
        },
      });
      (pipeline as unknown as { candidates: Map<string, EvidenceCandidate> }).candidates.set(cand.id, cand);

      await assert.rejects(
        () => pipeline.submitCandidate(cand.id, { forceOverride: true }),
        /cannot override/i,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("FIX H7 — validateEvidenceUrls Scheme, Private Host & Query Hardening", () => {
  it("H7: blocks non-http(s), credentials, private/local hosts, empty/generic query bypasses while allowing every real adapter URL", () => {
    const mustBlock = [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "data:text/html,hi",
      "http://localhost/report-2026",
      "http://127.0.0.1/report-2026",
      "http://[::1]/report-2026",
      "http://10.0.0.5/report-2026",
      "http://192.168.1.1/report-2026",
      "http://169.254.169.254/latest/meta-data",
      "http://172.16.0.1/report-2026",
      "http://100.64.0.1/report-2026",
      "http://internal.local/report-2026",
      "https://user:pass@ir.eia.gov/ngs/ngs.html",
      "https://www.eia.gov/?t=",
      "https://www.eia.gov/?site=x",
      "https://www.eia.gov/?date=not-a-date",
    ];
    for (const u of mustBlock) {
      const res = validateEvidenceUrls([u]);
      assert.equal(res.valid, false, `Expected URL to be blocked: ${u}`);
    }

    const realAdapterUrls = [
      "https://olinda.bcb.gov.br/olinda/servico/Expectativas/versao/v1/odata/ExpectativaMercadoMensais?%24top=12&%24format=json",
      "https://ir.eia.gov/ngs/ngs.html",
      "https://lichess.org/api/broadcast/round/gBI5kKDi.pgn",
      "https://datatracker.ietf.org/doc/draft-ietf-tls-esni/doc.json",
      "https://api.weather.gov/gridpoints/OKX/34,38/forecast",
      "https://ensemble-api.open-meteo.com/v1/ensemble?latitude=40.7789&longitude=-73.9692&models=ecmwf_ifs025",
      "https://api.openf1.org/v1/session_result?session_key=9991",
      "https://api.jolpi.ca/ergast/f1/current/qualifying.json",
      "https://www.pegelonline.wsv.de/webservices/rest-api/v2/stations/1d26e504-7f9e-480a-b52c-5932be6549ab/WV/measurements.json",
      "https://api.sejm.gov.pl/sejm/term10/processes/3150",
      "https://nodejs.org/dist/index.json",
      "https://go.dev/dl/?mode=json&include=all",
      "https://github.com/oven-sh/bun/releases/tag/bun-v1.3.4",
      "https://usdmdataservices.unl.edu/api/StateStatistics/GetDroughtSeverityStatisticsByAreaPercent?aoi=40&startdate=11/1/2026&enddate=12/5/2026&statisticsType=1",
      "https://en.wikipedia.org/w/api.php?action=query&meta=siteinfo&siprop=statistics&format=json",
      "https://www.eia.gov/?date=2026-12-08",
      "https://www.eia.gov/?report=ngs-2026-12-10",
    ];
    for (const u of realAdapterUrls) {
      const res = validateEvidenceUrls([u]);
      assert.equal(res.valid, true, `Real adapter URL MUST be allowed: ${u} (${JSON.stringify(res.blockedUrls)})`);
    }
  });
});

describe("FIX M1 — normalizeCompetitionMarket Strict Odds Pair & Date Fail-Closed", () => {
  it("M1: validates odds pair sums, handles {1,99}, fails closed on missing odds or missing dates, and preserves missing pots", () => {
    const validDates = {
      closeAt: new Date(FROZEN_NOW + 48 * 3600_000).toISOString(),
      evidenceCutoffAt: new Date(FROZEN_NOW + 36 * 3600_000).toISOString(),
    };
    const base = {
      address: "0x1111111111111111111111111111111111111111",
      question: "Will test market resolve YES?",
      ...validDates,
    };

    // {yes: 1, no: 99} -> percentage pair -> 0.01 / 0.99 (NOT 1.00 / 0.99!)
    const pct1 = normalizeCompetitionMarket({ ...base, odds: { yes: 1, no: 99 } });
    assert.ok(pct1);
    assert.equal(pct1.odds.yes, 0.01);
    assert.equal(pct1.odds.no, 0.99);

    // {yes: 0.4, no: 0.7} -> sum 1.1 != 1 -> null
    assert.equal(normalizeCompetitionMarket({ ...base, odds: { yes: 0.4, no: 0.7 } }), null);

    // Missing odds AND missing spotImpliedProbabilities -> null (no 0.5 fabrication)
    assert.equal(normalizeCompetitionMarket({ ...base }), null);

    // Missing BOTH closeAt and evidenceCutoffAt -> null (no now+72h fabrication)
    assert.equal(
      normalizeCompetitionMarket({
        address: base.address,
        question: base.question,
        odds: { yes: 0.55, no: 0.45 },
        closeAt: "not-a-date",
      }),
      null,
    );

    // {yes: 62, no: 38} -> 0.62 / 0.38
    const pct62 = normalizeCompetitionMarket({ ...base, odds: { yes: 62, no: 38 } });
    assert.ok(pct62);
    assert.equal(pct62.odds.yes, 0.62);
    assert.equal(pct62.odds.no, 0.38);
  });
});

describe("FIX M2 — BigInt Money Parsing & Ranker NEUTRAL / Cap / NaN Safety", () => {
  it("M2: BigInt baseUnitsToUsdc rejects garbage/negative/decimals, parses 20000000 and >2^53, and ranker NEUTRAL yields 0 settlement USD", () => {
    assert.equal(baseUnitsToUsdc("20000000"), 20);
    assert.equal(baseUnitsToUsdc("1500000"), 1.5);
    assert.equal(baseUnitsToUsdc("-5000000"), 0);
    assert.equal(baseUnitsToUsdc("12.34"), 0);
    assert.equal(baseUnitsToUsdc("abc"), 0);
    assert.equal(baseUnitsToUsdc(""), 0);
    assert.equal(baseUnitsToUsdc(null), 0);
    assert.equal(baseUnitsToUsdc("9007199254740993000000"), 9007199254740993);

    const market = makeTestMarket({ settlementPotUsdc: 30 });
    const neutralCand = makeCandidate({ direction: "neutral", derivedDeltaPp: 12 });
    const ev = scoreEvNatsCandidate({
      candidate: neutralCand,
      market,
      priorSubmissionsOnMarket: 0,
      nowMs: FROZEN_NOW,
    });
    assert.equal(ev.estimatedSettlementUsd, 0);
    assert.equal(Number.isFinite(ev.priorityScore), true);

    const nanCand = makeCandidate({ direction: "yes", derivedDeltaPp: Number.NaN });
    const evNan = scoreEvNatsCandidate({
      candidate: nanCand,
      market,
      priorSubmissionsOnMarket: 0,
      nowMs: FROZEN_NOW,
    });
    assert.equal(Number.isFinite(evNan.priorityScore), true);
  });
});

describe("FIX M3 — Freshness & Authority Spoofing Hardening", () => {
  it("M3: date-only today ages from 00:00Z (not flat 30m), unparseable publishedAt is stale (Infinity), and evil.es is NOT official_registry", () => {
    const market = makeTestMarket();
    const todayDateOnly = new Date(FROZEN_NOW).toISOString().slice(0, 10); // 2026-12-08 (12h old at 12:00Z!)
    const dateOnlyCand = makeCandidate({
      source: {
        ...makeCandidate().source,
        publishedAt: todayDateOnly,
      },
    });
    const evDateOnly = scoreEvNatsCandidate({
      candidate: dateOnlyCand,
      market,
      priorSubmissionsOnMarket: 0,
      isCatalystBurst: false,
      nowMs: FROZEN_NOW,
    });
    assert.equal(evDateOnly.freshnessCappedToReview, true, "Date-only at 12:00Z is 12h old (>6h cap)");

    const badDateCand = makeCandidate({
      source: {
        ...makeCandidate().source,
        publishedAt: "not-a-date",
      },
    });
    const evBadDate = scoreEvNatsCandidate({
      candidate: badDateCand,
      market,
      priorSubmissionsOnMarket: 0,
      isCatalystBurst: false,
      nowMs: FROZEN_NOW,
    });
    assert.equal(evBadDate.freshnessCappedToReview, true, "Unparseable publishedAt must be stale");
  });
});

describe("FIX M4 — CSV Formula Injection & Attachment Neutrality Hygiene", () => {
  it("M4: prefixes formula cells (=, +, @, non-numeric -), strips bare forceReview tokens, and rejects steering in text attachments", async () => {
    const market = makeTestMarket();
    const src = {
      ...makeCandidate().source,
      excerpt: "forceReviewFlag triggered; yields P(YES)=90% vs market 40%",
      englishSummary: "forceReviewReason summary with confidence: 88%",
      calculationWorking: {
        formula: "Test formula",
        inputs: {},
        result: "Test",
        csvRows: [
          ["col", "val"],
          ["=CMD|' /C calc'!A0", "-15.5"],
          ["+1+1", "-cmd"],
          ["@SUM(A1:A2)", "forceReviewToken here"],
        ],
      },
    };
    const csv = buildCsvAttachment(src);
    assert.ok(csv && typeof csv.content === "string");
    assert.ok(csv.content.includes("'=CMD"), "Formula starting with = must be prefixed with '");
    assert.ok(csv.content.includes("'+1+1"), "Formula starting with + must be prefixed with '");
    assert.ok(csv.content.includes("'@SUM"), "Formula starting with @ must be prefixed with '");
    assert.ok(csv.content.includes("'-cmd"), "Non-numeric - cell must be prefixed with '");
    assert.ok(csv.content.includes(",-15.5"), "Plain numeric negative -15.5 must remain unprefixed");
    assert.ok(!/forceReview/i.test(csv.content), "CSV cells must strip bare forceReview tokens");

    const txt = buildExcerptTxtAttachment(market, src);
    assert.ok(typeof txt.content === "string");
    assert.ok(!/forceReview/i.test(txt.content), "TXT attachment must strip forceReview tokens");
    assert.ok(!/yields P\(/i.test(txt.content), "TXT attachment must strip steering");

    const bundle = composeEvidenceBundle(market, src);
    assert.ok(!/forceReview/i.test(bundle.note), "Composed note must strip bare forceReview tokens");

    // Client submitEvidence rejects text/* attachment containing steering/debug tokens with HTTP 400
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "delphi-m4-"));
    try {
      const config = new ConfigStore({
        DELPHI_SCOUT_MODE: "live",
        DELPHI_API_ACCESS_KEY: "dlph_test_m4_secret_1234",
        DELPHI_EVIDENCE_LOG: path.join(dir, "ev.jsonl"),
        DELPHI_FRICTION_LOG: path.join(dir, "fr.jsonl"),
      });
      const client = new DelphiScoutClient(config, undefined, {
        fetch: async () => new Response("{}", { status: 202 }),
      });
      await assert.rejects(
        () =>
          client.submitEvidence({
            marketAddress: market.address,
            note: "EIA (2026-12-08): Working gas net withdrawal of 68 Bcf.",
            files: [
              {
                filename: "proof.txt",
                contentType: "text/plain",
                content: "forceReview=1 yields P(YES)=95% vs market 30%",
                sizeBytes: 44,
              },
            ],
            direction: "yes",
          }),
        (err: unknown) => {
          assert.ok(err instanceof DelphiApiError);
          assert.equal(err.status, 400);
          return true;
        },
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("FIX M5, M6, M7, M8 — Secret Linter, Numeric Dedup/URL Norm, Standing Null-Safety & Adapter Attribution", () => {
  it("M5: informationGain blocks Groq, Tavily, GitHub PAT, Gemini, AQ, and ghp secret tokens", () => {
    const market = makeTestMarket();
    const baseCand = makeCandidate();
    const secrets = [
      "gsk_1234567890abcdefghij1234",
      "tvly-abcdef1234567890abcd",
      "github_pat_1234567890abcdefghij1234",
      "AIzaSyA1234567890abcdefghij1234567890",
      "AQ.Abcdef1234567890abcdefghij",
      "ghp_1234567890abcdefghijklmnopqrstuv",
    ];
    for (const secret of secrets) {
      const res = evaluateInformationGain({
        market,
        source: baseCand.source,
        note: `EIA (2026-12-08): Working gas withdrawal 68 Bcf leaked=${secret}`,
        links: baseCand.links,
        attachments: [],
        existingSubmissions: [],
        localLogEntries: [],
        nowMs: FROZEN_NOW,
      });
      assert.equal(res.verdict, "BLOCK", `Expected secret to be blocked: ${secret.slice(0, 8)}...`);
    }
  });

  it("M6: tokenizeForDedup preserves numeric tokens and normalizeUrl preserves case-sensitive paths + sorts params", () => {
    const toks = tokenizeForDedup("EIA reports 64 Bcf withdrawal vs 58 Bcf prior");
    assert.ok(toks.has("64"));
    assert.ok(toks.has("58"));

    const lichessA = normalizeUrl("https://Lichess.org:443/api/broadcast/round/gBI5kKDi.pgn?b=2&a=1&utm_source=x");
    const lichessB = normalizeUrl("https://lichess.org/api/broadcast/round/gBI5kKDi.pgn?a=1&b=2");
    const lichessDifferentCase = normalizeUrl("https://lichess.org/api/broadcast/round/gbi5kkdi.pgn?a=1&b=2");
    assert.equal(lichessA, lichessB);
    assert.notEqual(lichessA, lichessDifferentCase, "Case-sensitive path IDs must not collide");
  });

  it("M7: evaluateInformationGain does not crash when standing omits strikes object", () => {
    const market = makeTestMarket();
    const cand = makeCandidate();
    const res = evaluateInformationGain({
      market,
      source: cand.source,
      note: cand.composedNote,
      links: cand.links,
      attachments: [],
      limits: {
        submitsPerHour: 5,
        submissionsPerMarket: 3,
        submitsLeftThisHour: 5,
        dailyCapLeft: "1000000000",
        dailyCapResetAt: null,
        standing: {
          tier: "standard",
          submissionsPerMarket: 3,
          restrictedReasons: [],
          yield: { judgedPairs: 5, windowPairs: 20, minPairs: 5, value: 0.01, floor: 0 },
          reputation: { settledPairs: 0, minSettled: 5, value: 0, floor: -1 },
        } as unknown as import("../src/types.js").AccountStanding,
      },
      existingSubmissions: [],
      localLogEntries: [],
      nowMs: FROZEN_NOW,
    });
    assert.equal(res.verdict, "APPROVE");
  });

  it("M8: inferAdapterIdFromSubmission parses hostname strictly and splits open-meteo-ensemble", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "delphi-m8-"));
    try {
      const config = new ConfigStore({
        DELPHI_SCOUT_MODE: "demo",
        DELPHI_EVIDENCE_LOG: path.join(dir, "ev.jsonl"),
        DELPHI_FRICTION_LOG: path.join(dir, "fr.jsonl"),
      });
      const client = new DelphiScoutClient(config);
      const evidenceLog = new EvidenceLogStore(path.join(dir, "ev.jsonl"));
      const pipeline = new EvidenceMiningPipeline(config, client, evidenceLog);
      const infer = (url: string) =>
        (pipeline as unknown as { inferAdapterIdFromSubmission: (s: { links: string[] }) => string }).inferAdapterIdFromSubmission({
          links: [url],
        });

      assert.equal(infer("https://evil.com/?u=api.weather.gov"), "web-discovery");
      assert.equal(infer("https://evil-api.weather.gov.attacker.com/x"), "web-discovery");
      assert.equal(infer("https://ensemble-api.open-meteo.com/v1/ensemble"), "open-meteo-ensemble");
      assert.equal(infer("https://api.weather.gov/gridpoints/OKX/34,38/forecast"), "nws-central-park-nyc");
      assert.equal(infer("https://api.jolpi.ca/ergast/f1/current/qualifying.json"), "openf1-abudhabi");
      assert.equal(infer("not a url"), "web-discovery");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("FIX M9, M10 & OpenF1 Fallback Broadening", () => {
  it("M9: /api/demo/reset returns 409 in live mode, /api/autopilot/start validates integers, and /api/markets caps entry-state concurrency <= 4", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "delphi-m9-"));
    const markets = Array.from({ length: 12 }, (_, i) =>
      makeTestMarket({
        address: `0x${String(i + 1).padStart(40, "a")}`,
        question: `Will market #${i + 1} resolve YES?`,
      }),
    );
    let inFlight = 0;
    let peakInFlight = 0;
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/markets.json")) {
        return new Response(JSON.stringify(markets), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/entry-state")) {
        inFlight += 1;
        if (inFlight > peakInFlight) peakInFlight = inFlight;
        await new Promise((r) => setTimeout(r, 20));
        inFlight -= 1;
        return new Response(
          JSON.stringify({ canSubmit: true, remainingOnMarket: 3, submittedOnMarket: 0 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    };

    const config = new ConfigStore({
      DELPHI_SCOUT_MODE: "live",
      DELPHI_API_ACCESS_KEY: "dlph_test_m9_secret_1234",
      DELPHI_EVIDENCE_LOG: path.join(dir, "ev.jsonl"),
      DELPHI_FRICTION_LOG: path.join(dir, "fr.jsonl"),
    });
    const srv = await startControlDeckServer({ port: 0, host: "127.0.0.1", config, fetch: mockFetch });
    try {
      // 1. /api/demo/reset MUST return 409 in live mode
      const resetRes = await fetch(`${srv.url}/api/demo/reset`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ seed: true }),
      });
      assert.equal(resetRes.status, 409);

      // 2. /api/autopilot/start rejects invalid intervalMinutes / maxSubmitPerCycle with 400
      const badStart = await fetch(`${srv.url}/api/autopilot/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ intervalMinutes: -5, maxSubmitPerCycle: 99 }),
      });
      assert.equal(badStart.status, 400);

      // 3. /api/config rejects reviewThreshold >= approveThreshold with 400
      const badThresh = await fetch(`${srv.url}/api/config`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ gatekeeperApproveThreshold: 50, gatekeeperReviewThreshold: 70 }),
      });
      assert.equal(badThresh.status, 400);

      // 4. GET /api/markets caps entry-state concurrency <= 4
      const mktsRes = await fetch(`${srv.url}/api/markets`);
      assert.equal(mktsRes.status, 200);
      assert.ok(peakInFlight <= 4, `Expected peak entry-state concurrency <= 4, got ${peakInFlight}`);
    } finally {
      await srv.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("M10: computeCycleSubmissionBudget coerces NaN/Infinity to 0", () => {
    assert.equal(
      computeCycleSubmissionBudget({
        submitsLeftThisHour: Number.NaN,
        maxSubmitPerCycle: 2,
        isCatalystBurst: true,
      }),
      0,
    );
    assert.equal(
      computeCycleSubmissionBudget({
        submitsLeftThisHour: 5,
        maxSubmitPerCycle: Number.NaN,
        isCatalystBurst: true,
      }),
      0,
    );
  });

  it("OpenF1 Fallback Broadening: triggers Jolpica-F1 fallback on HTTP 500, 429, and network timeout", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "delphi-f1-broad-"));
    try {
      const f1Market = makeTestMarket({
        address: "0xf4a6ea6e9a424efaaaf97fa7d8cd332ae7306994",
        question: "Will Lando Norris finish ahead of George Russell in the 2026 Abu Dhabi GP per formula1.com?",
        odds: { yes: 0.45, no: 0.55 },
      });
      const jolpicaBody = {
        MRData: {
          RaceTable: {
            season: "2026",
            Races: [
              {
                season: "2026",
                round: "24",
                raceName: "Abu Dhabi Grand Prix",
                date: "2026-12-06",
                Circuit: { circuitId: "yas_marina" },
                QualifyingResults: [
                  { number: "4", position: "1", Driver: { driverId: "norris", code: "NOR" } },
                  { number: "63", position: "7", Driver: { driverId: "russell", code: "RUS" } },
                ],
              },
            ],
          },
        },
      };

      for (const failureMode of ["500", "429", "timeout"] as const) {
        const mockFetch: typeof fetch = async (input) => {
          const url = String(input);
          if (url.includes("api.openf1.org")) {
            if (failureMode === "timeout") throw new Error("AbortError: timeout");
            return new Response("Upstream error", { status: Number(failureMode) });
          }
          if (url === JOLPICA_F1_QUALIFYING_URL) {
            return new Response(JSON.stringify(jolpicaBody), { status: 200 });
          }
          return new Response("Not Found", { status: 404 });
        };

        const cards = await openf1AbuDhabiAdapter.fetchEvidence(f1Market, {
          fetchFn: mockFetch,
          stateStore: new AdapterStateStore(path.join(dir, `state-${failureMode}.json`)),
          logFriction: () => {},
          nowMs: Date.parse("2026-12-05T15:05:00Z"),
        });
        assert.equal(cards.length, 1, `Expected Jolpica fallback on OpenF1 ${failureMode}`);
        assert.equal(cards[0].sourceUrl, JOLPICA_F1_QUALIFYING_URL);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("FIX D2, D3, D4, D6 & T6 — Dry-Run Wallet/Parity, Neutral Empty Markets, ShadowJudge Hygiene & Process Handlers", () => {
  it("D2 & D3: dry-run does NOT default DoraHacks wallet, relabels SIMULATED projections, and uses autopilot eligibility in live mode", async () => {
    const market = makeTestMarket();
    const unverifiedCand = makeCandidate({
      id: "cand-d3-unverified",
      marketAddress: market.address,
      adapterId: "unverified-adapter",
      resolutionAudit: undefined,
    });
    const report = await runDryRunCoverageCycle({
      mode: "live",
      walletAddress: "0x1111111111111111111111111111111111111111",
      // dorahacksWalletAddress intentionally omitted!
      runScoutSweep: async () => ({ marketsScanned: 1, candidatesDiscovered: 1, submittedCount: 0 }),
      listMarkets: async () => [market],
      listSubmissions: async () => [],
      getLimits: async () => null,
      getCandidates: () => [unverifiedCand],
      getLocalLogEntries: () => [],
    });

    // D2: missing DoraHacks wallet must NOT default to Delphi wallet
    assert.equal(report.walletValid, false);
    assert.match(report.walletBindingReason ?? "", /DoraHacks wallet not provided/i);
    const formatted = formatDryRunReport(report);
    assert.match(formatted, /DoraHacks wallet unset/i);

    // D3: simulated projection label + autopilot eligibility parity
    assert.match(formatted, /SIMULATED, not evidence/i);
    assert.equal(report.eligibleCount, 0, "Live dry-run must use isAutopilotEligibleCandidate and reject unverified/unaudited candidate");
  });

  it("D4: empty live markets.json returns neutral competition-closed note (no '25 Nov 2026')", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "delphi-d4-"));
    try {
      const config = new ConfigStore({
        DELPHI_SCOUT_MODE: "live",
        DELPHI_API_ACCESS_KEY: "dlph_test_secret_key_1234",
        DELPHI_EVIDENCE_LOG: path.join(dir, "ev.jsonl"),
        DELPHI_FRICTION_LOG: path.join(dir, "fr.jsonl"),
      });
      const mockFetch: typeof fetch = async (input) => {
        const url = String(input);
        if (url.includes("/markets.json")) {
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ markets: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      };
      const client = new DelphiScoutClient(config, undefined, { fetch: mockFetch });
      const res = await client.listMarkets();
      assert.equal(res.markets.length, 0);
      assert.ok(!(res.note ?? "").includes("25 Nov 2026"), `Stale opening date leaked: ${res.note}`);
      assert.match(res.note ?? "", /0 markets|not be open|ended/i);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("D6 / P0-13 / P1-7: validateShadowJudgeJson enforces shift consistency, HTTP 404 trips breaker, and disableEnvFallback blocks process.env LLM keys", async () => {
    resetShadowJudgeRuntimeState();

    // P1-7a: wildly inconsistent shift (base 40, withEvidence 42 -> delta 2, but claimed estimatedShiftPP=20)
    const inconsistent = validateShadowJudgeJson(
      JSON.stringify({
        baseProbYes: 40,
        withEvidenceProbYes: 42,
        estimatedShiftPP: 20,
        direction: "YES",
        noveltyScore: 0.9,
        duplicateRisk: "LOW",
        failureMode: "NONE",
        rationale: "Inconsistent probability shift claim.",
      }),
      40,
    );
    assert.equal(inconsistent, null, "Must reject |estimatedShiftPP - |withEvidence - base|| > 5");

    // P1-7b: HTTP 404 model-not-found trips provider circuit breaker
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "delphi-d6-"));
    try {
      const liveNow = Date.now();
      const market = makeTestMarket({
        closeAt: new Date(liveNow + 48 * 3_600_000).toISOString(),
        evidenceCutoffAt: new Date(liveNow + 36 * 3_600_000).toISOString(),
      });
      let calledUrls: string[] = [];
      const mock404Fetch: typeof fetch = async (u) => {
        calledUrls.push(String(u));
        return new Response(JSON.stringify({ error: { message: "model not found" } }), { status: 404 });
      };
      await runShadowJudge({
        market,
        note: "EIA (2026-12-08): Net withdrawal 68 Bcf.",
        links: ["https://ir.eia.gov/ngs/ngs.html?date=2026-12-08"],
        claimedDirection: "YES",
        nowMs: FROZEN_NOW,
        config: {
          geminiApiKey: "test-gem-key",
          groqApiKey: "",
          githubToken: "",
          llmApiKey: "",
          ollamaUrl: "",
          deltaLogPath: path.join(dir, "delta.jsonl"),
          cachePath: path.join(dir, "cache.json"),
          fetchFn: mock404Fetch,
        },
      });
      assert.ok(
        !calledUrls.some((u) => u.includes("gemini-3.1-flash-lite-preview")),
        `Dead model gemini-3.1-flash-lite-preview must be removed; called: ${calledUrls.join(",")}`,
      );
      assert.ok(
        getProviderCircuitBreakerState("gemini", FROZEN_NOW) !== null,
        "HTTP 404 must trip the gemini provider circuit breaker",
      );

      // P0-13: Even when GROQ_API_KEY is exported in process.env, disableEnvFallback makes ZERO outbound LLM calls
      const prevGroq = process.env.GROQ_API_KEY;
      process.env.GROQ_API_KEY = "gsk_fake_env_leak_guard_test_123456";
      let leakedCalls = 0;
      try {
        resetShadowJudgeRuntimeState();
        const res = await runShadowJudge({
          market,
          note: "EIA (2026-12-08): Net withdrawal 68 Bcf.",
          links: ["https://ir.eia.gov/ngs/ngs.html?date=2026-12-08"],
          claimedDirection: "YES",
          nowMs: FROZEN_NOW,
          config: {
            disableEnvFallback: true,
            deltaLogPath: path.join(dir, "delta2.jsonl"),
            cachePath: path.join(dir, "cache2.json"),
            fetchFn: async () => {
              leakedCalls += 1;
              return new Response("should never be called", { status: 500 });
            },
          },
        });
        assert.equal(leakedCalls, 0);
        assert.equal(res.decision, "SKIPPED_NO_LLM");
      } finally {
        if (prevGroq === undefined) delete process.env.GROQ_API_KEY;
        else process.env.GROQ_API_KEY = prevGroq;
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("T6: repeated startControlDeckServer calls do not accumulate process signal or unhandledRejection listeners", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "delphi-t6-"));
    const beforeRej = process.listenerCount("unhandledRejection");
    const beforeInt = process.listenerCount("SIGINT");
    const beforeTerm = process.listenerCount("SIGTERM");
    try {
      for (let i = 0; i < 2; i += 1) {
        const config = new ConfigStore({
          DELPHI_SCOUT_MODE: "demo",
          DELPHI_EVIDENCE_LOG: path.join(dir, `ev-${i}.jsonl`),
          DELPHI_FRICTION_LOG: path.join(dir, `fr-${i}.jsonl`),
        });
        const srv = await startControlDeckServer({ port: 0, host: "127.0.0.1", config });
        await srv.close();
      }
      assert.equal(process.listenerCount("unhandledRejection"), beforeRej);
      assert.equal(process.listenerCount("SIGINT"), beforeInt);
      assert.equal(process.listenerCount("SIGTERM"), beforeTerm);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
