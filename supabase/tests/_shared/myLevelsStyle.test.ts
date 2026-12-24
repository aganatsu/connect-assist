// My Levels style (owner 2026-12-24): short-term structure on 30m / 15m / 10m / 5m traded INTO the long-term (1H) line, the
// style's own reversal timeframe and management.
import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { aggregateBars, ownerLayers, ownerLock, ownerTradeState, type OwnerSwing } from "../../functions/_shared/ownerMarks.ts";
import {
  myLevelsFillGeometry, myLevelsOrderCancelReason, myLevelsRole, myLevelsTradeOverrides, myLevelsZoneType, planMyLevelsOrders,
  resolveMyLevelsSettings, type MyLevelsPairState,
} from "../../functions/_shared/myLevelsLive.ts";
import type { OwnerLock, OwnerTradeState } from "../../functions/_shared/ownerMarks.ts";

const sw = (label: OwnerSwing["label"], price: number, iso: string, timeframe?: OwnerSwing["timeframe"]): OwnerSwing => ({ symbol: "XAU/USD", label, price, barTime: iso, timeframe });
const side = (direction: "long" | "short" | null, reason = "r"): OwnerTradeState => ({ direction, reason, invalidation: null, since: 0, flip: null });
const OPEN: OwnerLock = { locked: false, reason: "", stoppedAt: null, level: null };
const LEVELS = [
  { timeframe: "1d" as const, price: 3686.79 }, { timeframe: "1d" as const, price: 3648.2 }, { timeframe: "4h" as const, price: 3642.31 },
  { timeframe: "4h" as const, price: 3626.74 }, { timeframe: "4h" as const, price: 3609.77 }, { timeframe: "1d" as const, price: 3598.02 },
];
const pair = (lt: "long" | "short" | null, st: "long" | "short" | null | undefined): MyLevelsPairState => ({
  lt: { state: side(lt, `lt ${lt}`), lock: OPEN }, st: st === undefined ? null : { tf: "15m", state: side(st, `st ${st}`), lock: OPEN }, levels: LEVELS,
});

Deno.test("layers: 1H = long-term; short-term = the lower timeframe with the most recent swing", () => {
  const swings = [sw("HH", 1, "2026-12-24T01:00:00Z"), sw("LH", 2, "2026-12-24T10:00:00Z", "15m"), sw("LL", 3, "2026-12-24T12:00:00Z", "5m"), sw("HL", 4, "2026-12-24T09:00:00Z", "1h")];
  const l = ownerLayers(swings);
  assertEquals(l.lt.length, 2);                       // no timeframe = 1H
  assertEquals(l.st?.tf, "5m");
  assertEquals(l.st?.swings.length, 1);
  assertEquals(ownerLayers([sw("HH", 1, "2026-12-24T01:00:00Z")]).st, null);
});

Deno.test("10m candles are built from 5m on UTC 10-minute buckets", () => {
  const t = Date.parse("2026-12-24T10:00:00Z"), m = 60_000;
  const five = [
    { time: t, open: 1, high: 2, low: 0.5, close: 1.5 }, { time: t + 5 * m, open: 1.5, high: 3, low: 1, close: 2.5 },
    { time: t + 10 * m, open: 2.5, high: 2.6, low: 2, close: 2.1 },
  ];
  assertEquals(aggregateBars(five, 10), [
    { time: t, open: 1, high: 3, low: 0.5, close: 2.5 }, { time: t + 10 * m, open: 2.5, high: 2.6, low: 2, close: 2.1 },
  ]);
});

Deno.test("flip and lock speak the layer's timeframe", () => {
  const t0 = Date.parse("2026-12-24T10:00:00Z"), m = 60_000;
  const s = [sw("LH", 110, new Date(t0).toISOString(), "15m"), sw("LL", 100, new Date(t0 + 30 * m).toISOString(), "15m")];
  const bars = [105, 108, 111].map((c, i) => ({ time: t0 + (3 + i) * 15 * m, high: c + 0.5, low: c - 0.5, close: c }));
  const st = ownerTradeState(s, bars, { tfLabel: "15m" });
  assertEquals(st.direction, "long");
  assert(st.reason.startsWith("15m close 111"), st.reason);
  const lk = ownerLock(ownerTradeState(s, bars.slice(0, 2), { tfLabel: "15m" }), s, bars.slice(0, 2), [{ direction: "short", closedAt: t0 + 80 * m, stoppedOut: true }], { barMs: 15 * m, tfLabel: "15m" });
  assert(lk.locked && lk.reason.includes("15m close below 100"), lk.reason);
});

Deno.test("plan: no short-term, or short-term WITH long-term → one long-term order (as before)", () => {
  for (const st of [undefined, null, "long"] as const) {
    const r = planMyLevelsOrders({ pair: pair("long", st), lastPrice: 3636.97, h1Atr: 10, minStop: 7 });
    assertEquals(r.plans.map((p) => [p.role, p.direction, p.line]), [["lt", "long", 3626.74]]);
  }
});

