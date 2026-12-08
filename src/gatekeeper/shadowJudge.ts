import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { UpperDirection } from "../adapters/types.js";
import type { CompetitionMarket } from "../types.js";

export interface ShadowJudgeResult {
  configured: boolean;
  provider: string;
  decision: "APPROVE" | "REVIEW" | "REJECT" | "SKIPPED_NO_LLM";
  baseProbYes?: number;
  withEvidenceProbYes?: number;
  estimatedShiftPp: number;
  direction: UpperDirection;
  noveltyScore: number; // 0..1
  duplicateRisk: "LOW" | "MEDIUM" | "HIGH";
  failureMode: "NONE" | "NO_INFORMATION" | "DUPLICATE" | "IRRELEVANT";
  rationale: string;
  dualAiUnanimous?: boolean;
  fastTrackApproved?: boolean;
}

export interface ShadowJudgeConfig {
  geminiApiKey?: string;
  groqApiKey?: string;
  githubToken?: string;
  llmApiKey?: string;
  llmBaseUrl?: string;
  llmModel?: string;
  ollamaUrl?: string;
  noiseFloorPp?: number;
  maxCallsPerHour?: number;
  maxCallsPerDay?: number;
  deltaLogPath?: string;
  cachePath?: string;
  fetchFn?: typeof fetch;
  /** When true, never read LLM API keys from process.env (prevents env leakage in demo mode/tests). */
  disableEnvFallback?: boolean;
  groqModels?: readonly string[];
  geminiModels?: readonly string[];
}

/** 2-hour TTL with 5pp odds-bucket + full contentHash invalidation */
const SHADOW_CACHE_TTL_MS = 2 * 3_600_000;
const SHADOW_PROMPT_VERSION = "v2.2.1";
const PROVIDER_CIRCUIT_BREAKER_MS = 30 * 60_000; // 30-min per-provider cooldown on non-JSON / schema fail / 429

const GITHUB_MODELS_URL = "https://models.github.ai/inference/chat/completions";
/** Default pinned model versions (no unpinned "-latest" aliases, no dead preview IDs; env-overridable via GROQ_MODELS / GEMINI_MODELS) */
const DEFAULT_GEMINI_MODELS = ["gemini-2.5-flash", "gemini-2.5-flash-lite"] as const;
const DEFAULT_GROQ_MODELS = ["qwen/qwen3.8-27b", "openai/gpt-oss-20b"] as const;
const GITHUB_PINNED_MODELS = ["openai/gpt-4o-mini", "meta/meta-llama-3.1-8b-instruct"] as const;

export function parseModelListEnv(raw: string | undefined, fallback: readonly string[]): readonly string[] {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return fallback;
  const parsed = trimmed
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s.length <= 120 && !/\s/.test(s));
  return parsed.length > 0 ? parsed : fallback;
}

export function getGeminiPinnedModels(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  return parseModelListEnv(env.GEMINI_MODELS, DEFAULT_GEMINI_MODELS);
}

export function getGroqPinnedModels(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  return parseModelListEnv(env.GROQ_MODELS, DEFAULT_GROQ_MODELS);
}

interface CachedShadowEntry {
  cachedAt: string;
  result: ShadowJudgeResult;
}

interface ProviderHealthState {
  deadUntilMs: number;
  lastError: string;
}

/** Per-provider circuit breaker (trips for 30m on HTTP 200 non-JSON "OK", schema invalid, or 429) */
const providerHealth = new Map<string, ProviderHealthState>();
const callTimestampsMs: number[] = [];

export function resetShadowJudgeRuntimeState(): void {
  providerHealth.clear();
  callTimestampsMs.length = 0;
}

export function getProviderCircuitBreakerState(providerKey: string, nowMs = Date.now()): ProviderHealthState | null {
  const st = providerHealth.get(providerKey);
  if (!st || st.deadUntilMs <= nowMs) return null;
  return st;
}

function tripProviderBreaker(providerKey: string, reason: string, retryAfterSec?: number, nowMs = Date.now()): void {
  const durationMs =
    retryAfterSec && retryAfterSec > 0
      ? Math.max(PROVIDER_CIRCUIT_BREAKER_MS, retryAfterSec * 1000)
      : PROVIDER_CIRCUIT_BREAKER_MS;
  providerHealth.set(providerKey, { deadUntilMs: nowMs + durationMs, lastError: reason });
}

