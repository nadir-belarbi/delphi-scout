import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { CatalystClockAutopilot } from "../src/autopilot/catalystClock.js";
import { evidenceCardToDiscoveredSource, type EvidenceCard } from "../src/adapters/types.js";
import { ConfigStore } from "../src/config.js";
import { DelphiApiError, DelphiScoutClient, normalizeCompetitionMarket } from "../src/delphi/client.js";
import { EvidenceMiningPipeline } from "../src/mining/pipeline.js";
import { startControlDeckServer } from "../src/server/index.js";
import { EvidenceLogStore } from "../src/tracker/evidenceLog.js";
import type { EvidenceCandidate } from "../src/types.js";

const FROZEN_NOW = Date.parse("2026-12-08T12:00:00Z");
const FROZEN_CLOSE_ISO = new Date(FROZEN_NOW + 48 * 3_600_000).toISOString();
const FROZEN_CUTOFF_ISO = new Date(FROZEN_NOW + 36 * 3_600_000).toISOString();

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("Phase 1–2 Security Audit & Fail-Closed Regression Suite", () => {
  it("ConfigStore.update rejects invalid mode values instead of mutating state", () => {
    const config = new ConfigStore({ DELPHI_SCOUT_MODE: "demo" });
    assert.throws(
      () => config.update({ mode: "bogus" as unknown as "demo" }),
      /Invalid mode/,
    );
    assert.equal(config.getPublic().mode, "demo");
  });

  it("normalizeCompetitionMarket fails closed on NaN, negative, or >100 odds instead of fabricating 0.5", () => {
    const base = {
      address: "0x1111111111111111111111111111111111111111",
      question: "Will test market resolve YES?",
      closeAt: FROZEN_CLOSE_ISO,
    };

    assert.equal(normalizeCompetitionMarket({ ...base, odds: { yes: Number.NaN } }), null);
    assert.equal(normalizeCompetitionMarket({ ...base, odds: { yes: -0.1 } }), null);
    assert.equal(normalizeCompetitionMarket({ ...base, odds: { yes: 150 } }), null);
    assert.equal(normalizeCompetitionMarket({ ...base, odds: { yes: 0.4, no: Number.NaN } }), null);
    assert.equal(
      normalizeCompetitionMarket({ ...base, spotImpliedProbabilities: [Number.NaN] }),
      null,
    );

    const valid = normalizeCompetitionMarket({ ...base, odds: { yes: 62, no: 38 } });
    assert.ok(valid);
    assert.equal(valid.odds.yes, 0.62);
    assert.equal(valid.odds.no, 0.38);
  });

  it("CatalystClockAutopilot.start ignores NaN numeric arguments and keeps safe defaults", () => {
    const dir = makeTempDir("delphi-nan-");
    try {
      const config = new ConfigStore({
        DELPHI_SCOUT_MODE: "demo",
        DELPHI_EVIDENCE_LOG: path.join(dir, "ev.jsonl"),
        DELPHI_FRICTION_LOG: path.join(dir, "fr.jsonl"),
      });
      const client = new DelphiScoutClient(config);
      const evidenceLog = new EvidenceLogStore(path.join(dir, "ev.jsonl"));
      const pipeline = new EvidenceMiningPipeline(config, client, evidenceLog);
      const autopilot = new CatalystClockAutopilot(config, client, pipeline, {
        logPath: path.join(dir, "ap.jsonl"),
        heartbeatPath: path.join(dir, "hb.json"),
        killSwitchPath: path.join(dir, "KILL_SWITCH"),
        failedSubmitsPath: path.join(dir, "failed.json"),
        deltaLogPath: path.join(dir, "delta.jsonl"),
      });

      const st = autopilot.start({
        backgroundIntervalMinutes: Number.NaN,
        burstPollSeconds: Number.NaN,
        maxSubmitPerCycle: Number.NaN,
        runImmediately: false,
      });
      autopilot.stop();

      assert.equal(st.backgroundIntervalMinutes, 15);
      assert.equal(st.burstPollSeconds, 5);
      assert.equal(st.maxSubmitPerCycle, 2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Control Deck server enforces strict input validation, safe static serving, and full route sweep", async () => {
    const dir = makeTempDir("delphi-sec-srv-");
    const config = new ConfigStore({
      DELPHI_SCOUT_MODE: "demo",
      DELPHI_EVIDENCE_LOG: path.join(dir, "ev.jsonl"),
      DELPHI_FRICTION_LOG: path.join(dir, "fr.jsonl"),
    });

    const srv = await startControlDeckServer({ port: 0, host: "127.0.0.1", config });
    try {
      // 1. All core GET routes return HTTP 200
      const getRoutes = [
        "/",
        "/api/status",
        "/api/markets",
        "/api/autopilot",
        "/api/adapters",
        "/api/candidates",
        "/api/submissions",
        "/api/terms",
        "/api/telemetry",
        "/api/feedback",
      ];
      for (const route of getRoutes) {
        const res = await fetch(`${srv.url}${route}`);
        assert.equal(res.status, 200, `Expected 200 on GET ${route}, got ${res.status}`);
      }

      // 2. Traversal attempt returns 404 (not 200 or 500)
      const trav = await fetch(`${srv.url}/../package.json`);
      assert.equal(trav.status, 404);

      // 3. Non-object JSON body returns 400
      const arrRes = await fetch(`${srv.url}/api/config`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify([1, 2, 3]),
      });
      assert.equal(arrRes.status, 400);

      // 4. Invalid mode returns 400
      const badMode = await fetch(`${srv.url}/api/config`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "hacked" }),
      });
      assert.equal(badMode.status, 400);

      // 5. Invalid direction and language on POST /api/submit return 400
      const badDir = await fetch(`${srv.url}/api/submit`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          marketAddress: "0x1111111111111111111111111111111111111111",
          note: "Official record.",
          direction: "sideways",
        }),
      });
      assert.equal(badDir.status, 400);

      const badLang = await fetch(`${srv.url}/api/submit`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          marketAddress: "0x1111111111111111111111111111111111111111",
          note: "Official record.",
          language: "de",
        }),
      });
      assert.equal(badLang.status, 400);

      // 6. Invalid feedback area returns 400, while valid "keys" & "site" succeed (201)
      const badArea = await fetch(`${srv.url}/api/feedback`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ area: "invalid_area", text: "Test feedback" }),
      });
      assert.equal(badArea.status, 400);

      for (const area of ["keys", "site"]) {
        const okArea = await fetch(`${srv.url}/api/feedback`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ area, text: `Valid feedback for ${area}` }),
        });
        assert.equal(okArea.status, 201, `Expected 201 for feedback area "${area}"`);
      }
    } finally {
      await srv.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("POST /api/submit in live mode fails closed (503) when preflight entry-state RPC times out", async () => {
    const dir = makeTempDir("delphi-failclosed-");
    const config = new ConfigStore({
      DELPHI_SCOUT_MODE: "live",
      DELPHI_API_ACCESS_KEY: "dlph_test_secret_key_1234",
      DELPHI_WALLET_ADDRESS: "0x1111111111111111111111111111111111111111",
      DELPHI_EVIDENCE_LOG: path.join(dir, "ev.jsonl"),
      DELPHI_FRICTION_LOG: path.join(dir, "fr.jsonl"),
    });

    const marketAddr = "0x2222222222222222222222222222222222222222";
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/markets.json")) {
        return new Response(
          JSON.stringify([
            {
              address: marketAddr,
              question: "Will EIA weekly gas report exceed 50 Bcf?",
              status: "open",
              odds: { yes: 0.45, no: 0.55 },
              closeAt: FROZEN_CLOSE_ISO,
              evidenceCutoffAt: FROZEN_CUTOFF_ISO,
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      // Simulate RPC timeout on /entry-state
      throw new Error("The operation was aborted due to timeout");
    };

    const srv = await startControlDeckServer({
      port: 0,
      host: "127.0.0.1",
      config,
      fetch: mockFetch,
    });
    try {
      const res = await fetch(`${srv.url}/api/submit`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          marketAddress: marketAddr,
          note: "EIA (2026-12-10): Lower 48 net withdrawal reported at 64 Bcf.",
          links: ["https://ir.eia.gov/ngs/ngs.html?date=2026-12-10"],
          direction: "yes",
          language: "en",
        }),
      });
      assert.equal(res.status, 503);
      const body = (await res.json()) as { error?: string };
      assert.match(body.error ?? "", /Fail-closed preflight/i);
    } finally {
      await srv.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("evidenceCardToDiscoveredSource preserves stats.publishedIso so scheduled releases (BCB/USDM) are not falsely aged from survey date", () => {
    const card: EvidenceCard = {
      marketId: "0x3333333333333333333333333333333333333333",
      sourceId: "adapter-bcb-focus-ipca-test",
      adapterId: "bcb-focus-ipca",
      archetype: "cpi_macro",
      sourceUrl: "https://olinda.bcb.gov.br/test",
      publisher: "BCB Focus",
      domain: "olinda.bcb.gov.br",
      language: "en",
      retrievedAt: "2026-12-07T11:26:00.000Z",
      factText: "BCB Focus survey median 0.36%.",
      numericValue: 0.36,
      unit: "percent",
      asOfDate: "2026-12-04",
      delta: 21,
      direction: "YES",
      resolutionRelevance: "Direct IPCA consensus.",
      whyNew: "Fresh Monday Dec 7 release.",
      confidence: 0.85,
      estimatedShiftPp: 14,
      stats: { publishedIso: "2026-12-07T11:25:00.000Z" },
      csvRows: [],
    };
    const src = evidenceCardToDiscoveredSource(card);
    assert.equal(src.publishedAt, "2026-12-07T11:25:00.000Z");
  });

  it("ConfigStore.update refuses clearing apiKey while in live mode", () => {
    const config = new ConfigStore({
      DELPHI_SCOUT_MODE: "live",
      DELPHI_API_ACCESS_KEY: "dlph_test_secret_key_1234",
    });
    assert.throws(
      () => config.update({ apiKey: "" }),
      /Cannot clear DELPHI_API_ACCESS_KEY while in live mode/,
    );
    assert.equal(config.getPublic().hasApiKey, true);
  });

  it("submitCandidate fails closed (503) in live mode when preflight getEntryState throws", async () => {
    const dir = makeTempDir("delphi-cand-failclosed-");
    try {
      const config = new ConfigStore({
        DELPHI_SCOUT_MODE: "live",
        DELPHI_API_ACCESS_KEY: "dlph_test_secret_key_1234",
        DELPHI_EVIDENCE_LOG: path.join(dir, "ev.jsonl"),
        DELPHI_FRICTION_LOG: path.join(dir, "fr.jsonl"),
      });
      const marketAddr = "0x4444444444444444444444444444444444444444";
      let failEntryState = false;
      const mockFetch: typeof fetch = async (input) => {
        const url = String(input);
        if (url.includes("/markets.json")) {
          return new Response(
            JSON.stringify([
              {
                address: marketAddr,
                question: "Will test market resolve YES?",
                status: "open",
                odds: { yes: 0.45, no: 0.55 },
                closeAt: "2026-12-10T16:00:00Z",
                evidenceCutoffAt: "2026-12-10T15:00:00Z",
              },
            ]),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/entry-state")) {
          if (failEntryState) throw new Error("Simulated entry-state timeout");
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

      // T4: Explicitly construct and inject a candidate via test seam (no demo-adapter dependency)
      const explicitCand: EvidenceCandidate = {
        id: "cand-explicit-preflight-test",
        marketAddress: marketAddr,
        marketQuestion: "Will test market resolve YES?",
        language: "en",
        direction: "yes",
        adapterId: "eia-natgas-storage",
        source: {
          id: "src-explicit-preflight-test",
          language: "en",
          title: "EIA Weekly Natural Gas Storage Report",
          publisher: "U.S. EIA",
          domain: "ir.eia.gov",
          url: "https://ir.eia.gov/ngs/ngs.html?date=2026-12-08",
          publishedAt: new Date(FROZEN_NOW - 10 * 60_000).toISOString(),
          retrievedAt: new Date(FROZEN_NOW).toISOString(),
          authorityTier: "official_registry",
          excerpt: "EIA (2026-12-08): Lower 48 net withdrawal 64 Bcf.",
          englishSummary: "EIA (2026-12-08): Lower 48 net withdrawal 64 Bcf.",
          keyMetricOrFact: "Lower 48 net withdrawal 64 Bcf",
          direction: "yes",
          estimatedShiftPp: 12,
          judgeFetchRisk: "low",
          isLiveFetched: true,
        },
        composedNote: "EIA (2026-12-08): Lower 48 net withdrawal reported at 64 Bcf.",
        links: ["https://ir.eia.gov/ngs/ngs.html?date=2026-12-08"],
        attachments: [],
        gatekeeper: {
          verdict: "APPROVE",
          totalScore: 88,
          breakdown: {
            authorityScore: 25,
            freshnessScore: 18,
            multilingualEdgeScore: 7,
            calculationEdgeScore: 15,
            marketEntropyScore: 13,
            dedupClearanceScore: 10,
          },
          estimatedConfidenceDeltaPp: 12,
          expectedValueUsdc: 4.5,
          hardBlocks: [],
          warnings: [],
          checks: [],
          bundleItemCount: 2,
        },
        status: "discovered",
        createdAt: new Date(FROZEN_NOW).toISOString(),
      };
      pipeline.seedCandidateForTest(explicitCand);
      failEntryState = true;

      await assert.rejects(
        () => pipeline.submitCandidate(explicitCand.id),
        (err: unknown) => {
          assert.ok(err instanceof DelphiApiError);
          assert.equal(err.status, 503);
          assert.match(err.message, /Fail-closed preflight/i);
          return true;
        },
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
