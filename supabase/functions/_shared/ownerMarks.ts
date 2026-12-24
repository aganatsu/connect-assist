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
/** Timeframes the owner marks swings on (2026-12-24): 1H = the long-term structure; 30m / 15m / 10m / 5m = short-term. */
export type SwingTf = "1h" | "30m" | "15m" | "10m" | "5m";
export const SWING_TIMEFRAMES: readonly SwingTf[] = ["1h", "30m", "15m", "10m", "5m"];
export const SWING_TF_MINUTES: Record<SwingTf, number> = { "1h": 60, "30m": 30, "15m": 15, "10m": 10, "5m": 5 };
export const SWING_TF_LABEL: Record<SwingTf, string> = { "1h": "1H", "30m": "30m", "15m": "15m", "10m": "10m", "5m": "5m" };
export interface OwnerSwing { id?: string; symbol: string; barTime: string; price: number; label: SwingLabel; /** absent = "1h" */ timeframe?: SwingTf }
export const swingTf = (w: { timeframe?: SwingTf | string | null }): SwingTf =>
  (SWING_TIMEFRAMES as readonly string[]).includes(String(w.timeframe)) ? (w.timeframe as SwingTf) : "1h";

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

// ══ Step 3 — trading the owner's lines (owner rules 2026-12-24) ══════════════════════════════════════════════════════════
//   1. Direction comes from the owner's HH / HL / LH / LL only. H and L mark swings inside a range: drawn, never used for
//      direction.
//   2. A CLOSED 1H candle beyond the invalidation (last LH in a downtrend, last HL in an uptrend) FLIPS the side — the
//      broken line becomes the retest. The flip holds until a 1H close back beyond the start of the move, or until newer
//      swings give a clear direction of their own.
//   3. After a stop-out the bot takes no more trades that way until: the direction changes, the owner marks a new swing
//      after the stop, or a 1H candle closes beyond the leg's extreme (the owner's last swing low for shorts — "until the
//      LL breaks" — or any lower low since; mirror for longs).

export interface Bar1h { time: number; high: number; low: number; close: number }  // time = the candle's OPEN, ms
export interface OwnerFlip { at: number; from: "long" | "short"; to: "long" | "short"; close: number; level: number }
export interface OwnerTradeState {
  direction: "long" | "short" | null;
  reason: string;
  /** The 1H close that ends this side: last HL / LH from the swings, or the start of the move after a flip. */
  invalidation: number | null;
  /** When the current side began (ms): the swing that completed it, or the flip candle. */
  since: number | null;
  /** The latest flip that set the side, if any. */
  flip: OwnerFlip | null;
}

const isStructural = (w: OwnerSwing) => w.label !== "H" && w.label !== "L";
const fmtUtc = (ms: number) => new Date(ms).toISOString().slice(5, 16).replace("T", " ");

