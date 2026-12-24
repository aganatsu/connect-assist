// My Levels Live (step 3) — order planning, fill re-anchor and cancel rules.
import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  isMyLevelsOrder, myLevelsCancelReason, myLevelsFillGeometry, planMyLevelsOrder, resolveMyLevelsLive, type MyLevelsOrderCtx,
} from "../../functions/_shared/myLevelsLive.ts";
import type { OwnerLock, OwnerTradeState } from "../../functions/_shared/ownerMarks.ts";

const LEVELS = [
  { timeframe: "1d" as const, price: 3648.196 }, { timeframe: "4h" as const, price: 3626.741 },
  { timeframe: "4h" as const, price: 3609.768 }, { timeframe: "1d" as const, price: 3598.023 }, { timeframe: "1d" as const, price: 3556.534 },
];
const SHORT: OwnerTradeState = { direction: "short", reason: "LH + LL → shorts only", invalidation: 3620.696, since: 0, flip: null };
const LONG: OwnerTradeState = { direction: "long", reason: "flip", invalidation: 3568.752, since: 0, flip: null };
const OPEN: OwnerLock = { locked: false, reason: "", stoppedAt: null, level: null };

Deno.test("switch: off unless strategy.myLevelsLiveEnabled === true; orders are tagged MYL-<tf>", () => {
  assertEquals(resolveMyLevelsLive(null), false);
  assertEquals(resolveMyLevelsLive({ strategy: { myLevelsLiveEnabled: "true" } }), false);
  assertEquals(resolveMyLevelsLive({ strategy: { myLevelsLiveEnabled: true } }), true);
  assert(isMyLevelsOrder({ entry_zone_type: "MYL-4h" }));
  assert(!isMyLevelsOrder({ entry_zone_type: "BRK-OB" }) && !isMyLevelsOrder({ entry_zone_type: null }));
});

Deno.test("plan: shorts → nearest line ABOVE price; stop line + max(room, min stop); target next daily ≥ 1.5R", () => {
  const p = planMyLevelsOrder({ state: SHORT, lock: OPEN, levels: LEVELS, lastPrice: 3600, h1Atr: 10, minStop: 7 });
  assert(p.ok);
  assertEquals(p.line, 3609.768);
  assertEquals(p.timeframe, "4h");
  assertEquals(p.room, 2.5);
  assertEquals(+p.stop.toFixed(3), 3616.768);                   // the 7-point minimum beats 2.5 of room
  assertEquals(p.target, 3598.023);                               // 11.7 points = 1.7R from the line (re-picked at the fill)
  assertEquals(+p.zoneLow.toFixed(3), 3607.268);
  assertEquals(+p.zoneHigh.toFixed(3), 3612.268);
});

Deno.test("plan: longs → nearest line BELOW price (24 Dec retest of 3,609.77 → target daily 3,648.20)", () => {
  const p = planMyLevelsOrder({ state: LONG, lock: OPEN, levels: LEVELS, lastPrice: 3618, h1Atr: 10, minStop: 7 });
  assert(p.ok);
  assertEquals(p.line, 3609.768);
  assertEquals(p.target, 3648.196);
});

Deno.test("plan: the live order's line is kept while price is past it by less than the room", () => {
  const p = planMyLevelsOrder({ state: SHORT, lock: OPEN, levels: LEVELS, lastPrice: 3611, h1Atr: 10, minStop: 7, currentLine: 3609.768 });
  assert(p.ok);
  assertEquals(p.line, 3609.768);
  const q = planMyLevelsOrder({ state: SHORT, lock: OPEN, levels: LEVELS, lastPrice: 3613, h1Atr: 10, minStop: 7, currentLine: 3609.768 });
  assert(q.ok);
  assertEquals(q.line, 3626.741);                                // through by more than the room → the next line up
  const r = planMyLevelsOrder({ state: SHORT, lock: OPEN, levels: LEVELS, lastPrice: 3611, h1Atr: 10, minStop: 7 });
  assert(r.ok);
  assertEquals(r.line, 3626.741);                                // no live order there → strictly the side of price
});

Deno.test("plan: no side / locked / no line / no ATR → no order, with the reason", () => {
  const none = planMyLevelsOrder({ state: { ...SHORT, direction: null, reason: "HH + LL → mixed, no trade" }, lock: OPEN, levels: LEVELS, lastPrice: 3600, h1Atr: 10, minStop: 7 });
  assert(!none.ok && none.status === "my_levels_no_side" && none.reason.includes("mixed"));
  const locked = planMyLevelsOrder({ state: SHORT, lock: { locked: true, reason: "stopped out 12-22 14:45 UTC → …", stoppedAt: 1, level: 3567.605 }, levels: LEVELS, lastPrice: 3600, h1Atr: 10, minStop: 7 });
  assert(!locked.ok && locked.status === "my_levels_locked");
  const noLine = planMyLevelsOrder({ state: SHORT, lock: OPEN, levels: LEVELS, lastPrice: 3700, h1Atr: 10, minStop: 7 });
  assert(!noLine.ok && noLine.status === "my_levels_no_line");
  const noAtr = planMyLevelsOrder({ state: SHORT, lock: OPEN, levels: LEVELS, lastPrice: 3600, h1Atr: null, minStop: 7 });
  assert(!noAtr.ok && noAtr.status === "my_levels_no_atr");
});

Deno.test("fill: stop re-anchored to the real fill, target re-picked, money at risk kept", () => {
  const ctx: MyLevelsOrderCtx = { line: 3609.768, timeframe: "4h", room: 2.5, minStop: 7, levels: LEVELS, side: "", lock: null };
  // 24 Dec: the 5-minute reversal filled the long at 3,613.40 → stop 3,606.40 (7 points), target 3,648.20
  const g = myLevelsFillGeometry({ direction: "long", fill: 3613.4, ctx, plannedEntry: 3609.768, plannedStop: 3602.768, plannedSize: 1 });
  assertEquals(+g.stop.toFixed(2), 3606.4);
  assertEquals(g.target, 3648.196);
  assertEquals(g.size, 1);                                         // same 7-point risk → same size
  // a short filled well below the line: stop = line + room (12.25 points from the fill) → smaller size
  const s = myLevelsFillGeometry({ direction: "short", fill: 3600, ctx, plannedEntry: 3609.768, plannedStop: 3616.768, plannedSize: 1 });
  assertEquals(+s.stop.toFixed(3), 3612.268);
  assertEquals(s.size, 0.57);                                      // 7 / 12.268, rounded down
  assertEquals(s.target, 3556.534);
});

Deno.test("cancel: switch off, swings removed, no side, side flipped, locked → cancel; otherwise keep", () => {
  const o = { direction: "short", entry_price: 3609.768 };
  assert(myLevelsCancelReason(o, false, SHORT, OPEN)?.includes("switched off"));
  assert(myLevelsCancelReason(o, true, undefined, undefined)?.includes("removed"));
  assert(myLevelsCancelReason(o, true, { ...SHORT, direction: null, reason: "mixed" }, OPEN)?.includes("no trade now"));
  assert(myLevelsCancelReason(o, true, LONG, OPEN)?.includes("your side is now LONGS"));
  assert(myLevelsCancelReason(o, true, SHORT, { locked: true, reason: "stopped out", stoppedAt: 1, level: 1 })?.includes("stopped out"));
  assertEquals(myLevelsCancelReason(o, true, SHORT, OPEN), null);
});
