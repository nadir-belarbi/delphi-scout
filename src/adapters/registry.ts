import type { CompetitionMarket } from "../types.js";
import { bcbFocusIpcaAdapter } from "./bcbFocusIpca.js";
import { eiaNatgasAdapter } from "./eiaNatgas.js";
import { fideWcLiveAdapter } from "./fideWcLive.js";
import { ietfDatatrackerAdapter } from "./ietfDatatracker.js";
// Disabled until 2026 Eurostat/ECB HICP series data exists (currently stuck at 2025-12)
// import { macroCpiAdapter } from "./macroCpi.js";
import { nwsWeatherAdapter } from "./nwsWeather.js";
import { openf1AbuDhabiAdapter } from "./openf1AbuDhabi.js";
import { pegelonlineAdapter } from "./pegelonline.js";
import { sejmBudgetAdapter } from "./sejmBudget.js";
import { softwareReleasesAdapter } from "./softwareReleases.js";
import {
  AdapterStateStore,
  appendAdapterFriction,
  type AdapterRunContext,
  type EvidenceCard,
  type PrimaryAdapter,
} from "./types.js";
import { usdmDroughtAdapter } from "./usdmDrought.js";
import { wikipediaStatsAdapter } from "./wikipediaStats.js";

export const DEFAULT_PRIMARY_ADAPTERS: PrimaryAdapter[] = [
  pegelonlineAdapter,
  nwsWeatherAdapter,
  bcbFocusIpcaAdapter,
  sejmBudgetAdapter,
  eiaNatgasAdapter,
  usdmDroughtAdapter,
  ietfDatatrackerAdapter,
  softwareReleasesAdapter,
  wikipediaStatsAdapter,
  // Disabled until 2026 Eurostat/ECB HICP series data exists (currently stuck at 2025-12)
  // macroCpiAdapter,
  openf1AbuDhabiAdapter,
  fideWcLiveAdapter,
];

export class PrimaryAdapterRegistry {
  private readonly adapters: PrimaryAdapter[];
  private readonly stateStore: AdapterStateStore;
  private readonly frictionPath: string;

  constructor(options?: {
    adapters?: PrimaryAdapter[];
    statePath?: string;
    frictionPath?: string;
  }) {
    this.adapters = options?.adapters ?? DEFAULT_PRIMARY_ADAPTERS;
    this.stateStore = new AdapterStateStore(options?.statePath ?? "logs/adapter-state.json");
    this.frictionPath = options?.frictionPath ?? "logs/adapter-friction.jsonl";
  }

  listAdapters(): Array<{
    id: string;
    name: string;
    archetype: EvidenceCard["archetype"];
    endpoint: string;
    lastVerified: string;
  }> {
    return this.adapters.map((a) => ({
      id: a.id,
      name: a.name,
      archetype: a.archetype,
      endpoint: a.endpoint,
      lastVerified: a.lastVerified,
    }));
  }

  findMatchingAdapters(market: CompetitionMarket): PrimaryAdapter[] {
    return this.adapters.filter((a) => a.matches(market));
  }

  async runForMarket(
    market: CompetitionMarket,
    opts?: {
      fetchFn?: typeof fetch;
      nowMs?: number;
      disabledAdapterIds?: Set<string>;
      skipConditionalEtag?: boolean;
    },
  ): Promise<{
    matchedAdapterIds: string[];
    cards: EvidenceCard[];
  }> {
    const matched = this.findMatchingAdapters(market).filter(
      (a) => !opts?.disabledAdapterIds?.has(a.id),
    );
    if (matched.length === 0) {
      return { matchedAdapterIds: [], cards: [] };
    }

    const ctx: AdapterRunContext = {
      fetchFn: opts?.fetchFn ?? fetch,
      stateStore: this.stateStore,
      logFriction: (entry) => appendAdapterFriction(this.frictionPath, entry),
      nowMs: opts?.nowMs ?? Date.now(),
      skipConditionalEtag: opts?.skipConditionalEtag,
    };

    const cards: EvidenceCard[] = [];
    for (const adapter of matched) {
      try {
        const result = await adapter.fetchEvidence(market, ctx);
        cards.push(...result);
      } catch (err) {
        ctx.logFriction({
          adapterId: adapter.id,
          marketAddress: market.address,
          endpoint: adapter.endpoint,
          status: 0,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return {
      matchedAdapterIds: matched.map((a) => a.id),
      cards,
    };
  }
}