/** Rules 1–2: the side the bot trades now, from the owner's swings and the CLOSED 1H candles (oldest first). */
export function ownerTradeState(swings: OwnerSwing[], closed1h: Bar1h[], opts: { tfLabel?: string } = {}): OwnerTradeState {
  const tfl = opts.tfLabel ?? "1H";
  const structural = [...swings].filter(isStructural).sort((a, b) => Date.parse(a.barTime) - Date.parse(b.barTime));
  // The newest set of swings that gives a clear side (later swings may be mixed while price works out a flip).
  let base: OwnerDirection | null = null, baseEnd = 0;
  for (let k = structural.length; k >= 2; k--) {
    const d = directionFromSwings(structural.slice(0, k));
    if (d.direction) { base = d; baseEnd = k; break; }
  }
  if (!base) {
    const d = directionFromSwings(structural);
    const hl = swings.length > structural.length ? " (H / L are range swings and don't set direction)" : "";
    return { direction: null, reason: d.reason + hl, invalidation: null, since: null, flip: null };
  }
  const bars = [...closed1h].sort((a, b) => a.time - b.time);
  let dir = base.direction!, inval = base.invalidation!, reason = base.reason;
  let since = Date.parse(structural[baseEnd - 1].barTime);
  let refT = Date.parse((dir === "short" ? base.lastHigh! : base.lastLow!).barTime);  // where the move that would flip starts
  let flip: OwnerFlip | null = null;
  for (let guard = 0; guard < 20; guard++) {
    const brk = bars.find((b) => b.time > since && (dir === "long" ? b.close < inval : b.close > inval));
    if (!brk) break;
    const seg = bars.filter((b) => b.time >= refT && b.time <= brk.time);
    const to: "long" | "short" = dir === "short" ? "long" : "short";
    const level = to === "long" ? Math.min(...seg.map((b) => b.low)) : Math.max(...seg.map((b) => b.high));
    flip = { at: brk.time, from: dir, to, close: brk.close, level };
    const what = flip.from === "short" ? (guard === 0 ? "your LH" : "the flip level") : (guard === 0 ? "your HL" : "the flip level");
    reason = `${tfl} close ${brk.close} ${to === "long" ? "above" : "below"} ${what} ${inval} (${fmtUtc(brk.time)} UTC) → ${to === "long" ? "longs" : "shorts"}; flips back on a ${tfl} close ${to === "long" ? "below" : "above"} ${level}`;
    dir = to; inval = level; since = brk.time; refT = brk.time;
  }
  return { direction: dir, reason, invalidation: inval, since, flip };
}

export interface OwnerClosedTrade { direction: "long" | "short"; closedAt: number; stoppedOut: boolean }
export interface OwnerLock { locked: boolean; reason: string; stoppedAt: number | null; level: number | null }

/** Rule 3: is the current side locked by a recent stop-out? `trades` = the bot's closed My Levels trades on the pair. */
export function ownerLock(
  state: OwnerTradeState, swings: OwnerSwing[], closed1h: Bar1h[], trades: OwnerClosedTrade[], opts: { barMs?: number; tfLabel?: string } = {},
): OwnerLock {
  const barMs = opts.barMs ?? 3_600_000, tfl = opts.tfLabel ?? "1H";
  const none = (reason: string): OwnerLock => ({ locked: false, reason, stoppedAt: null, level: null });
  if (!state.direction) return none("no side");
  const last = [...trades].filter((t) => t.direction === state.direction).sort((a, b) => b.closedAt - a.closedAt)[0];
  if (!last || !last.stoppedOut) return none("no stop-out since the last trade");
  const t = last.closedAt;
  const structural = swings.filter(isStructural);
  const fresh = structural.find((w) => Date.parse(w.barTime) > t);
  if (fresh) return none(`new swing ${fresh.label} ${fresh.price} marked after the stop-out`);
  if (state.flip && state.flip.at > t) return none("the side flipped since the stop-out");
  if (state.since != null && state.since > t) return none("direction changed since the stop-out");
  const short = state.direction === "short";
  // The leg's extreme: the owner's last swing LOW before the stop for shorts ("until the LL breaks"), or any lower low
  // printed after it; mirror for longs (last swing HIGH). No such swing → the 24 hours before the stop.
  const anchor = structural.filter((w) => isHighLabel(w.label) !== short && Date.parse(w.barTime) <= t)
    .sort((a, b) => Date.parse(b.barTime) - Date.parse(a.barTime))[0];
  const from = anchor ? Date.parse(anchor.barTime) : t - 24 * 3_600_000;
  const leg = closed1h.filter((b) => b.time >= from && b.time <= t);
  const pts = [...leg.map((b) => (short ? b.low : b.high)), ...(anchor ? [anchor.price] : [])];
  if (!pts.length) return none("no 1H candles for the leg");
  const level = short ? Math.min(...pts) : Math.max(...pts);
  const brk = closed1h.find((b) => b.time + barMs > t && (short ? b.close < level : b.close > level));
  if (brk) return none(`${tfl} close ${brk.close} ${short ? "below" : "above"} the leg's ${short ? "low" : "high"} ${level} after the stop-out`);
  return {
    locked: true, stoppedAt: t, level,
    reason: `stopped out ${fmtUtc(t)} UTC → no more ${short ? "shorts" : "longs"} until a ${tfl} close ${short ? "below" : "above"} ${level}, a new swing you mark, or the side flips`,
  };
}

