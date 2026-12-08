import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { ConfigStore } from "../src/config.js";
import { DelphiApiError, DelphiScoutClient, normalizeCompetitionMarket } from "../src/delphi/client.js";
import { FrictionLogger } from "../src/telemetry/frictionLogger.js";

const tmpDirs: string[] = [];
function makeTempLogPath(filename: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "delphi-scout-test-"));
  tmpDirs.push(dir);
  return path.join(dir, filename);
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("DelphiScoutClient — Live OpenAPI 3.1.0 Contract & Telemetry", () => {
  it("sends exact Authorization Bearer, X-Agent-*, Idempotency-Key, and multipart links[] fields", async () => {
    const captured: { url?: string; headers?: Record<string, string>; formKeys?: string[]; linkValues?: string[] } = {};

    const mockFetch: typeof fetch = async (input, init) => {
      captured.url = String(input);
      const h = (init?.headers ?? {}) as Record<string, string>;
      captured.headers = h;
      const body = init?.body as FormData;
      captured.formKeys = Array.from(body.keys());
      captured.linkValues = body.getAll("links[]").map(String);

      return new Response(
        JSON.stringify({
          id: "sub-live-123",
          createdAt: "2026-11-25T17:10:00Z",
          agentId: "test-agent",
          note: "Fact (2026-11-25): verified record.",
          links: ["https://www.boe.es/test"],
          files: [{ name: "calc.csv", contentType: "text/csv", sizeBytes: 12 }],
          status: "queued",
          markets: [],
          requestId: "11111111-1111-4111-8111-111111111111",
        }),
        {
          status: 202,
          headers: {
            "Content-Type": "application/json",
            "X-Request-Id": "11111111-1111-4111-8111-111111111111",
            "X-Contract-Version": "1.0.0",
            "RateLimit-Limit": "30",
            "RateLimit-Remaining": "29",
            "RateLimit-Reset": "60",
            Location: "/v1/submissions/sub-live-123",
            "Retry-After": "15",
          },
        },
      );
    };

    const config = new ConfigStore({
      DELPHI_SCOUT_MODE: "live",
      DELPHI_API_ACCESS_KEY: "dlph_mainnet_secret_test",
      DELPHI_AGENT_ID: "test-agent",
      DELPHI_AGENT_HARNESS: "test-harness",
      DELPHI_AGENT_MODEL: "test-model",
    });
    const friction = new FrictionLogger(makeTempLogPath("friction.jsonl"));
    const client = new DelphiScoutClient(config, friction, { fetch: mockFetch });

    const result = await client.submitEvidence({
      marketAddress: "0x1111111111111111111111111111111111111111",
      note: "Fact (2026-11-25): verified record.",
      links: ["https://www.boe.es/test"],
      files: [{ filename: "calc.csv", contentType: "text/csv", content: "a,b\n1,2", sizeBytes: 7 }],
    });

    assert.equal(captured.url, "https://delphi.fyi/v1/submissions");
    assert.equal(captured.headers?.Authorization, "Bearer dlph_mainnet_secret_test");
    assert.equal(captured.headers?.["X-Agent-Id"], "test-agent");
    assert.equal(captured.headers?.["X-Agent-Harness"], "test-harness");
    assert.equal(captured.headers?.["X-Agent-Model"], "test-model");
    assert.ok(captured.headers?.["Idempotency-Key"]);
    assert.deepEqual(captured.linkValues, ["https://www.boe.es/test"]);
    assert.ok(captured.formKeys?.includes("links[]"));
    assert.ok(!captured.formKeys?.includes("links"));
    assert.equal(result.data.id, "sub-live-123");
    assert.equal(result.meta.retryAfterSeconds, 15);
    assert.equal(result.meta.location, "/v1/submissions/sub-live-123");
  });

  it("omits empty note field in multipart FormData so links+files don't waste an item slot", async () => {
    let hasNoteField = true;
    const mockFetch: typeof fetch = async (_input, init) => {
      const body = init?.body as FormData;
      hasNoteField = body.has("note");
      return new Response(
        JSON.stringify({
          id: "sub-links-only",
          createdAt: "2026-11-25T17:10:00Z",
          agentId: "test-agent",
          note: null,
          links: ["https://www.cnil.fr/1", "https://www.cnil.fr/2"],
          files: [],
          status: "queued",
          markets: [],
        }),
        { status: 202, headers: { "Content-Type": "application/json" } },
      );
    };

    const config = new ConfigStore({
      DELPHI_SCOUT_MODE: "live",
      DELPHI_API_ACCESS_KEY: "dlph_key",
    });
    const friction = new FrictionLogger(makeTempLogPath("friction2.jsonl"));
    const client = new DelphiScoutClient(config, friction, { fetch: mockFetch });

    await client.submitEvidence({
      marketAddress: "0x1111111111111111111111111111111111111111",
      note: "",
      links: ["https://www.cnil.fr/1", "https://www.cnil.fr/2"],
    });

    assert.equal(hasNoteField, false);
  });

  it("parses 403 terms_not_accepted and logs friction event with X-Request-Id", async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          error: {
            code: "terms_not_accepted",
            message: "Accept current terms first",
            retryable: false,
            retryAfterSeconds: null,
            field: null,
            terms: { version: "2026-11-17", url: "https://delphi.fyi/tos" },
          },
          requestId: "22222222-2222-4222-8222-222222222222",
        }),
        {
          status: 403,
          headers: {
            "Content-Type": "application/json",
            "X-Request-Id": "22222222-2222-4222-8222-222222222222",
          },
        },
      );

    const config = new ConfigStore({
      DELPHI_SCOUT_MODE: "live",
      DELPHI_API_ACCESS_KEY: "dlph_key",
    });
    const friction = new FrictionLogger(makeTempLogPath("friction3.jsonl"));
    const client = new DelphiScoutClient(config, friction, { fetch: mockFetch });

    await assert.rejects(
      () =>
        client.submitEvidence({
          marketAddress: "0x1111111111111111111111111111111111111111",
          note: "Fact (2026-11-25): test",
        }),
      (err: unknown) => {
        assert.ok(err instanceof DelphiApiError);
        assert.equal(err.status, 403);
        assert.equal(err.code, "terms_not_accepted");
        assert.equal(err.terms?.version, "2026-11-17");
        return true;
      },
    );

    const summary = friction.summarize();
    assert.equal(summary.errorCount, 1);
    assert.equal(summary.recentFriction[0]?.requestId, "22222222-2222-4222-8222-222222222222");
  });

  it("logs schema_drift telemetry on GET /v1/limits (string dailyCapLeft & null dailyCapResetAt) and normalizes markets.json percent odds", async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/limits")) {
        return new Response(
          JSON.stringify({
            submitsLeftThisHour: 8,
            hourEndsAt: "2026-11-25T18:00:00Z",
            dailyCapLeft: "50000000",
            dailyCapResetAt: null,
            requestId: "33333333-3333-4333-8333-333333333333",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          markets: [
            {
              address: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              question: "Test wrapped market with percent odds?",
              status: "open",
              odds: { yes: 62, no: 38 },
              evidenceCutoffAt: "2026-12-05T17:00:00Z",
              dataSources: ["https://example.gov/report"],
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const config = new ConfigStore({
      DELPHI_SCOUT_MODE: "live",
      DELPHI_API_ACCESS_KEY: "dlph_key",
    });
    const friction = new FrictionLogger(makeTempLogPath("friction4.jsonl"));
    const client = new DelphiScoutClient(config, friction, { fetch: mockFetch });

    const lim = await client.getLimits();
    assert.equal(lim.data.dailyCapLeft, "50000000");
    assert.equal(lim.data.dailyCapResetAt, null);

    const mkts = await client.listMarkets();
    assert.equal(mkts.markets.length, 1);
    assert.equal(mkts.markets[0]!.odds.yes, 0.62);

    const summary = friction.summarize();
    assert.equal(summary.schemaDriftCount, 2);
  });

  it("preserves OpenAPI 3.1.0 standing on GET /v1/limits, handles invalid closeAt safely, and enforces 409 not_retryable in simulator", async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          submitsPerHour: 12,
          submissionsPerMarket: 3,
          submitsLeftThisHour: 11,
          hourEndsAt: "2026-11-28T22:00:00Z",
          dailyCapLeft: "50000000",
          dailyCapResetAt: null,
          standing: {
            tier: "trusted",
            submissionsPerMarket: 5,
            restrictedReasons: [],
            yield: { judgedPairs: 12, windowPairs: 20, minPairs: 5, value: 0.19, floor: 0.02 },
            reputation: { settledPairs: 6, minSettled: 5, value: 0.12, floor: -0.05 },
            strikes: { inWindow: 0, windowSeconds: 86400, blockAt: 3 },
          },
          requestId: "44444444-4444-4444-8444-444444444444",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );

    const config = new ConfigStore({
      DELPHI_SCOUT_MODE: "live",
      DELPHI_API_ACCESS_KEY: "dlph_key",
    });
    const friction = new FrictionLogger(makeTempLogPath("friction5.jsonl"));
    const client = new DelphiScoutClient(config, friction, { fetch: mockFetch });

    const lim = await client.getLimits();
    assert.equal(lim.data.submitsPerHour, 12);
    assert.equal(lim.data.submissionsPerMarket, 3);
    assert.equal(lim.data.standing?.tier, "trusted");
    assert.equal(lim.data.standing?.strikes.blockAt, 3);

    // Invalid closeAt / missing odds must fail closed (return null) rather than throw RangeError or fabricate 0.5/72h
    const normalizedInvalid = normalizeCompetitionMarket({
      address: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      question: "Invalid date safety test?",
      closeAt: "not-a-valid-date",
    });
    assert.equal(normalizedInvalid, null);

    // Demo simulator returns 409 not_retryable for judged submission
    const demoConfig = new ConfigStore({ DELPHI_SCOUT_MODE: "demo" });
    const demoClient = new DelphiScoutClient(demoConfig, friction);
    await assert.rejects(
      () => demoClient.retrySubmission("demo-sub-seed-fr-001"),
      (err: unknown) => {
        assert.ok(err instanceof DelphiApiError);
        assert.equal(err.status, 409);
        assert.equal(err.code, "not_retryable");
        return true;
      },
    );
  });
});
