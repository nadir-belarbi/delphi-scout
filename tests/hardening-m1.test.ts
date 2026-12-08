import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { ConfigStore } from "../src/config.js";
import { DelphiApiError, DelphiScoutClient } from "../src/delphi/client.js";
import { FrictionLogger } from "../src/telemetry/frictionLogger.js";
import { SdkFindingsLogger } from "../src/telemetry/sdkFindingsLogger.js";
import {
  computeMarketDiversity,
  evaluateMarketGuard,
  validateWalletBinding,
} from "../src/gatekeeper/marketGuard.js";
import type { CompetitionMarket, EntryState, EvidenceLogEntry, Submission } from "../src/types.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix = "delphi-m1-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("M1 — SdkFindingsLogger & DelphiScoutClient Telemetry", () => {
  it("appends valid JSONL with required fields and redacts leaked secrets", () => {
    const dir = makeTempDir();
    const logPath = path.join(dir, "nested", "sdk-findings.jsonl");
    const logger = new SdkFindingsLogger(logPath);

    const res = logger.log(
      {
        timestamp: "2026-12-01T09:00:00.000Z",
        marketId: "0x1111111111111111111111111111111111111111",
        endpoint: "/submissions",
        httpStatus: 202,
        requestId: "req-abc-123",
        latencyMs: 142.7,
        error:
          "Authorization: Bearer abc+/=secretToken123 custom_api_secret_987654 dlph_live_secret_999999999 sk-proj_abcdef1234567890123456 0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      },
      ["custom_api_secret_987654"],
    );

    assert.equal(res.written, true);
    assert.equal(res.record.timestamp, "2026-12-01T09:00:00.000Z");
    assert.equal(res.record.marketId, "0x1111111111111111111111111111111111111111");
    assert.equal(res.record.endpoint, "/submissions");
    assert.equal(res.record.httpStatus, 202);
    assert.equal(res.record.requestId, "req-abc-123");
    assert.equal(res.record.latencyMs, 143);
    assert.equal(res.record.rateLimitError, null);
    assert.equal(res.record.schemaError, null);
    assert.ok(res.record.error);
    assert.ok(!res.record.error.includes("abc+/=secretToken123"));
    assert.ok(!res.record.error.includes("custom_api_secret_987654"));
    assert.ok(!res.record.error.includes("dlph_live_secret_999999999"));
    assert.ok(!res.record.error.includes("sk-proj_abcdef1234567890123456"));
    assert.ok(!res.record.error.includes("0123456789abcdef0123456789abcdef"));

    const rawLines = readFileSync(logPath, "utf8").trim().split(/\r?\n/);
    assert.equal(rawLines.length, 1);
    const parsed = JSON.parse(rawLines[0]!) as Record<string, unknown>;
    assert.equal(parsed.endpoint, "/submissions");
    assert.equal(logger.readAll().length, 1);
  });

  it("handles HTTP 429/5xx, schema drift, and unwritable log paths without crashing", () => {
    const dir = makeTempDir();
    // Passing an existing directory path forces appendFileSync to fail (EISDIR)
    const dirAsFileLogger = new SdkFindingsLogger(dir);

    const writeFail = dirAsFileLogger.log({
      marketId: null,
      endpoint: "/limits",
      httpStatus: 429,
      requestId: "req-429",
      latencyMs: 55,
      rateLimitError: "429 rate_limited (retryAfter=12s)",
      schemaError: "missing field",
      error: "Too Many Requests",
    });

    assert.equal(writeFail.written, false);
    assert.ok(writeFail.writeError && writeFail.writeError.length > 0);
    assert.equal(writeFail.record.httpStatus, 429);
    assert.equal(writeFail.record.rateLimitError, "429 rate_limited (retryAfter=12s)");
    assert.equal(writeFail.record.schemaError, "missing field");
    assert.deepEqual(dirAsFileLogger.readAll(), []);
  });

  it("wires DelphiScoutClient live requests (202, 429, 503 non-JSON, schema drift) into sdk-findings.jsonl without leaking API key", async () => {
    const dir = makeTempDir();
    const findingsPath = path.join(dir, "sdk-findings.jsonl");
    const sdkFindings = new SdkFindingsLogger(findingsPath);
    const friction = new FrictionLogger(path.join(dir, "friction.jsonl"));
    const apiKey = "dlph_test_super_secret_key_do_not_log_12345";

    let callIndex = 0;
    const mockFetch: typeof fetch = async (input) => {
      callIndex += 1;
      const url = String(input);

      if (callIndex === 1) {
        return new Response(
          JSON.stringify({
            id: "sub-202-ok",
            createdAt: "2026-12-01T09:05:00Z",
            agentId: "trilingual-evidence-scout",
            note: "Fact (2026-12-01): verified.",
            links: ["https://api.weather.gov/test"],
            files: [],
            status: "queued",
            markets: [],
          }),
          {
            status: 202,
            headers: {
              "Content-Type": "application/json",
              "X-Request-Id": "req-submit-202",
              "RateLimit-Remaining": "4",
            },
          },
        );
      }

      if (callIndex === 2) {
        return new Response(
          JSON.stringify({
            error: {
              code: "rate_limited",
              message: `Rate limit hit for ${apiKey}`,
              retryable: true,
              retryAfterSeconds: 18,
            },
            requestId: "req-429-hit",
          }),
          {
            status: 429,
            headers: {
              "Content-Type": "application/json",
              "X-Request-Id": "req-429-hit",
              "RateLimit-Remaining": "0",
              "Retry-After": "18",
            },
          },
        );
      }

      if (callIndex === 3) {
        return new Response("<html>503 Service Unavailable</html>", {
          status: 503,
          headers: {
            "Content-Type": "text/html",
            "X-Request-Id": "req-503-html",
          },
        });
      }

      if (url.endsWith("/limits")) {
        return new Response(
          JSON.stringify({
            submitsLeftThisHour: 5,
            hourEndsAt: "2026-12-01T10:00:00Z",
            dailyCapLeft: "50000000",
            dailyCapResetAt: null,
          }),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "X-Request-Id": "req-limits-200",
            },
          },
        );
      }

      return new Response("{}", { status: 200 });
    };

    const config = new ConfigStore({
      DELPHI_SCOUT_MODE: "live",
      DELPHI_API_ACCESS_KEY: apiKey,
    });
    const client = new DelphiScoutClient(config, friction, {
      fetch: mockFetch,
      sdkFindings,
    });

    const marketId = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    await client.submitEvidence({
      marketAddress: marketId,
      note: "Fact (2026-12-01): verified.",
      links: ["https://api.weather.gov/test"],
    });

    await assert.rejects(
      () =>
        client.submitEvidence({
          marketAddress: marketId,
          note: "Update (2026-12-02): distinct gauge reading 182 cm at Kaub.",
          links: ["https://api.weather.gov/test2"],
        }),
      (err: unknown) => err instanceof DelphiApiError && err.status === 429,
    );

    await assert.rejects(
      () => client.getEntryState(marketId),
      (err: unknown) => err instanceof DelphiApiError && err.status === 503,
    );

    await client.getLimits();

    const rawFile = readFileSync(findingsPath, "utf8");
    assert.ok(!rawFile.includes(apiKey));
    const rawFriction = readFileSync(path.join(dir, "friction.jsonl"), "utf8");
    assert.ok(!rawFriction.includes(apiKey));

    const records = sdkFindings.readAll();
    assert.equal(records.length, 4);

    assert.equal(records[0]?.httpStatus, 202);
    assert.equal(records[0]?.marketId, marketId);
    assert.equal(records[0]?.requestId, "req-submit-202");
    assert.equal(records[0]?.endpoint, "/submissions");

    assert.equal(records[1]?.httpStatus, 429);
    assert.equal(records[1]?.marketId, marketId);
    assert.equal(records[1]?.requestId, "req-429-hit");
    assert.ok(records[1]?.rateLimitError?.includes("429"));

    assert.equal(records[2]?.httpStatus, 503);
    assert.equal(records[2]?.marketId, marketId);
    assert.ok(records[2]?.schemaError?.startsWith("non_json_error_response"));

    assert.equal(records[3]?.httpStatus, 200);
    assert.equal(records[3]?.endpoint, "/limits");
    assert.ok(records[3]?.schemaError?.includes("dailyCapLeft"));
  });
});