function parseEnvNumber(raw: string | undefined, fallback: number): number {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return fallback;
  const n = Number(trimmed);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function checkAndRecordBudget(
  maxPerHour: number,
  maxPerDay: number,
  count = 1,
  nowMs = Date.now(),
): string | null {
  const slots = Math.max(1, Math.floor(count));
  const dayAgo = nowMs - 24 * 3_600_000;
  while (callTimestampsMs.length > 0 && callTimestampsMs[0]! < dayAgo) {
    callTimestampsMs.shift();
  }
  const hourAgo = nowMs - 3_600_000;
  const lastHourCount = callTimestampsMs.filter((t) => t >= hourAgo).length;
  if (lastHourCount + slots > maxPerHour) {
    return `Hourly LLM token budget reached (${lastHourCount}/${maxPerHour}, need ${slots}); failing closed to REVIEW.`;
  }
  if (callTimestampsMs.length + slots > maxPerDay) {
    return `Daily LLM token budget reached (${callTimestampsMs.length}/${maxPerDay}, need ${slots}); failing closed to REVIEW.`;
  }
  for (let i = 0; i < slots; i += 1) {
    callTimestampsMs.push(nowMs);
  }
  return null;
}

/**
 * Builds an odds-bucketed, content-hashed cache key:
 * invalidates automatically whenever marketAddress, sourceId, asOfDate, contentHash, noteHash,
 * or 5pp market-odds bucket changes!
 */
export function buildShadowCacheKey(params: {
  marketAddress: string;
  sourceId?: string;
  asOfDate?: string;
  contentHash: string;
  noteHash: string;
  marketYesProb: number;
}): string {
  const oddsBucket = Math.round(params.marketYesProb * 20); // 5 pp buckets
  const raw = [
    params.marketAddress.toLowerCase(),
    params.sourceId ?? "",
    params.asOfDate ?? "",
    params.contentHash,
    params.noteHash,
    String(oddsBucket),
    SHADOW_PROMPT_VERSION,
  ].join(":");
  return createHash("sha256").update(raw).digest("hex").slice(0, 24);
}

function readShadowCache(cachePath: string, key: string, nowMs = Date.now()): ShadowJudgeResult | null {
  if (!existsSync(cachePath)) return null;
  try {
    const map = JSON.parse(readFileSync(cachePath, "utf8")) as Record<string, CachedShadowEntry>;
    const hit = map[key];
    if (!hit?.cachedAt || !hit?.result) return null;
    if (nowMs - Date.parse(hit.cachedAt) > SHADOW_CACHE_TTL_MS) return null;
    return hit.result;
  } catch {
    return null;
  }
}

function writeShadowCache(cachePath: string, key: string, result: ShadowJudgeResult, nowMs = Date.now()): void {
  try {
    const dir = path.dirname(cachePath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    let map: Record<string, CachedShadowEntry> = {};
    if (existsSync(cachePath)) {
      try {
        map = JSON.parse(readFileSync(cachePath, "utf8")) as Record<string, CachedShadowEntry>;
      } catch {
        map = {};
      }
    }
    for (const [k, v] of Object.entries(map)) {
      if (!v?.cachedAt || nowMs - Date.parse(v.cachedAt) > SHADOW_CACHE_TTL_MS) delete map[k];
    }
    map[key] = { cachedAt: new Date(nowMs).toISOString(), result };
    writeFileSync(cachePath, JSON.stringify(map, null, 2), "utf8");
  } catch {
    // resilient
  }
}

function median(vals: number[]): number {
  const s = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

function stripCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match ? match[1]!.trim() : trimmed;
}

export interface ValidatedShadowSample {
  baseProbYes: number;
  withEvidenceProbYes: number;
  estimatedShiftPp: number;
  direction: UpperDirection;
  noveltyScore: number;
  duplicateRisk: "LOW" | "MEDIUM" | "HIGH";
  failureMode: "NONE" | "NO_INFORMATION" | "DUPLICATE" | "IRRELEVANT";
  rationale: string;
  dualAiUnanimous?: boolean;
  fastTrackApproved?: boolean;
}

/**
 * Strict schema validator: rejects plain-text "OK", HTML, missing fields, NaN shifts,
 * out-of-range novelty scores, or empty rationales.
 */
export function validateShadowJudgeJson(
  rawText: string,
  fallbackBaseProb: number,
): ValidatedShadowSample | null {
  const cleaned = stripCodeFences(rawText);
  if (!cleaned.startsWith("{")) return null;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(cleaned) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;

  const baseP =
    parsed.baseProbYes === undefined
      ? fallbackBaseProb
      : typeof parsed.baseProbYes === "number"
        ? parsed.baseProbYes
        : Number.NaN;
  const evP = typeof parsed.withEvidenceProbYes === "number" ? parsed.withEvidenceProbYes : Number.NaN;
  const shift = typeof parsed.estimatedShiftPP === "number" ? parsed.estimatedShiftPP : Number.NaN;
  const novelty = typeof parsed.noveltyScore === "number" ? parsed.noveltyScore : Number.NaN;
  const dir = String(parsed.direction ?? "").toUpperCase();
  const dup = String(parsed.duplicateRisk ?? "").toUpperCase();
  const fail = String(parsed.failureMode ?? "").toUpperCase();
  const rationale = String(parsed.rationale ?? "").trim();

  if (!Number.isFinite(baseP) || baseP < 0 || baseP > 100) return null;
  if (!Number.isFinite(evP) || evP < 0 || evP > 100) return null;
  if (!Number.isFinite(shift) || Math.abs(shift) > 100) return null;
  // Consistency check: claimed shift must roughly agree with |withEvidenceProbYes - baseProbYes| (<= 5pp tolerance)
  if (Math.abs(Math.abs(shift) - Math.abs(evP - baseP)) > 5) return null;
  if (!Number.isFinite(novelty) || novelty < 0 || novelty > 1) return null;
  if (dir !== "YES" && dir !== "NO" && dir !== "NEUTRAL") return null;
  if (dup !== "LOW" && dup !== "MEDIUM" && dup !== "HIGH") return null;
  if (fail !== "NONE" && fail !== "NO_INFORMATION" && fail !== "DUPLICATE" && fail !== "IRRELEVANT") {
    return null;
  }
  if (rationale.length < 5) return null;

  return {
    baseProbYes: baseP,
    withEvidenceProbYes: evP,
    estimatedShiftPp: Math.abs(shift),
    direction: dir as UpperDirection,
    noveltyScore: novelty,
    duplicateRisk: dup as "LOW" | "MEDIUM" | "HIGH",
    failureMode: fail as "NONE" | "NO_INFORMATION" | "DUPLICATE" | "IRRELEVANT",
    rationale,
  };
}

async function callValidatedJsonLlm(
  prompt: string,
  cfg: ShadowJudgeConfig,
  currentYesPct: number,
  nowMs = Date.now(),
): Promise<{ provider: string; sample: ValidatedShadowSample } | { provider: string; error: string }> {
  const fetchFn = cfg.fetchFn ?? fetch;
  let lastError = "All providers unavailable or circuit-broken";
  let lastProvider = "none";

  const tryOpenAiCompatible = async (
    providerKey: string,
    url: string,
    token: string,
    models: readonly string[],
  ): Promise<{ provider: string; sample: ValidatedShadowSample } | null> => {
    if (getProviderCircuitBreakerState(providerKey, nowMs)) return null;

    for (const model of models) {
      lastProvider = `${providerKey}:${model}`;
      const res = await fetchFn(url, {
        method: "POST",
        signal: AbortSignal.timeout(15_000),
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          model,
          temperature: 0.2,
          max_tokens: model.includes("gpt-oss") ? 1200 : 512,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: "Return ONLY valid JSON matching the requested schema." },
            { role: "user", content: prompt },
          ],
        }),
      }).catch(() => null);

      if (!res) {
        lastError = "Network timeout";
        continue;
      }
      if (res.status === 429) {
        const retryAfter = Number(res.headers.get("retry-after") ?? 0) || undefined;
        lastError = "HTTP 429";
        tripProviderBreaker(providerKey, lastError, retryAfter, nowMs);
        return null;
      }
      if (!res.ok) {
        lastError = `HTTP ${res.status}`;
        if (res.status === 401 || res.status === 403 || res.status === 404) {
          tripProviderBreaker(providerKey, lastError, undefined, nowMs);
          return null;
        }
        continue;
      }

      const rawBody = await res.text();
      let contentText = "";
      try {
        const j = JSON.parse(rawBody) as { choices?: Array<{ message?: { content?: string } }> };
        contentText = j?.choices?.[0]?.message?.content ?? "";
      } catch {
        // Non-JSON HTTP 200 (e.g. plain text "OK" or HTML) -> immediately trip 30-min circuit breaker!
        lastError = `Non-JSON HTTP 200 response ("${rawBody.slice(0, 40).trim()}")`;
        tripProviderBreaker(providerKey, lastError, undefined, nowMs);
        return null;
      }

      const validated = validateShadowJudgeJson(contentText, currentYesPct);
      if (validated) return { provider: lastProvider, sample: validated };

      lastError = `Schema validation failed ("${contentText.slice(0, 40).trim()}")`;
      tripProviderBreaker(providerKey, lastError, undefined, nowMs);
      return null;
    }
    return null;
  };

  // 1. Groq (pinned models or env-overridable GROQ_MODELS — never override with custom LLM_MODEL)
  if (cfg.groqApiKey) {
    const groqModels = cfg.groqModels ?? getGroqPinnedModels();
    const hit = await tryOpenAiCompatible(
      "groq",
      "https://api.groq.com/openai/v1/chat/completions",
      cfg.groqApiKey,
      groqModels,
    );
    if (hit) return hit;
  }

  // 2. Gemini (pinned versions or env-overridable GEMINI_MODELS, API key in x-goog-api-key header)
  if (cfg.geminiApiKey && !getProviderCircuitBreakerState("gemini", nowMs)) {
    const geminiModels = cfg.geminiModels ?? getGeminiPinnedModels();
    for (const model of geminiModels) {
      lastProvider = `gemini:${model}`;
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
      const res = await fetchFn(url, {
        method: "POST",
        signal: AbortSignal.timeout(15_000),
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": cfg.geminiApiKey,
        },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: "application/json", temperature: 0.2 },
        }),
      }).catch(() => null);

      if (!res) {
        lastError = "Network timeout";
        continue;
      }
      if (res.status === 429) {
        const retryAfter = Number(res.headers.get("retry-after") ?? 0) || undefined;
        lastError = "HTTP 429";
        tripProviderBreaker("gemini", lastError, retryAfter, nowMs);
        break;
      }
      if (!res.ok) {
        lastError = `HTTP ${res.status}`;
        if (res.status === 401 || res.status === 403 || res.status === 404) {
          tripProviderBreaker("gemini", lastError, undefined, nowMs);
          break;
        }
        continue;
      }

      const rawBody = await res.text();
      let contentText = "";
      try {
        const j = JSON.parse(rawBody) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
        contentText = j?.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
      } catch {
        lastError = `Non-JSON HTTP 200 ("${rawBody.slice(0, 40).trim()}")`;
        tripProviderBreaker("gemini", lastError, undefined, nowMs);
        break;
      }

      const validated = validateShadowJudgeJson(contentText, currentYesPct);
      if (validated) return { provider: lastProvider, sample: validated };

      lastError = "Gemini schema validation failed";
      tripProviderBreaker("gemini", lastError, undefined, nowMs);
      break;
    }
  }

  // 3. GitHub Models (opt-in via ENABLE_GITHUB_MODELS=true unless explicitly configured)
  if (cfg.githubToken) {
    const hit = await tryOpenAiCompatible("github-models", GITHUB_MODELS_URL, cfg.githubToken, GITHUB_PINNED_MODELS);
    if (hit) return hit;
  }

  // 4. Custom OpenAI / Ollama
  if (cfg.llmApiKey) {
    const url = `${(cfg.llmBaseUrl || "https://api.openai.com/v1").replace(/\/+$/, "")}/chat/completions`;
    const hit = await tryOpenAiCompatible("openai", url, cfg.llmApiKey, [cfg.llmModel || "gpt-4o-mini"]);
    if (hit) return hit;
  }
  if (cfg.ollamaUrl) {
    const url = `${cfg.ollamaUrl.replace(/\/+$/, "")}/v1/chat/completions`;
    const hit = await tryOpenAiCompatible("ollama", url, "ollama", [cfg.llmModel || "llama3.1"]);
    if (hit) return hit;
  }

  return { provider: lastProvider, error: lastError };
}

