import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { resolveProjectPath, type ConfigStore } from "../config.js";
import { evaluateMarketGuard, validateEvidenceUrls } from "../gatekeeper/marketGuard.js";
import { assertNeutralEvidenceNote } from "../mining/noteComposer.js";
import { FrictionLogger } from "../telemetry/frictionLogger.js";
import {
  sanitizeFindingText,
  SdkFindingsLogger,
  type SdkFindingInput,
} from "../telemetry/sdkFindingsLogger.js";
import type {
  CompetitionMarket,
  EntryState,
  EvidenceLimits,
  EvidenceLogEntry,
  EvidenceMeta,
  EvidenceResult,
  EvidenceTerms,
  FeedbackEntry,
  FeedbackInput,
  Submission,
  SubmitEvidenceInput,
  TermsAcceptance,
} from "../types.js";
import { DemoApiError, DemoDelphiSimulator } from "./demoSimulator.js";

export class DelphiApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly retryable: boolean,
    public readonly retryAfterSeconds: number | null,
    public readonly field: string | null,
    public readonly requestId?: string,
    public readonly meta: EvidenceMeta = {},
    public readonly limit: string | null = null,
    public readonly terms?: { version: string; url: string },
  ) {
    super(message);
    this.name = "DelphiApiError";
  }
}

function parseHeaderNumber(val: string | null): number | undefined {
  if (val === null || val === "") return undefined;
  const n = Number(val);
  return Number.isFinite(n) ? n : undefined;
}

export function parseOddsPair(
  rawYes: unknown,
  rawNo?: unknown,
): { yes: number; no: number } | null {
  if (typeof rawYes !== "number" || !Number.isFinite(rawYes) || rawYes < 0 || rawYes > 100) {
    return null;
  }
  if (rawNo !== undefined) {
    if (typeof rawNo !== "number" || !Number.isFinite(rawNo) || rawNo < 0 || rawNo > 100) {
      return null;
    }
    const sum = rawYes + rawNo;
    if (Math.abs(sum - 1) <= 0.02) {
      return {
        yes: Number(Math.max(0, Math.min(1, rawYes)).toFixed(4)),
        no: Number(Math.max(0, Math.min(1, rawNo)).toFixed(4)),
      };
    }
    if (Math.abs(sum - 100) <= 2) {
      return {
        yes: Number(Math.max(0, Math.min(1, rawYes / 100)).toFixed(4)),
        no: Number(Math.max(0, Math.min(1, rawNo / 100)).toFixed(4)),
      };
    }
    return null;
  }
  const yes = rawYes > 1 ? rawYes / 100 : rawYes;
  const clampedYes = Number(Math.max(0, Math.min(1, yes)).toFixed(4));
  return { yes: clampedYes, no: Number((1 - clampedYes).toFixed(4)) };
}

/**
 * Normalizes a `/markets.json` or `/markets` record into our unified CompetitionMarket schema.
 * Fails closed (returns null) on missing/malformed/inconsistent odds or missing valid cutoff/close dates.
 */
export function normalizeCompetitionMarket(raw: Record<string, unknown>): CompetitionMarket | null {
  const address = String(raw.address ?? raw.id ?? "").trim();
  if (!address) return null;

  const metadata = (raw.metadata as Record<string, unknown> | undefined) ?? undefined;
  const question = String(raw.question ?? metadata?.question ?? "").trim();
  if (!question) return null;

  const rawOdds = (raw.odds as { yes?: unknown; no?: unknown } | undefined) ?? undefined;
  const spotProbs = Array.isArray(raw.spotImpliedProbabilities)
    ? (raw.spotImpliedProbabilities as unknown[])
    : undefined;

  let parsedOdds: { yes: number; no: number } | null = null;
  if (rawOdds !== undefined) {
    parsedOdds = parseOddsPair(rawOdds.yes, rawOdds.no);
  } else if (spotProbs !== undefined && spotProbs.length > 0) {
    parsedOdds = parseOddsPair(spotProbs[0], spotProbs.length > 1 ? spotProbs[1] : undefined);
  }
  if (!parsedOdds) {
    return null;
  }

  const closeAt =
    typeof raw.closeAt === "string"
      ? raw.closeAt
      : typeof raw.resolvesAt === "string"
        ? raw.resolvesAt
        : typeof raw.settlesAt === "string"
          ? raw.settlesAt
          : null;

  const closeMs = closeAt ? Date.parse(closeAt) : Number.NaN;
  const rawCutoffMs =
    typeof raw.evidenceCutoffAt === "string" ? Date.parse(raw.evidenceCutoffAt) : Number.NaN;
  if (!Number.isFinite(rawCutoffMs) && !Number.isFinite(closeMs)) {
    return null;
  }
  const evidenceCutoffAt = Number.isFinite(rawCutoffMs)
    ? String(raw.evidenceCutoffAt)
    : new Date(closeMs - 24 * 3600_000).toISOString();

  const dataSourcesRaw = raw.dataSources;
  const dataSources: string[] = Array.isArray(dataSourcesRaw)
    ? dataSourcesRaw.map((d) => String(d))
    : typeof dataSourcesRaw === "string"
      ? [dataSourcesRaw]
      : [];

  const resolutionCriteria = String(
    raw.resolutionCriteria ??
      raw.criteria ??
      raw.description ??
      (metadata?.model as { prompt_context?: string } | undefined)?.prompt_context ??
      "Resolve according to the market's designated primary source.",
  ).trim();

  const rewardPots = raw.rewardPots as { judgment?: unknown; settlement?: unknown } | undefined;
  const rawJudgmentPot =
    typeof raw.judgmentPotUsdc === "number"
      ? raw.judgmentPotUsdc
      : typeof rewardPots?.judgment === "number"
        ? rewardPots.judgment
        : null;
  const rawSettlementPot =
    typeof raw.settlementPotUsdc === "number"
      ? raw.settlementPotUsdc
      : typeof rewardPots?.settlement === "number"
        ? rewardPots.settlement
        : null;

  const judgmentPotUsdc =
    rawJudgmentPot !== null && Number.isFinite(rawJudgmentPot) && rawJudgmentPot >= 0
      ? rawJudgmentPot
      : null;
  const settlementPotUsdc =
    rawSettlementPot !== null && Number.isFinite(rawSettlementPot) && rawSettlementPot >= 0
      ? rawSettlementPot
      : null;

  return {
    address,
    appMarketId: typeof raw.appMarketId === "string" ? raw.appMarketId : undefined,
    marketUrl: typeof raw.marketUrl === "string" ? raw.marketUrl : undefined,
    question,
    category: String(raw.category ?? "miscellaneous"),
    status: String(raw.status ?? "open"),
    odds: parsedOdds,
    closeAt,
    evidenceCutoffAt,
    resolutionCriteria,
    dataSources,
    judgmentPotUsdc,
    settlementPotUsdc,
    isCompetitionMarket: raw.isCompetitionMarket !== false,
  };
}

