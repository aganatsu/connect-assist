// My Levels step 3 — the owner's trading rules (2026-12-24), pinned on the owner's REAL marks and the XAU/USD 1H candles of
// 17–24 Dec 2026 (the week the owner walked through: sell 3,609.77 after the 22 Dec LH, stopped, no re-entry until the LL
// breaks or the LH breaks, then buy the retest of 3,609.77).
import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  ownerEntryLine, ownerLock, ownerStop, ownerTarget, ownerTradeState, type Bar1h, type OwnerSwing,
} from "../../functions/_shared/ownerMarks.ts";

const fx = JSON.parse(Deno.readTextFileSync(new URL("./fixtures/xau_owner_marks_2026-12-24.json", import.meta.url)));
const SWINGS: OwnerSwing[] = fx.swings.map((s: any) => ({ symbol: "XAU/USD", ...s }));
const BARS: Bar1h[] = fx.h1.map(([t, high, low, close]: [string, number, number, number]) => ({ time: Date.parse(t), high, low, close }));
const H = 3_600_000;
/** What the bot would see at `iso`: swings whose candle has closed, and the 1H candles closed by then. */
const at = (iso: string, swings = SWINGS) => {
  const t = Date.parse(iso);
  return { swings: swings.filter((s) => Date.parse(s.barTime) + H <= t), bars: BARS.filter((b) => b.time + H <= t) };
};

Deno.test("rule 1: H / L are range swings — they never set direction", () => {
  const onlyHL = SWINGS.filter((s) => s.label === "H" || s.label === "L");
  const st = ownerTradeState(onlyHL, BARS);
  assertEquals(st.direction, null);
  assert(st.reason.includes("H / L are range swings"), st.reason);
});

Deno.test("22 Dec after the LH 3,620.70: shorts, ends on a 1H close above that LH", () => {
  const { swings, bars } = at("2026-12-22T16:00:00Z");
  const st = ownerTradeState(swings, bars);
  assertEquals(st.direction, "short");
  assertEquals(st.invalidation, 3620.696);
  assertEquals(st.flip, null);
});

Deno.test("the range of 22–23 Dec (H / L swings) keeps shorts — no flip-flopping on a third of a point", () => {
  const { swings, bars } = at("2026-12-23T19:00:00Z");
  const st = ownerTradeState(swings, bars);
  assertEquals(st.direction, "short");
  assertEquals(st.invalidation, 3620.696);
});

Deno.test("rule 2: the 23 Dec 20:00 1H close 3,621.72 above the LH flips to longs; the move started at 3,568.75", () => {
  const { swings, bars } = at("2026-12-23T21:00:00Z");
  const st = ownerTradeState(swings, bars);
  assertEquals(st.direction, "long");
  assertEquals(st.flip?.from, "short");
  assertEquals(st.flip?.close, 3621.721);
  assertEquals(st.invalidation, 3568.752);
  assertEquals(st.since, Date.parse("2026-12-23T20:00:00Z"));
  assert(st.reason.includes("above your LH 3620.696") && st.reason.includes("flips back on a 1H close below 3568.752"), st.reason);
});

Deno.test("the flip holds while the owner's later swings are mixed (HH 3,629.50 + LL 3,605.07)", () => {
  const st = ownerTradeState(SWINGS, BARS);
  assertEquals(st.direction, "long");
  assertEquals(st.invalidation, 3568.752);
});

Deno.test("newer swings with a clear side replace the flip (3,605.07 relabelled HL → HH + HL, ends below 3,605.07)", () => {
  const relabelled = SWINGS.map((s) => (s.price === 3605.07 ? { ...s, label: "HL" as const } : s));
  const st = ownerTradeState(relabelled, BARS);
  assertEquals(st.direction, "long");
  assertEquals(st.flip, null);
  assertEquals(st.invalidation, 3605.07);
});

Deno.test("rule 3: stopped out on the 22 Dec short → no more shorts until a 1H close below the LL 3,567.61", () => {
  const stop = Date.parse("2026-12-22T14:45:00Z");
  const { swings, bars } = at("2026-12-23T12:00:00Z");
  const st = ownerTradeState(swings, bars);
  const lock = ownerLock(st, swings, bars, [{ direction: "short", closedAt: stop, stoppedOut: true }]);
  assert(lock.locked, lock.reason);
  assertEquals(lock.level, 3567.605);
  assert(lock.reason.includes("until a 1H close below 3567.605"), lock.reason);
});

