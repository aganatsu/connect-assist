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
//
// The My Levels style (owner 2026-12-24): the reversal check timeframe and the management of these trades are their own
// settings (resolveMyLevelsSettings; management all OFF by default — the owner adjusts stop and target). Two layers:
// long-term = the owner's 1H swings, short-term = their swings on ONE lower timeframe (30m / 15m / 10m / 5m). When the
// short-term side is against the long-term side the bot sells (buys) the short-term lines DOWN (UP) INTO the long-term
// buy (sell) line — that line is the short-term trade's target — and keeps the long-term order on that line.
import {
  ownerEntryLine, ownerStop, ownerTarget, OWNER_LEVEL_NAME, type LevelTf, type OwnerLock, type OwnerTradeState,
} from "./ownerMarks.ts";

export const MYL_ZONE_PREFIX = "MYL";
export const MYL_ORDER_TTL_MS = 24 * 3_600_000;
export const MYL_ROOM_ATR = 0.25;

export const isMyLevelsOrder = (o: { entry_zone_type?: string | null }) =>
  typeof o.entry_zone_type === "string" && o.entry_zone_type.startsWith(`${MYL_ZONE_PREFIX}-`);

/** "lt" = traded on the long-term (1H) side; "st" = a short-term trade into the long-term line. Tag: MYL-<tf> / MYL-ST-<tf>. */
export type MyLevelsRole = "lt" | "st";
export const myLevelsRole = (o: { entry_zone_type?: string | null }): MyLevelsRole =>
  typeof o.entry_zone_type === "string" && o.entry_zone_type.startsWith(`${MYL_ZONE_PREFIX}-ST-`) ? "st" : "lt";
export const myLevelsZoneType = (role: MyLevelsRole, lineTf: LevelTf) => role === "st" ? `${MYL_ZONE_PREFIX}-ST-${lineTf}` : `${MYL_ZONE_PREFIX}-${lineTf}`;

/** The My Levels style: its own reversal-check timeframe and management (Bot Config → My Levels Live). */
export type MyLevelsConfirmTf = "1m" | "5m" | "15m" | "30m";
export const MYL_CONFIRM_TFS: readonly MyLevelsConfirmTf[] = ["1m", "5m", "15m", "30m"];
export interface MyLevelsSettings { confirmTf: MyLevelsConfirmTf; partialTP: boolean; breakEven: boolean; trailing: boolean; maxHoldHours: number }
// deno-lint-ignore no-explicit-any
export function resolveMyLevelsSettings(raw: any): MyLevelsSettings {
  const s = raw?.strategy ?? {};
  const tf = String(s.myLevelsConfirmTf ?? "5m");
  const hours = Number(s.myLevelsMaxHoldHours);
  return {
    confirmTf: (MYL_CONFIRM_TFS as readonly string[]).includes(tf) ? tf as MyLevelsConfirmTf : "5m",
    partialTP: s.myLevelsPartialTP === true, breakEven: s.myLevelsBreakEven === true, trailing: s.myLevelsTrailing === true,
    maxHoldHours: Number.isFinite(hours) && hours > 0 ? hours : 0,
  };
}
/** Written onto a My Levels position as trade_overrides: management reads these before the live Bot Config. */
export const myLevelsTradeOverrides = (m: MyLevelsSettings) => ({
  partialTPEnabled: m.partialTP, breakEvenEnabled: m.breakEven, trailingStopEnabled: m.trailing,
  maxHoldEnabled: m.maxHoldHours > 0, ...(m.maxHoldHours > 0 ? { maxHoldHours: m.maxHoldHours } : {}),
});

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
  /** Short-term trade into the long-term line: that line is the target (must be ≥ 1.5R away). */
  fixedTarget?: { price: number; why: string } | null;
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
  const t = i.fixedTarget ? { target: i.fixedTarget.price, why: i.fixedTarget.why } : ownerTarget(i.levels, dir, line.price, stop);
  const ratio = (dir === "short" ? line.price - t.target : t.target - line.price) / Math.abs(line.price - stop);
  if (i.fixedTarget && !(ratio >= 1.5 - 1e-9)) {
    return { ok: false, status: "my_levels_short_term_r", reason: `My Levels: short-term ${dir === "short" ? "sell" : "buy"} at ${line.price} has only ${ratio.toFixed(2)}R to ${t.why} (needs 1.5R)` };
  }
  return {
    ok: true, direction: dir, line: line.price, timeframe: line.timeframe, room, minStop: i.minStop,
    stop, target: t.target, targetWhy: t.why, ratio, zoneLow: line.price - room, zoneHigh: line.price + room,
  };
}