const MAX_CACHED_SUBMISSIONS = 2000;
const MAX_CACHED_LOCAL_LOGS = 2000;
const MAX_SEEN_IDEMPOTENCY_KEYS = 2000;

export class DelphiScoutClient {
  public readonly simulator: DemoDelphiSimulator;
  private readonly fetchFn: typeof fetch;
  private readonly maxRetries: number;
  private readonly sdkFindings: SdkFindingsLogger | null;
  private cachedMarkets: CompetitionMarket[] = [];
  private cachedLimits: EvidenceLimits | null = null;
  private readonly cachedEntryStates = new Map<string, EntryState>();
  private readonly cachedSubmissions = new Map<string, Submission>();
  private readonly cachedLocalLogs: EvidenceLogEntry[] = [];
  private readonly seenIdempotencyKeys = new Set<string>();

  private readonly friction: FrictionLogger;

  constructor(
    private readonly config: ConfigStore,
    friction?: FrictionLogger,
    options?: {
      fetch?: typeof fetch;
      maxRetries?: number;
      simulator?: DemoDelphiSimulator;
      sdkFindings?: SdkFindingsLogger;
    },
  ) {
    this.friction = friction ?? new FrictionLogger(config.getInternal().frictionLogPath);
    this.fetchFn = options?.fetch ?? ((...a) => fetch(...a));
    this.maxRetries = options?.maxRetries ?? (options?.fetch ? 0 : 2);
    this.simulator = options?.simulator ?? new DemoDelphiSimulator();
    const logDir = path.dirname(config.getInternal().evidenceLogPath);
    const defaultFindingsPath = process.env.DELPHI_SDK_FINDINGS_LOG
      ? resolveProjectPath(process.env.DELPHI_SDK_FINDINGS_LOG)
      : path.join(logDir, "sdk-findings.jsonl");
    this.sdkFindings =
      options?.sdkFindings ??
      (options?.fetch
        ? null
        : new SdkFindingsLogger(defaultFindingsPath));
    this.hydrateLocalLogsFromDisk();
  }

  private hydrateLocalLogsFromDisk(): void {
    const logPath = this.config.getInternal().evidenceLogPath;
    if (!logPath || !existsSync(logPath)) return;
    try {
      const lines = readFileSync(logPath, "utf8")
        .split(/\r?\n/)
        .filter((l) => l.trim().length > 0)
        .slice(-MAX_CACHED_LOCAL_LOGS);
      for (const line of lines) {
        try {
          const parsed = JSON.parse(line) as EvidenceLogEntry;
          if (parsed && typeof parsed.marketAddress === "string") {
            this.pushCachedLocalLog(parsed);
            if (parsed.kind === "submit" && parsed.id && parsed.idempotencyKey) {
              this.rememberIdempotencyKey(parsed.idempotencyKey);
            }
          }
        } catch {
          // skip corrupt JSONL line
        }
      }
    } catch {
      // resilient if log file is unreadable
    }
  }

  private cacheSubmission(sub: Submission): void {
    if (this.cachedSubmissions.has(sub.id)) {
      this.cachedSubmissions.delete(sub.id);
    } else if (this.cachedSubmissions.size >= MAX_CACHED_SUBMISSIONS) {
      const oldestKey = this.cachedSubmissions.keys().next().value;
      if (oldestKey !== undefined) this.cachedSubmissions.delete(oldestKey);
    }
    this.cachedSubmissions.set(sub.id, sub);
  }

  private pushCachedLocalLog(entry: EvidenceLogEntry): void {
    this.cachedLocalLogs.push(entry);
    if (this.cachedLocalLogs.length > MAX_CACHED_LOCAL_LOGS) {
      this.cachedLocalLogs.splice(0, this.cachedLocalLogs.length - MAX_CACHED_LOCAL_LOGS);
    }
  }

  private rememberIdempotencyKey(key: string): void {
    if (this.seenIdempotencyKeys.has(key)) {
      this.seenIdempotencyKeys.delete(key);
    } else if (this.seenIdempotencyKeys.size >= MAX_SEEN_IDEMPOTENCY_KEYS) {
      const oldestKey = this.seenIdempotencyKeys.values().next().value;
      if (oldestKey !== undefined) this.seenIdempotencyKeys.delete(oldestKey);
    }
    this.seenIdempotencyKeys.add(key);
  }

  private recordSdkFinding(input: SdkFindingInput): void {
    const apiKey = this.config.getInternal().apiKey;
    this.sdkFindings?.log(input, apiKey ? [apiKey] : undefined);
  }

  private isDemo(): boolean {
    return this.config.getInternal().mode === "demo";
  }

  private buildAgentHeaders(): Record<string, string> {
    const cfg = this.config.getInternal();
    const h: Record<string, string> = {};
    if (cfg.agentId) h["X-Agent-Id"] = cfg.agentId;
    if (cfg.agentHarness) h["X-Agent-Harness"] = cfg.agentHarness;
    if (cfg.agentModel) h["X-Agent-Model"] = cfg.agentModel;
    return h;
  }

