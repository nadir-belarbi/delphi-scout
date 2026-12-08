/**
 * Safe BigInt base-unit to USDC converter (default 6 decimals for USDC.e).
 * Strictly validates non-negative integer strings (`/^\d+$/`); returns 0 on invalid/negative/decimal inputs.
 */
export function baseUnitsToUsdc(
  value: string | number | bigint | null | undefined,
  decimals = 6,
): number {
  if (value === null || value === undefined) return 0;
  let raw: string;
  if (typeof value === "bigint") {
    if (value < 0n) return 0;
    raw = value.toString();
  } else if (typeof value === "number") {
    if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) return 0;
    raw = String(value);
  } else {
    raw = value.trim();
  }
  if (!/^\d+$/.test(raw)) return 0;

  const safeDecimals = Number.isInteger(decimals) && decimals >= 0 && decimals <= 18 ? decimals : 6;
  const bi = BigInt(raw);
  const scale = 10n ** BigInt(safeDecimals);
  const whole = bi / scale;
  const frac = bi % scale;
  const fracStr = frac.toString().padStart(safeDecimals, "0");
  const out = Number(`${whole.toString()}.${fracStr}`);
  return Number.isFinite(out) ? out : 0;
}