function makeMarket(address: string, isCompetitionMarket = true): CompetitionMarket {
  return {
    address,
    question: `Competition market ${address.slice(0, 8)}?`,
    category: "macro",
    status: "open",
    odds: { yes: 0.45, no: 0.55 },
    closeAt: "2026-12-10T17:00:00Z",
    evidenceCutoffAt: "2026-12-09T17:00:00Z",
    resolutionCriteria: "Official primary source release.",
    dataSources: ["https://example.gov/data"],
    judgmentPotUsdc: 25,
    settlementPotUsdc: 50,
    isCompetitionMarket,
  };
}

function makeSub(params: {
  id: string;
  marketAddress: string;
  note: string;
  links?: string[];
  status?: Submission["status"];
  marketStatus?: string;
  verdict?: string | null;
}): Submission {
  return {
    id: params.id,
    createdAt: "2026-12-01T08:00:00Z",
    agentId: "trilingual-evidence-scout",
    note: params.note,
    links: params.links ?? ["https://example.gov/report-1"],
    files: [],
    status: params.status ?? "judged",
    markets: [
      {
        marketAddress: params.marketAddress,
        status: params.marketStatus ?? "accepted",
        verdict: params.verdict === undefined ? "Accepted" : params.verdict,
        reason: "ok",
        bounty: { amount: "2000000", state: "held" },
        settlementUpTo: "5000000",
      },
    ],
  };
}

