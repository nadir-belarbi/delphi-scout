import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PROJECT_ROOT, type ConfigStore } from "../config.js";
import { DelphiApiError, type DelphiScoutClient } from "../delphi/client.js";
import {
  computeDeterministicIdempotencyKey,
  computePayloadContentHash,
  type EvidenceMiningPipeline,
} from "../mining/pipeline.js";
import { buildCatalystSchedule } from "../scheduler/catalystScheduler.js";
import { shouldPauseAutoSubmitForStanding } from "../tracker/outcomeLoop.js";
import { baseUnitsToUsdc } from "../util/money.js";
import type { CompetitionMarket } from "../types.js";
import {
  computeCycleSubmissionBudget,
  DUAL_AI_BURST_FAST_TRACK_ADAPTERS,
  isAutopilotEligibleCandidate,
  scoreEvNatsCandidate,
  VERIFIED_AUTO_SUBMIT_ADAPTERS,
  type RankedEvCandidate,
} from "./ranker.js";

export interface CatalystCalendarEvent {
  id: string;
  label: string;
  adapterIds: string[];
  recurrence: "daily" | "once" | "dates";
  utcHour?: number;
  utcMinute?: number;
  triggerUtc?: string;
  datesUtc?: string[];
  windowBeforeSec: number;
  windowAfterSec: number;
  activeUntilUtc?: string;
}

export interface UpcomingCatalystWindow {
  id: string;
  label: string;
  adapterIds: string[];
  triggerAtUtc: string;
  burstStartsAtUtc: string;
  burstEndsAtUtc: string;
  inBurstNow: boolean;
  minutesUntilTrigger: number;
}

export interface AutopilotWinnerPick {
  candidateId: string;
  marketAddress: string;
  marketQuestion: string;
  adapterId: string;
  direction: string;
  modelProbPct: number;
  marketProbPct: number;
  expectedNats: number;
  priorityScore: number;
  gatekeeperScore: number;
  gatekeeperVerdict: string;
  shadowShiftPp: number;
  deltaProb60mPp: number;
  selfCrowdScore: number;
  externalCrowdRisk: number;
  wouldSubmit: boolean;
  reason: string;
  status: "submitted" | "dry-run" | "failed";
  submissionId?: string;
  error?: string;
}

export interface AutopilotCycleSummary {
  cycleNumber: number;
  mode: "burst" | "background" | "dry-run";
  burstEventId?: string;
  startedAt: string;
  finishedAt: string;
  outcome: "SUBMITTED" | "DRY_RUN" | "NO_WINNERS" | "WAITING_HOURLY_RESET" | "PAUSED_SAFETY" | "ERROR";
  message: string;
  marketsChecked: number;
  eligibleWinnersFound: number;
  submittedCount: number;
  submitsLeftThisHour: number | null;
  picks: AutopilotWinnerPick[];
}

export interface FailedSubmitRecord {
  key: string;
  marketAddress: string;
  payloadHash: string;
  idempotencyKey: string;
  status: "retrying" | "cooldown" | "dead";
  attemptCount: number;
  lastStatusCode: number | null;
  lastError: string;
  lastAttemptAt: string;
  cooldownUntil: string | null;
}

const RETRY_COOLDOWN_MS = 60 * 60_000; // 60 min after 2 consecutive 5xx/network failures

/**
 * Atomic persistent dead-letter & retry-cooldown ledger (`logs/failed-submits.json`):
 * - 4xx (except 429): immediately marks `(marketAddress, payloadHash)` as `dead` (never retries that payload).
 * - 5xx / timeout: retries up to 2 attempts (reusing deterministic Idempotency-Key), then enforces 60m cooldown.
 * - 429: ignored here so caller respects Retry-After without counting as candidate failure.
 */
export class FailedSubmitLedger {
  private records = new Map<string, FailedSubmitRecord>();

  constructor(
    private readonly filePath = path.resolve(PROJECT_ROOT, "logs", "failed-submits.json"),
  ) {
    this.load();
  }

  static makeKey(marketAddress: string, payloadHash: string): string {
    return `${marketAddress.toLowerCase()}::${payloadHash}`;
  }

  private load(): void {
    if (!existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as Record<string, FailedSubmitRecord>;
      if (parsed && typeof parsed === "object") {
        for (const [k, v] of Object.entries(parsed)) {
          if (v && typeof v === "object" && v.key) this.records.set(k, v);
        }
      }
    } catch {
      this.records.clear();
    }
  }

  private persistAtomic(): void {
    try {
      const dir = path.dirname(this.filePath);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      const obj = Object.fromEntries(this.records.entries());
      const tmpPath = `${this.filePath}.tmp.${process.pid}`;
      writeFileSync(tmpPath, JSON.stringify(obj, null, 2), "utf8");
      try {
        renameSync(tmpPath, this.filePath);
      } catch {
        writeFileSync(this.filePath, JSON.stringify(obj, null, 2), "utf8");
      }
    } catch {
      // resilient
    }
  }

  canAttempt(
    marketAddress: string,
    payloadHash: string,
    nowMs = Date.now(),
  ): { allowed: boolean; reason?: string; record?: FailedSubmitRecord } {
    const key = FailedSubmitLedger.makeKey(marketAddress, payloadHash);
    const rec = this.records.get(key);
    if (!rec) return { allowed: true };
    if (rec.status === "dead") {
      return {
        allowed: false,
        reason: `Dead-lettered after HTTP ${rec.lastStatusCode ?? "4xx"} (${rec.lastError})`,
        record: rec,
      };
    }
    if (rec.status === "cooldown" && rec.cooldownUntil) {
      const untilMs = Date.parse(rec.cooldownUntil);
      if (Number.isFinite(untilMs) && untilMs > nowMs) {
        const minsLeft = Math.ceil((untilMs - nowMs) / 60_000);
        return {
          allowed: false,
          reason: `In 60m retry cooldown after ${rec.attemptCount} failures (${minsLeft}m left)`,
          record: rec,
        };
      }
    }
    return { allowed: true, record: rec };
  }