/** Context stored on the order (signal_reason.myLevels) — what the hunt and the fill need. */
export interface MyLevelsOrderCtx {
  line: number; timeframe: LevelTf; room: number; minStop: number; levels: MyLevelsLine[];
  side: string; lock: string | null;
  role?: MyLevelsRole;
  /** The reversal-check timeframe for this order (My Levels style). Absent = the style's. */
  confirmTf?: MyLevelsConfirmTf;
  /** Short-term trade: the long-term line it sells / buys into — kept as the target at the fill. */
  fixedTarget?: { price: number; why: string } | null;
  /** Management for the position (trade_overrides). Absent = the live Bot Config. */
  management?: MyLevelsSettings;
}

export interface MyLevelsLayer { state: OwnerTradeState; lock: OwnerLock }
export interface MyLevelsPairState { lt: MyLevelsLayer; st: (MyLevelsLayer & { tf: string }) | null; levels: MyLevelsLine[] }
export type MyLevelsOkPlan = Extract<MyLevelsPlan, { ok: true }> & { role: MyLevelsRole; fixedTarget: { price: number; why: string } | null };

/**
 * The orders for a pair now. Short-term side absent, unclear or WITH the long-term side → one long-term order (as before).
 * Short-term side AGAINST the long-term side → the long-term order on its line (the buy / sell area) PLUS a short-term order
 * on the nearest line the short-term way, targeting that long-term line. No long-term side → the short-term side alone.
 */
export function planMyLevelsOrders(i: {
  pair: MyLevelsPairState; lastPrice: number; h1Atr: number | null; minStop: number; currentLines?: Partial<Record<MyLevelsRole, number | null>>;
}): { plans: MyLevelsOkPlan[]; skipped: { role: MyLevelsRole; status: string; reason: string }[] } {
  const plans: MyLevelsOkPlan[] = [], skipped: { role: MyLevelsRole; status: string; reason: string }[] = [];
  const base = { levels: i.pair.levels, lastPrice: i.lastPrice, h1Atr: i.h1Atr, minStop: i.minStop };
  const ltDir = i.pair.lt.state.direction, st = i.pair.st, stDir = st?.state.direction ?? null;
  const take = (role: MyLevelsRole, p: MyLevelsPlan, fixedTarget: { price: number; why: string } | null) => {
    if (p.ok) plans.push({ ...p, role, fixedTarget }); else skipped.push({ role, status: p.status, reason: p.reason });
    return p;
  };
  if (!st || !stDir || stDir === ltDir) {
    take("lt", planMyLevelsOrder({ ...base, ...i.pair.lt, currentLine: i.currentLines?.lt }), null);
    return { plans, skipped };
  }
  if (!ltDir) {
    take("st", planMyLevelsOrder({ ...base, ...st, currentLine: i.currentLines?.st }), null);
    return { plans, skipped };
  }
  const lt = take("lt", planMyLevelsOrder({ ...base, ...i.pair.lt, currentLine: i.currentLines?.lt }), null);
  if (!lt.ok) {
    skipped.push({ role: "st", status: "my_levels_no_area", reason: `My Levels: short-term ${stDir === "short" ? "sells" : "buys"} need your long-term ${ltDir === "long" ? "buy" : "sell"} line to aim at — ${lt.reason}` });
    return { plans, skipped };
  }
  const area = { price: lt.line, why: `your long-term ${ltDir === "long" ? "buy" : "sell"} line ${lt.line}` };
  take("st", planMyLevelsOrder({ ...base, ...st, currentLine: i.currentLines?.st, fixedTarget: area }), area);
  return { plans, skipped };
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
  const t = i.ctx.fixedTarget ? { target: i.ctx.fixedTarget.price, why: i.ctx.fixedTarget.why } : ownerTarget(i.ctx.levels, i.direction, i.fill, stop);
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

/** Role-aware: why a live My Levels order must go now (or null). `pair` undefined = the owner has no swings on the pair. */
export function myLevelsOrderCancelReason(
  order: { direction: string; entry_price: number | string; entry_zone_type?: string | null }, liveOn: boolean, pair: MyLevelsPairState | undefined,
): string | null {
  if (myLevelsRole(order) === "lt") return myLevelsCancelReason(order, liveOn, pair?.lt.state, pair?.lt.lock);
  if (!liveOn) return "My Levels: My Levels Live switched off";
  if (!pair?.st) return "My Levels: your short-term swings on this pair were removed";
  const st = pair.st.state;
  if (!st.direction) return `My Levels: no short-term side now — ${st.reason}`;
  if (st.direction !== order.direction) return `My Levels: your short-term side is now ${st.direction === "long" ? "LONGS" : "SHORTS"} — ${st.reason}`;
  if (pair.lt.state.direction === st.direction) return "My Levels: short-term and long-term agree now — the long-term order trades it";
  if (pair.st.lock.locked) return `My Levels: ${pair.st.lock.reason}`;
  return null;
}

export const myLevelsLineName = (tf: LevelTf, price: number) => `${OWNER_LEVEL_NAME[tf]} ${price}`;
