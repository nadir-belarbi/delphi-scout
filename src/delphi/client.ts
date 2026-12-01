import { randomUUID } from "node:crypto";
import { resolveProjectPath, type ConfigStore } from "../config.js";
import type { FrictionLogger } from "../telemetry/frictionLogger.js";
import { SdkFindingsLogger, type SdkFindingInput } from "../telemetry/sdkFindingsLogger.js";
import type {
  CompetitionMarket,
  EntryState,
  EvidenceLimits,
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

/**
 * Normalizes a `/markets.json` or `/markets` record into our unified CompetitionMarket schema.
 * Handles both fractional odds (0.42) and percentage odds (42), plus array vs `{ markets }` wrappers.
 */
export function normalizeCompetitionMarket(raw: Record<string, unknown>): CompetitionMarket | null {
  const address = String(raw.address ?? raw.id ?? "").trim();
  if (!address) return null;

  const metadata = (raw.metadata as Record<string, unknown> | undefined) ?? undefined;
  const question = String(raw.question ?? metadata?.question ?? "").trim();
  if (!question) return null;

  const rawOdds = (raw.odds as { yes?: number; no?: number } | undefined) ?? undefined;
  const spotProbs = Array.isArray(raw.spotImpliedProbabilities)
    ? (raw.spotImpliedProbabilities as number[])
    : undefined;

  let yes = 0.5;
  if (rawOdds && typeof rawOdds.yes === "number" && Number.isFinite(rawOdds.yes)) {
    yes = rawOdds.yes > 1 ? rawOdds.yes / 100 : rawOdds.yes;
  } else if (spotProbs && typeof spotProbs[0] === "number" && Number.isFinite(spotProbs[0])) {
    yes = spotProbs[0] > 1 ? spotProbs[0] / 100 : spotProbs[0];
  }
  yes = Math.max(0, Math.min(1, yes));

  let no = Number((1 - yes).toFixed(4));
  if (rawOdds && typeof rawOdds.no === "number" && Number.isFinite(rawOdds.no)) {
    no = rawOdds.no > 1 ? rawOdds.no / 100 : rawOdds.no;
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
  const evidenceCutoffAt = Number.isFinite(rawCutoffMs)
    ? String(raw.evidenceCutoffAt)
    : Number.isFinite(closeMs)
      ? new Date(closeMs - 24 * 3600_000).toISOString()
      : new Date(Date.now() + 72 * 3600_000).toISOString();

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

  const rewardPots = raw.rewardPots as { judgment?: number; settlement?: number } | undefined;

  return {
    address,
    appMarketId: typeof raw.appMarketId === "string" ? raw.appMarketId : undefined,
    marketUrl: typeof raw.marketUrl === "string" ? raw.marketUrl : undefined,
    question,
    category: String(raw.category ?? "miscellaneous"),
    status: String(raw.status ?? "open"),
    odds: { yes, no },
    closeAt,
    evidenceCutoffAt,
    resolutionCriteria,
    dataSources,
    judgmentPotUsdc:
      typeof raw.judgmentPotUsdc === "number"
        ? raw.judgmentPotUsdc
        : typeof rewardPots?.judgment === "number"
          ? rewardPots.judgment
          : 20,
    settlementPotUsdc:
      typeof raw.settlementPotUsdc === "number"
        ? raw.settlementPotUsdc
        : typeof rewardPots?.settlement === "number"
          ? rewardPots.settlement
          : 30,
    isCompetitionMarket: raw.isCompetitionMarket !== false,
  };
}

export class DelphiScoutClient {
  public readonly simulator: DemoDelphiSimulator;
  private readonly fetchFn: typeof fetch;
  private readonly sdkFindings: SdkFindingsLogger | null;

  constructor(
    private readonly config: ConfigStore,
    private readonly friction: FrictionLogger,
    options?: {
      fetch?: typeof fetch;
      simulator?: DemoDelphiSimulator;
      sdkFindings?: SdkFindingsLogger;
    },
  ) {
    this.fetchFn = options?.fetch ?? ((...a) => fetch(...a));
    this.simulator = options?.simulator ?? new DemoDelphiSimulator();
    this.sdkFindings =
      options?.sdkFindings ??
      (options?.fetch
        ? null
        : new SdkFindingsLogger(
            resolveProjectPath(process.env.DELPHI_SDK_FINDINGS_LOG || "logs/sdk-findings.jsonl"),
          ));
  }

  private recordSdkFinding(input: SdkFindingInput): void {
    this.sdkFindings?.log(input);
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
    let res: Response;
    try {
      res = await this.fetchFn(url.toString(), {
        method,
        body: opts?.body,
        signal: AbortSignal.timeout(20_000),
        headers: {
          Authorization: `Bearer ${cfg.apiKey}`,
          Accept: "application/json",
          ...this.buildAgentHeaders(),
          ...opts?.headers,
        },
      });
    } catch (err) {
      this.recordSdkFinding({
        marketId: opts?.marketId ?? null,
        endpoint: path,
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
    try {
      json = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : undefined;
    } catch {
      // non-JSON response
    }

    if (!res.ok) {
      const errObj = (json?.error as Record<string, unknown> | undefined) ?? undefined;
      const code = String(errObj?.code ?? "server_error");
      const message = String(
        errObj?.message ?? `Evidence API failed (${res.status}): ${rawText.slice(0, 200)}`,
      );
      const retryable =
        typeof errObj?.retryable === "boolean" ? errObj.retryable : res.status >= 500;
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
        errorMessage: message,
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
        rawText.trim().length > 0 && !json ? "non_json_error_response" : null;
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
        message,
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

    this.recordSdkFinding({
      marketId: opts?.marketId ?? null,
      endpoint: path,
      httpStatus: res.status,
      requestId: meta.requestId ?? null,
      latencyMs,
      rateLimitError:
        rlRemaining !== undefined && rlRemaining === 0 ? "RateLimit-Remaining=0" : null,
      schemaError:
        schemaEdgeCase ?? (rawText.trim().length > 0 && !json ? "non_json_ok_response" : null),
      error: null,
    });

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
    const res = await this.fetchFn(url, {
      method: "GET",
      signal: AbortSignal.timeout(15_000),
      headers: { Accept: "application/json", ...this.buildAgentHeaders() },
    });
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

    const body = (await res.json()) as unknown;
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
      return { markets: normalized, source: "competition-markets-json" };
    }

    // Before 17:00 UTC opening, competition.delphi.fyi/markets.json returns [].
    // Optionally inspect Mainnet open markets (marked isCompetitionMarket: false) for preview if key exists.
    if (cfg.apiKey) {
      try {
        const restStart = Date.now();
        const restRes = await this.fetchFn(`${cfg.delphiApiBaseUrl}/markets?status=open&limit=25`, {
          method: "GET",
          headers: {
            "X-API-Key": cfg.apiKey,
            Accept: "application/json",
          },
        });
        const restLatency = Date.now() - restStart;
        if (restRes.ok) {
          const restJson = (await restRes.json()) as { markets?: Record<string, unknown>[] };
          const fallbackMarkets = (restJson.markets ?? [])
            .map((raw) => normalizeCompetitionMarket({ ...raw, isCompetitionMarket: false }))
            .filter((m): m is CompetitionMarket => m !== null);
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
            note: "competition.delphi.fyi/markets.json is currently empty (pre-opening window). Showing Mainnet non-competition markets for inspection only — wait for 17:00 UTC competition markets to submit for leaderboard rank.",
          };
        }
      } catch {
        // Return empty cleanly
      }
    }

    return {
      markets: [],
      source: "competition-markets-json",
      note: "competition.delphi.fyi/markets.json currently returned 0 markets (competition opens 25 Nov 2026 at 17:00 UTC / 18:00 CET).",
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
      return this.wrapDemo("GET", "/v1/limits", () => this.simulator.getLimits());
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
    return {
      data: {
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
      },
      meta: res.meta,
    };
  }

  async getEntryState(marketAddress: string): Promise<EvidenceResult<EntryState>> {
    if (this.isDemo()) {
      return this.wrapDemo("GET", `/v1/markets/${marketAddress}/entry-state`, () =>
        this.simulator.getEntryState(marketAddress),
      );
    }
    return this.evidenceRequest<EntryState>(
      "GET",
      `/markets/${encodeURIComponent(marketAddress)}/entry-state`,
      { marketId: marketAddress },
    );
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
    const rawIdemKey = input.idempotencyKey ?? randomUUID();
    const idempotencyKey = rawIdemKey.replace(/[^\x20-\x7e]/g, "").slice(0, 128) || randomUUID();

    if (this.isDemo()) {
      return this.wrapDemo("POST", "/v1/submissions", () =>
        this.simulator.submitEvidence(
          { ...input, note, links, files, idempotencyKey },
          cfg.agentId,
        ),
      );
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

    return this.evidenceRequest<Submission>("POST", "/submissions", {
      body: form,
      headers: { "Idempotency-Key": idempotencyKey },
      marketId: input.marketAddress,
    });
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
      return this.wrapDemo("GET", "/v1/submissions", () => this.simulator.listSubmissions(query));
    }
    return this.evidenceRequest<{ items: Submission[]; nextCursor: string | null }>(
      "GET",
      "/submissions",
      { query, marketId: query?.market },
    );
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
      const waitMs = (res.meta.retryAfterSeconds ?? 0) * 1000 || (opts?.defaultIntervalMs ?? 30_000);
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
    const res = await this.fetchFn(`${cfg.feedbackBaseUrl}/v1/feedback`, {
      method: "POST",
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
    const latencyMs = Date.now() - started;
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    this.friction.record({
      mode: "live",
      method: "POST",
      endpoint: "/v1/feedback",
      status: res.status,
      latencyMs,
      errorCode: res.ok ? undefined : String(body.code ?? "feedback_error"),
      errorMessage: res.ok ? undefined : String(body.message ?? JSON.stringify(body)),
    });
    this.recordSdkFinding({
      marketId: input.marketId ?? null,
      endpoint: "/v1/feedback",
      httpStatus: res.status,
      requestId: res.headers.get("X-Request-Id"),
      latencyMs,
      rateLimitError: res.status === 429 ? "429 rate_limited" : null,
      schemaError: null,
      error: res.ok ? null : String(body.message ?? `HTTP ${res.status}`),
    });
    if (!res.ok) {
      throw new DelphiApiError(
        res.status,
        String(body.code ?? "feedback_error"),
        String(body.message ?? `Feedback failed (${res.status})`),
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
    const res = await this.fetchFn(`${cfg.feedbackBaseUrl}/v1/feedback?mine=1`, {
      method: "GET",
      headers: {
        "x-api-key": cfg.apiKey,
        ...this.buildAgentHeaders(),
      },
    });
    const latencyMs = Date.now() - started;
    const body = (await res.json().catch(() => [])) as unknown;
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
      schemaError: null,
      error: res.ok ? null : `HTTP ${res.status}`,
    });
    if (!res.ok) return [];
    if (Array.isArray(body)) return body as FeedbackEntry[];
    if (body && typeof body === "object" && Array.isArray((body as { items?: unknown[] }).items)) {
      return (body as { items: FeedbackEntry[] }).items;
    }
    return [];
  }
}