  recordFailure(params: {
    marketAddress: string;
    payloadHash: string;
    idempotencyKey: string;
    statusCode: number | null;
    errorMessage: string;
    nowMs?: number;
  }): FailedSubmitRecord | null {
    const nowMs = params.nowMs ?? Date.now();
    // HTTP 429 is handled via Retry-After and MUST NOT count as a candidate failure
    if (params.statusCode === 429) return null;

    const key = FailedSubmitLedger.makeKey(params.marketAddress, params.payloadHash);
    const prev = this.records.get(key);
    const RETRYABLE_4XX = new Set([401, 403, 408, 409, 425]);
    const isDeadLetter4xx =
      params.statusCode !== null &&
      params.statusCode >= 400 &&
      params.statusCode < 500 &&
      !RETRYABLE_4XX.has(params.statusCode);
    const attemptCount = (prev?.attemptCount ?? 0) + 1;

    let status: FailedSubmitRecord["status"];
    let cooldownUntil: string | null = null;
    if (isDeadLetter4xx) {
      status = "dead";
    } else if (attemptCount >= 2) {
      status = "cooldown";
      cooldownUntil = new Date(nowMs + RETRY_COOLDOWN_MS).toISOString();
    } else {
      status = "retrying";
    }

    const rec: FailedSubmitRecord = {
      key,
      marketAddress: params.marketAddress,
      payloadHash: params.payloadHash,
      idempotencyKey: params.idempotencyKey,
      status,
      attemptCount,
      lastStatusCode: params.statusCode,
      lastError: params.errorMessage.slice(0, 240),
      lastAttemptAt: new Date(nowMs).toISOString(),
      cooldownUntil,
    };
    this.records.set(key, rec);
    this.persistAtomic();
    return rec;
  }

  recordSuccess(marketAddress: string, payloadHash: string): void {
    const key = FailedSubmitLedger.makeKey(marketAddress, payloadHash);
    if (this.records.delete(key)) {
      this.persistAtomic();
    }
  }

  getRecord(marketAddress: string, payloadHash: string): FailedSubmitRecord | undefined {
    return this.records.get(FailedSubmitLedger.makeKey(marketAddress, payloadHash));
  }
}

export interface AutopilotStatus {
  running: boolean;
  inProgress: boolean;
  backgroundIntervalMinutes: number;
  burstPollSeconds: number;
  maxSubmitPerCycle: number;
  startedAt: string | null;
  nextRunAt: string | null;
  lastHeartbeatAt: string | null;
  lastSubmittedAt: string | null;
  noSubmitAlert: string | null;
  killSwitchActive: boolean;
  activeBurst: UpcomingCatalystWindow | null;
  upcomingCatalysts: UpcomingCatalystWindow[];
  totalCycles: number;
  totalSubmitted: number;
  pausedReason: string | null;
  lastCycle: AutopilotCycleSummary | null;
  history: AutopilotCycleSummary[];
}

export function loadCatalystCalendar(
  calendarPath = path.resolve(PROJECT_ROOT, "catalyst-calendar.json"),
): CatalystCalendarEvent[] {
  if (!existsSync(calendarPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(calendarPath, "utf8")) as {
      events?: CatalystCalendarEvent[];
    };
    return Array.isArray(parsed.events) ? parsed.events : [];
  } catch {
    return [];
  }
}

/**
 * Computes jittered exponential backoff delay respecting Retry-After (HTTP 429).
 */
export function computeBackoffDelayMs(params: {
  baseMs: number;
  consecutiveErrors: number;
  retryAfterSeconds?: number;
  maxMs?: number;
  randomFn?: () => number;
}): number {
  const maxMs = params.maxMs ?? 15 * 60_000;
  const rand = (params.randomFn ?? Math.random)();
  if (params.retryAfterSeconds && params.retryAfterSeconds > 0) {
    const jitter = Math.round(rand * 3_000);
    return Math.min(maxMs, params.retryAfterSeconds * 1000 + jitter);
  }
  const exp = params.baseMs * Math.pow(2, Math.min(5, Math.max(0, params.consecutiveErrors)));
  const jitterFactor = 0.85 + rand * 0.3; // +/- 15% jitter
  return Math.min(maxMs, Math.max(5_000, Math.round(exp * jitterFactor)));
}

/**
 * Evaluates upcoming catalyst windows across `once`, `daily`, and `dates` recurrences.
 */
export function evaluateUpcomingCatalysts(
  events: CatalystCalendarEvent[],
  nowMs = Date.now(),
): UpcomingCatalystWindow[] {
  const out: UpcomingCatalystWindow[] = [];

  for (const ev of events) {
    if (ev.activeUntilUtc) {
      const endMs = Date.parse(ev.activeUntilUtc);
      if (Number.isFinite(endMs) && nowMs > endMs) continue;
    }

    let triggerMs = NaN;
    if (ev.recurrence === "once" && ev.triggerUtc) {
      triggerMs = Date.parse(ev.triggerUtc);
      if (!Number.isFinite(triggerMs)) continue;
      if (nowMs > triggerMs + ev.windowAfterSec * 1000) continue;
    } else if (ev.recurrence === "daily" && ev.utcHour !== undefined) {
      const d = new Date(nowMs);
      const todayTrigger = Date.UTC(
        d.getUTCFullYear(),
        d.getUTCMonth(),
        d.getUTCDate(),
        ev.utcHour,
        ev.utcMinute ?? 0,
        0,
      );
      triggerMs =
        nowMs <= todayTrigger + ev.windowAfterSec * 1000
          ? todayTrigger
          : todayTrigger + 24 * 3_600_000;
      if (ev.activeUntilUtc && triggerMs > Date.parse(ev.activeUntilUtc)) continue;
    } else if (ev.recurrence === "dates" && Array.isArray(ev.datesUtc) && ev.utcHour !== undefined) {
      for (const ds of ev.datesUtc) {
        const candMs = Date.parse(
          `${ds}T${String(ev.utcHour).padStart(2, "0")}:${String(ev.utcMinute ?? 0).padStart(2, "0")}:00Z`,
        );
        if (!Number.isFinite(candMs)) continue;
        if (nowMs <= candMs + ev.windowAfterSec * 1000) {
          triggerMs = candMs;
          break;
        }
      }
      if (!Number.isFinite(triggerMs)) continue;
    } else {
      continue;
    }

    const startMs = triggerMs - ev.windowBeforeSec * 1000;
    const endMs = triggerMs + ev.windowAfterSec * 1000;
    const inBurstNow = nowMs >= startMs && nowMs <= endMs;

    out.push({
      id: ev.id,
      label: ev.label,
      adapterIds: ev.adapterIds,
      triggerAtUtc: new Date(triggerMs).toISOString(),
      burstStartsAtUtc: new Date(startMs).toISOString(),
      burstEndsAtUtc: new Date(endMs).toISOString(),
      inBurstNow,
      minutesUntilTrigger: Number(((triggerMs - nowMs) / 60_000).toFixed(1)),
    });
  }

  return out.sort((a, b) => Date.parse(a.triggerAtUtc) - Date.parse(b.triggerAtUtc));
}

