/**
 * Deterministic Seeded 10,000-Run Spanish Congress D'Hondt-by-Province Monte Carlo Simulator.
 * Uses the exact 52 Spanish electoral constituencies (total = 350 seats) and 3% provincial threshold.
 * Strictly requires real poll inputs — never invents polling data.
 */

export interface SpainProvince {
  name: string;
  seats: number;
  /** Baseline regional multiplier for Vox relative to national share (historical 2023 Congress ratios) */
  voxFactor: number;
}

export const SPAIN_52_PROVINCES: SpainProvince[] = [
  { name: "Madrid", seats: 37, voxFactor: 1.13 },
  { name: "Barcelona", seats: 32, voxFactor: 0.61 },
  { name: "Valencia", seats: 16, voxFactor: 1.25 },
  { name: "Alicante", seats: 12, voxFactor: 1.32 },
  { name: "Sevilla", seats: 12, voxFactor: 1.07 },
  { name: "Malaga", seats: 11, voxFactor: 1.33 },
  { name: "Murcia", seats: 10, voxFactor: 1.76 },
  { name: "Cadiz", seats: 9, voxFactor: 1.23 },
  { name: "Bizkaia", seats: 8, voxFactor: 0.21 },
  { name: "A Coruna", seats: 8, voxFactor: 0.41 },
  { name: "Las Palmas", seats: 8, voxFactor: 0.92 },
  { name: "Illes Balears", seats: 8, voxFactor: 1.23 },
  { name: "Asturias", seats: 7, voxFactor: 1.01 },
  { name: "Granada", seats: 7, voxFactor: 1.31 },
  { name: "Pontevedra", seats: 7, voxFactor: 0.39 },
  { name: "Santa Cruz de Tenerife", seats: 7, voxFactor: 0.85 },
  { name: "Zaragoza", seats: 7, voxFactor: 1.21 },
  { name: "Almeria", seats: 6, voxFactor: 1.72 },
  { name: "Cordoba", seats: 6, voxFactor: 1.13 },
  { name: "Gipuzkoa", seats: 6, voxFactor: 0.18 },
  { name: "Girona", seats: 6, voxFactor: 0.56 },
  { name: "Tarragona", seats: 6, voxFactor: 0.84 },
  { name: "Toledo", seats: 6, voxFactor: 1.59 },
  { name: "Badajoz", seats: 5, voxFactor: 1.1 },
  { name: "Cantabria", seats: 5, voxFactor: 1.14 },
  { name: "Castellon", seats: 5, voxFactor: 1.29 },
  { name: "Ciudad Real", seats: 5, voxFactor: 1.32 },
  { name: "Huelva", seats: 5, voxFactor: 1.18 },
  { name: "Jaen", seats: 5, voxFactor: 1.19 },
  { name: "Navarra", seats: 5, voxFactor: 0.46 },
  { name: "Valladolid", seats: 5, voxFactor: 1.22 },
  { name: "Alava", seats: 4, voxFactor: 0.32 },
  { name: "Albacete", seats: 4, voxFactor: 1.35 },
  { name: "Burgos", seats: 4, voxFactor: 1.04 },
  { name: "Caceres", seats: 4, voxFactor: 1.11 },
  { name: "Leon", seats: 4, voxFactor: 1.04 },
  { name: "Lleida", seats: 4, voxFactor: 0.56 },
  { name: "Lugo", seats: 4, voxFactor: 0.35 },
  { name: "Ourense", seats: 4, voxFactor: 0.41 },
  { name: "La Rioja", seats: 4, voxFactor: 0.79 },
  { name: "Salamanca", seats: 4, voxFactor: 1.19 },
  { name: "Avila", seats: 3, voxFactor: 1.25 },
  { name: "Cuenca", seats: 3, voxFactor: 1.26 },
  { name: "Guadalajara", seats: 3, voxFactor: 1.56 },
  { name: "Huesca", seats: 3, voxFactor: 1.03 },
  { name: "Palencia", seats: 3, voxFactor: 1.05 },
  { name: "Segovia", seats: 3, voxFactor: 1.14 },
  { name: "Teruel", seats: 3, voxFactor: 1.07 },
  { name: "Zamora", seats: 3, voxFactor: 1.08 },
  { name: "Soria", seats: 2, voxFactor: 0.8 },
  { name: "Ceuta", seats: 1, voxFactor: 1.88 },
  { name: "Melilla", seats: 1, voxFactor: 1.32 },
];