export interface OwnerLevelLike { timeframe: LevelTf; price: number }
/** The line to trade: the nearest one on the trade side of price (above for shorts, below for longs). */
export function ownerEntryLine<T extends OwnerLevelLike>(levels: T[], direction: "long" | "short", lastPrice: number): T | null {
  const side = levels.filter((l) => (direction === "short" ? l.price > lastPrice : l.price < lastPrice));
  side.sort((a, b) => Math.abs(a.price - lastPrice) - Math.abs(b.price - lastPrice));
  return side[0] ?? null;
}

/** Stop beyond the line plus room, at least the pair's minimum stop from `entry`. */
export function ownerStop(direction: "long" | "short", line: number, entry: number, room: number, minStop: number): number {
  return direction === "short" ? Math.max(line + room, entry + minStop) : Math.min(line - room, entry - minStop);
}

/** Target: the next DAILY line at least 1.5R away, else the next line at least 1.5R away, else 2R. */
export function ownerTarget(levels: OwnerLevelLike[], direction: "long" | "short", entry: number, stop: number): { target: number; why: string } {
  const risk = Math.abs(entry - stop), short = direction === "short";
  const ahead = levels.filter((l) => (short ? l.price < entry : l.price > entry) && Math.abs(l.price - entry) >= 1.5 * risk - 1e-12)
    .sort((a, b) => Math.abs(a.price - entry) - Math.abs(b.price - entry));
  const daily = ahead.find((l) => l.timeframe === "1d");
  if (daily) return { target: daily.price, why: `next daily line ${daily.price}` };
  if (ahead[0]) return { target: ahead[0].price, why: `next ${OWNER_LEVEL_NAME[ahead[0].timeframe]} line ${ahead[0].price}` };
  return { target: short ? entry - 2 * risk : entry + 2 * risk, why: "2R (no line 1.5R away)" };
}

// ══ Two layers (owner 2026-12-24): long-term (1H) and short-term (30m / 15m / 10m / 5m) structure ═════════════════════════
/**
 * The owner's swings split by layer: long-term = 1H; short-term = ONE lower timeframe — the one with the most recent swing
 * (the structure the owner is working on now). Other lower-timeframe swings are drawings only.
 */
export function ownerLayers(swings: OwnerSwing[]): { lt: OwnerSwing[]; st: { tf: SwingTf; swings: OwnerSwing[] } | null } {
  const lt = swings.filter((w) => swingTf(w) === "1h");
  const lower = swings.filter((w) => swingTf(w) !== "1h").sort((a, b) => Date.parse(b.barTime) - Date.parse(a.barTime));
  if (!lower.length) return { lt, st: null };
  const tf = swingTf(lower[0]);
  return { lt, st: { tf, swings: swings.filter((w) => swingTf(w) === tf) } };
}

/** Candles of `minutes` built from shorter candles (e.g. 10m from 5m), bucketed on UTC multiples; times in ms (bar open). */
export function aggregateBars<T extends { time: number; open?: number; high: number; low: number; close: number }>(
  bars: T[], minutes: number,
): { time: number; open: number; high: number; low: number; close: number }[] {
  const ms = minutes * 60_000, out: { time: number; open: number; high: number; low: number; close: number }[] = [];
  for (const b of [...bars].sort((x, y) => x.time - y.time)) {
    const t = Math.floor(b.time / ms) * ms, last = out[out.length - 1];
    if (last && last.time === t) { last.high = Math.max(last.high, b.high); last.low = Math.min(last.low, b.low); last.close = b.close; }
    else out.push({ time: t, open: b.open ?? b.close, high: b.high, low: b.low, close: b.close });
  }
  return out;
}