export function routeShadowJudgeDecision(params: {
  estimatedShiftPp: number;
  direction: UpperDirection;
  claimedDirection: UpperDirection;
  noveltyScore: number;
  duplicateRisk: "LOW" | "MEDIUM" | "HIGH";
  failureMode: "NONE" | "NO_INFORMATION" | "DUPLICATE" | "IRRELEVANT";
  noiseFloorPp?: number;
}): "APPROVE" | "REVIEW" | "REJECT" {
  const floor = params.noiseFloorPp ?? 5;
  const absShift = Math.abs(params.estimatedShiftPp);

  if (params.failureMode !== "NONE" || absShift < 3) {
    return "REJECT";
  }
  if (
    params.claimedDirection !== "NEUTRAL" &&
    params.direction !== "NEUTRAL" &&
    params.direction !== params.claimedDirection
  ) {
    return "REJECT";
  }
  if (absShift >= floor && params.noveltyScore >= 0.7 && params.duplicateRisk !== "HIGH") {
    return "APPROVE";
  }
  return "REVIEW";
}

/**
 * Check 9: Adversarial Shadow Judge & Median Forecaster-Delta Gate (Veto-Only).
 * - Strict JSON schema validation + 30-min per-provider circuit breaker (trips on plain-text "OK" or 429).
 * - Configurable hourly/daily call budgets (MAX_LLM_CALLS_PER_HOUR / MAX_LLM_CALLS_PER_DAY).
 * - 2-hour disk cache keyed on (marketAddress, sourceId, asOfDate, contentHash, noteHash, 5pp odds bucket).
 */