export interface SpainPollShares {
  pp: number;
  psoe: number;
  vox: number;
  sumar: number;
  other: number;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rand: () => number): number {
  const u1 = Math.max(1e-12, rand());
  const u2 = rand();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

export function allocateDhondt(shares: Record<string, number>, seats: number, thresholdPct = 3): Record<string, number> {
  const allocated: Record<string, number> = {};
  const eligible = Object.entries(shares).filter(([, pct]) => pct >= thresholdPct);
  for (const [party] of eligible) allocated[party] = 0;

  for (let s = 0; s < seats; s += 1) {
    let bestParty = "";
    let bestQuot = -1;
    for (const [party, pct] of eligible) {
      const q = pct / ((allocated[party] ?? 0) + 1);
      if (q > bestQuot) {
        bestQuot = q;
        bestParty = party;
      }
    }
    if (bestParty) allocated[bestParty] = (allocated[bestParty] ?? 0) + 1;
  }
  return allocated;
}

export function simulateSpainVoxSeats(params: {
  nationalPoll: SpainPollShares;
  targetSeatsThreshold: number;
  runs?: number;
  seed?: number;
  nationalSigmaPp?: number;
}): {
  runs: number;
  seed: number;
  meanSeats: number;
  medianSeats: number;
  p10Seats: number;
  p90Seats: number;
  probAtOrAboveThresholdPct: number;
  csvRows: string[][];
} {
  const runs = Math.max(1, Math.floor(params.runs ?? 10_000));
  const seed = params.seed ?? 20261129;
  const sigma = params.nationalSigmaPp ?? 1.8;
  const rand = mulberry32(seed);

  const seatCounts: number[] = new Array(runs);
  let hits = 0;

  for (let r = 0; r < runs; r += 1) {
    const voxNat = Math.max(2, params.nationalPoll.vox + gaussian(rand) * sigma);
    const ppNat = Math.max(5, params.nationalPoll.pp + gaussian(rand) * sigma);
    const psoeNat = Math.max(5, params.nationalPoll.psoe + gaussian(rand) * sigma);
    const sumarNat = Math.max(2, params.nationalPoll.sumar + gaussian(rand) * (sigma * 0.7));
    const otherNat = Math.max(2, params.nationalPoll.other);

    let voxSeats = 0;
    for (const prov of SPAIN_52_PROVINCES) {
      const provVox = Math.max(0.5, voxNat * prov.voxFactor + gaussian(rand) * 1.1);
      const alloc = allocateDhondt(
        {
          PP: ppNat,
          PSOE: psoeNat,
          VOX: provVox,
          SUMAR: sumarNat,
          OTHER: otherNat,
        },
        prov.seats,
        3,
      );
      voxSeats += alloc.VOX ?? 0;
    }
    seatCounts[r] = voxSeats;
    if (voxSeats >= params.targetSeatsThreshold) hits += 1;
  }

  seatCounts.sort((a, b) => a - b);
  const meanSeats = Number((seatCounts.reduce((s, x) => s + x, 0) / runs).toFixed(2));
  const medianSeats = seatCounts[Math.floor(runs * 0.5)]!;
  const p10Seats = seatCounts[Math.floor(runs * 0.1)]!;
  const p90Seats = seatCounts[Math.floor(runs * 0.9)]!;
  const probAtOrAboveThresholdPct = Number(((hits / runs) * 100).toFixed(1));

  const csvRows: string[][] = [
    ["metric", "value", "notes"],
    ["simulation_runs", String(runs), `seed=${seed}`],
    ["national_vox_poll_pct", String(params.nationalPoll.vox), `sigma=${sigma}pp`],
    ["threshold_seats", String(params.targetSeatsThreshold), "of 350 total Congress seats"],
    ["mean_vox_seats", String(meanSeats), "52-province D'Hondt (3% floor)"],
    ["median_vox_seats", String(medianSeats), "p50"],
    ["p10_p90_vox_seats", `${p10Seats}-${p90Seats}`, "80% interval"],
    ["prob_at_or_above_threshold_pct", String(probAtOrAboveThresholdPct), `P(VOX >= ${params.targetSeatsThreshold})`],
  ];

  return {
    runs,
    seed,
    meanSeats,
    medianSeats,
    p10Seats,
    p90Seats,
    probAtOrAboveThresholdPct,
    csvRows,
  };
}
