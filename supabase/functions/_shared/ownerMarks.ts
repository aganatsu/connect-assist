// My Levels (owner request 2026-12-24): the owner draws the levels and the structure, the bot does the rest.
// PURE — shared by the chart page (src/) and, from step 2, the scanner, so both read the owner's marks the same way.
//
//   Levels: pasted from TradingView. Daily lines are drawn RED, 4H lines DARK GREEN. A line below price is support,
//           above price resistance — its role is its side of price, never stored.
//   Swings: marked on the 1H (HH / HL / LH / LL). Direction = the last swing high + the last swing low:
//           HH + HL → longs only, LH + LL → shorts only, anything else → no trade.
//           A 1H close through the last HL (longs) / LH (shorts) breaks the owner's structure.

export type LevelTf = "1d" | "4h";
export type SwingLabel = "HH" | "HL" | "LH" | "LL";
export const SWING_LABELS: readonly SwingLabel[] = ["HH", "HL", "LH", "LL"];

export interface OwnerLevel { id?: string; symbol: string; timeframe: LevelTf; price: number; status?: "active" | "dead" }
export interface OwnerSwing { id?: string; symbol: string; barTime: string; price: number; label: SwingLabel }

/** Owner's colours: daily red, 4H dark green. */
export const OWNER_LEVEL_COLOR: Record<LevelTf, string> = { "1d": "#ef4444", "4h": "#15803d" };
export const OWNER_LEVEL_NAME: Record<LevelTf, string> = { "1d": "Daily", "4h": "4H" };

const isHighLabel = (l: SwingLabel) => l === "HH" || l === "LH";

/** A swing sits on its candle's high (HH, LH) or low (HL, LL) — clicks snap there. */
export function snapSwingPrice(candle: { high: number; low: number }, label: SwingLabel): number {
  return isHighLabel(label) ? candle.high : candle.low;
}

/**
 * Prices pasted from TradingView's price axis or typed by hand, in any mix of newlines, spaces, semicolons, tabs or
 * commas. "3,836.973" / "46,614.44" are thousands separators (one number); "3836.973, 3761.086" is a list.
 * Returns unique positive prices, highest first, plus anything that was not a number.
 */
export function parseLevelPaste(text: string): { prices: number[]; rejected: string[] } {
  const prices: number[] = [], rejected: string[] = [];
  for (const chunk of String(text ?? "").split(/[\s;|]+/).filter(Boolean)) {
    const pieces = /^\d{1,3}(,\d{3})+(\.\d+)?$/.test(chunk) ? [chunk.replace(/,/g, "")] : chunk.split(",").filter(Boolean);
    for (const p of pieces) {
      const v = Number(p);
      if (/^\d+(\.\d+)?$/.test(p) && Number.isFinite(v) && v > 0) prices.push(v);
      else rejected.push(p);
    }
  }
  const uniq = [...new Set(prices)].sort((a, b) => b - a);
  return { prices: uniq, rejected };
}

export interface OwnerDirection {
  direction: "long" | "short" | null;
  lastHigh: OwnerSwing | null;
  lastLow: OwnerSwing | null;
  /** The level a 1H close must not cross: last HL for longs, last LH for shorts. */
  invalidation: number | null;
  reason: string;
}

/** Direction from the owner's 1H swings: the last swing high and the last swing low decide. */
export function directionFromSwings(swings: OwnerSwing[]): OwnerDirection {
  const s = [...swings].sort((a, b) => Date.parse(a.barTime) - Date.parse(b.barTime));
  const lastHigh = [...s].reverse().find((w) => isHighLabel(w.label)) ?? null;
  const lastLow = [...s].reverse().find((w) => !isHighLabel(w.label)) ?? null;
  if (!lastHigh || !lastLow) {
    return { direction: null, lastHigh, lastLow, invalidation: null, reason: "Mark at least one swing high and one swing low on the 1H" };
  }
  if (lastHigh.label === "HH" && lastLow.label === "HL") {
    return { direction: "long", lastHigh, lastLow, invalidation: lastLow.price, reason: "HH + HL → longs only" };
  }
  if (lastHigh.label === "LH" && lastLow.label === "LL") {
    return { direction: "short", lastHigh, lastLow, invalidation: lastHigh.price, reason: "LH + LL → shorts only" };
  }
  return { direction: null, lastHigh, lastLow, invalidation: null, reason: `${lastHigh.label} + ${lastLow.label} → mixed, no trade` };
}

/** True when a 1H close has broken the owner's structure (below the last HL for longs, above the last LH for shorts). */
export function structureBroken(d: OwnerDirection, close1h: number): boolean {
  if (d.invalidation == null || d.direction == null) return false;
  return d.direction === "long" ? close1h < d.invalidation : close1h > d.invalidation;
}

/** A line's role is its side of price. */
export const levelRole = (price: number, lastPrice: number): "support" | "resistance" => (price < lastPrice ? "support" : "resistance");