export class CatalystClockAutopilot {
  private running = false;
  private inProgress = false;
  private activeCyclePromise: Promise<AutopilotCycleSummary> | null = null;
  private initialStrikes: number | null = null;
  private backgroundIntervalMinutes = 15;
  private burstPollSeconds = 5;
  private maxSubmitPerCycle = 2;
  private startedAt: string | null = null;
  private nextRunAt: string | null = null;
  private lastHeartbeatAt: string | null = null;
  private lastSubmittedAt: string | null = null;
  private totalCycles = 0;
  private totalSubmitted = 0;
  private consecutiveErrors = 0;
  private pausedReason: string | null = null;
  private lastCycle: AutopilotCycleSummary | null = null;
  private history: AutopilotCycleSummary[] = [];
  private timer: NodeJS.Timeout | null = null;
  private oddsTimer: NodeJS.Timeout | null = null;
  private readonly calendarEvents: CatalystCalendarEvent[];
  private readonly logPath: string;
  private readonly heartbeatPath: string;
  private readonly killSwitchPath: string;
  private readonly deltaLogPath: string;
  private readonly lastSkipLogMs = new Map<string, number>();
  public readonly failedSubmitLedger: FailedSubmitLedger;
  private readonly onCycleLog?: (summary: AutopilotCycleSummary) => void;

  constructor(
    private readonly config: ConfigStore,
    private readonly client: DelphiScoutClient,
    private readonly pipeline: EvidenceMiningPipeline,
    options?: {
      calendarPath?: string;
      calendarEvents?: CatalystCalendarEvent[];
      logPath?: string;
      heartbeatPath?: string;
      killSwitchPath?: string;
      failedSubmitsPath?: string;
      deltaLogPath?: string;
      onCycleLog?: (summary: AutopilotCycleSummary) => void;
    },
  ) {
    const logDir = path.dirname(this.config.getInternal().evidenceLogPath);
    this.calendarEvents = options?.calendarEvents ?? loadCatalystCalendar(options?.calendarPath);
    this.logPath = options?.logPath ?? path.join(logDir, "autopilot-log.jsonl");
    this.heartbeatPath = options?.heartbeatPath ?? path.join(logDir, "autopilot-heartbeat.json");
    this.killSwitchPath = options?.killSwitchPath ?? path.join(logDir, "KILL_SWITCH");
    this.deltaLogPath = options?.deltaLogPath ?? path.join(logDir, "delta-log.jsonl");
    this.failedSubmitLedger = new FailedSubmitLedger(
      options?.failedSubmitsPath ?? path.join(logDir, "failed-submits.json"),
    );
    this.onCycleLog = options?.onCycleLog;
  }

  private computeNoSubmitAlert(nowMs: number, activeBurst: UpcomingCatalystWindow | null): string | null {
    const refIso = this.lastSubmittedAt ?? this.startedAt;
    if (!this.running || !refIso) return null;
    const refMs = Date.parse(refIso);
    if (!Number.isFinite(refMs)) return null;
    const hoursSince = (nowMs - refMs) / 3_600_000;
    if (activeBurst && hoursSince >= 6) {
      return `NO_SUBMIT_ALERT: No live submission in ${hoursSince.toFixed(1)}h during catalyst window (${activeBurst.label}).`;
    }
    if (hoursSince >= 12) {
      return `NO_SUBMIT_ALERT: No live submission in ${hoursSince.toFixed(1)}h while autopilot is running.`;
    }
    return null;
  }

  isKillSwitchActive(): boolean {
    return existsSync(this.killSwitchPath);
  }

  getUpcomingCatalysts(nowMs = Date.now()): UpcomingCatalystWindow[] {
    return evaluateUpcomingCatalysts(this.calendarEvents, nowMs);
  }

  getStatus(nowMs = Date.now()): AutopilotStatus {
    const upcoming = this.getUpcomingCatalysts(nowMs);
    const activeBurst = upcoming.find((u) => u.inBurstNow) ?? null;
    return {
      running: this.running,
      inProgress: this.inProgress,
      backgroundIntervalMinutes: this.backgroundIntervalMinutes,
      burstPollSeconds: this.burstPollSeconds,
      maxSubmitPerCycle: this.maxSubmitPerCycle,
      startedAt: this.startedAt,
      nextRunAt: this.nextRunAt,
      lastHeartbeatAt: this.lastHeartbeatAt,
      lastSubmittedAt: this.lastSubmittedAt,
      noSubmitAlert: this.computeNoSubmitAlert(nowMs, activeBurst),
      killSwitchActive: this.isKillSwitchActive(),
      activeBurst,
      upcomingCatalysts: upcoming.slice(0, 6),
      totalCycles: this.totalCycles,
      totalSubmitted: this.totalSubmitted,
      pausedReason: this.pausedReason,
      lastCycle: this.lastCycle,
      history: [...this.history],
    };
  }

