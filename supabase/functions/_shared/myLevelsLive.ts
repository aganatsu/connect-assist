// My Levels Live (step 3, owner decisions 2026-12-24) — the bot trades the owner's lines. PURE (no I/O): bot-scanner places,
// cancels and fills the orders; the tests pin the rules.
//
//   Side:   ownerTradeState (ownerMarks.ts) — the owner's HH/HL/LH/LL, flipped by a 1H close beyond the last LH / HL.
//   Lock:   ownerLock — after a stop-out, no more trades that way until the side flips, a new swing is marked, or the leg's
//           extreme breaks.
//   Order:  one Route 2 order per pair at the NEAREST line on the trade side (above price for shorts, below for longs).
//           The hunt arms on the touch of the line and fills on the bot's 5-minute reversal (detectZoneConfirmation) inside
//           the band line ± room, room = 0.25 × 1H ATR. Price leaving the band the right way keeps the hunt alive.
//   Stop:   beyond the line + room, at least the pair's minimum stop — re-anchored to the real fill price at the fill.
//   Target: next daily line ≥ 1.5R, else next line ≥ 1.5R, else 2R — re-checked at the fill.
//   The owner adjusts stop and target on the position afterwards (owner decision); management only ever tightens.
//   On a pair with the owner's swings the marks take over: the pair's own strategies (legacy, Breaker, V3, Scalper15) do not run.
import {
  ownerEntryLine, ownerStop, ownerTarget, OWNER_LEVEL_NAME, type LevelTf, type OwnerLock, type OwnerTradeState,
} from "./ownerMarks.ts";

export const MYL_ZONE_PREFIX = "MYL";
export const MYL_ORDER_TTL_MS = 24 * 3_600_000;
export const MYL_ROOM_ATR = 0.25;

export const isMyLevelsOrder = (o: { entry_zone_type?: string | null }) =>
  typeof o.entry_zone_type === "string" && o.entry_zone_type.startsWith(`${MYL_ZONE_PREFIX}-`);

/** Bot Config → "My Levels Live". Off unless config_json.strategy.myLevelsLiveEnabled === true exactly. */
// deno-lint-ignore no-explicit-any
export const resolveMyLevelsLive = (raw: any) => raw?.strategy?.myLevelsLiveEnabled === true;

export interface MyLevelsLine { timeframe: LevelTf; price: number }

export type MyLevelsPlan =
  | { ok: false; status: string; reason: string }
  | {
    ok: true; direction: "long" | "short"; line: number; timeframe: LevelTf; room: number; minStop: number;
    stop: number; target: number; targetWhy: string; ratio: number; zoneLow: number; zoneHigh: number;
  };

/** The order for a pair now (or why there is none). Planned with the entry AT the line; re-anchored at the fill. */
export function planMyLevelsOrder(i: {
  state: OwnerTradeState; lock: OwnerLock; levels: MyLevelsLine[]; lastPrice: number; h1Atr: number | null; minStop: number;
  /** The line of the pair's live My Levels order in this direction, if any: kept while price is past it by less than the room. */
  currentLine?: number | null;
}): MyLevelsPlan {
  if (!i.state.direction) return { ok: false, status: "my_levels_no_side", reason: `My Levels: no trade — ${i.state.reason}` };
  if (i.lock.locked) return { ok: false, status: "my_levels_locked", reason: `My Levels: ${i.lock.reason}` };
  if (!(i.h1Atr != null && i.h1Atr > 0)) return { ok: false, status: "my_levels_no_atr", reason: "My Levels: 1H ATR unavailable" };
  if (!(i.minStop > 0)) return { ok: false, status: "my_levels_no_min_stop", reason: "My Levels: pair minimum stop unavailable" };
  const dir = i.state.direction;
  const room = MYL_ROOM_ATR * i.h1Atr;
  const keep = i.currentLine == null ? null : i.levels.find((l) => Math.abs(l.price - i.currentLine!) < 1e-9 &&
    (dir === "short" ? l.price > i.lastPrice - room : l.price < i.lastPrice + room)) ?? null;
  const line = keep ?? ownerEntryLine(i.levels, dir, i.lastPrice);
  if (!line) {
    return { ok: false, status: "my_levels_no_line", reason: `My Levels: ${dir === "short" ? "shorts" : "longs"} — no line of yours ${dir === "short" ? "above" : "below"} price ${i.lastPrice}` };
  }
  const stop = ownerStop(dir, line.price, line.price, room, i.minStop);
  const t = ownerTarget(i.levels, dir, line.price, stop);
  const ratio = Math.abs(t.target - line.price) / Math.abs(line.price - stop);
  return {
    ok: true, direction: dir, line: line.price, timeframe: line.timeframe, room, minStop: i.minStop,
    stop, target: t.target, targetWhy: t.why, ratio, zoneLow: line.price - room, zoneHigh: line.price + room,
  };
}

/** Context stored on the order (signal_reason.myLevels) — what the fill needs to re-anchor stop and target. */
export interface MyLevelsOrderCtx {
  line: number; timeframe: LevelTf; room: number; minStop: number; levels: MyLevelsLine[];
  side: string; lock: string | null;
}

/**
 * At the fill: stop = beyond the line + room, at least the minimum stop from the REAL fill price; target re-picked from the
 * fill; size scaled so the money at risk stays what the order was sized for (legacy sizing; fill-time sizing re-sizes
 * from the new stop on its own).
 */
export function myLevelsFillGeometry(i: {
  direction: "long" | "short"; fill: number; ctx: MyLevelsOrderCtx; plannedEntry: number; plannedStop: number; plannedSize: number;
}): { stop: number; target: number; targetWhy: string; size: number; ratio: number } {
  const stop = ownerStop(i.direction, i.ctx.line, i.fill, i.ctx.room, i.ctx.minStop);
  const t = ownerTarget(i.ctx.levels, i.direction, i.fill, stop);
  const plannedRisk = Math.abs(i.plannedEntry - i.plannedStop), risk = Math.abs(i.fill - stop);
  const scaled = plannedRisk > 0 && risk > 0 ? i.plannedSize * (plannedRisk / risk) : i.plannedSize;
  const size = Math.max(0.01, Math.floor(scaled * 100 + 1e-9) / 100);
  return { stop, target: t.target, targetWhy: t.why, size, ratio: Math.abs(t.target - i.fill) / risk };
}

/** Why a live My Levels order must go now, or null to keep it. `state` undefined = the owner has no swings on the pair. */
export function myLevelsCancelReason(
  order: { direction: string; entry_price: number | string },
  liveOn: boolean, state: OwnerTradeState | undefined, lock: OwnerLock | undefined,
): string | null {
  if (!liveOn) return "My Levels: My Levels Live switched off";
  if (!state) return "My Levels: your swings on this pair were removed";
  if (!state.direction) return `My Levels: no trade now — ${state.reason}`;
  if (state.direction !== order.direction) return `My Levels: your side is now ${state.direction === "long" ? "LONGS" : "SHORTS"} — ${state.reason}`;
  if (lock?.locked) return `My Levels: ${lock.reason}`;
  return null;
}

export const myLevelsLineName = (tf: LevelTf, price: number) => `${OWNER_LEVEL_NAME[tf]} ${price}`;