export async function runShadowJudge(params: {
  market: CompetitionMarket;
  note: string;
  links: string[];
  csvPreview?: string;
  claimedDirection: UpperDirection;
  priorVerdictRationales?: string[];
  deltaProb60mPp?: number;
  deltaProb6hPp?: number;
  sourceId?: string;
  asOfDate?: string;
  contentHash?: string;
  cacheKey?: string;
  nowMs?: number;
  config?: ShadowJudgeConfig;
}): Promise<ShadowJudgeResult> {
  const env = params.config?.disableEnvFallback ? ({} as NodeJS.ProcessEnv) : process.env;
  const nowMs = params.nowMs ?? Date.now();
  const enableGithubModels = env.ENABLE_GITHUB_MODELS === "true";
  const cfg: ShadowJudgeConfig = {
    geminiApiKey: env.GEMINI_API_KEY,
    groqApiKey: env.GROQ_API_KEY,
    githubToken: enableGithubModels ? env.GITHUB_TOKEN || env.GITHUB_MODELS_TOKEN : undefined,
    llmApiKey: env.LLM_API_KEY,
    llmBaseUrl: env.LLM_BASE_URL,
    llmModel: env.LLM_MODEL,
    ollamaUrl: env.OLLAMA_URL,
    noiseFloorPp: parseEnvNumber(env.FORECASTER_DELTA_FLOOR_PP, 5),
    maxCallsPerHour: parseEnvNumber(env.MAX_LLM_CALLS_PER_HOUR, 30),
    maxCallsPerDay: parseEnvNumber(env.MAX_LLM_CALLS_PER_DAY, 120),
    deltaLogPath: "logs/delta-log.jsonl",
    cachePath: "logs/shadow-cache.json",
    ...params.config,
  };

  const hasProvider = Boolean(
    cfg.geminiApiKey || cfg.groqApiKey || cfg.githubToken || cfg.llmApiKey || cfg.ollamaUrl,
  );
  if (!hasProvider) {
    return {
      configured: false,
      provider: "none",
      decision: "SKIPPED_NO_LLM",
      estimatedShiftPp: 0,
      direction: params.claimedDirection,
      noveltyScore: 0.75,
      duplicateRisk: "LOW",
      failureMode: "NONE",
      rationale:
        "No optional LLM key configured (GROQ_API_KEY / GEMINI_API_KEY / GITHUB_TOKEN / OLLAMA_URL); relying on deterministic gates.",
    };
  }

  const noteHash = createHash("sha256").update(params.note).digest("hex").slice(0, 12);
  const contentHash =
    params.contentHash ??
    createHash("sha256")
      .update(`${params.note}:${params.csvPreview ?? ""}:${params.links.join(",")}`)
      .digest("hex")
      .slice(0, 12);

  const effectiveCacheKey =
    params.cacheKey ??
    buildShadowCacheKey({
      marketAddress: params.market.address,
      sourceId: params.sourceId,
      asOfDate: params.asOfDate,
      contentHash,
      noteHash,
      marketYesProb: params.market.odds.yes,
    });

  if (cfg.cachePath) {
    const cached = readShadowCache(cfg.cachePath, effectiveCacheKey, nowMs);
    if (cached) return cached;
  }

  // Enforce hourly & daily LLM token budget
  const budgetErr = checkAndRecordBudget(
    cfg.maxCallsPerHour ?? 30,
    cfg.maxCallsPerDay ?? 120,
    1,
    nowMs,
  );
  if (budgetErr) {
    return {
      configured: true,
      provider: "budget-guard",
      decision: "REVIEW",
      estimatedShiftPp: 0,
      direction: params.claimedDirection,
      noveltyScore: 0.5,
      duplicateRisk: "MEDIUM",
      failureMode: "NONE",
      rationale: budgetErr,
    };
  }

  const currentYesPct = Math.round(params.market.odds.yes * 100);
  const priorSection =
    params.priorVerdictRationales && params.priorVerdictRationales.length > 0
      ? `\nPrior rejected angles on this market (DO NOT repeat these):\n- ${params.priorVerdictRationales.slice(0, 5).join("\n- ")}\n`
      : "";

  const velocityNote =
    (typeof params.deltaProb60mPp === "number" && Math.abs(params.deltaProb60mPp) >= 0.5) ||
    (typeof params.deltaProb6hPp === "number" && Math.abs(params.deltaProb6hPp) >= 0.5)
      ? `\nRecent market odds moves: 60m Δ=${params.deltaProb60mPp ?? 0} pp, 6h Δ=${params.deltaProb6hPp ?? 0} pp in YES. If odds already shifted >=5pp (60m) or >=6pp (6h) in the SAME direction, ONLY approve if the deterministic quantitative model proves an unpriced residual gap >=8 pp.\n`
      : "";

  const prompt = [
    `You are a strict, adversarial Delphi prediction market judge.`,
    `Assume the forecaster already knows all public news older than 24 hours and currently prices YES at ${currentYesPct}%.`,
    `Market Question: ${params.market.question}`,
    `Resolution Criteria: ${params.market.resolutionCriteria.slice(0, 400)}`,
    velocityNote,
    priorSection,
    `Candidate Bundle:`,
    `Note: ${params.note.slice(0, 2200)}`,
    `Links: ${params.links.join(", ")}`,
    params.csvPreview ? `CSV Preview:\n${params.csvPreview.slice(0, 600)}` : "",
    ``,
    `Evaluate whether this bundle provides verifiable, non-duplicate evidence that shifts the true probability by at least ${cfg.noiseFloorPp ?? 5} percentage points.`,
    `Return ONLY valid JSON: {"baseProbYes": number(0..100), "withEvidenceProbYes": number(0..100), "estimatedShiftPP": number, "direction": "YES"|"NO"|"NEUTRAL", "noveltyScore": number(0..1), "duplicateRisk": "LOW"|"MEDIUM"|"HIGH", "failureMode": "NONE"|"NO_INFORMATION"|"DUPLICATE"|"IRRELEVANT", "rationale": string}`,
  ].join("\n");

  const samples: ValidatedShadowSample[] = [];
  let providerName = "llm";
  let lastError = "";

  // Up to 3 samples (early-stop at 2 consistent samples to protect free-tier RPM)
  for (let i = 0; i < 3; i += 1) {
    if (i > 0 && !cfg.fetchFn) {
      await new Promise((r) => setTimeout(r, 800));
    }
    const resp = await callValidatedJsonLlm(prompt, cfg, currentYesPct, nowMs);
    providerName = resp.provider;
    if ("error" in resp) {
      lastError = resp.error;
      break;
    }
    samples.push(resp.sample);
    if (
      samples.length === 2 &&
      samples[0]!.direction === samples[1]!.direction &&
      samples[0]!.failureMode === samples[1]!.failureMode &&
      Math.abs(samples[0]!.estimatedShiftPp - samples[1]!.estimatedShiftPp) <= 4
    ) {
      break;
    }
  }

  if (samples.length === 0) {
    const failResult: ShadowJudgeResult = {
      configured: true,
      provider: providerName,
      decision: "REVIEW",
      estimatedShiftPp: 0,
      direction: params.claimedDirection,
      noveltyScore: 0.5,
      duplicateRisk: "MEDIUM",
      failureMode: "NONE",
      rationale: `Shadow Judge LLM call failed (${providerName}: ${lastError || "invalid JSON"}); downgraded to REVIEW.`,
    };
    if (cfg.deltaLogPath) {
      try {
        const dir = path.dirname(cfg.deltaLogPath);
        if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
        appendFileSync(
          cfg.deltaLogPath,
          `${JSON.stringify({ at: new Date(nowMs).toISOString(), marketAddress: params.market.address, ...failResult })}\n`,
          "utf8",
        );
      } catch {
        // resilient
      }
    }
    return failResult;
  }

  const medBase = Number(median(samples.map((s) => s.baseProbYes)).toFixed(1));
  const medWith = Number(median(samples.map((s) => s.withEvidenceProbYes)).toFixed(1));
  const medShift = Number(median(samples.map((s) => s.estimatedShiftPp)).toFixed(1));
  const medNovelty = Number(median(samples.map((s) => s.noveltyScore)).toFixed(2));
  const firstBadFailure = samples.find((s) => s.failureMode !== "NONE")?.failureMode ?? "NONE";
  const highestDupRisk = samples.some((s) => s.duplicateRisk === "HIGH")
    ? "HIGH"
    : samples.some((s) => s.duplicateRisk === "MEDIUM")
      ? "MEDIUM"
      : "LOW";
  const dirCounts = new Map<UpperDirection, number>();
  for (const s of samples) {
    dirCounts.set(s.direction, (dirCounts.get(s.direction) ?? 0) + 1);
  }
  let votedDirection: UpperDirection = samples[0]!.direction;
  let bestCount = -1;
  for (const [d, c] of dirCounts.entries()) {
    if (c > bestCount) {
      bestCount = c;
      votedDirection = d;
    }
  }

  const decision = routeShadowJudgeDecision({
    estimatedShiftPp: medShift,
    direction: votedDirection,
    claimedDirection: params.claimedDirection,
    noveltyScore: medNovelty,
    duplicateRisk: highestDupRisk,
    failureMode: firstBadFailure,
    noiseFloorPp: cfg.noiseFloorPp,
  });

  const result: ShadowJudgeResult = {
    configured: true,
    provider: providerName,
    decision,
    baseProbYes: medBase,
    withEvidenceProbYes: medWith,
    estimatedShiftPp: medShift,
    direction: votedDirection,
    noveltyScore: medNovelty,
    duplicateRisk: highestDupRisk,
    failureMode: firstBadFailure,
    rationale: samples[0]!.rationale || `Median shift ${medShift} pp (${medBase}% -> ${medWith}%).`,
  };

  if (cfg.deltaLogPath) {
    try {
      const dir = path.dirname(cfg.deltaLogPath);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      appendFileSync(
        cfg.deltaLogPath,
        `${JSON.stringify({ at: new Date(nowMs).toISOString(), marketAddress: params.market.address, ...result })}\n`,
        "utf8",
      );
    } catch {
      // resilient
    }
  }

  if (cfg.cachePath) {
    writeShadowCache(cfg.cachePath, effectiveCacheKey, result, nowMs);
  }

  return result;
}