  private async evidenceRequest<T>(
    method: string,
    path: string,
    opts?: {
      body?: BodyInit;
      headers?: Record<string, string>;
      query?: Record<string, string | number | undefined>;
      schemaCheck?: (data: unknown) => string | undefined;
      marketId?: string;
    },
  ): Promise<EvidenceResult<T>> {
    const cfg = this.config.getInternal();
    if (!cfg.apiKey) {
      throw new DelphiApiError(
        401,
        "unauthorized",
        "DELPHI_API_ACCESS_KEY is not set. Add a Mainnet Delphi API key in .env or Settings, or switch to Safe Dry-Run / Demo Mode.",
        false,
        null,
        null,
      );
    }

    const url = new URL(cfg.evidenceBaseUrl + path);
    for (const [k, v] of Object.entries(opts?.query ?? {})) {
      if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
    }

    const started = Date.now();
    const canRetry =
      this.maxRetries > 0 &&
      (method.toUpperCase() === "GET" || Boolean(opts?.headers?.["Idempotency-Key"]));
    const maxAttempts = canRetry ? this.maxRetries + 1 : 1;
    let res: Response | null = null;
    let lastNetErr: unknown = null;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (attempt > 0) {
        const retryAfterHeader = res ? parseHeaderNumber(res.headers.get("Retry-After")) : undefined;
        const backoffMs =
          retryAfterHeader && retryAfterHeader > 0
            ? Math.min(10_000, retryAfterHeader * 1000)
            : Math.min(5_000, 400 * 2 ** (attempt - 1));
        await new Promise((r) => setTimeout(r, backoffMs));
      }
      try {
        res = await this.fetchFn(url.toString(), {
          method,
          body: opts?.body,
          signal: AbortSignal.timeout(15_000),
          headers: {
            Authorization: `Bearer ${cfg.apiKey}`,
            Accept: "application/json",
            ...this.buildAgentHeaders(),
            ...opts?.headers,
          },
        });
        lastNetErr = null;
        if (attempt + 1 < maxAttempts && (res.status === 429 || res.status >= 500)) {
          continue;
        }
        break;
      } catch (err) {
        res = null;
        lastNetErr = err;
        if (attempt + 1 < maxAttempts) continue;
      }
    }

    if (!res) {
      this.recordSdkFinding({
        marketId: opts?.marketId ?? null,
        endpoint: path,
        httpStatus: 0,
        requestId: null,
        latencyMs: Date.now() - started,
        rateLimitError: null,
        schemaError: null,
        error: lastNetErr instanceof Error ? lastNetErr.message : String(lastNetErr),
      });
      throw lastNetErr instanceof Error ? lastNetErr : new Error(String(lastNetErr));
    }
    const latencyMs = Date.now() - started;

    const h = res.headers;
    const rlLimit = parseHeaderNumber(h.get("RateLimit-Limit"));
    const rlRemaining = parseHeaderNumber(h.get("RateLimit-Remaining"));
    const rlReset = parseHeaderNumber(h.get("RateLimit-Reset"));

    const meta: EvidenceMeta = {
      requestId: h.get("X-Request-Id") ?? undefined,
      contractVersion: h.get("X-Contract-Version") ?? undefined,
      rateLimit:
        rlLimit !== undefined
          ? { limit: rlLimit, remaining: rlRemaining ?? 0, reset: rlReset ?? 0 }
          : undefined,
      warnings: h.get("X-Delphi-Warnings") ?? undefined,
      retryAfterSeconds: parseHeaderNumber(h.get("Retry-After")),
      location: h.get("Location") ?? undefined,
      latencyMs,
      status: res.status,
    };

    const rawText = await res.text();
    let json: Record<string, unknown> | undefined;
    let jsonParseError: string | null = null;
    try {
      json = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : undefined;
    } catch (parseErr) {
      jsonParseError = parseErr instanceof Error ? parseErr.message : "non_json_response";
    }

    if (!res.ok) {
      const errObj = (json?.error as Record<string, unknown> | undefined) ?? undefined;
      const code = String(errObj?.code ?? "server_error");
      const message = String(
        errObj?.message ?? `Evidence API failed (${res.status}): ${rawText.slice(0, 200)}`,
      );
      const safeErrorMessage =
        sanitizeFindingText(message, cfg.apiKey ? [cfg.apiKey] : undefined) ?? `HTTP ${res.status}`;
      const retryable =
        typeof errObj?.retryable === "boolean"
          ? errObj.retryable
          : res.status === 429 || res.status >= 500;
      const retryAfterSeconds =
        typeof errObj?.retryAfterSeconds === "number"
          ? errObj.retryAfterSeconds
          : meta.retryAfterSeconds ?? null;
      const field = typeof errObj?.field === "string" ? errObj.field : null;
      const requestId =
        typeof json?.requestId === "string" ? json.requestId : meta.requestId;
      const limit = typeof errObj?.limit === "string" ? errObj.limit : null;
      const terms = (errObj?.terms ?? json?.terms) as
        | { version: string; url: string }
        | undefined;

      this.friction.record({
        mode: "live",
        method,
        endpoint: path,
        status: res.status,
        latencyMs,
        requestId,
        contractVersion: meta.contractVersion,
        errorCode: code,
        errorMessage: safeErrorMessage,
        errorField: field,
        rateLimitLimit: rlLimit,
        rateLimitRemaining: rlRemaining,
        rateLimitReset: rlReset,
        warnings: meta.warnings,
      });

      const rateLimitError =
        res.status === 429 || rlRemaining === 0
          ? `${res.status} ${code}${retryAfterSeconds !== null ? ` (retryAfter=${retryAfterSeconds}s)` : ""}`
          : null;
      const schemaError =
        rawText.trim().length > 0 && !json
          ? `non_json_error_response${jsonParseError ? `: ${jsonParseError}` : ""}`
          : null;
      this.recordSdkFinding({
        marketId: opts?.marketId ?? null,
        endpoint: path,
        httpStatus: res.status,
        requestId: requestId ?? null,
        latencyMs,
        rateLimitError,
        schemaError,
        error: `${code}: ${message}`,
      });

      throw new DelphiApiError(
        res.status,
        code,
        safeErrorMessage,
        retryable,
        retryAfterSeconds,
        field,
        requestId,
        meta,
        limit,
        terms,
      );
    }