describe("M1 — Market Guardrails (<=3/market, >=3 markets, stance lock, wallet binding)", () => {
  it("enforces hard <=3 submissions per market cap including standing and entryState", () => {
    const m1 = makeMarket("0x1111111111111111111111111111111111111111");
    const m2 = makeMarket("0x2222222222222222222222222222222222222222");
    const m3 = makeMarket("0x3333333333333333333333333333333333333333");

    const threeYesSubs: Submission[] = [
      makeSub({
        id: "sub-1",
        marketAddress: m1.address,
        note: "Fact A (2026-12-01): Bureau released Q4 CPI flash reading at 3.2% bearing toward the YES threshold.",
        links: ["https://example.gov/cpi-1"],
      }),
      makeSub({
        id: "sub-2",
        marketAddress: m1.address,
        note: "Fact B (2026-12-01): Central bank minutes confirmed hawkish guidance bearing toward the YES threshold.",
        links: ["https://example.gov/cb-2"],
      }),
      makeSub({
        id: "sub-3",
        marketAddress: m1.address,
        note: "Fact C (2026-12-01): Customs trade deficit narrowed 14% bearing toward the YES threshold.",
        links: ["https://example.gov/trade-3"],
      }),
    ];

    // 4th submission on m1 must be blocked even when entryState is null
    const blockedFourth = evaluateMarketGuard({
      marketAddress: m1.address,
      direction: "yes",
      note: "Fact D (2026-12-01): Treasury auction yield rose 12bps bearing toward the YES threshold.",
      links: ["https://example.gov/treasury-4"],
      markets: [m1, m2, m3],
      existingSubmissions: threeYesSubs,
      localLogEntries: [],
    });

    assert.equal(blockedFourth.allowed, false);
    assert.ok(blockedFourth.violations.includes("MARKET_CAP_REACHED"));
    assert.equal(blockedFourth.submissionsUsedOnMarket, 3);
    assert.equal(blockedFourth.remainingSlotsOnMarket, 0);

    // Standing restricted to 1/market blocks 2nd submission
    const restrictedState: EntryState = {
      canSubmit: true,
      remainingOnMarket: 1,
      judgementPotRemainingBaseUnits: "10000000",
      rateLimit: { resetAt: "2026-12-01T10:00:00Z" },
      standing: {
        tier: "restricted",
        submissionsPerMarket: 1,
        restrictedReasons: ["low_yield"],
        yield: { judgedPairs: 5, windowPairs: 5, minPairs: 5, value: 0.01, floor: 0.02 },
        reputation: { settledPairs: 0, minSettled: 5, value: 0, floor: -0.05 },
        strikes: { inWindow: 0, windowSeconds: 86400, blockAt: 3 },
      },
    };
    const blockedRestricted = evaluateMarketGuard({
      marketAddress: m1.address,
      direction: "yes",
      note: "Fact B (2026-12-01): Distinct release bearing toward the YES threshold.",
      links: ["https://example.gov/distinct"],
      markets: [m1, m2, m3],
      existingSubmissions: [threeYesSubs[0]!],
      localLogEntries: [],
      entryState: restrictedState,
    });
    assert.equal(blockedRestricted.allowed, false);
    assert.ok(blockedRestricted.violations.includes("MARKET_CAP_REACHED"));
  });

  it("enforces single-side stance lock and claim deduplication while ignoring rejected submissions", () => {
    const m1 = makeMarket("0x1111111111111111111111111111111111111111");
    const activeYes = makeSub({
      id: "sub-yes-1",
      marketAddress: m1.address,
      note: "Fact A (2026-12-01): Official hydrology gauge rose 15cm bearing toward the YES threshold.",
      links: ["https://pegelonline.wsv.de/station-1"],
    });
    const rejectedNo = makeSub({
      id: "sub-no-rejected",
      marketAddress: m1.address,
      note: "Fact R (2026-12-01): Rejected prior attempt bearing toward the NO outcome.",
      links: ["https://example.gov/rejected"],
      status: "rejected",
      marketStatus: "not_accepted",
      verdict: "Irrelevant",
    });

    // Opposing NO must be blocked when active YES exists
    const stanceConflict = evaluateMarketGuard({
      marketAddress: m1.address,
      direction: "no",
      note: "Fact B (2026-12-01): Upstream reservoir release reduced flow bearing toward the NO outcome.",
      links: ["https://pegelonline.wsv.de/station-2"],
      markets: [m1],
      existingSubmissions: [activeYes],
      localLogEntries: [],
    });
    assert.equal(stanceConflict.allowed, false);
    assert.ok(stanceConflict.violations.includes("STANCE_CONFLICT"));
    assert.equal(stanceConflict.lockedStance, "yes");

    // Same-side YES with new claim & URL is allowed
    const sameSideAllowed = evaluateMarketGuard({
      marketAddress: m1.address,
      direction: "yes",
      note: "Fact C (2026-12-01): Downstream lock closure bulletin issued bearing toward the YES threshold.",
      links: ["https://pegelonline.wsv.de/station-3"],
      markets: [m1],
      existingSubmissions: [activeYes],
      localLogEntries: [],
    });
    assert.equal(sameSideAllowed.allowed, true);
    assert.equal(sameSideAllowed.lockedStance, "yes");

    // Duplicate URL must be blocked
    const dupClaim = evaluateMarketGuard({
      marketAddress: m1.address,
      direction: "yes",
      note: "Completely reworded summary of the exact same gauge station report.",
      links: ["https://www.pegelonline.wsv.de/station-1?utm_source=rss"],
      markets: [m1],
      existingSubmissions: [activeYes],
      localLogEntries: [],
    });
    assert.equal(dupClaim.allowed, false);
    assert.ok(dupClaim.violations.includes("DUPLICATE_CLAIM"));

    // Rejected NO alone must NOT lock the market to NO
    const afterRejected = evaluateMarketGuard({
      marketAddress: m1.address,
      direction: "yes",
      note: "Fact D (2026-12-01): Valid primary source release bearing toward the YES threshold.",
      links: ["https://pegelonline.wsv.de/valid"],
      markets: [m1],
      existingSubmissions: [rejectedNo],
      localLogEntries: [],
    });
    assert.equal(afterRejected.allowed, true);
    assert.equal(afterRejected.lockedStance, null);
  });

  it("tracks >=3 distinct markets / >=10 judged diversity and validates exact 0x wallet binding", () => {
    const m1 = makeMarket("0x1111111111111111111111111111111111111111");
    const m2 = makeMarket("0x2222222222222222222222222222222222222222");
    const m3 = makeMarket("0x3333333333333333333333333333333333333333");
    const m4 = makeMarket("0x4444444444444444444444444444444444444444");

    const oneMarketSubs: Submission[] = [
      makeSub({ id: "s1", marketAddress: m1.address, note: "n1", links: ["https://a.gov/1"] }),
    ];
    const guardOnCovered = evaluateMarketGuard({
      marketAddress: m1.address,
      direction: "yes",
      note: "Fact E (2026-12-01): New release bearing toward the YES threshold.",
      links: ["https://a.gov/2"],
      markets: [m1, m2, m3, m4],
      existingSubmissions: oneMarketSubs,
      localLogEntries: [],
    });
    assert.equal(guardOnCovered.diversity.distinctMarketsCount, 1);
    assert.equal(guardOnCovered.diversity.meetsDistinctMarkets, false);
    assert.equal(guardOnCovered.prioritizeUncoveredMarket, true);

    const qualifiedSubs: Submission[] = [
      makeSub({ id: "q1", marketAddress: m1.address, note: "n1" }),
      makeSub({ id: "q2", marketAddress: m1.address, note: "n2" }),
      makeSub({ id: "q3", marketAddress: m1.address, note: "n3" }),
      makeSub({ id: "q4", marketAddress: m2.address, note: "n4" }),
      makeSub({ id: "q5", marketAddress: m2.address, note: "n5" }),
      makeSub({ id: "q6", marketAddress: m2.address, note: "n6" }),
      makeSub({ id: "q7", marketAddress: m3.address, note: "n7" }),
      makeSub({ id: "q8", marketAddress: m3.address, note: "n8" }),
      makeSub({ id: "q9", marketAddress: m3.address, note: "n9" }),
      makeSub({ id: "q10", marketAddress: m4.address, note: "n10" }),
    ];
    const diversity = computeMarketDiversity({
      markets: [m1, m2, m3, m4],
      existingSubmissions: qualifiedSubs,
    });
    assert.equal(diversity.distinctMarketsCount, 4);
    assert.equal(diversity.judgedNonManipulationCount, 10);
    assert.equal(diversity.meetsDistinctMarkets, true);
    assert.equal(diversity.isQualified, true);

    const localEntries: EvidenceLogEntry[] = [
      {
        at: "2026-12-01T08:30:00Z",
        kind: "submit",
        mode: "live",
        agentId: "trilingual-evidence-scout",
        marketAddress: m1.address,
        direction: "yes",
        note: "Local prior YES submission.",
        links: ["https://example.gov/local-1"],
      },
    ];
    const localStanceCheck = evaluateMarketGuard({
      marketAddress: m1.address,
      direction: "no",
      note: "Opposing NO attempt against local log.",
      links: ["https://example.gov/local-2"],
      markets: [m1, m2, m3, m4],
      existingSubmissions: [],
      localLogEntries: localEntries,
    });
    assert.equal(localStanceCheck.allowed, false);
    assert.ok(localStanceCheck.violations.includes("STANCE_CONFLICT"));

    const validBind = validateWalletBinding(
      "0xAbCdEf0123456789012345678901234567890001",
      "0xabcdef0123456789012345678901234567890001",
    );
    assert.equal(validBind.valid, true);

    const mismatchBind = validateWalletBinding(
      "0x1111111111111111111111111111111111111111",
      "0x2222222222222222222222222222222222222222",
    );
    assert.equal(mismatchBind.valid, false);
    assert.ok(mismatchBind.reason?.includes("mismatch"));

    const invalidFormat = validateWalletBinding("not-a-wallet", "0x2222222222222222222222222222222222222222");
    assert.equal(invalidFormat.valid, false);
  });
});