Deno.test("plan: short-term SHORTS against long-term LONGS → sell the line above INTO the buy line, and buy the buy line", () => {
  const r = planMyLevelsOrders({ pair: pair("long", "short"), lastPrice: 3636.97, h1Atr: 10, minStop: 7 });
  assertEquals(r.plans.map((p) => [p.role, p.direction, p.line]), [["lt", "long", 3626.74], ["st", "short", 3642.31]]);
  const st = r.plans[1];
  assertEquals(st.target, 3626.74);                   // the long-term buy line is the short-term target
  assertEquals(st.fixedTarget?.price, 3626.74);
  assert(st.ratio >= 1.5, `${st.ratio}`);
  assertEquals(myLevelsZoneType("st", st.timeframe), "MYL-ST-4h");
  assertEquals(myLevelsZoneType("lt", "4h"), "MYL-4h");
});

Deno.test("plan: a short-term trade with under 1.5R to the long-term line is skipped, with the reason", () => {
  // sell 3642.31 → buy line 3626.74: 15.6 points on a 7-point stop = 2.2R → placed
  const r = planMyLevelsOrders({ pair: pair("long", "short"), lastPrice: 3640, h1Atr: 10, minStop: 7 });
  assertEquals(r.plans.find((p) => p.role === "st")?.line, 3642.31);
  // sell 3640 → buy line 3630: 10 points on a 7-point stop = 1.4R → skipped
  const tight = planMyLevelsOrders({ pair: { ...pair("long", "short"), levels: [{ timeframe: "4h", price: 3640 }, { timeframe: "4h", price: 3630 }] }, lastPrice: 3635, h1Atr: 10, minStop: 7 });
  assertEquals(tight.plans.map((p) => p.role), ["lt"]);
  assert(tight.skipped.some((s) => s.role === "st" && s.status === "my_levels_short_term_r"), JSON.stringify(tight.skipped));
});

Deno.test("plan: no long-term side → the short-term side alone, normal targets", () => {
  const r = planMyLevelsOrders({ pair: pair(null, "short"), lastPrice: 3636.97, h1Atr: 10, minStop: 7 });
  assertEquals(r.plans.map((p) => [p.role, p.direction, p.line, p.fixedTarget]), [["st", "short", 3642.31, null]]);
});

Deno.test("cancel (role-aware): short-term orders go when the short-term side changes, agrees with long-term, or is removed", () => {
  const stOrder = { direction: "short", entry_price: 3642.31, entry_zone_type: "MYL-ST-4h" };
  assertEquals(myLevelsRole(stOrder), "st");
  assertEquals(myLevelsOrderCancelReason(stOrder, true, pair("long", "short")), null);
  assert(myLevelsOrderCancelReason(stOrder, true, pair("long", "long"))?.includes("short-term side is now LONGS"));
  assert(myLevelsOrderCancelReason(stOrder, true, pair("short", "short"))?.includes("agree now"));
  assert(myLevelsOrderCancelReason(stOrder, true, pair("long", undefined))?.includes("short-term swings on this pair were removed"));
  assert(myLevelsOrderCancelReason(stOrder, false, pair("long", "short"))?.includes("switched off"));
  // the long-term order is judged on the long-term side only
  const ltOrder = { direction: "long", entry_price: 3626.74, entry_zone_type: "MYL-4h" };
  assertEquals(myLevelsOrderCancelReason(ltOrder, true, pair("long", "short")), null);
});

Deno.test("settings: reversal timeframe 5m and management all OFF by default; overrides go on the position", () => {
  assertEquals(resolveMyLevelsSettings(null), { confirmTf: "5m", partialTP: false, breakEven: false, trailing: false, maxHoldHours: 0 });
  assertEquals(resolveMyLevelsSettings({ strategy: { myLevelsConfirmTf: "15m", myLevelsBreakEven: true, myLevelsMaxHoldHours: 12 } }),
    { confirmTf: "15m", partialTP: false, breakEven: true, trailing: false, maxHoldHours: 12 });
  assertEquals(resolveMyLevelsSettings({ strategy: { myLevelsConfirmTf: "2h" } }).confirmTf, "5m");
  assertEquals(myLevelsTradeOverrides(resolveMyLevelsSettings(null)), { partialTPEnabled: false, breakEvenEnabled: false, trailingStopEnabled: false, maxHoldEnabled: false });
});

Deno.test("fill: a short-term trade keeps the long-term line as its target", () => {
  const g = myLevelsFillGeometry({
    direction: "short", fill: 3640, plannedEntry: 3642.31, plannedStop: 3649.31, plannedSize: 1,
    ctx: { line: 3642.31, timeframe: "4h", room: 2.5, minStop: 7, levels: LEVELS, side: "", lock: null, fixedTarget: { price: 3626.74, why: "your long-term buy line 3626.74" } },
  });
  assertEquals(g.target, 3626.74);
  assertEquals(g.targetWhy, "your long-term buy line 3626.74");
});

Deno.test("scan interval: with My Levels Live on, Bot Config's interval wins over the style's; 30 s of slack for the cron", () => {
  const scanner = Deno.readTextFileSync(new URL("../../functions/bot-scanner/index.ts", import.meta.url));
  assert(scanner.includes('const gateMinutes = resolveMyLevelsLive((config as any).__rawConfigJson ?? null) ? (config.scanIntervalMinutes ?? 15) : intervalMinutes;'));
  assert(scanner.includes("if (elapsedMin < gateMinutes - 0.5) {"));
});