    const schemaEdgeCase = opts?.schemaCheck ? opts.schemaCheck(json) : undefined;
    this.friction.record({
      mode: "live",
      method,
      endpoint: path,
      status: res.status,
      latencyMs,
      requestId: meta.requestId,
      contractVersion: meta.contractVersion,
      rateLimitLimit: rlLimit,
      rateLimitRemaining: rlRemaining,
      rateLimitReset: rlReset,
      warnings: meta.warnings,
      schemaEdgeCase,
    });

    const isNonJsonOk = rawText.trim().length > 0 && !json;
    this.recordSdkFinding({
      marketId: opts?.marketId ?? null,
      endpoint: path,
      httpStatus: res.status,
      requestId: meta.requestId ?? null,
      latencyMs,
      rateLimitError:
        rlRemaining !== undefined && rlRemaining === 0 ? "RateLimit-Remaining=0" : null,
      schemaError:
        schemaEdgeCase ?? (isNonJsonOk ? "non_json_ok_response" : null),
      error: isNonJsonOk ? `Non-JSON HTTP ${res.status} response` : null,
    });

    if (isNonJsonOk) {
      throw new DelphiApiError(
        502,
        "server_error",
        `Evidence API returned non-JSON HTTP ${res.status} response: ${rawText.slice(0, 120)}`,
        true,
        null,
        null,
        meta.requestId,
        meta,
      );
    }

