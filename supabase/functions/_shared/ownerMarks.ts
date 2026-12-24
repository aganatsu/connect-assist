// My Levels (owner request 2026-12-24): the owner draws the levels and the structure, the bot does the rest.
// PURE — shared by the chart page (src/) and, from step 2, the scanner, so both read the owner's marks the same way.
//
//   Levels: pasted from TradingView. Daily lines are drawn RED, 4H lines DARK GREEN. A line below price is support,
//           above price resistance — its role is its side of price, never stored.
//   Swings: marked on the 1H (HH / HL / LH / LL, plus H / L). Direction = the last swing high + the last swing low:
//           HH + HL → longs only, LH + LL → shorts only, anything else → no trade.
//           H = the potential FIRST high of a new uptrend; L = the potential first low of a new downtrend (owner,
//           2026-12-24). An H only turns the trend if it is ABOVE the previous swing high (it broke the downtrend):
//           then it reads like an HH — LL → H = no trade, H + HL = longs. An H BELOW the previous high is just the
//           downtrend's retracement high: it reads like an LH and shorts continue. Mirror for L (below the previous
//           low → reads LL, a turn; above it → reads HL, the uptrend continues).
//           A 1H close through the last HL (longs) / LH (shorts) breaks the owner's structure.

export type LevelTf = "1d" | "4h";
export type SwingLabel = "HH" | "HL" | "LH" | "LL" | "H" | "L";
export const SWING_LABELS: readonly SwingLabel[] = ["HH", "HL", "LH", "LL", "H", "L"];

export interface OwnerLevel { id?: string; symbol: string; timeframe: LevelTf; price: number; status?: "active" | "dead" }
export interface OwnerSwing { id?: string; symbol: string; barTime: string; price: number; label: SwingLabel }

/** Owner's colours: daily red, 4H dark green. */
export const OWNER_LEVEL_COLOR: Record<LevelTf, string> = { "1d": "#ef4444", "4h": "#15803d" };
export const OWNER_LEVEL_NAME: Record<LevelTf, string> = { "1d": "Daily", "4h": "4H" };

export const isHighLabel = (l: SwingLabel) => l === "HH" || l === "LH" || l === "H";
/**
 * How a swing reads for direction. H: above the previous swing high → HH (a turn), below it → LH (a retracement);
 * no previous high → HH. L: below the previous swing low → LL (a turn), above it → HL; no previous low → LL.
 */
function readAs(w: OwnerSwing, sorted: OwnerSwing[]): SwingLabel {
  if (w.label !== "H" && w.label !== "L") return w.label;
  const t = Date.parse(w.barTime);
  const prev = [...sorted].reverse().find((x) => Date.parse(x.barTime) < t && isHighLabel(x.label) === (w.label === "H"));
  if (w.label === "H") return !prev || w.price > prev.price ? "HH" : "LH";
  return !prev || w.price < prev.price ? "LL" : "HL";
}

/** A swing sits on its candle's high (HH, LH, H) or low (HL, LL, L) — clicks snap there. */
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
  const hi = readAs(lastHigh, s), lo = readAs(lastLow, s);
  const tag = (w: OwnerSwing, r: SwingLabel) => (w.label === r ? w.label : `${w.label} (reads as ${r})`);
  const pair = `${tag(lastHigh, hi)} + ${tag(lastLow, lo)}`;
  if (hi === "HH" && lo === "HL") {
    return { direction: "long", lastHigh, lastLow, invalidation: lastLow.price, reason: `${pair} → longs only` };
  }
  if (hi === "LH" && lo === "LL") {
    return { direction: "short", lastHigh, lastLow, invalidation: lastHigh.price, reason: `${pair} → shorts only` };
  }
  const why = lastHigh.label === "H" && hi === "HH" ? " (downtrend broken — waiting for your HL)"
    : lastLow.label === "L" && lo === "LL" ? " (uptrend broken — waiting for your LH)" : "";
  return { direction: null, lastHigh, lastLow, invalidation: null, reason: `${pair} → mixed, no trade${why}` };
}

/** True when a 1H close has broken the owner's structure (below the last HL for longs, above the last LH for shorts). */
export function structureBroken(d: OwnerDirection, close1h: number): boolean {
  if (d.invalidation == null || d.direction == null) return false;
  return d.direction === "long" ? close1h < d.invalidation : close1h > d.invalidation;
}

/** A line's role is its side of price. */
export const levelRole = (price: number, lastPrice: number): "support" | "resistance" => (price < lastPrice ? "support" : "resistance");

/**
 * The first CLOSED 1H candle after the owner's latest swing that closed through the structure's invalidation
 * (below the last HL for longs, above the last LH for shorts), or null. Pass closed candles only.
 */
export function structureBreak(d: OwnerDirection, closed1h: { time: number; close: number }[]): { time: number; close: number } | null {
  if (d.invalidation == null || d.direction == null || !d.lastHigh || !d.lastLow) return null;
  const after = Math.max(Date.parse(d.lastHigh.barTime), Date.parse(d.lastLow.barTime));
  return closed1h.find((c) => c.time > after && (d.direction === "long" ? c.close < d.invalidation! : c.close > d.invalidation!)) ?? null;
}

/**
 * Labels that contradict the prices, oldest first: HH not above the previous swing high, LH not below it, HL not
 * above the previous swing low, LL not below it; and two highs (or two lows) in a row. H / L are not price-checked
 * (they mark a potential turn).
 */
export function labelWarnings(swings: OwnerSwing[], fmt: (p: number) => string = (p) => String(p)): string[] {
  const s = [...swings].sort((a, b) => Date.parse(a.barTime) - Date.parse(b.barTime));
  const out: string[] = [];
  let prevHigh: OwnerSwing | null = null, prevLow: OwnerSwing | null = null, prev: OwnerSwing | null = null;
  for (const w of s) {
    const high = isHighLabel(w.label);
    if (prev && isHighLabel(prev.label) === high) out.push(`Two swing ${high ? "highs" : "lows"} in a row (${prev.label} ${fmt(prev.price)} then ${w.label} ${fmt(w.price)}) — is a ${high ? "low" : "high"} missing between them?`);
    const ref = high ? prevHigh : prevLow;
    if (ref) {
      const above = w.price > ref.price, word = high ? "high" : "low";
      if (w.label === "HH" && !above) out.push(`Your HH at ${fmt(w.price)} is not above your previous ${word} ${fmt(ref.price)} — should it be LH?`);
      if (w.label === "LH" && above) out.push(`Your LH at ${fmt(w.price)} is above your previous ${word} ${fmt(ref.price)} — should it be HH?`);
      if (w.label === "HL" && !above) out.push(`Your HL at ${fmt(w.price)} is not above your previous ${word} ${fmt(ref.price)} — should it be LL?`);
      if (w.label === "LL" && above) out.push(`Your LL at ${fmt(w.price)} is above your previous ${word} ${fmt(ref.price)} — should it be HL?`);
    }
    if (high) prevHigh = w; else prevLow = w;
    prev = w;
  }
  return out;
}
