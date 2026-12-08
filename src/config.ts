import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ScoutMode, ScoutRuntimeConfig } from "./types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(__dirname, "..");

export interface MutableCredentials {
  mode: ScoutMode;
  apiKey: string;
  walletAddress: string;
  agentId: string;
  agentHarness: string;
  agentModel: string;
  evidenceBaseUrl: string;
  competitionSiteUrl: string;
  delphiApiBaseUrl: string;
  feedbackBaseUrl: string;
  acceptTermsVersion: string;
  gatekeeperApproveThreshold: number;
  gatekeeperReviewThreshold: number;
  enableLiveWebFetch: boolean;
  tavilyApiKey: string;
  braveSearchApiKey: string;
  port: number;
  host: string;
  evidenceLogPath: string;
  frictionLogPath: string;
}

export function maskSecret(secret: string): string {
  const trimmed = secret.trim();
  if (!trimmed) return "";
  if (trimmed.length <= 8) return "****";
  return `${trimmed.slice(0, 4)}***${trimmed.slice(-4)}`;
}

export function isValidAgentHeader(value: string): boolean {
  if (value.length < 1 || value.length > 64) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

export function sanitizeAgentHeader(value: string, fallback: string): string {
  const ascii = value.replace(/[^\x20-\x7e]/g, "").trim().slice(0, 64);
  return ascii.length > 0 ? ascii : fallback;
}

export function isValidEthAddress(value: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(value.trim());
}

export function resolveProjectPath(rawPath: string): string {
  return path.isAbsolute(rawPath) ? rawPath : path.resolve(PROJECT_ROOT, rawPath);
}

export class ConfigStore {
  private state: MutableCredentials;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    const apiKey = (env.DELPHI_API_ACCESS_KEY || env.DELPHI_API_KEY || "").trim();
    const explicitMode = (env.DELPHI_SCOUT_MODE || "").trim().toLowerCase();
    const mode: ScoutMode =
      explicitMode === "live" || explicitMode === "demo"
        ? explicitMode
        : apiKey.length > 0
          ? "live"
          : "demo";

    this.state = {
      mode,
      apiKey,
      walletAddress: (env.DELPHI_WALLET_ADDRESS || env.CDP_WALLET_ADDRESS || "").trim(),
      agentId: sanitizeAgentHeader(
        env.DELPHI_AGENT_ID || env.AGENT_ID || "trilingual-evidence-scout",
        "trilingual-evidence-scout",
      ),
      agentHarness: sanitizeAgentHeader(
        env.DELPHI_AGENT_HARNESS || "trilingual-scout-v1",
        "trilingual-scout-v1",
      ),
      agentModel: sanitizeAgentHeader(
        env.DELPHI_AGENT_MODEL || env.AGENT_MODEL || "deterministic-en-ar-fr-es-v1",
        "deterministic-en-ar-fr-es-v1",
      ),
      evidenceBaseUrl: (env.DELPHI_EVIDENCE_URL || "https://delphi.fyi/v1").replace(/\/+$/, ""),
      competitionSiteUrl: (
        env.DELPHI_COMPETITION_SITE_URL || "https://competition.delphi.fyi"
      ).replace(/\/+$/, ""),
      delphiApiBaseUrl: (env.DELPHI_API_BASE_URL || "https://api.delphi.fyi").replace(/\/+$/, ""),
      feedbackBaseUrl: (env.DELPHI_FEEDBACK_URL || "https://feedback.delphi.fyi").replace(/\/+$/, ""),
      acceptTermsVersion: (env.DELPHI_ACCEPT_TERMS_VERSION || env.ACCEPT_TERMS || "").trim(),
      gatekeeperApproveThreshold: clampNumber(
        parseOptionalEnvNumber(env.GATEKEEPER_APPROVE_THRESHOLD, 72),
        40,
        95,
        72,
      ),
      gatekeeperReviewThreshold: clampNumber(
        parseOptionalEnvNumber(env.GATEKEEPER_REVIEW_THRESHOLD, 55),
        20,
        90,
        55,
      ),
      enableLiveWebFetch: (env.ENABLE_LIVE_WEB_FETCH ?? "true").toLowerCase() !== "false",
      tavilyApiKey: (env.TAVILY_API_KEY || "").trim(),
      braveSearchApiKey: (env.BRAVE_SEARCH_API_KEY || "").trim(),
      port: clampNumber(parseOptionalEnvNumber(env.PORT, 4310), 1024, 65535, 4310),
      host: (env.HOST || "127.0.0.1").trim(),
      evidenceLogPath: resolveProjectPath(env.DELPHI_EVIDENCE_LOG || "logs/evidence-log.jsonl"),
      frictionLogPath: resolveProjectPath(env.DELPHI_FRICTION_LOG || "logs/api-friction.jsonl"),
    };
  }

  getInternal(): Readonly<MutableCredentials> {
    return this.state;
  }

  getPublic(): ScoutRuntimeConfig {
    return {
      mode: this.state.mode,
      hasApiKey: this.state.apiKey.length > 0,
      apiKeyPreview: maskSecret(this.state.apiKey),
      walletAddress: this.state.walletAddress,
      agentId: this.state.agentId,
      agentHarness: this.state.agentHarness,
      agentModel: this.state.agentModel,
      evidenceBaseUrl: this.state.evidenceBaseUrl,
      competitionSiteUrl: this.state.competitionSiteUrl,
      delphiApiBaseUrl: this.state.delphiApiBaseUrl,
      feedbackBaseUrl: this.state.feedbackBaseUrl,
      acceptTermsVersion: this.state.acceptTermsVersion,
      gatekeeperApproveThreshold: this.state.gatekeeperApproveThreshold,
      gatekeeperReviewThreshold: this.state.gatekeeperReviewThreshold,
      enableLiveWebFetch: this.state.enableLiveWebFetch,
      hasTavilyKey: this.state.tavilyApiKey.length > 0,
      hasBraveKey: this.state.braveSearchApiKey.length > 0,
      port: this.state.port,
      host: this.state.host,
      evidenceLogPath: this.state.evidenceLogPath,
      frictionLogPath: this.state.frictionLogPath,
    };
  }

  update(patch: Partial<{
    mode: ScoutMode;
    apiKey: string;
    walletAddress: string;
    agentId: string;
    agentHarness: string;
    agentModel: string;
    gatekeeperApproveThreshold: number;
    gatekeeperReviewThreshold: number;
    enableLiveWebFetch: boolean;
  }>): ScoutRuntimeConfig {
    if (patch.apiKey !== undefined) {
      const nextKey = patch.apiKey.trim();
      const effectiveMode = patch.mode ?? this.state.mode;
      if (effectiveMode === "live" && !nextKey) {
        throw new Error(
          "Cannot clear DELPHI_API_ACCESS_KEY while in live mode. Switch to demo mode first.",
        );
      }
      this.state.apiKey = nextKey;
    }
    if (patch.walletAddress !== undefined) {
      const w = patch.walletAddress.trim();
      if (w && !isValidEthAddress(w)) {
        throw new Error("Wallet address must be a valid 0x-prefixed 40-hex EVM address.");
      }
      this.state.walletAddress = w;
    }
    if (patch.mode !== undefined) {
      if (patch.mode !== "demo" && patch.mode !== "live") {
        throw new Error(`Invalid mode "${String(patch.mode)}". Expected "demo" or "live".`);
      }
      if (patch.mode === "live" && !this.state.apiKey) {
        throw new Error(
          "Cannot switch to live mode without a Mainnet DELPHI_API_ACCESS_KEY. Add your key first or stay in Safe Dry-Run / Demo Mode.",
        );
      }
      this.state.mode = patch.mode;
    }
    if (patch.agentId !== undefined && patch.agentId.trim()) {
      this.state.agentId = sanitizeAgentHeader(patch.agentId, this.state.agentId);
    }
    if (patch.agentHarness !== undefined && patch.agentHarness.trim()) {
      this.state.agentHarness = sanitizeAgentHeader(patch.agentHarness, this.state.agentHarness);
    }
    if (patch.agentModel !== undefined && patch.agentModel.trim()) {
      this.state.agentModel = sanitizeAgentHeader(patch.agentModel, this.state.agentModel);
    }
    if (patch.gatekeeperApproveThreshold !== undefined) {
      this.state.gatekeeperApproveThreshold = clampNumber(
        patch.gatekeeperApproveThreshold,
        40,
        95,
        this.state.gatekeeperApproveThreshold,
      );
    }
    if (patch.gatekeeperReviewThreshold !== undefined) {
      this.state.gatekeeperReviewThreshold = clampNumber(
        patch.gatekeeperReviewThreshold,
        20,
        90,
        this.state.gatekeeperReviewThreshold,
      );
    }
    if (patch.enableLiveWebFetch !== undefined) {
      this.state.enableLiveWebFetch = Boolean(patch.enableLiveWebFetch);
    }
    return this.getPublic();
  }
}

function parseOptionalEnvNumber(raw: string | undefined, fallback: number): number {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return fallback;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : fallback;
}

function clampNumber(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}