    return { data: json as T, meta };
  }

  private wrapDemo<T>(method: string, endpoint: string, fn: () => EvidenceResult<T>): EvidenceResult<T> {
    const started = Date.now();
    try {
      const result = fn();
      const latencyMs = Math.max(1, Date.now() - started);
      this.friction.record({
        mode: "demo",
        method,
        endpoint,
        status: result.meta.status ?? 200,
        latencyMs,
        requestId: result.meta.requestId,
        contractVersion: result.meta.contractVersion,
        rateLimitLimit: result.meta.rateLimit?.limit,
        rateLimitRemaining: result.meta.rateLimit?.remaining,
        rateLimitReset: result.meta.rateLimit?.reset,
      });
      return result;
    } catch (err) {
      const latencyMs = Math.max(1, Date.now() - started);
      if (err instanceof DemoApiError) {
        this.friction.record({
          mode: "demo",
          method,
          endpoint,
          status: err.status,
          latencyMs,
          errorCode: err.code,
          errorMessage: err.message,
          errorField: err.field,
        });
        throw new DelphiApiError(
          err.status,
          err.code,
          err.message,
          err.retryable,
          err.retryAfterSeconds,
          err.field,
          undefined,
          { status: err.status, latencyMs },
          err.limit ?? null,
          err.terms,
        );
      }
      throw err;
    }
  }

  /**
   * Lists competition markets from `https://competition.delphi.fyi/markets.json` in Live Mode
   * (with automatic fallback to `https://api.delphi.fyi/markets?status=open` if the competition
   * market grid has not populated yet before 17:00 UTC).
   */
  async listMarkets(): Promise<{
    markets: CompetitionMarket[];
    source: "demo-simulator" | "competition-markets-json" | "delphi-rest-fallback";
    note?: string;
  }> {
    if (this.isDemo()) {
      const markets = this.simulator.listMarkets();
      this.cachedMarkets = markets;
      this.friction.record({
        mode: "demo",
        method: "GET",
        endpoint: "/markets.json",
        status: 200,
        latencyMs: 12,
      });
      return { markets, source: "demo-simulator" };
    }

    const cfg = this.config.getInternal();
    const started = Date.now();
    const url = `${cfg.competitionSiteUrl}/markets.json`;
    let res: Response;
    try {
      res = await this.fetchFn(url, {
        method: "GET",
        signal: AbortSignal.timeout(15_000),
        headers: { Accept: "application/json", ...this.buildAgentHeaders() },
      });
    } catch (err) {
      this.recordSdkFinding({
        marketId: null,
        endpoint: "/markets.json",
        httpStatus: 0,
        requestId: null,
        latencyMs: Date.now() - started,
        rateLimitError: null,
        schemaError: null,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
    const latencyMs = Date.now() - started;

    if (!res.ok) {
      this.friction.record({
        mode: "live",
        method: "GET",
        endpoint: "/markets.json",
        status: res.status,
        latencyMs,
        errorCode: "markets_fetch_failed",
        errorMessage: `GET ${url} returned HTTP ${res.status}`,
      });
      this.recordSdkFinding({
        marketId: null,
        endpoint: "/markets.json",
        httpStatus: res.status,
        requestId: res.headers.get("X-Request-Id"),
        latencyMs,
        rateLimitError: res.status === 429 ? "429 rate_limited" : null,
        schemaError: null,
        error: `GET ${url} returned HTTP ${res.status}`,
      });
      throw new DelphiApiError(
        res.status,
        "server_error",
        `Failed to fetch competition markets from ${url} (HTTP ${res.status}).`,
        res.status >= 500,
        null,
        null,
      );
    }

    const rawMarketsText = await res.text();
    let body: unknown;
    try {
      body = rawMarketsText ? (JSON.parse(rawMarketsText) as unknown) : [];
    } catch (parseErr) {
      const reqId = res.headers.get("X-Request-Id") ?? undefined;
      this.recordSdkFinding({
        marketId: null,
        endpoint: "/markets.json",
        httpStatus: res.status,
        requestId: reqId ?? null,
        latencyMs,
        rateLimitError: null,
        schemaError: "non_json_markets_response",
        error: parseErr instanceof Error ? parseErr.message : "non_json_markets_response",
      });
      throw new DelphiApiError(
        502,
        "server_error",
        `Invalid non-JSON response from ${url} (HTTP ${res.status}).`,
        true,
        null,
        null,
        reqId,
      );
    }
    const rawList: unknown[] = Array.isArray(body)
      ? body
      : body && typeof body === "object" && Array.isArray((body as { markets?: unknown[] }).markets)
        ? (body as { markets: unknown[] }).markets
        : [];

    const schemaEdgeCase =
      !Array.isArray(body) && rawList.length > 0
        ? "markets.json returned wrapped { markets: [...] } object rather than top-level array"
        : undefined;

    this.friction.record({
      mode: "live",
      method: "GET",
      endpoint: "/markets.json",
      status: res.status,
      latencyMs,
      schemaEdgeCase,
    });
    this.recordSdkFinding({
      marketId: null,
      endpoint: "/markets.json",
      httpStatus: res.status,
      requestId: res.headers.get("X-Request-Id"),
      latencyMs,
      rateLimitError: null,
      schemaError: schemaEdgeCase ?? null,
      error: null,
    });

    const normalized = rawList
      .map((item) =>
        item && typeof item === "object"
          ? normalizeCompetitionMarket(item as Record<string, unknown>)
          : null,
      )
      .filter((m): m is CompetitionMarket => m !== null);

    if (normalized.length > 0) {
      this.cachedMarkets = normalized;
      return { markets: normalized, source: "competition-markets-json" };
    }

    // Before 17:00 UTC opening, competition.delphi.fyi/markets.json returns [].
    // Optionally inspect Mainnet open markets (marked isCompetitionMarket: false) for preview if key exists.
    if (cfg.apiKey) {
      const restStart = Date.now();
      try {
        const restRes = await this.fetchFn(`${cfg.delphiApiBaseUrl}/markets?status=open&limit=25`, {
          method: "GET",
          signal: AbortSignal.timeout(15_000),
          headers: {
            "X-API-Key": cfg.apiKey,
            Accept: "application/json",
          },
        });
        const restLatency = Date.now() - restStart;
        const restRaw = await restRes.text();
        let restJson: { markets?: Record<string, unknown>[] } | null = null;
        let restParseErr: string | null = null;
        try {
          restJson = restRaw ? (JSON.parse(restRaw) as { markets?: Record<string, unknown>[] }) : {};
        } catch (parseErr) {
          restParseErr = parseErr instanceof Error ? parseErr.message : "non_json_rest_markets";
        }
        this.recordSdkFinding({
          marketId: null,
          endpoint: "/markets (rest-fallback)",
          httpStatus: restRes.status,
          requestId: restRes.headers.get("X-Request-Id"),
          latencyMs: restLatency,
          rateLimitError: restRes.status === 429 ? "429 rate_limited" : null,
          schemaError: restParseErr ? "non_json_markets_response" : null,
          error: restRes.ok ? restParseErr : `HTTP ${restRes.status}`,
        });
        if (restRes.ok && restJson) {
          const fallbackMarkets = (restJson.markets ?? [])
            .map((raw) => normalizeCompetitionMarket({ ...raw, isCompetitionMarket: false }))
            .filter((m): m is CompetitionMarket => m !== null);
          this.cachedMarkets = fallbackMarkets;
          this.friction.record({
            mode: "live",
            method: "GET",
            endpoint: "/markets (rest-fallback)",
            status: restRes.status,
            latencyMs: restLatency,
          });
          return {
            markets: fallbackMarkets,
            source: "delphi-rest-fallback",
            note: "competition.delphi.fyi/markets.json returned 0 markets; showing Mainnet non-competition markets for inspection only — competition may not be open or has ended.",
          };
        }
      } catch (restErr) {
        this.recordSdkFinding({
          marketId: null,
          endpoint: "/markets (rest-fallback)",
          httpStatus: 0,
          requestId: null,
          latencyMs: Date.now() - restStart,
          rateLimitError: null,
          schemaError: null,
          error: restErr instanceof Error ? restErr.message : String(restErr),
        });
      }
    }

    return {
      markets: [],
      source: "competition-markets-json",
      note: "competition.delphi.fyi/markets.json returned 0 markets; competition may not be open or has ended.",
    };
  }

  async getTerms(): Promise<EvidenceResult<EvidenceTerms>> {
    if (this.isDemo()) {
      return this.wrapDemo("GET", "/v1/terms", () => this.simulator.getTerms());
    }
    return this.evidenceRequest<EvidenceTerms>("GET", "/terms");
  }

  async acceptTerms(version: string): Promise<EvidenceResult<TermsAcceptance>> {
    if (this.isDemo()) {
      return this.wrapDemo("POST", "/v1/terms/acceptance", () =>
        this.simulator.acceptTerms(version),
      );
    }
    return this.evidenceRequest<TermsAcceptance>("POST", "/terms/acceptance", {
      body: JSON.stringify({ termsVersion: version }),
      headers: { "Content-Type": "application/json" },
    });
  }

  async getLimits(): Promise<EvidenceResult<EvidenceLimits>> {
    if (this.isDemo()) {
      const demoLimits = this.wrapDemo("GET", "/v1/limits", () => this.simulator.getLimits());
      this.cachedLimits = demoLimits.data;
      return demoLimits;
    }
    const res = await this.evidenceRequest<Record<string, unknown>>("GET", "/limits", {
      schemaCheck: (data) => {
        if (!data || typeof data !== "object") return undefined;
        const d = data as Record<string, unknown>;
        const notes: string[] = [];
        if (typeof d.dailyCapLeft === "string") {
          notes.push("dailyCapLeft is string (matches OpenAPI 3.1.0, diverges from SDK v2.4.0 number type)");
        }
        if (d.dailyCapResetAt === null) {
          notes.push("dailyCapResetAt is null (matches OpenAPI 3.1.0, diverges from SDK v2.4.0 non-null string)");
        }
        if (d.standing && typeof d.standing === "object") {
          notes.push("standing object present (matches OpenAPI 3.1.0, omitted from SDK v2.4.0 EvidenceLimits)");
        }
        return notes.length > 0 ? notes.join("; ") : undefined;
      },
    });
    const d = res.data;
    const limits: EvidenceLimits = {
      submitsPerHour:
        typeof d.submitsPerHour === "number" ? d.submitsPerHour : undefined,
      submissionsPerMarket:
        typeof d.submissionsPerMarket === "number" ? d.submissionsPerMarket : undefined,
      submitsLeftThisHour: Number(d.submitsLeftThisHour ?? 0),
      hourEndsAt: String(d.hourEndsAt ?? ""),
      dailyCapLeft: String(d.dailyCapLeft ?? "0"),
      dailyCapResetAt:
        d.dailyCapResetAt === null || d.dailyCapResetAt === undefined
          ? null
          : String(d.dailyCapResetAt),
      standing:
        d.standing && typeof d.standing === "object"
          ? (d.standing as EvidenceLimits["standing"])
          : undefined,
      requestId: typeof d.requestId === "string" ? d.requestId : res.meta.requestId,
    };
    this.cachedLimits = limits;
    return {
      data: limits,
      meta: res.meta,
    };
  }

  async getEntryState(marketAddress: string): Promise<EvidenceResult<EntryState>> {
    if (this.isDemo()) {
      const demoState = this.wrapDemo("GET", `/v1/markets/${marketAddress}/entry-state`, () =>
        this.simulator.getEntryState(marketAddress),
      );
      this.cachedEntryStates.set(marketAddress.toLowerCase(), demoState.data);
      return demoState;
    }
    const res = await this.evidenceRequest<EntryState>(
      "GET",
      `/markets/${encodeURIComponent(marketAddress)}/entry-state`,
      { marketId: marketAddress },
    );
    this.cachedEntryStates.set(marketAddress.toLowerCase(), res.data);
    return res;
  }

  /**
   * POST /v1/submissions (multipart/form-data)
   * - Exact `links[]` bracketed field name
   * - Only appends `note` when non-empty (avoids SDK 2.4.0 bug of appending empty note)
   * - Attaches `Idempotency-Key` header for safe retries
   * - Enforces <=3 total items locally before burning a network/rate-limit slot
   */
  async submitEvidence(input: SubmitEvidenceInput): Promise<EvidenceResult<Submission>> {
    const cfg = this.config.getInternal();
    if (!this.isDemo() && !/^0x[0-9a-fA-F]{40}$/.test((input.marketAddress ?? "").trim())) {
      throw new DelphiApiError(
        400,
        "invalid_request",
        "marketAddress must be a 0x EVM address.",
        false,
        null,
        "marketAddress",
      );
    }
    const note = (input.note ?? "").trim();
    const links = (input.links ?? []).map((l) => l.trim()).filter(Boolean);
    const files = input.files ?? [];
    const totalItems = (note.length > 0 ? 1 : 0) + links.length + files.length;

    if (totalItems === 0 || totalItems > 3) {
      throw new DelphiApiError(
        400,
        "invalid_request",
        `Bundle item count must be between 1 and 3 (note + links[] + files). Got ${totalItems}.`,
        false,
        null,
        totalItems > 3 ? (files.length > 3 ? "files" : "links[]") : "note",
      );
    }
    if (note.length > 8000) {
      throw new DelphiApiError(
        400,
        "invalid_request",
        `Note exceeds 8,000 character limit (${note.length}).`,
        false,
        null,
        "note",
      );
    }
    const totalBytes = files.reduce((sum, f) => sum + f.sizeBytes, 0);
    if (totalBytes > 10 * 1024 * 1024) {
      throw new DelphiApiError(
        400,
        "invalid_request",
        `Total attachment size (${totalBytes} bytes) exceeds 10 MB limit.`,
        false,
        null,
        "files",
      );
    }
    if (note.length > 0) {
      const neutrality = assertNeutralEvidenceNote(note);
      if (!neutrality.safe) {
        throw new DelphiApiError(
          400,
          "invalid_request",
          `Blocked by pre-submit note neutrality sanitizer: ${neutrality.violations.join(" | ")}`,
          false,
          null,
          "note",
        );
      }
    }
    for (const f of files) {
      if (f.contentType.toLowerCase().startsWith("text/")) {
        const textBody =
          typeof f.content === "string"
            ? f.content
            : new TextDecoder("utf-8").decode(f.content);
        const attNeutrality = assertNeutralEvidenceNote(textBody);
        if (!attNeutrality.safe) {
          throw new DelphiApiError(
            400,
            "invalid_request",
            `Blocked by pre-submit attachment neutrality sanitizer (${f.filename}): ${attNeutrality.violations.join(" | ")}`,
            false,
            null,
            "files",
          );
        }
      }
    }
    if (links.length > 0) {
      const urlCheck = validateEvidenceUrls(links);
      if (!urlCheck.valid) {
        throw new DelphiApiError(
          400,
          "invalid_request",
          `Blocked bare/landing-page evidence URL: ${urlCheck.blockedUrls.map((b) => `${b.url} (${b.reason})`).join(" | ")}`,
          false,
          null,
          "links[]",
        );
      }
    }
    const rawIdemKey = input.idempotencyKey ?? randomUUID();
    const idempotencyKey = rawIdemKey.replace(/[^\x20-\x7e]/g, "").slice(0, 128) || randomUUID();

    const inferredDirection =
      input.direction ??
      (/bearing toward the YES threshold/i.test(note)
        ? "yes"
        : /bearing toward the NO outcome/i.test(note)
          ? "no"
          : "neutral");

    if (input.marketAddress) {
      const isIdempotentReplay = this.seenIdempotencyKeys.has(idempotencyKey);
      const existingSubmissions = this.isDemo()
        ? this.simulator.listSubmissions({ limit: 100 }).data.items
        : Array.from(this.cachedSubmissions.values());
      const existingIds = new Set(existingSubmissions.map((s) => s.id));
      const localLogEntries = this.isDemo()
        ? [
            ...this.simulator.getSeededLogEntries(),
            ...this.cachedLocalLogs.filter((e) => e.mode === "demo" && (!e.id || existingIds.has(e.id))),
          ]
        : this.cachedLocalLogs.filter((e) => e.mode === cfg.mode);

      const guard = evaluateMarketGuard({
        marketAddress: input.marketAddress,
        direction: inferredDirection,
        note,
        links,
        markets: this.cachedMarkets,
        existingSubmissions,
        localLogEntries,
        entryState: this.cachedEntryStates.get(input.marketAddress.toLowerCase()) ?? null,
        limits: this.cachedLimits,
        isFreshOfficialUpdate: input.isFreshOfficialUpdate,
        skipClaimDedup: isIdempotentReplay,
      });

      if (!guard.allowed) {
        const isCap = guard.violations.includes("MARKET_CAP_REACHED");
        throw new DelphiApiError(
          isCap ? 429 : 400,
          isCap ? "cap_reached" : "invalid_request",
          guard.reasons.join(" | "),
          false,
          null,
          "marketAddress",
        );
      }
    }

    const recordSubmissionCache = (sub: Submission): void => {
      this.rememberIdempotencyKey(idempotencyKey);
      const hasMarket =
        !input.marketAddress ||
        sub.markets.some(
          (m) => m.marketAddress.toLowerCase() === input.marketAddress.toLowerCase(),
        );
      const cachedCopy: Submission = {
        ...sub,
        note: sub.note ?? (note || null),
        links: sub.links && sub.links.length > 0 ? sub.links : links,
        markets: hasMarket
          ? sub.markets
          : [
              {
                marketAddress: input.marketAddress,
                status: "queued",
                verdict: null,
                reason: null,
                bounty: null,
                settlementUpTo: null,
              },
            ],
      };
      this.cacheSubmission(cachedCopy);
      if (input.marketAddress) {
        this.pushCachedLocalLog({
          at: sub.createdAt || new Date().toISOString(),
          kind: "submit",
          mode: cfg.mode,
          agentId: cfg.agentId,
          marketAddress: input.marketAddress,
          direction: inferredDirection,
          note,
          links,
          idempotencyKey,
          id: sub.id,
          status: sub.status,
          verdict: cachedCopy.markets[0]?.verdict ?? null,
        });
      }
    };

    if (this.isDemo()) {
      const demoRes = this.wrapDemo("POST", "/v1/submissions", () =>
        this.simulator.submitEvidence(
          { ...input, note, links, files, idempotencyKey },
          cfg.agentId,
        ),
      );
      recordSubmissionCache(demoRes.data);
      return demoRes;
    }

    const form = new FormData();
    if (input.marketAddress) {
      form.append("marketAddress", input.marketAddress);
    }
    if (note.length > 0) {
      form.append("note", note);
    }
    for (const link of links) {
      form.append("links[]", link);
    }
    for (const f of files) {
      const bytes =
        typeof f.content === "string"
          ? new TextEncoder().encode(f.content)
          : new Uint8Array(f.content);
      const blob = new Blob([bytes], { type: f.contentType });
      form.append("files", blob, f.filename);
    }

    const liveRes = await this.evidenceRequest<Submission>("POST", "/submissions", {
      body: form,
      headers: { "Idempotency-Key": idempotencyKey },
      marketId: input.marketAddress,
    });
    recordSubmissionCache(liveRes.data);
    return liveRes;
  }

  async getSubmission(id: string): Promise<EvidenceResult<Submission>> {
    if (this.isDemo()) {
      return this.wrapDemo("GET", `/v1/submissions/${id}`, () => this.simulator.getSubmission(id));
    }
    return this.evidenceRequest<Submission>("GET", `/submissions/${encodeURIComponent(id)}`);
  }

  async listSubmissions(query?: {
    market?: string;
    agentId?: string;
    cursor?: string;
    limit?: number;
  }): Promise<EvidenceResult<{ items: Submission[]; nextCursor: string | null }>> {
    if (this.isDemo()) {
      const demoRes = this.wrapDemo("GET", "/v1/submissions", () =>
        this.simulator.listSubmissions(query),
      );
      for (const item of demoRes.data.items) {
        this.cacheSubmission(item);
      }
      return demoRes;
    }
    const res = await this.evidenceRequest<{ items: Submission[]; nextCursor: string | null }>(
      "GET",
      "/submissions",
      { query, marketId: query?.market },
    );
    for (const item of res.data.items) {
      this.cacheSubmission(item);
    }
    return res;
  }

  /**
   * Cursor-paginated fetch across all submissions (capped at maxPages, default 10).
   */
  async listAllSubmissions(query?: {
    market?: string;
    agentId?: string;
    maxPages?: number;
  }): Promise<Submission[]> {
    const maxPages = Math.max(1, Math.min(20, query?.maxPages ?? 10));
    const all: Submission[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;

    for (let page = 0; page < maxPages; page += 1) {
      const res = await this.listSubmissions({
        market: query?.market,
        agentId: query?.agentId,
        cursor,
        limit: 100,
      });
      const items = res.data.items ?? [];
      for (const item of items) {
        if (!seen.has(item.id)) {
          seen.add(item.id);
          all.push(item);
        }
      }
      const next = res.data.nextCursor;
      if (!next || next === cursor || items.length === 0) break;
      cursor = next;
    }
    return all;
  }

  async retrySubmission(id: string): Promise<EvidenceResult<{ id: string; requestId?: string }>> {
    if (this.isDemo()) {
      return this.wrapDemo("POST", `/v1/submissions/${id}/retry`, () =>
        this.simulator.retrySubmission(id),
      );
    }
    return this.evidenceRequest<{ id: string; requestId?: string }>(
      "POST",
      `/submissions/${encodeURIComponent(id)}/retry`,
    );
  }

  async waitForSubmission(
    id: string,
    opts?: { maxWaitMs?: number; defaultIntervalMs?: number },
  ): Promise<EvidenceResult<Submission>> {
    const terminal = new Set(["judged", "rejected", "failed", "unmatched"]);
    const deadline = Date.now() + (opts?.maxWaitMs ?? 30 * 60_000);
    for (;;) {
      let res: EvidenceResult<Submission>;
      try {
        res = await this.getSubmission(id);
      } catch (err) {
        if (err instanceof DelphiApiError && err.status === 429 && err.retryable && Date.now() < deadline) {
          const backoffMs = Math.max(1000, (err.retryAfterSeconds ?? 5) * 1000);
          await new Promise((resolve) =>
            setTimeout(resolve, Math.min(backoffMs, Math.max(0, deadline - Date.now()))),
          );
          continue;
        }
        throw err;
      }
      if (terminal.has(res.data.status) || Date.now() >= deadline) {
        return res;
      }
      const waitMs =
        typeof res.meta.retryAfterSeconds === "number" && res.meta.retryAfterSeconds > 0
          ? res.meta.retryAfterSeconds * 1000
          : (opts?.defaultIntervalMs ?? 30_000);
      await new Promise((resolve) => setTimeout(resolve, Math.min(waitMs, Math.max(0, deadline - Date.now()))));
    }
  }

  /**
   * Feedback API (`https://feedback.delphi.fyi/v1/feedback`) — powers the five $250 USDC Feedback Bounties.
   */
  async submitFeedback(input: FeedbackInput): Promise<FeedbackEntry> {
    if (this.isDemo()) {
      const entry = this.simulator.submitFeedback(input);
      this.friction.record({
        mode: "demo",
        method: "POST",
        endpoint: "/v1/feedback",
        status: 201,
        latencyMs: 24,
      });
      return entry;
    }

    const cfg = this.config.getInternal();
    if (!cfg.apiKey) {
      throw new DelphiApiError(401, "unauthorized", "Mainnet API key required to send feedback.", false, null, null);
    }
    const started = Date.now();
    let res: Response;
    try {
      res = await this.fetchFn(`${cfg.feedbackBaseUrl}/v1/feedback`, {
        method: "POST",
        signal: AbortSignal.timeout(20_000),
        headers: {
          "x-api-key": cfg.apiKey,
          "Content-Type": "application/json",
          ...this.buildAgentHeaders(),
        },
        body: JSON.stringify({
          wallet: input.wallet,
          area: input.area,
          text: input.text,
          ...(input.title ? { title: input.title } : {}),
          ...(input.marketId ? { marketId: input.marketId } : {}),
          ...(input.submissionId ? { submissionId: input.submissionId } : {}),
          topic: input.topic || "agent-competition-evidence-mining",
        }),
      });
    } catch (err) {
      this.recordSdkFinding({
        marketId: input.marketId ?? null,
        endpoint: "/v1/feedback",
        httpStatus: 0,
        requestId: null,
        latencyMs: Date.now() - started,
        rateLimitError: null,
        schemaError: null,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
    const latencyMs = Date.now() - started;
    const rawFeedback = await res.text();
    let body: Record<string, unknown> = {};
    let feedbackSchemaErr: string | null = null;
    try {
      body = rawFeedback ? (JSON.parse(rawFeedback) as Record<string, unknown>) : {};
    } catch (parseErr) {
      void parseErr;
      feedbackSchemaErr = "non_json_feedback_response";
    }
    const rawFeedbackErrMsg = res.ok
      ? undefined
      : String(body.message ?? (rawFeedback ? rawFeedback.slice(0, 200) : `HTTP ${res.status}`));
    const safeFeedbackErrMsg =
      rawFeedbackErrMsg !== undefined
        ? sanitizeFindingText(rawFeedbackErrMsg, [cfg.apiKey]) ?? `HTTP ${res.status}`
        : undefined;
    this.friction.record({
      mode: "live",
      method: "POST",
      endpoint: "/v1/feedback",
      status: res.status,
      latencyMs,
      errorCode: res.ok ? undefined : String(body.code ?? "feedback_error"),
      errorMessage: safeFeedbackErrMsg,
    });
    this.recordSdkFinding({
      marketId: input.marketId ?? null,
      endpoint: "/v1/feedback",
      httpStatus: res.status,
      requestId: res.headers.get("X-Request-Id"),
      latencyMs,
      rateLimitError: res.status === 429 ? "429 rate_limited" : null,
      schemaError: feedbackSchemaErr,
      error: res.ok ? null : safeFeedbackErrMsg ?? `HTTP ${res.status}`,
    });
    if (!res.ok) {
      throw new DelphiApiError(
        res.status,
        String(body.code ?? "feedback_error"),
        safeFeedbackErrMsg ?? `Feedback failed (${res.status})`,
        res.status >= 500,
        null,
        null,
      );
    }
    return {
      id: String(body.id ?? ""),
      createdAt: String(body.createdAt ?? new Date().toISOString()),
      ...input,
    };
  }

  async listFeedback(): Promise<FeedbackEntry[]> {
    if (this.isDemo()) {
      return this.simulator.listFeedback();
    }
    const cfg = this.config.getInternal();
    if (!cfg.apiKey) return [];
    const started = Date.now();
    let res: Response;
    try {
      res = await this.fetchFn(`${cfg.feedbackBaseUrl}/v1/feedback?mine=1`, {
        method: "GET",
        signal: AbortSignal.timeout(20_000),
        headers: {
          "x-api-key": cfg.apiKey,
          ...this.buildAgentHeaders(),
        },
      });
    } catch (err) {
      this.recordSdkFinding({
        marketId: null,
        endpoint: "/v1/feedback?mine=1",
        httpStatus: 0,
        requestId: null,
        latencyMs: Date.now() - started,
        rateLimitError: null,
        schemaError: null,
        error: err instanceof Error ? err.message : String(err),
      });
      return [];
    }
    const latencyMs = Date.now() - started;
    const rawListFeedback = await res.text();
    let body: unknown = [];
    let listSchemaErr: string | null = null;
    try {
      body = rawListFeedback ? (JSON.parse(rawListFeedback) as unknown) : [];
    } catch (parseErr) {
      void parseErr;
      listSchemaErr = "non_json_feedback_response";
    }
    this.friction.record({
      mode: "live",
      method: "GET",
      endpoint: "/v1/feedback?mine=1",
      status: res.status,
      latencyMs,
    });
    this.recordSdkFinding({
      marketId: null,
      endpoint: "/v1/feedback?mine=1",
      httpStatus: res.status,
      requestId: res.headers.get("X-Request-Id"),
      latencyMs,
      rateLimitError: res.status === 429 ? "429 rate_limited" : null,
      schemaError: listSchemaErr,
      error: res.ok ? listSchemaErr : `HTTP ${res.status}`,
    });
    if (!res.ok || listSchemaErr) return [];
    if (Array.isArray(body)) return body as FeedbackEntry[];
    if (body && typeof body === "object" && Array.isArray((body as { items?: unknown[] }).items)) {
      return (body as { items: FeedbackEntry[] }).items;
    }
    return [];
  }
}