Deno.test("rule 3: the flip to longs releases the short lock (and longs are not locked)", () => {
  const stop = Date.parse("2026-12-22T14:45:00Z");
  const { swings, bars } = at("2026-12-24T01:30:00Z");
  const st = ownerTradeState(swings, bars);
  const lock = ownerLock(st, swings, bars, [{ direction: "short", closedAt: stop, stoppedOut: true }]);
  assertEquals(st.direction, "long");
  assertEquals(lock.locked, false);
});

Deno.test("rule 3: a NEW swing marked after the stop releases the lock (21 Dec LH 3,687.86 after the 20 Dec stop)", () => {
  const stop = Date.parse("2026-12-20T23:10:00Z");
  const before = at("2026-12-20T23:55:00Z"), after = at("2026-12-21T01:05:00Z");
  const trades = [{ direction: "short" as const, closedAt: stop, stoppedOut: true }];
  assert(ownerLock(ownerTradeState(before.swings, before.bars), before.swings, before.bars, trades).locked);
  const rel = ownerLock(ownerTradeState(after.swings, after.bars), after.swings, after.bars, trades);
  assertEquals(rel.locked, false);
  assert(rel.reason.includes("new swing LH 3687.86"), rel.reason);
});

Deno.test("rule 3: a 1H close beyond the leg's extreme releases the lock; a winning trade never locks", () => {
  const sw: OwnerSwing[] = [
    { symbol: "X", barTime: "2026-01-01T00:00:00.000Z", price: 110, label: "LH" },
    { symbol: "X", barTime: "2026-01-01T03:00:00.000Z", price: 100, label: "LL" },
    { symbol: "X", barTime: "2026-01-01T05:00:00.000Z", price: 106, label: "LH" },
  ];
  const t0 = Date.parse("2026-01-01T00:00:00Z");
  const bars: Bar1h[] = [101, 100.5, 102, 100, 103, 106, 104, 102, 101, 99.5].map((c, i) => ({ time: t0 + i * H, high: c + 0.5, low: c - 0.5, close: c }));
  bars[3].low = 100;
  const st = ownerTradeState(sw, bars.slice(0, 9));
  const stop = t0 + 7 * H;
  assert(ownerLock(st, sw, bars.slice(0, 9), [{ direction: "short", closedAt: stop, stoppedOut: true }]).locked);
  const rel = ownerLock(ownerTradeState(sw, bars), sw, bars, [{ direction: "short", closedAt: stop, stoppedOut: true }]);
  assertEquals(rel.locked, false);
  assert(rel.reason.includes("below the leg's low"), rel.reason);
  assertEquals(ownerLock(st, sw, bars, [{ direction: "short", closedAt: stop, stoppedOut: false }]).locked, false);
});

Deno.test("entry line = nearest line on the trade side; stop = line + room, at least the minimum stop from the fill", () => {
  const levels = fx.levels as { timeframe: "1d" | "4h"; price: number }[];
  assertEquals(ownerEntryLine(levels, "short", 3600)?.price, 3609.768);
  assertEquals(ownerEntryLine(levels, "long", 3613.4)?.price, 3609.768);
  assertEquals(ownerEntryLine(levels, "short", 4000), null);
  assertEquals(ownerStop("short", 3609.77, 3601, 2.5, 7), 3612.27);   // fill well below the line: line + room
  assertEquals(ownerStop("short", 3609.77, 3608, 2.5, 7), 3615);      // fill close to the line: minimum stop
  assertEquals(ownerStop("long", 3609.77, 3613.4, 2.5, 7), 3606.4);
});

Deno.test("target = next DAILY line ≥ 1.5R, else next line ≥ 1.5R, else 2R", () => {
  const levels = fx.levels as { timeframe: "1d" | "4h"; price: number }[];
  assertEquals(ownerTarget(levels, "long", 3613.4, 3606.4).target, 3648.196);              // 24 Dec retest buy
  assertEquals(ownerTarget(levels, "short", 3601.03, 3612.27).target, 3556.534);           // 3,598.02 is under 1.5R
  const only4h = [{ timeframe: "4h" as const, price: 90 }, { timeframe: "4h" as const, price: 80 }];
  assertEquals(ownerTarget(only4h, "short", 100, 104).target, 90);
  assertEquals(ownerTarget([], "short", 100, 104), { target: 92, why: "2R (no line 1.5R away)" });
});