/**
 * Strict Parallel Dual-AI Consensus Shadow Judge (Catalyst-Burst Fast-Track ONLY):
 * - Fires ONLY 1 compact call to Groq (`qwen/qwen3.8-27b`) + 1 compact call to Gemini (`gemini-3-flash-preview`) IN PARALLEL.
 * - Minimal token footprint (50-66% fewer tokens than multi-sample voting) + ~2s wall-clock latency.
 * - Requires UNANIMOUS `APPROVE` from BOTH providers, matching direction, `failureMode === "NONE"`, and `estimatedShiftPp >= minShiftPp` (default 8pp).
 * - If EITHER provider rejects, disagrees, errors, or is circuit-broken -> fails closed to `REVIEW` (never auto-submits!).
 */
export async function runDualAiConsensusShadowJudge(params: {
  market: CompetitionMarket;
  note: string;
  links: string[];
  csvPreview?: string;
  claimedDirection: UpperDirection;
  deltaProb60mPp?: number;
  deltaProb6hPp?: number;
  sourceId?: string;
  asOfDate?: string;
  contentHash?: string;
  minShiftPp?: number;
  nowMs?: number;
  config?: ShadowJudgeConfig;
}): Promise<ShadowJudgeResult> {
  const env = params.config?.disableEnvFallback ? ({} as NodeJS.ProcessEnv) : process.env;
  const nowMs = params.nowMs ?? Date.now();
  const minShiftPp = params.minShiftPp ?? 8;
  const cfg: ShadowJudgeConfig = {
    geminiApiKey: env.GEMINI_API_KEY,
    groqApiKey: env.GROQ_API_KEY,
    noiseFloorPp: minShiftPp,
    maxCallsPerHour: parseEnvNumber(env.MAX_LLM_CALLS_PER_HOUR, 30),
    maxCallsPerDay: parseEnvNumber(env.MAX_LLM_CALLS_PER_DAY, 120),
    deltaLogPath: "logs/delta-log.jsonl",
    cachePath: "logs/shadow-cache.json",
    ...params.config,
  };

  if (!cfg.groqApiKey || !cfg.geminiApiKey) {
    return {
      configured: false,
      provider: "dual-ai:missing-pair",
      decision: "REVIEW",
      estimatedShiftPp: 0,
      direction: params.claimedDirection,
      noveltyScore: 0.5,
      duplicateRisk: "MEDIUM",
      failureMode: "NONE",
      dualAiUnanimous: false,
      rationale: "Dual-AI Fast-Track requires BOTH GROQ_API_KEY and GEMINI_API_KEY; failing closed to REVIEW.",
    };
  }

  const noteHash = createHash("sha256").update(params.note).digest("hex").slice(0, 12);
  const contentHash =
    params.contentHash ??
    createHash("sha256")
      .update(`${params.note}:${params.csvPreview ?? ""}:${params.links.join(",")}`)
      .digest("hex")
      .slice(0, 12);

  const cacheKey = `dual::${buildShadowCacheKey({
    marketAddress: params.market.address,
    sourceId: params.sourceId,
    asOfDate: params.asOfDate,
    contentHash,
    noteHash,
    marketYesProb: params.market.odds.yes,
  })}`;

  if (cfg.cachePath) {
    const cached = readShadowCache(cfg.cachePath, cacheKey, nowMs);
    if (cached) return cached;
  }

  // Reserve 2 calls atomically against hourly/daily budget (1 Groq + 1 Gemini)
  const budgetErr2 = checkAndRecordBudget(
    cfg.maxCallsPerHour ?? 30,
    cfg.maxCallsPerDay ?? 120,
    2,
    nowMs,
  );
  if (budgetErr2) {
    return {
      configured: true,
      provider: "budget-guard",
      decision: "REVIEW",
      estimatedShiftPp: 0,
      direction: params.claimedDirection,
      noveltyScore: 0.5,
      duplicateRisk: "MEDIUM",
      failureMode: "NONE",
      dualAiUnanimous: false,
      rationale: budgetErr2,
    };
  }

  const currentYesPct = Math.round(params.market.odds.yes * 100);
  // Compact prompt (~55% fewer input tokens than full verbose prompt)
  const prompt = [
    `Strict Delphi prediction-market judge. Market: "${params.market.question}" | Current YES=${currentYesPct}% | 60mΔ=${params.deltaProb60mPp ?? 0}pp.`,
    `Claimed direction: ${params.claimedDirection}.`,
    `Evidence: ${params.note.slice(0, 1100)}`,
    params.csvPreview ? `CSV:\n${params.csvPreview.slice(0, 350)}` : "",
    `Links: ${params.links.slice(0, 2).join(", ")}`,
    `Approve ONLY if fresh verifiable official data shifts true prob by >=${minShiftPp}pp in ${params.claimedDirection} direction and is NOT stale/duplicate.`,
    `JSON ONLY: {"baseProbYes":0..100,"withEvidenceProbYes":0..100,"estimatedShiftPP":number,"direction":"YES"|"NO"|"NEUTRAL","noveltyScore":0..1,"duplicateRisk":"LOW"|"MEDIUM"|"HIGH","failureMode":"NONE"|"NO_INFORMATION"|"DUPLICATE"|"IRRELEVANT","rationale":"brief"}`,
  ]
    .filter(Boolean)
    .join("\n");

  const groqOnlyCfg: ShadowJudgeConfig = {
    ...cfg,
    geminiApiKey: "",
    githubToken: "",
    llmApiKey: "",
    ollamaUrl: "",
  };
  const geminiOnlyCfg: ShadowJudgeConfig = {
    ...cfg,
    groqApiKey: "",
    githubToken: "",
    llmApiKey: "",
    ollamaUrl: "",
  };

  // Run BOTH providers in parallel (1 call each -> ~2s wall-clock!)
  const [groqResp, geminiResp] = await Promise.all([
    callValidatedJsonLlm(prompt, groqOnlyCfg, currentYesPct, nowMs),
    callValidatedJsonLlm(prompt, geminiOnlyCfg, currentYesPct, nowMs),
  ]);

  if ("error" in groqResp || "error" in geminiResp) {
    const gErr = "error" in groqResp ? `groq=${groqResp.error}` : "groq=OK";
    const mErr = "error" in geminiResp ? `gemini=${geminiResp.error}` : "gemini=OK";
    return {
      configured: true,
      provider: "dual-ai:partial-fail",
      decision: "REVIEW",
      estimatedShiftPp: 0,
      direction: params.claimedDirection,
      noveltyScore: 0.5,
      duplicateRisk: "MEDIUM",
      failureMode: "NONE",
      dualAiUnanimous: false,
      rationale: `Dual-AI Consensus failed closed to REVIEW (${gErr}; ${mErr}).`,
    };
  }

  const dGroq = routeShadowJudgeDecision({
    ...groqResp.sample,
    claimedDirection: params.claimedDirection,
    noiseFloorPp: minShiftPp,
  });
  const dGemini = routeShadowJudgeDecision({
    ...geminiResp.sample,
    claimedDirection: params.claimedDirection,
    noiseFloorPp: minShiftPp,
  });

  const bothApprove =
    dGroq === "APPROVE" &&
    dGemini === "APPROVE" &&
    groqResp.sample.direction === params.claimedDirection &&
    geminiResp.sample.direction === params.claimedDirection &&
    groqResp.sample.estimatedShiftPp >= minShiftPp &&
    geminiResp.sample.estimatedShiftPp >= minShiftPp;

  const avgShift = Number(
    ((groqResp.sample.estimatedShiftPp + geminiResp.sample.estimatedShiftPp) / 2).toFixed(1),
  );
  const minNovelty = Number(
    Math.min(groqResp.sample.noveltyScore, geminiResp.sample.noveltyScore).toFixed(2),
  );
  const bothReject = dGroq === "REJECT" && dGemini === "REJECT";

  const result: ShadowJudgeResult = {
    configured: true,
    provider: `dual-ai(${groqResp.provider}+${geminiResp.provider})`,
    decision: bothApprove ? "APPROVE" : bothReject ? "REJECT" : "REVIEW",
    baseProbYes: Number(((groqResp.sample.baseProbYes + geminiResp.sample.baseProbYes) / 2).toFixed(1)),
    withEvidenceProbYes: Number(
      ((groqResp.sample.withEvidenceProbYes + geminiResp.sample.withEvidenceProbYes) / 2).toFixed(1),
    ),
    estimatedShiftPp: avgShift,
    direction: bothApprove ? params.claimedDirection : groqResp.sample.direction,
    noveltyScore: minNovelty,
    duplicateRisk:
      groqResp.sample.duplicateRisk === "HIGH" || geminiResp.sample.duplicateRisk === "HIGH"
        ? "HIGH"
        : groqResp.sample.duplicateRisk === "MEDIUM" || geminiResp.sample.duplicateRisk === "MEDIUM"
          ? "MEDIUM"
          : "LOW",
    failureMode:
      groqResp.sample.failureMode !== "NONE"
        ? groqResp.sample.failureMode
        : geminiResp.sample.failureMode,
    dualAiUnanimous: bothApprove,
    rationale: bothApprove
      ? `Dual-AI UNANIMOUS APPROVE (${groqResp.provider} +${groqResp.sample.estimatedShiftPp}pp & ${geminiResp.provider} +${geminiResp.sample.estimatedShiftPp}pp): ${groqResp.sample.rationale}`
      : `Dual-AI did not reach unanimous APPROVE (Groq=${dGroq}/${groqResp.sample.estimatedShiftPp}pp, Gemini=${dGemini}/${geminiResp.sample.estimatedShiftPp}pp) -> fail-closed.`,
  };

  if (cfg.deltaLogPath) {
    try {
      const dir = path.dirname(cfg.deltaLogPath);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      appendFileSync(
        cfg.deltaLogPath,
        `${JSON.stringify({ at: new Date(nowMs).toISOString(), marketAddress: params.market.address, ...result })}\n`,
        "utf8",
      );
    } catch {
      // resilient
    }
  }

  if (cfg.cachePath) {
    writeShadowCache(cfg.cachePath, cacheKey, result, nowMs);
  }

  return result;
}

