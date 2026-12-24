/**
 * My Levels Live (step 3) — EXECUTION tests on bot-scanner's real runScanForUser (harness of ownerStructureHarness.test.ts).
 * EUR/USD trades flat at 1.1000 (1H range 10 pips); the owner's LH 1.1200 + LL 1.0900 say shorts; a 4H line at 1.1008 sits
 * above price, a daily line at 1.0960 below.
 *   1. switch ON → one Route 2 order at 1.1008 tagged MYL-4h: short, stop beyond the line + room (≥ the minimum stop),
 *      target the daily line, zone = line ± room; the legacy strategy does not run on the pair;
 *   2. switch OFF → no order, and a live My Levels order left over is cancelled with the reason;
 *   3. ON with the side flipped to longs (LH 1.0990 closed above) → the leftover short order is cancelled;
 *   4. a touched order whose 5-minute reversal confirms → filled at market, stop RE-ANCHORED to the real fill (line + room,
 *      at least the minimum stop from the fill), target re-picked, the planned geometry kept in signal_reason; the position
 *      carries the My Levels style's management (all off) as trade_overrides;
 *   5. My Levels style: 1H says LONGS, 15m says SHORTS → a short-term sell on the line above (MYL-ST-4h) whose target is the
 *      long-term buy line; the long-term buy line itself is too far for now (waiting). Management off on the order.
 */
import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { FakeDb, type Row, withEnv, withFakeClock, withStubbedNetwork } from "./scannerHarness.ts";

const fx = JSON.parse(Deno.readTextFileSync(new URL("./fixtures/baseline_a_config.json", import.meta.url)));
const ENV: Record<string, string | undefined> = { TWELVE_DATA_API_KEY: "test-key", SUPABASE_URL: "http://fake.local", SUPABASE_SERVICE_ROLE_KEY: "test-service-key", POLYGON_API_KEY: undefined };
const { runScanForUser } = await import("../../functions/bot-scanner/index.ts");

const U = "00000000-0000-0000-0000-0000000000ce";
const BASE = Date.parse("2026-10-07T10:12:00Z"); // a Wednesday, London
const LEVEL: Record<string, number> = { "EUR/USD": 1.1, "USD/JPY": 150, "GBP/USD": 1.3, "CHF/JPY": 180, "NZD/CAD": 0.82, "NZD/CHF": 0.48 };
const priceOf = (s: string) => LEVEL[s.includes("/") ? s : `${s.slice(0, 3)}/${s.slice(3)}`] ?? 1;
const iso = (min: number) => new Date(BASE + min * 60_000).toISOString();
const mark = (r: Partial<Row>): Row => ({ id: crypto.randomUUID(), user_id: U, symbol: "EUR/USD", status: "active", label: null, bar_time: null, ...r });
const swing = (label: string, price: number, minAgo: number, timeframe = "1h") => mark({ kind: "swing", timeframe, label, price, bar_time: iso(-minAgo) });
const line = (timeframe: "1d" | "4h", price: number) => mark({ kind: "level", timeframe, price });
const SHORT_MARKS = [swing("LH", 1.12, 600), swing("LL", 1.09, 300), line("4h", 1.1008), line("1d", 1.096)];
const isEur = (sym: string) => sym === "EUR/USD" || sym === "EURUSD";
const FLAT = (sym: string) => isEur(sym) ? Array.from({ length: 300 }, () => ({ open: 1.1, high: 1.1005, low: 1.0995, close: 1.1 })) : null;
// 5m / 15m: drift up into the zone (1.10055–1.10105), wiggle at the line, then a bearish reversal; last close 1.10035.
const PATH = [...Array.from({ length: 30 }, (_, i) => 1.0996 + i * 0.00003), 1.10075, 1.10065, 1.1009, 1.1007, 1.10085, 1.1007, 1.1008, 1.1006, 1.10035];
const REVERSAL = PATH.map((c, i) => { const o = i ? PATH[i - 1] : c; return { open: o, close: c, high: Math.max(o, c) + 0.00004, low: Math.min(o, c) - 0.00004 }; });
// Entry and confirmation series (the fixture is a scalper: 5m entry, style confirmation TF) get the reversal; 1H and above stay flat.
const FILL_SERIES = (sym: string, iv: string) => !isEur(sym) ? null : ["1h", "4h", "1day"].includes(iv) ? FLAT(sym) : REVERSAL;
const cfg = (on: boolean) => ({ ...fx.config_json, strategy: { ...(fx.config_json.strategy ?? {}), myLevelsLiveEnabled: on } });
const leftover = (direction: string): Row => ({
  id: crypto.randomUUID(), order_id: "myl00001", user_id: U, bot_id: "smc", symbol: "EUR/USD", direction, order_type: "limit",
  entry_price: 1.1008, stop_loss: 1.1018, take_profit: 1.096, size: 1, status: "pending", entry_zone_type: "MYL-4h",
  entry_zone_low: 1.10055, entry_zone_high: 1.10105, placed_at: iso(-30), expires_at: iso(600), signal_reason: "{}",
});