  start(opts?: {
    backgroundIntervalMinutes?: number;
    burstPollSeconds?: number;
    maxSubmitPerCycle?: number;
    runImmediately?: boolean;
    keepAlive?: boolean;
  }): AutopilotStatus {
    if (opts?.backgroundIntervalMinutes !== undefined && Number.isFinite(opts.backgroundIntervalMinutes)) {
      this.backgroundIntervalMinutes = Math.max(5, Math.min(120, Math.round(opts.backgroundIntervalMinutes)));
    }
    if (opts?.burstPollSeconds !== undefined && Number.isFinite(opts.burstPollSeconds)) {
      this.burstPollSeconds = Math.max(5, Math.min(120, Math.round(opts.burstPollSeconds)));
    }
    if (opts?.maxSubmitPerCycle !== undefined && Number.isFinite(opts.maxSubmitPerCycle)) {
      this.maxSubmitPerCycle = Math.max(1, Math.min(5, Math.round(opts.maxSubmitPerCycle)));
    }

    this.pausedReason = null;
    this.consecutiveErrors = 0;
    this.initialStrikes = null;
    if (!this.running) {
      this.running = true;
      this.startedAt = new Date().toISOString();
    }

    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }

    if (!this.oddsTimer) {
      this.oddsTimer = setInterval(() => {
        void this.recordOddsSnapshot();
      }, 5 * 60_000);
      if (!opts?.keepAlive) this.oddsTimer.unref?.();
    }

    if (opts?.runImmediately !== false) {
      void this.executeAndReschedule(opts?.keepAlive);
    } else {
      this.scheduleNext(this.computeNextDelayMs(), opts?.keepAlive);
    }