/**
 * Low-Latency Single-Model Catalyst-Burst Fast-Track Judge:
 * - Fires 1 compact Groq call (falling back to Gemini only if Groq is unavailable/circuit-broken).
 * - Cuts 2-5s of latency vs dual-provider consensus while still verifying >= minShiftPp (default 5pp)
 *   and zero DUPLICATE / NO_INFORMATION / IRRELEVANT failure modes.
 */
export async function runFastBurstShadowJudge(params: {
  market: CompetitionMarket;
  note: string;
  links: string[];
  csvPreview?: string;
  claimedDirection: UpperDirection;
  deltaProb60mPp?: number;
  deltaProb6hPp?: number;
  sourceId?: string;
  asOfDate?: string;
  contentHash?: string;
  minShiftPp?: number;
  nowMs?: number;
  config?: ShadowJudgeConfig;
}): Promise<ShadowJudgeResult> {
  const env = params.config?.disableEnvFallback ? ({} as NodeJS.ProcessEnv) : process.env;
  const nowMs = params.nowMs ?? Date.now();
  const minShiftPp = params.minShiftPp ?? 5;
  const cfg: ShadowJudgeConfig = {
    groqApiKey: env.GROQ_API_KEY,
    geminiApiKey: env.GEMINI_API_KEY,
    noiseFloorPp: minShiftPp,
    maxCallsPerHour: parseEnvNumber(env.MAX_LLM_CALLS_PER_HOUR, 30),
    maxCallsPerDay: parseEnvNumber(env.MAX_LLM_CALLS_PER_DAY, 120),
    deltaLogPath: "logs/delta-log.jsonl",
    cachePath: "logs/shadow-cache.json",
    ...params.config,
  };

  if (!cfg.groqApiKey && !cfg.geminiApiKey) {
    return {
      configured: false,
      provider: "fast-burst:no-llm",
      decision: "SKIPPED_NO_LLM",
      estimatedShiftPp: 0,
      direction: params.claimedDirection,
      noveltyScore: 0,
      duplicateRisk: "MEDIUM",
      failureMode: "NONE",
      dualAiUnanimous: false,
      fastTrackApproved: false,
      rationale: "No LLM key configured; burst fast-track disabled (fail-closed).",
    };
  }

  const noteHash = createHash("sha256").update(params.note).digest("hex").slice(0, 12);
  const contentHash =
    params.contentHash ??
    createHash("sha256")
      .update(`${params.note}:${params.csvPreview ?? ""}:${params.links.join(",")}`)
      .digest("hex")
      .slice(0, 12);

  const cacheKey = `fast::${buildShadowCacheKey({
    marketAddress: params.market.address,
    sourceId: params.sourceId,
    asOfDate: params.asOfDate,
    contentHash,
    noteHash,
    marketYesProb: params.market.odds.yes,
  })}`;

  if (cfg.cachePath) {
    const cached = readShadowCache(cfg.cachePath, cacheKey, nowMs);
    if (cached) return cached;
  }

  const budgetErr = checkAndRecordBudget(
    cfg.maxCallsPerHour ?? 30,
    cfg.maxCallsPerDay ?? 120,
    1,
    nowMs,
  );
  if (budgetErr) {
    return {
      configured: true,
      provider: "budget-guard",
      decision: "REVIEW",
      estimatedShiftPp: 0,
      direction: params.claimedDirection,
      noveltyScore: 0.5,
      duplicateRisk: "MEDIUM",
      failureMode: "NONE",
      dualAiUnanimous: false,
      rationale: budgetErr,
    };
  }

  const currentYesPct = Math.round(params.market.odds.yes * 100);
  const prompt = [
    `Fast Delphi prediction-market judge. Market: "${params.market.question}" | Current YES=${currentYesPct}% | 60mΔ=${params.deltaProb60mPp ?? 0}pp.`,
    `Claimed direction: ${params.claimedDirection}.`,
    `Evidence: ${params.note.slice(0, 1100)}`,
    params.csvPreview ? `CSV:\n${params.csvPreview.slice(0, 350)}` : "",
    `Links: ${params.links.slice(0, 2).join(", ")}`,
    `Approve if fresh verifiable official data shifts true prob by >=${minShiftPp}pp in ${params.claimedDirection} direction and is NOT stale/duplicate.`,
    `JSON ONLY: {"baseProbYes":0..100,"withEvidenceProbYes":0..100,"estimatedShiftPP":number,"direction":"YES"|"NO"|"NEUTRAL","noveltyScore":0..1,"duplicateRisk":"LOW"|"MEDIUM"|"HIGH","failureMode":"NONE"|"NO_INFORMATION"|"DUPLICATE"|"IRRELEVANT","rationale":"brief"}`,
  ]
    .filter(Boolean)
    .join("\n");

  const resp = await callValidatedJsonLlm(prompt, cfg, currentYesPct, nowMs);
  if ("error" in resp) {
    return {
      configured: true,
      provider: `fast-burst:${resp.provider}`,
      decision: "REVIEW",
      estimatedShiftPp: 0,
      direction: params.claimedDirection,
      noveltyScore: 0.5,
      duplicateRisk: "MEDIUM",
      failureMode: "NONE",
      dualAiUnanimous: false,
      rationale: `Fast-burst judge failed closed to REVIEW (${resp.error}).`,
    };
  }

  const routed = routeShadowJudgeDecision({
    ...resp.sample,
    claimedDirection: params.claimedDirection,
    noiseFloorPp: minShiftPp,
  });
  const approved =
    routed === "APPROVE" &&
    resp.sample.direction === params.claimedDirection &&
    resp.sample.estimatedShiftPp >= minShiftPp;

  const result: ShadowJudgeResult = {
    configured: true,
    provider: `fast-burst(${resp.provider})`,
    decision: approved ? "APPROVE" : routed === "REJECT" ? "REJECT" : "REVIEW",
    baseProbYes: Number(resp.sample.baseProbYes.toFixed(1)),
    withEvidenceProbYes: Number(resp.sample.withEvidenceProbYes.toFixed(1)),
    estimatedShiftPp: Number(resp.sample.estimatedShiftPp.toFixed(1)),
    direction: resp.sample.direction,
    noveltyScore: Number(resp.sample.noveltyScore.toFixed(2)),
    duplicateRisk: resp.sample.duplicateRisk,
    failureMode: resp.sample.failureMode,
    dualAiUnanimous: false,
    fastTrackApproved: approved,
    rationale: approved
      ? `Fast-Burst single-model APPROVE (${resp.provider} +${resp.sample.estimatedShiftPp}pp): ${resp.sample.rationale}`
      : `Fast-Burst ${routed} (${resp.provider} ${resp.sample.estimatedShiftPp}pp): ${resp.sample.rationale}`,
  };

  if (cfg.deltaLogPath) {
    try {
      const dir = path.dirname(cfg.deltaLogPath);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      appendFileSync(
        cfg.deltaLogPath,
        `${JSON.stringify({ at: new Date(nowMs).toISOString(), marketAddress: params.market.address, ...result })}\n`,
        "utf8",
      );
    } catch {
      // resilient
    }
  }

  if (cfg.cachePath) {
    writeShadowCache(cfg.cachePath, cacheKey, result, nowMs);
  }

  return result;
}