async function run(on: boolean, marks: Row[], orders: Row[] = [], series: (s: string, iv: string) => any = FLAT, base = BASE) {
  const db = new FakeDb({
    bot_configs: [{ id: "cfg1", user_id: U, connection_id: null, config_json: cfg(on), config_version: fx.config_version }],
    paper_accounts: [{ user_id: U, bot_id: "smc", balance: "100000", is_paused: false, entries_locked: false, execution_mode: "paper", scan_count: 0, signal_count: 0, rejected_count: 0 }],
    user_settings: [{ user_id: U, preferences_json: { telegramChatIds: ["chat-1"] } }],
    owner_chart_marks: marks, pending_orders: orders, kv_cache: [], paper_positions: [], paper_trade_history: [], trade_attribution: [],
  });
  db.rpcHandlers.set("route2_place_order", (a: any) => {
    const sup = (a.p_supersede ?? []).map((x: any) => x.order_id);
    for (const o of db.rows("pending_orders")) if (sup.includes(o.order_id) && ["pending", "awaiting_confirmation"].includes(o.status)) { o.status = "cancelled"; o.terminal_reason = "CANCELLED_SUPERSEDED"; }
    db.rows("pending_orders").push({ id: crypto.randomUUID(), ...a.p_order, signal_id: "sig-" + a.p_order.order_id });
    db.rows("trade_attribution").push(a.p_attribution);
    return { outcome: "placed", signal_id: "sig-" + a.p_order.order_id, superseded: sup };
  });
  db.rpcHandlers.set("route2_claim_and_fill", (a: any) => {
    const o = db.rows("pending_orders").find((x) => x.id === a.p_pending_id)!;
    Object.assign(o, a.p_pending_patch, { status: "filled" });
    db.rows("paper_positions").push({ id: "pos-row", ...a.p_position });
    return { outcome: "filled", pending_id: a.p_pending_id, position_row_id: "pos-row" };
  });
  await withEnv(ENV, () => withFakeClock(base, () => withStubbedNetwork(db, [], base, priceOf, () => runScanForUser(db.client(), U, { isManualScan: true }), series)));
  const log = db.rows("scan_logs").at(-1) as any;
  const details = (typeof log?.details_json === "string" ? JSON.parse(log.details_json) : log?.details_json) ?? [];
  return { db, details: details as any[], eur: details.find((d: any) => d?.pair === "EUR/USD" || d?.symbol === "EUR/USD") };
}

await run(false, []); // warm the provider stub's cache
const ON = await run(true, SHORT_MARKS);

Deno.test("ON: one Route 2 order at the owner's 4H line — short, stop beyond line + room (≥ min stop), target the daily line", () => {
  const orders = ON.db.rows("pending_orders").filter((o: any) => o.symbol === "EUR/USD") as any[];
  assertEquals(orders.length, 1, JSON.stringify(ON.eur?.skipReason ?? ON.eur?.status));
  const o = orders[0];
  assertEquals([o.entry_zone_type, o.direction, Number(o.entry_price), o.status, o.setup_type], ["MYL-4h", "short", 1.1008, "pending", "my_levels"]);
  assert(Number(o.stop_loss) > 1.1008, `stop ${o.stop_loss} above the line`);
  assertEquals(Number(o.take_profit), 1.096);
  const room = Number(o.entry_zone_high) - 1.1008;
  assert(room > 0 && Math.abs(1.1008 - Number(o.entry_zone_low) - room) < 1e-9, "zone = line ± room");
  assert(Number(o.stop_loss) - 1.1008 >= room - 1e-9, "stop at least line + room");
  const sr = JSON.parse(o.signal_reason);
  assertEquals(sr.myLevels.line, 1.1008);
  assertEquals(sr.myLevels.levels.length, 2, "the owner's lines travel with the order for the fill re-anchor");
  assertEquals(ON.eur?.status, "my_levels_order_placed");
});

Deno.test("OFF: no order, and a leftover My Levels order is cancelled with the reason", async () => {
  const off = await run(false, SHORT_MARKS, [leftover("short")]);
  const o = off.db.rows("pending_orders").find((x: any) => x.order_id === "myl00001") as any;
  assertEquals(o.status, "cancelled");
  assert(String(o.cancel_reason).includes("My Levels Live switched off"), o.cancel_reason);
  assertEquals(off.db.rows("pending_orders").filter((x: any) => x.entry_zone_type === "MYL-4h" && x.status === "pending").length, 0);
});

Deno.test("ON, side flipped to longs: the leftover short order is cancelled", async () => {
  const flipped = [swing("LH", 1.099, 600), swing("LL", 1.09, 300), line("4h", 1.1008), line("1d", 1.096)];
  const r = await run(true, flipped, [leftover("short")]);
  const o = r.db.rows("pending_orders").find((x: any) => x.order_id === "myl00001") as any;
  assertEquals(o.status, "cancelled");
  assert(String(o.cancel_reason).includes("your side is now LONGS"), o.cancel_reason);
});