describe("M3 — Adversarial Audit Regression Guards", () => {
  it("enforces evaluateMarketGuard inside live DelphiScoutClient.submitEvidence without calling fetch on blocked attempts", async () => {
    const dir = makeTempDir();
    const sdkFindings = new SdkFindingsLogger(path.join(dir, "sdk-findings.jsonl"));
    const friction = new FrictionLogger(path.join(dir, "friction.jsonl"));
    const marketId = "0x1111111111111111111111111111111111111111";

    let fetchCount = 0;
    const mockFetch: typeof fetch = async () => {
      fetchCount += 1;
      return new Response(
        JSON.stringify({
          id: `sub-live-${fetchCount}`,
          createdAt: "2026-12-01T09:10:00Z",
          agentId: "trilingual-evidence-scout",
          note: "ok",
          links: [],
          files: [],
          status: "queued",
          markets: [],
        }),
        { status: 202, headers: { "Content-Type": "application/json" } },
      );
    };

    const client = new DelphiScoutClient(
      new ConfigStore({ DELPHI_SCOUT_MODE: "live", DELPHI_API_ACCESS_KEY: "dlph_guard_test_12345" }),
      friction,
      { fetch: mockFetch, sdkFindings },
    );

    await client.submitEvidence({
      marketAddress: marketId,
      direction: "yes",
      note: "First official hydro bulletin confirms 12cm rise bearing toward the YES threshold.",
      links: ["https://example.gov/1"],
    });
    assert.equal(fetchCount, 1);

    // Duplicate URL blocked locally without network call
    await assert.rejects(
      () =>
        client.submitEvidence({
          marketAddress: marketId,
          direction: "yes",
          note: "Different summary for duplicate URL.",
          links: ["https://www.example.gov/1?utm_source=test"],
        }),
      (err: unknown) => err instanceof DelphiApiError && err.status === 400,
    );
    assert.equal(fetchCount, 1);

    // Opposing stance blocked locally without network call
    await assert.rejects(
      () =>
        client.submitEvidence({
          marketAddress: marketId,
          direction: "no",
          note: "Opposing NO evidence bearing toward the NO outcome.",
          links: ["https://example.gov/opposing"],
        }),
      (err: unknown) => err instanceof DelphiApiError && err.status === 400,
    );
    assert.equal(fetchCount, 1);

    // 2nd and 3rd same-stance distinct submissions succeed; 4th is blocked locally
    await client.submitEvidence({
      marketAddress: marketId,
      direction: "yes",
      note: "Second official bulletin confirms reservoir gate hold bearing toward the YES threshold.",
      links: ["https://example.gov/2"],
    });
    await client.submitEvidence({
      marketAddress: marketId,
      direction: "yes",
      note: "Third official bulletin confirms snowpack melt bearing toward the YES threshold.",
      links: ["https://example.gov/3"],
    });
    assert.equal(fetchCount, 3);

    await assert.rejects(
      () =>
        client.submitEvidence({
          marketAddress: marketId,
          direction: "yes",
          note: "Fourth bulletin must be blocked by 3/market cap.",
          links: ["https://example.gov/4"],
        }),
      (err: unknown) => err instanceof DelphiApiError && err.status === 429 && err.code === "cap_reached",
    );
    assert.equal(fetchCount, 3);
  });

  it("blocks opposing stance even when activeStances.size === 2 and fixes computeMarketDiversity edge cases", () => {
    const m1 = makeMarket("0x1111111111111111111111111111111111111111", true);
    const m2 = makeMarket("0x2222222222222222222222222222222222222222", true);
    const m3 = makeMarket("0x3333333333333333333333333333333333333333", true);
    const nonComp = makeMarket("0x9999999999999999999999999999999999999999", false);

    // Even if both YES and NO already exist, any directional submission must still trigger STANCE_CONFLICT
    const bothSidesExist = [
      makeSub({
        id: "s-yes",
        marketAddress: m1.address,
        note: "Prior YES bearing toward the YES threshold.",
        links: ["https://example.gov/y"],
      }),
      makeSub({
        id: "s-no",
        marketAddress: m1.address,
        note: "Prior NO bearing toward the NO outcome.",
        links: ["https://example.gov/n"],
      }),
    ];
    const conflictOn3rd = evaluateMarketGuard({
      marketAddress: m1.address,
      direction: "yes",
      note: "Third YES attempt bearing toward the YES threshold.",
      links: ["https://example.gov/y2"],
      markets: [m1, m2, m3],
      existingSubmissions: bothSidesExist,
      localLogEntries: [],
    });
    assert.equal(conflictOn3rd.allowed, false);
    assert.ok(conflictOn3rd.violations.includes("STANCE_CONFLICT"));

    // Non-competition markets only -> diversity must remain 0
    const nonCompDiv = computeMarketDiversity({
      markets: [nonComp],
      existingSubmissions: [
        makeSub({ id: "nc-1", marketAddress: nonComp.address, note: "non comp" }),
      ],
    });
    assert.equal(nonCompDiv.distinctMarketsCount, 0);
    assert.equal(nonCompDiv.meetsDistinctMarkets, false);

    // 3 covered markets (1 judged, 2 queued) -> distinctMarketsCount must stay 3 (not drop to 1)
    const mixedStatusDiv = computeMarketDiversity({
      markets: [m1, m2, m3],
      existingSubmissions: [
        makeSub({ id: "j1", marketAddress: m1.address, note: "n1", status: "judged" }),
        makeSub({
          id: "q2",
          marketAddress: m2.address,
          note: "n2",
          status: "queued",
          marketStatus: "queued",
          verdict: null,
        }),
        makeSub({
          id: "q3",
          marketAddress: m3.address,
          note: "n3",
          status: "queued",
          marketStatus: "queued",
          verdict: null,
        }),
      ],
    });
    assert.equal(mixedStatusDiv.distinctMarketsCount, 3);
    assert.equal(mixedStatusDiv.meetsDistinctMarkets, true);
    assert.equal(mixedStatusDiv.isQualified, false);
  });

  it("handles non-JSON HTTP 200 on listMarkets safely and logs schemaError to sdk-findings.jsonl", async () => {
    const dir = makeTempDir();
    const sdkFindings = new SdkFindingsLogger(path.join(dir, "sdk-findings.jsonl"));
    const friction = new FrictionLogger(path.join(dir, "friction.jsonl"));
    const mockFetch: typeof fetch = async () =>
      new Response("<html>Cloudflare WAF</html>", {
        status: 200,
        headers: { "Content-Type": "text/html", "X-Request-Id": "req-html-200" },
      });

    const client = new DelphiScoutClient(
      new ConfigStore({ DELPHI_SCOUT_MODE: "live", DELPHI_API_ACCESS_KEY: "dlph_test_123456" }),
      friction,
      { fetch: mockFetch, sdkFindings },
    );

    await assert.rejects(
      () => client.listMarkets(),
      (err: unknown) => err instanceof DelphiApiError && err.status === 502,
    );

    const records = sdkFindings.readAll();
    assert.equal(records.length, 1);
    assert.equal(records[0]?.schemaError, "non_json_markets_response");
    assert.equal(records[0]?.requestId, "req-html-200");
  });
});