    return this.getStatus();
  }

  stop(): AutopilotStatus {
    this.running = false;
    this.nextRunAt = null;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.oddsTimer) {
      clearInterval(this.oddsTimer);
      this.oddsTimer = null;
    }
    return this.getStatus();
  }

  private writeHeartbeat(statusLabel: string): void {
    const nowMs = Date.now();
    this.lastHeartbeatAt = new Date(nowMs).toISOString();
    const activeBurst = this.getUpcomingCatalysts(nowMs).find((u) => u.inBurstNow) ?? null;
    const noSubmitAlert = this.computeNoSubmitAlert(nowMs, activeBurst);
    try {
      const dir = path.dirname(this.heartbeatPath);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      const payload = JSON.stringify(
        {
          at: this.lastHeartbeatAt,
          pid: process.pid,
          running: this.running,
          status: statusLabel,
          backgroundIntervalMinutes: this.backgroundIntervalMinutes,
          burstPollSeconds: this.burstPollSeconds,
          totalCycles: this.totalCycles,
          totalSubmitted: this.totalSubmitted,
          lastSubmittedAt: this.lastSubmittedAt,
          noSubmitAlert: noSubmitAlert,
          pausedReason: this.pausedReason,
        },
        null,
        2,
      );
      const tmpPath = `${this.heartbeatPath}.tmp.${process.pid}`;
      writeFileSync(tmpPath, payload, "utf8");
      try {
        renameSync(tmpPath, this.heartbeatPath);
      } catch {
        writeFileSync(this.heartbeatPath, payload, "utf8");
      }
    } catch {
      // resilient
    }
  }

  private async recordOddsSnapshot(): Promise<void> {
    try {
      const { markets } = await this.client.listMarkets();
      this.pipeline.oddsHistory.recordMarkets(markets);
    } catch {
      // resilient
    }
  }

  private computeNextDelayMs(nowMs = Date.now(), retryAfterSeconds?: number): number {
    const upcoming = this.getUpcomingCatalysts(nowMs);
    const activeBurst = upcoming.find((u) => u.inBurstNow);
    const baseMs = activeBurst
      ? this.burstPollSeconds * 1000
      : this.backgroundIntervalMinutes * 60_000;

    if (retryAfterSeconds || this.consecutiveErrors > 0) {
      return computeBackoffDelayMs({
        baseMs,
        consecutiveErrors: this.consecutiveErrors,
        retryAfterSeconds,
      });
    }

    if (!activeBurst && upcoming[0]) {
      const msUntilBurstStart = Date.parse(upcoming[0].burstStartsAtUtc) - nowMs;
      if (msUntilBurstStart > 0 && msUntilBurstStart < baseMs) {
        return Math.max(5_000, msUntilBurstStart);
      }
    }

    // Add gentle +/- 15% jitter to prevent synchronized thundering herds / WAF triggers
    return computeBackoffDelayMs({ baseMs, consecutiveErrors: 0 });
  }

  private scheduleNext(delayMs: number, keepAlive?: boolean): void {
    if (!this.running) return;
    const clampedMs = Math.max(5_000, delayMs);
    this.nextRunAt = new Date(Date.now() + clampedMs).toISOString();
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.running) {
        void this.executeAndReschedule(keepAlive);
      }
    }, clampedMs);
    if (!keepAlive) this.timer.unref?.();
  }

  computeHourlyResetWakeDelayMs(params: {
    hourEndsAt?: string | null;
    submitsLeftThisHour: number;
    nowMs?: number;
  }): number | null {
    const nowMs = params.nowMs ?? Date.now();
    const resetMs = params.hourEndsAt ? Date.parse(params.hourEndsAt) : Number.NaN;
    let wakeDelayMs =
      Number.isFinite(resetMs) && resetMs > nowMs
        ? Math.min(65 * 60_000, resetMs - nowMs + 20_000)
        : null;

    if (params.submitsLeftThisHour > 0) {
      const upcoming = this.getUpcomingCatalysts(nowMs);
      const activeBurst = upcoming.find((u) => u.inBurstNow);
      if (activeBurst) {
        return Math.max(5_000, this.burstPollSeconds * 1000);
      }
      if (upcoming[0]) {
        const msUntilBurstStart = Date.parse(upcoming[0].burstStartsAtUtc) - nowMs;
        if (Number.isFinite(msUntilBurstStart) && msUntilBurstStart > 0) {
          const burstWake = Math.max(5_000, msUntilBurstStart);
          if (wakeDelayMs === null || burstWake < wakeDelayMs) {
            wakeDelayMs = burstWake;
          }
        }
      }
    }
    return wakeDelayMs;
  }

  private async executeAndReschedule(keepAlive?: boolean): Promise<void> {
    let retryAfterSeconds: number | undefined;
    const summary = await this.runCycle({
      dryRun: false,
      onRateLimit: (sec) => {
        retryAfterSeconds = sec;
      },
    });
    if (!this.running) return;

    if (summary.outcome === "PAUSED_SAFETY") {
      this.stop();
      return;
    }

    if (summary.outcome === "WAITING_HOURLY_RESET") {
      try {
        const limits = (await this.client.getLimits()).data;
        const wakeDelayMs = this.computeHourlyResetWakeDelayMs({
          hourEndsAt: limits.hourEndsAt,
          submitsLeftThisHour: limits.submitsLeftThisHour,
          nowMs: Date.now(),
        });
        if (wakeDelayMs !== null) {
          this.scheduleNext(wakeDelayMs, keepAlive);
          return;
        }
      } catch {
        // fall through
      }
    }

    this.scheduleNext(this.computeNextDelayMs(Date.now(), retryAfterSeconds), keepAlive);
  }

  async runCycle(opts?: {
    dryRun?: boolean;
    nowMs?: number;
    onRateLimit?: (retryAfterSeconds: number) => void;
  }): Promise<AutopilotCycleSummary> {
    const dryRun = Boolean(opts?.dryRun);
    if (!dryRun && this.activeCyclePromise) {
      return this.activeCyclePromise;
    }
    const promise = this.executeCycle(opts).finally(() => {
      if (this.activeCyclePromise === promise) {
        this.activeCyclePromise = null;
      }
    });
    if (!dryRun) {
      this.activeCyclePromise = promise;
    }
    return promise;
  }

  private async executeCycle(opts?: {
    dryRun?: boolean;
    nowMs?: number;
    onRateLimit?: (retryAfterSeconds: number) => void;
  }): Promise<AutopilotCycleSummary> {
    const dryRun = Boolean(opts?.dryRun);
    const nowMs = opts?.nowMs ?? Date.now();
    this.inProgress = true;
    const startedAt = new Date(nowMs).toISOString();
    this.totalCycles += 1;
    const cycleNumber = this.totalCycles;

    const upcoming = this.getUpcomingCatalysts(nowMs);
    const activeBurst = upcoming.find((u) => u.inBurstNow) ?? null;
    const cycleMode: AutopilotCycleSummary["mode"] = dryRun
      ? "dry-run"
      : activeBurst
        ? "burst"
        : "background";

    try {
      const cfg = this.config.getInternal();

      // 0. Kill switch check (fail-closed)
      if (!dryRun && this.isKillSwitchActive()) {
        this.pausedReason = `Kill switch file present (${this.killSwitchPath}). Remove it to resume.`;
        return this.recordCycle({
          cycleNumber,
          mode: cycleMode,
          burstEventId: activeBurst?.id,
          startedAt,
          finishedAt: new Date().toISOString(),
          outcome: "PAUSED_SAFETY",
          message: this.pausedReason,
          marketsChecked: 0,
          eligibleWinnersFound: 0,
          submittedCount: 0,
          submitsLeftThisHour: null,
          picks: [],
        });
      }

      // 1. Live limits, standing, Strike Shield & Verdict Monitor check
      let limits = null;
      try {
        limits = (await this.client.getLimits()).data;
      } catch (err) {
        if (err instanceof DelphiApiError && err.status === 429 && err.retryAfterSeconds) {
          opts?.onRateLimit?.(err.retryAfterSeconds);
        }
        if (!dryRun) throw err;
      }

      await this.pipeline.syncRecentVerdicts();
      const monitorSummary = this.pipeline.verdictMonitor.summarize({
        nowMs,
        ignoreEventsBeforeIso: this.startedAt ?? undefined,
      });

      if (!dryRun && monitorSummary.systemWidePause) {
        this.pausedReason = monitorSummary.systemWidePauseReason ?? "VerdictMonitor triggered system-wide pause.";
        return this.recordCycle({
          cycleNumber,
          mode: cycleMode,
          burstEventId: activeBurst?.id,
          startedAt,
          finishedAt: new Date().toISOString(),
          outcome: "PAUSED_SAFETY",
          message: this.pausedReason,
          marketsChecked: 0,
          eligibleWinnersFound: 0,
          submittedCount: 0,
          submitsLeftThisHour: limits?.submitsLeftThisHour ?? null,
          picks: [],
        });
      }

      if (!dryRun && limits) {
        const standingPause = shouldPauseAutoSubmitForStanding(limits.standing);
        if (standingPause.pause) {
          this.pausedReason = standingPause.reason ?? "Account standing requires pause.";
          return this.recordCycle({
            cycleNumber,
            mode: cycleMode,
            burstEventId: activeBurst?.id,
            startedAt,
            finishedAt: new Date().toISOString(),
            outcome: "PAUSED_SAFETY",
            message: `Safety pause triggered: ${this.pausedReason}`,
            marketsChecked: 0,
            eligibleWinnersFound: 0,
            submittedCount: 0,
            submitsLeftThisHour: limits.submitsLeftThisHour,
            picks: [],
          });
        }

        const strikes = limits.standing?.strikes?.inWindow ?? 0;
        const blockAt = limits.standing?.strikes?.blockAt ?? 10;
        if (this.initialStrikes === null) {
          this.initialStrikes = strikes;
        }
        if (strikes > this.initialStrikes || strikes >= 3 || strikes >= Math.max(1, blockAt - 1)) {
          this.pausedReason =
            strikes > this.initialStrikes
              ? `Strike Shield activated: new strike detected (${strikes} > baseline ${this.initialStrikes}, blockAt=${blockAt}).`
              : `Strike Shield activated (${strikes}/${blockAt} strikes).`;
          return this.recordCycle({
            cycleNumber,
            mode: cycleMode,
            burstEventId: activeBurst?.id,
            startedAt,
            finishedAt: new Date().toISOString(),
            outcome: "PAUSED_SAFETY",
            message: this.pausedReason,
            marketsChecked: 0,
            eligibleWinnersFound: 0,
            submittedCount: 0,
            submitsLeftThisHour: limits.submitsLeftThisHour,
            picks: [],
          });
        }

        const budget = computeCycleSubmissionBudget({
          submitsLeftThisHour: limits.submitsLeftThisHour,
          maxSubmitPerCycle: this.maxSubmitPerCycle,
          isCatalystBurst: Boolean(activeBurst),
        });
        if (budget <= 0) {
          return this.recordCycle({
            cycleNumber,
            mode: cycleMode,
            burstEventId: activeBurst?.id,
            startedAt,
            finishedAt: new Date().toISOString(),
            outcome: "WAITING_HOURLY_RESET",
            message:
              limits.submitsLeftThisHour <= 0
                ? `Hourly quota exhausted (0/${limits.submitsPerHour}). Sleeping until ${limits.hourEndsAt ?? "next hour"}.`
                : `Preserving ${limits.submitsLeftThisHour}/${limits.submitsPerHour} hourly slots for scheduled Catalyst Burst windows.`,
            marketsChecked: 0,
            eligibleWinnersFound: 0,
            submittedCount: 0,
            submitsLeftThisHour: limits.submitsLeftThisHour,
            picks: [],
          });
        }
      }

      // 2. Fetch markets & record odds snapshot for 60m + 6h velocity tracking
      const { markets } = await this.client.listMarkets();
      this.pipeline.oddsHistory.recordMarkets(markets, nowMs);

      const matchedMap = new Map<string, string[]>();
      for (const m of markets) {
        matchedMap.set(
          m.address.toLowerCase(),
          this.pipeline.adapterRegistry.findMatchingAdapters(m).map((a) => a.id),
        );
      }

      const schedule = buildCatalystSchedule({
        markets,
        matchedAdapterByMarket: matchedMap,
        nowMs,
      });
      const mktByAddr = new Map(markets.map((m) => [m.address.toLowerCase(), m]));

      let targetMarkets = schedule
        .filter((w) => w.windowStatus !== "CLOSED")
        .filter((w) => cfg.mode === "demo" || (matchedMap.get(w.marketAddress.toLowerCase())?.length ?? 0) > 0)
        .map((w) => mktByAddr.get(w.marketAddress.toLowerCase()))
        .filter((m): m is CompetitionMarket => Boolean(m && m.isCompetitionMarket));

      if (activeBurst && !dryRun) {
        const burstSet = new Set(activeBurst.adapterIds);
        const burstTargets = targetMarkets.filter((m) =>
          (matchedMap.get(m.address.toLowerCase()) ?? []).some((id) => burstSet.has(id)),
        );
        if (burstTargets.length > 0) {
          targetMarkets = burstTargets;
        }
      }

      const priorByMarket = new Map<string, { count: number; dirs: string[]; maxShiftPp: number }>();
      const localDirBySubId = new Map<string, "YES" | "NO">();
      const localShiftBySubId = new Map<string, number>();
      for (const entry of this.pipeline.evidenceLog.getAll(cfg.mode, 2000)) {
        if (entry.id && (entry.direction === "yes" || entry.direction === "no")) {
          localDirBySubId.set(entry.id, entry.direction === "yes" ? "YES" : "NO");
        }
        if (entry.id && typeof entry.estimatedShiftPp === "number" && Number.isFinite(entry.estimatedShiftPp)) {
          localShiftBySubId.set(entry.id, Math.abs(entry.estimatedShiftPp));
        }
      }
      try {
        const allSubs = await this.client.listAllSubmissions();
        for (const s of allSubs) {
          for (const mk of s.markets) {
            // Only ACCEPTED or PENDING submissions hold live settlement exposure / count as prior active shots
            const verdictNorm = (mk.verdict ?? "").trim().toLowerCase().replace(/\s+/g, "_");
            const isRejected =
              mk.status === "not_accepted" ||
              (verdictNorm.length > 0 && verdictNorm !== "accepted");
            if (isRejected) continue;
            const key = mk.marketAddress.toLowerCase();
            const cur = priorByMarket.get(key) ?? { count: 0, dirs: [], maxShiftPp: 0 };
            cur.count += 1;
            const knownDir = localDirBySubId.get(s.id);
            if (knownDir) cur.dirs.push(knownDir);
            const knownShift = localShiftBySubId.get(s.id) ?? 0;
            if (knownShift > cur.maxShiftPp) cur.maxShiftPp = knownShift;
            priorByMarket.set(key, cur);
          }
        }
      } catch (err) {
        if (cfg.mode === "live" && !dryRun) {
          throw new Error(
            `Fail-closed: unable to fetch active submissions before live autopilot cycle (${err instanceof Error ? err.message : String(err)}).`,
          );
        }
      }

      const promotedSet = new Set(monitorSummary.promotedAdapters);
      const ranked: RankedEvCandidate[] = [];
      let topBlockedSummary: { adapterId: string; priorityScore: number; reason: string } | null = null;
      for (const market of targetMarkets) {
        const res = await this.pipeline.scoutMarket(market, {
          autoSubmit: false,
          isCatalystBurst: Boolean(activeBurst),
        });
        const prior = priorByMarket.get(market.address.toLowerCase()) ?? { count: 0, dirs: [], maxShiftPp: 0 };

        for (const cand of res.candidates) {
          if (
            cfg.mode === "live" &&
            (cand.adapterId === "rss-discovery-only" || cand.adapterId === "tavily-discovery")
          ) {
            continue;
          }
          const scRow = cand.adapterId
            ? this.pipeline.adapterScorecard.getRow(cand.adapterId, nowMs)
            : null;
          const ev = scoreEvNatsCandidate({
            candidate: cand,
            market,
            priorSubmissionsOnMarket: prior.count,
            priorDirectionsOnMarket: prior.dirs,
            priorMaxShiftOnMarket: prior.maxShiftPp,
            isCatalystBurst: Boolean(activeBurst),
            adapterHistoricalPrecision: scRow && scRow.totalJudged >= 3 ? scRow.acceptanceRate : null,
            promotedAdapters: promotedSet,
            entryStatePotUsdc: res.entryState
              ? baseUnitsToUsdc(res.entryState.judgementPotRemainingBaseUnits)
              : null,
            nowMs,
          });
          cand.expectedNats = ev.expectedNats;
          cand.priorityScore = ev.priorityScore;

          const eligible = isAutopilotEligibleCandidate(
            cand,
            ev,
            cfg.mode,
            promotedSet,
            Boolean(activeBurst),
          );
          const payloadHash = computePayloadContentHash(cand.composedNote, cand.links, cand.attachments);
          const ledgerCheck = this.failedSubmitLedger.canAttempt(market.address, payloadHash, nowMs);

          if (!dryRun && (!eligible || !ledgerCheck.allowed)) {
            const blockReason = !ledgerCheck.allowed
              ? (ledgerCheck.reason ?? "Blocked by failed-submit ledger")
              : (cand.gatekeeper.hardBlocks[0] ??
                  cand.staleSource?.reasons[0] ??
                  cand.gatekeeper.warnings[0] ??
                  ev.reasons[0] ??
                  "REVIEW only");
            const adapterId = cand.adapterId ?? "primary-adapter";
            if (
              DUAL_AI_BURST_FAST_TRACK_ADAPTERS.has(adapterId) ||
              VERIFIED_AUTO_SUBMIT_ADAPTERS.has(adapterId)
            ) {
              const reasonCode = !ledgerCheck.allowed
                ? "DEAD_LETTER_LEDGER"
                : cand.staleSource && cand.staleSource.decision !== "PASS"
                  ? "STALE_SOURCE_BLOCK"
                  : cand.auditorDecision === "BLOCK"
                    ? "DELTA_AUDITOR_BLOCK"
                    : cand.crowding && cand.crowding.decision !== "PASS"
                      ? "CROWDING_BLOCK"
                      : cand.oddsVelocity && cand.oddsVelocity.decision !== "PASS"
                        ? "VELOCITY_PRICED_IN"
                        : cand.shadowJudge?.configured && cand.shadowJudge.decision !== "APPROVE"
                          ? `SHADOW_JUDGE_${cand.shadowJudge.decision}`
                          : ev.secondShotBlocked
                            ? "SECOND_SHOT_BLOCKED"
                            : ev.autoSubmitDisabledByPolicy
                              ? "POLICY_BURST_ONLY"
                              : ev.freshnessCappedToReview
                                ? "FRESHNESS_REVIEW_CAP"
                                : `GATEKEEPER_${cand.gatekeeper.verdict}`;
              this.recordSkipReason({
                nowMs,
                cycleMode,
                adapterId,
                marketAddress: market.address,
                reasonCode,
                reason: blockReason,
                priorityScore: ev.priorityScore,
              });
            }
            if (!topBlockedSummary || ev.priorityScore > topBlockedSummary.priorityScore) {
              topBlockedSummary = {
                adapterId,
                priorityScore: ev.priorityScore,
                reason: blockReason,
              };
            }
            continue;
          }
          ranked.push({
            candidate: cand,
            market,
            ev,
            priorSubmissionsOnMarket: prior.count,
          });
        }
      }

      // Sort globally: eligible auto-submit winners FIRST, then by priorityScore
      ranked.sort((a, b) => {
        const aElig = isAutopilotEligibleCandidate(a.candidate, a.ev, cfg.mode, promotedSet, Boolean(activeBurst)) ? 1 : 0;
        const bElig = isAutopilotEligibleCandidate(b.candidate, b.ev, cfg.mode, promotedSet, Boolean(activeBurst)) ? 1 : 0;
        if (aElig !== bElig) return bElig - aElig;
        return b.ev.priorityScore - a.ev.priorityScore;
      });

      const bestPerMarket: RankedEvCandidate[] = [];
      const seenMarkets = new Set<string>();
      for (const item of ranked) {
        const key = item.market.address.toLowerCase();
        if (seenMarkets.has(key)) continue;
        seenMarkets.add(key);
        bestPerMarket.push(item);
      }

      const toPick = (item: RankedEvCandidate, status: AutopilotWinnerPick["status"], subId?: string, error?: string): AutopilotWinnerPick => {
        const eligible = isAutopilotEligibleCandidate(
          item.candidate,
          item.ev,
          cfg.mode,
          promotedSet,
          Boolean(activeBurst),
        );
        const topReason =
          item.candidate.gatekeeper.hardBlocks[0] ??
          item.candidate.staleSource?.reasons[0] ??
          item.candidate.gatekeeper.warnings[0] ??
          item.ev.reasons[0] ??
          (eligible ? "READY (verified auto-submit)" : "REVIEW only");
        return {
          candidateId: item.candidate.id,
          marketAddress: item.market.address,
          marketQuestion: item.market.question,
          adapterId: item.candidate.adapterId ?? "primary-adapter",
          direction: item.candidate.direction,
          modelProbPct: Math.round(item.ev.pModel * 100),
          marketProbPct: Math.round(item.ev.pMarket * 100),
          expectedNats: item.ev.expectedNats,
          priorityScore: item.ev.priorityScore,
          gatekeeperScore: item.candidate.gatekeeper.totalScore,
          gatekeeperVerdict: item.candidate.gatekeeper.verdict,
          shadowShiftPp: item.candidate.shadowJudge?.estimatedShiftPp ?? item.candidate.derivedDeltaPp ?? 0,
          deltaProb60mPp: item.candidate.oddsVelocity?.deltaProb60mPp ?? 0,
          selfCrowdScore: item.candidate.crowding?.selfCrowdScore ?? 0,
          externalCrowdRisk: item.candidate.crowding?.externalCrowdRisk ?? 50,
          wouldSubmit: eligible,
          reason: topReason,
          status,
          submissionId: subId,
          error,
        };
      };

      if (dryRun) {
        this.consecutiveErrors = 0;
        const picks = bestPerMarket.map((item) => toPick(item, "dry-run"));
        return this.recordCycle({
          cycleNumber,
          mode: "dry-run",
          startedAt,
          finishedAt: new Date().toISOString(),
          outcome: "DRY_RUN",
          message: `Dry-run audited ${bestPerMarket.length} primary-source candidate(s) across ${targetMarkets.length} markets (${picks.filter((p) => p.wouldSubmit).length} eligible for live auto-submit; ZERO submissions sent).`,
          marketsChecked: targetMarkets.length,
          eligibleWinnersFound: picks.filter((p) => p.wouldSubmit).length,
          submittedCount: 0,
          submitsLeftThisHour: limits?.submitsLeftThisHour ?? null,
          picks,
        });
      }

      const submitsLeft = limits?.submitsLeftThisHour ?? 0;
      const budget = computeCycleSubmissionBudget({
        submitsLeftThisHour: submitsLeft,
        maxSubmitPerCycle: this.maxSubmitPerCycle,
        isCatalystBurst: Boolean(activeBurst),
      });
      const toSubmit = bestPerMarket.slice(0, budget);

      if (toSubmit.length === 0) {
        this.consecutiveErrors = 0;
        const blockedSuffix = topBlockedSummary
          ? ` Top blocked: ${topBlockedSummary.adapterId} (${topBlockedSummary.reason}).`
          : "";
        return this.recordCycle({
          cycleNumber,
          mode: cycleMode,
          burstEventId: activeBurst?.id,
          startedAt,
          finishedAt: new Date().toISOString(),
          outcome: "NO_WINNERS",
          message: `Scanned ${targetMarkets.length} markets (${cycleMode}). Fail-closed: no verified, fresh, unpriced auto-submit winner ready.${blockedSuffix}`,
          marketsChecked: targetMarkets.length,
          eligibleWinnersFound: 0,
          submittedCount: 0,
          submitsLeftThisHour: submitsLeft,
          picks: [],
        });
      }

      const picks: AutopilotWinnerPick[] = [];
      let submittedCount = 0;
      for (const item of toSubmit) {
        const payloadHash = computePayloadContentHash(
          item.candidate.composedNote,
          item.candidate.links,
          item.candidate.attachments,
        );
        const idempotencyKey = computeDeterministicIdempotencyKey(item.market.address, payloadHash);
        try {
          const sub = await this.pipeline.submitCandidate(item.candidate.id);
          this.failedSubmitLedger.recordSuccess(item.market.address, payloadHash);
          submittedCount += 1;
          this.totalSubmitted += 1;
          this.lastSubmittedAt = new Date(nowMs).toISOString();
          picks.push(toPick(item, "submitted", sub.id));
        } catch (err) {
          const statusCode = err instanceof DelphiApiError ? err.status : null;
          if (err instanceof DelphiApiError && err.status === 429 && err.retryAfterSeconds) {
            opts?.onRateLimit?.(err.retryAfterSeconds);
          }
          const errMsg = err instanceof Error ? err.message : String(err);
          const isLocalPreflightBlock =
            /^(Fail-closed preflight|Blocked by Information-Gain|Safety-critical|Already submitted)/i.test(
              errMsg,
            );
          if (!isLocalPreflightBlock) {
            this.failedSubmitLedger.recordFailure({
              marketAddress: item.market.address,
              payloadHash,
              idempotencyKey,
              statusCode,
              errorMessage: errMsg,
              nowMs,
            });
          }
          picks.push(toPick(item, "failed", undefined, errMsg));
        }
      }

      this.consecutiveErrors = 0;
      const remainingAfter = Math.max(0, submitsLeft - submittedCount);
      return this.recordCycle({
        cycleNumber,
        mode: cycleMode,
        burstEventId: activeBurst?.id,
        startedAt,
        finishedAt: new Date().toISOString(),
        outcome: submittedCount > 0 ? "SUBMITTED" : "NO_WINNERS",
        message:
          submittedCount > 0
            ? `[${cycleMode.toUpperCase()}] Submitted top ${submittedCount}/${bestPerMarket.length} verified winner(s) (${remainingAfter} hourly slots left).`
            : `Found ${bestPerMarket.length} candidate(s) but none cleared final dispatch checks.`,
        marketsChecked: targetMarkets.length,
        eligibleWinnersFound: bestPerMarket.length,
        submittedCount,
        submitsLeftThisHour: remainingAfter,
        picks,
      });
    } catch (err) {
      this.consecutiveErrors += 1;
      return this.recordCycle({
        cycleNumber,
        mode: cycleMode,
        burstEventId: activeBurst?.id,
        startedAt,
        finishedAt: new Date().toISOString(),
        outcome: "ERROR",
        message: `Cycle error (#${this.consecutiveErrors}): ${err instanceof Error ? err.message : String(err)}`,
        marketsChecked: 0,
        eligibleWinnersFound: 0,
        submittedCount: 0,
        submitsLeftThisHour: null,
        picks: [],
      });
    } finally {
      this.inProgress = false;
    }
  }

  private recordSkipReason(params: {
    nowMs: number;
    cycleMode: AutopilotCycleSummary["mode"];
    adapterId: string;
    marketAddress: string;
    reasonCode: string;
    reason: string;
    priorityScore: number;
  }): void {
    const key = `${params.cycleMode}:${params.adapterId}:${params.marketAddress.toLowerCase()}:${params.reasonCode}`;
    const lastMs = this.lastSkipLogMs.get(key) ?? 0;
    const throttleMs = params.cycleMode === "burst" ? 5 * 60_000 : 30 * 60_000;
    if (params.nowMs - lastMs < throttleMs) return;
    this.lastSkipLogMs.set(key, params.nowMs);
    try {
      const dir = path.dirname(this.deltaLogPath);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      appendFileSync(
        this.deltaLogPath,
        `${JSON.stringify({
          at: new Date(params.nowMs).toISOString(),
          kind: "skip_diagnostic",
          cycleMode: params.cycleMode,
          adapterId: params.adapterId,
          marketAddress: params.marketAddress,
          reasonCode: params.reasonCode,
          priorityScore: params.priorityScore,
          reason: params.reason,
        })}\n`,
        "utf8",
      );
    } catch {
      // resilient
    }
  }

  private recordCycle(summary: AutopilotCycleSummary): AutopilotCycleSummary {
    this.lastCycle = summary;
    this.history = [summary, ...this.history].slice(0, 20);
    this.writeHeartbeat(summary.outcome);
    try {
      const dir = path.dirname(this.logPath);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      appendFileSync(this.logPath, `${JSON.stringify(summary)}\n`, "utf8");
    } catch {
      // resilient
    }
    this.onCycleLog?.(summary);
    return summary;
  }
}