Deno.test("fill: the 5-minute reversal fills at market; stop re-anchored to the fill, target re-picked, plan kept", async () => {
  // A week later (same weekday and hour) so the scanner's candle cache from the runs above has expired.
  // The touch bar is 9 five-minute bars before the last (anchoredSeries stamps the last bar just before the clock).
  const B2 = BASE + 7 * 86_400_000, at2 = (min: number) => new Date(B2 + min * 60_000).toISOString();
  const step = 5 * 60_000, lastBar = Math.floor(B2 / step) * step - step, touch = new Date(lastBar - 9 * step + 60_000).toISOString();
  const ctx = { line: 1.1008, timeframe: "4h", room: 0.00025, minStop: 0.002, levels: [{ timeframe: "4h", price: 1.1008 }, { timeframe: "1d", price: 1.096 }], side: "LH + LL → shorts only", lock: null,
    role: "lt", confirmTf: "5m", management: { confirmTf: "5m", partialTP: false, breakEven: false, trailing: false, maxHoldHours: 0 } };
  const touched: Row = {
    ...leftover("short"), id: "pend-row", order_id: "myl00002", status: "awaiting_confirmation", stop_loss: 1.1028, take_profit: 1.096, size: 2.5,
    entry_zone_low: 1.10055, entry_zone_high: 1.10105, refined_zone_low: 1.10055, refined_zone_high: 1.10105,
    placed_at: at2(-120), expires_at: at2(600), zone_touch_time: touch, confirmation_arm_count: 1, confirmation_min_observation_until: null, last_touch_bar_time: null,
    exit_flags: {}, signal_reason: JSON.stringify({ bot: "smc", myLevels: ctx, originalSL: 1.1028, originalTP: 1.096 }),
  };
  const marks2 = [mark({ ...SHORT_MARKS[0], bar_time: at2(-600) }), mark({ ...SHORT_MARKS[1], bar_time: at2(-300) }), SHORT_MARKS[2], SHORT_MARKS[3]];
  const r = await run(true, marks2, [touched], FILL_SERIES, B2);
  const o = r.db.rows("pending_orders").find((x: any) => x.order_id === "myl00002") as any;
  assertEquals(o.status, "filled", `order ${o.status}: ${o.cancel_reason ?? ""}`);
  const pos = r.db.rows("paper_positions").find((x: any) => x.position_id === "myl00002") as any;
  assert(pos, "position opened");
  assertEquals(Number(pos.entry_price), 1.10035);
  assertEquals(+Number(pos.stop_loss).toFixed(5), 1.10235);        // fill + the 20-pip minimum (line + room 1.10105 is closer)
  assertEquals(Number(pos.take_profit), 1.096);
  const sr = JSON.parse(pos.signal_reason);
  assertEquals([sr.myLevelsFill.plannedStop, +Number(sr.originalSL).toFixed(5)], [1.1028, 1.10235]);
  assertEquals(Number(pos.size), 2.5);                              // same 20-pip risk → same size
  assertEquals(pos.trade_overrides, { partialTPEnabled: false, breakEvenEnabled: false, trailingStopEnabled: false, maxHoldEnabled: false });
  assertEquals(o.confirmation_timeframe, "5m");                      // the My Levels style's reversal timeframe
});

Deno.test("style: 1H LONGS + 15m SHORTS → short-term sell on the line above, targeting the long-term buy line", async () => {
  const B3 = BASE + 14 * 86_400_000, at3 = (min: number) => new Date(B3 + min * 60_000).toISOString();
  const m = (label: string, price: number, minAgo: number, timeframe: string) => mark({ kind: "swing", timeframe, label, price, bar_time: at3(-minAgo) });
  const marks = [
    m("HH", 1.098, 600, "1h"), m("HL", 1.095, 300, "1h"),             // long-term: longs (ends below 1.0950)
    m("LH", 1.1004, 60, "15m"), m("LL", 1.0998, 30, "15m"),           // short-term: shorts (ends above 1.1004)
    line("4h", 1.1008), line("4h", 1.097), line("1d", 1.104),
  ];
  const r = await run(true, marks, [], FLAT, B3);
  const orders = r.db.rows("pending_orders").filter((o: any) => o.symbol === "EUR/USD") as any[];
  assertEquals(orders.map((o) => [o.entry_zone_type, o.direction, Number(o.entry_price)]), [["MYL-ST-4h", "short", 1.1008]], JSON.stringify(r.eur?.myLevels));
  assertEquals(Number(orders[0].take_profit), 1.097);                 // the long-term buy line
  const sr = JSON.parse(orders[0].signal_reason);
  assertEquals([sr.myLevels.role, sr.myLevels.confirmTf, sr.myLevels.fixedTarget.price], ["st", "5m", 1.097]);
  assertEquals([sr.exitFlags.partialTPEnabled, sr.exitFlags.breakEvenEnabled, sr.exitFlags.trailingStopEnabled, sr.exitFlags.maxHoldEnabled], [false, false, false, false]);
  const outs = r.eur.myLevels.outcomes.map((o: any) => [o.role, o.status]);
  assert(outs.some((o: string[]) => o[0] === "lt" && o[1] === "my_levels_waiting"), JSON.stringify(outs));
  assertEquals(r.eur.status, "my_levels_order_placed");
});
