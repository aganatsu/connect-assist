/**
 * Breaker Live — EXECUTION tests on bot-scanner's real runScanForUser (in-memory tables, stubbed provider, fixed clock;
 * the harness of scalper15Harness.test.ts):
 *   1. inert unless config_json.strategy.breakerLiveEnabled === true: absent / false / "true" produce byte-identical writes,
 *      reads, outbound calls and results;
 *   2. ON: a live flip in breaker_shadow_events becomes a Route 2 limit order at the flip's entry / stop / 1.5R target;
 *      a flip whose order was already placed (any status) is not placed again; an untouched order on a flip that failed
 *      is cancelled with the reason;
 *   3. hunt: a touched breaker order fills as a plain limit order (no 5m confirmation), in both switch states.
 */
import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { type CallRecord, FakeDb, normalise, type Row, withEnv, withFakeClock, withStubbedNetwork } from "./scannerHarness.ts";

const fx = JSON.parse(Deno.readTextFileSync(new URL("./fixtures/baseline_a_config.json", import.meta.url)));
const ENV: Record<string, string | undefined> = { TWELVE_DATA_API_KEY: "test-key", SUPABASE_URL: "http://fake.local", SUPABASE_SERVICE_ROLE_KEY: "test-service-key", POLYGON_API_KEY: undefined };
const { runScanForUser } = await import("../../functions/bot-scanner/index.ts");

const U = "00000000-0000-0000-0000-0000000000bc";
const BASE = Date.parse("2026-10-07T10:12:00Z"); // a Wednesday, London
const LEVEL: Record<string, number> = { "EUR/USD": 1.1, "USD/JPY": 150, "GBP/USD": 1.3, "CHF/JPY": 180, "NZD/CAD": 0.82, "NZD/CHF": 0.48 };
const priceOf = (s: string) => LEVEL[s.includes("/") ? s : `${s.slice(0, 3)}/${s.slice(3)}`] ?? 1;
const iso = (min: number) => new Date(BASE + min * 60_000).toISOString();

type Variant = "absent" | "false" | "string" | "on";
const withSwitch = (v: Variant) => {
  if (v === "absent") return fx.config_json;
  const val = v === "false" ? false : v === "string" ? "true" : true;
  return { ...fx.config_json, strategy: { ...(fx.config_json.strategy ?? {}), breakerLiveEnabled: val } };
};
const order = (o: Row): Row => ({ user_id: U, bot_id: "smc", order_type: "limit", status: "pending", placed_at: iso(-30), expires_at: iso(400), dry_run: false,
  confirmation_arm_count: 0, confirmation_attempts: 0, confirmation_checks_count: 0, ...o });
const ev = (pair: string, zone: string, min: number, type: string, arm: string, payload: Record<string, unknown>): Row =>
  ({ user_id: U, pair, zone_id: zone, arm, type, t: iso(min), payload });

// EUR/USD (~1.1000): a broken SELL zone 1.0992–1.1000, now a BUY zone — long limit at its top, within Route 2's distance limit.
const EU = { E: 1.1, S: 1.0978, T: 1.1033 };
// GBP/USD: a flip that already has an order (filled) — must not be placed twice.
const GU = { E: 1.304, S: 1.3062, T: 1.3007 };
// USD/JPY: a flip that failed in the runner's record, with our untouched order still pending — must be cancelled.
const UJ = { E: 149.8, S: 149.58, T: 150.13 };

function seed(v: Variant, extra: Row[] = []): FakeDb {
  const db = new FakeDb({
    bot_configs: [{ id: "cfg1", user_id: U, connection_id: null, config_json: withSwitch(v), config_version: fx.config_version }],
    paper_accounts: [{ user_id: U, bot_id: "smc", balance: "100000", is_paused: false, entries_locked: false, execution_mode: "paper", scan_count: 0, signal_count: 0, rejected_count: 0 }],
    user_settings: [{ user_id: U, preferences_json: { telegramChatIds: [] } }],
    breaker_shadow_events: [
      ev("EUR/USD", "eu1", -300, "seen", "-", { zone: { zoneType: "OB", zl: 1.0992, zh: 1.1 } }),
      ev("EUR/USD", "eu1", -40, "flipped", "-", { flipDir: "long", ...EU, tfMin: 30 }),
      ev("GBP/USD", "gu1", -300, "seen", "-", { zone: { zoneType: "FVG", zl: 1.304, zh: 1.306 } }),
      ev("GBP/USD", "gu1", -90, "flipped", "-", { flipDir: "short", ...GU, tfMin: 30 }),
      ev("USD/JPY", "uj1", -500, "seen", "-", { zone: { zoneType: "OB", zl: 149.6, zh: 149.8 } }),
      ev("USD/JPY", "uj1", -200, "flipped", "-", { flipDir: "long", ...UJ, tfMin: 30 }),
      ev("USD/JPY", "uj1", -60, "cancelled", "L", { reason: "flip_failed" }),
    ],
    pending_orders: [
      order({ order_id: "brkgu001", symbol: "GBP/USD", direction: "short", entry_price: GU.E, stop_loss: GU.S, take_profit: GU.T, entry_zone_type: "BRK-FVG",
        status: "filled", placed_at: iso(-80), signal_reason: JSON.stringify({ breaker: { zoneId: "gu1" } }) }),
      order({ order_id: "brkuj001", symbol: "USD/JPY", direction: "long", entry_price: UJ.E, stop_loss: UJ.S, take_profit: UJ.T, entry_zone_type: "BRK-OB",
        entry_zone_low: 149.6, entry_zone_high: 149.8, placed_at: iso(-190), signal_reason: JSON.stringify({ breaker: { zoneId: "uj1" } }) }),
      ...extra,
    ],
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
    return { outcome: "filled", pending_id: a.p_pending_id, position_row_id: "pos-row" };
  });
  return db;
}
interface Run { db: FakeDb; calls: CallRecord[]; res: any }
async function run(v: Variant, extra: Row[] = []): Promise<Run> {
  const db = seed(v, extra), calls: CallRecord[] = [];
  const res = await withEnv(ENV, () => withFakeClock(BASE, () => withStubbedNetwork(db, calls, BASE, priceOf, () => runScanForUser(db.client(), U, { isManualScan: true }))));
  return { db, calls, res };
}
const CONFIG_HASHES = new Set(["config_hash", "confluence_hash"]);
function scrub(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(scrub);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (k === "breakerLiveEnabled") continue;
      out[k] = CONFIG_HASHES.has(k) ? "<config hash>" : scrub(x);
    }
    return out;
  }
  return v;
}
const writes = (r: Run) => scrub(normalise(r.db.writes));
const reads = (r: Run) => scrub(normalise(r.db.reads.map((x) => ({ t: x.table, f: x.filters }))));
const callsOf = (r: Run) => r.calls.map((c) => `${c.kind}:${c.url}`);
const details = (r: Run): any[] => r.res?.details ?? r.res?.scanDetails ?? [];
const brkPlaced = (r: Run) => r.db.rpcs.filter((x) => x.name === "route2_place_order").map((x) => (x.args as any).p_order).filter((o: any) => String(o.entry_zone_type).startsWith("BRK-"));

await run("absent"); // warm the provider stub's in-isolate cache so every compared run sees the same cache state
const ABSENT = await run("absent"), FALSE = await run("false"), STRING = await run("string"), ON = await run("on");

Deno.test("inert unless breakerLiveEnabled === true: absent / false / \"true\" are byte-identical", () => {
  for (const r of [FALSE, STRING]) {
    assertEquals(writes(r), writes(ABSENT));
    assertEquals(reads(r), reads(ABSENT));
    assertEquals(callsOf(r), callsOf(ABSENT));
    assertEquals(scrub(normalise(r.res)), scrub(normalise(ABSENT.res)));
  }
  for (const r of [ABSENT, FALSE, STRING]) {
    assertEquals(brkPlaced(r).length, 0);
    assertEquals(details(r).filter((d) => d.breaker !== undefined).length, 0);
    assertEquals(r.db.reads.filter((x) => x.table === "breaker_shadow_events").length, 0);
    assertEquals(r.db.rows("pending_orders").find((o) => o.order_id === "brkuj001")!.status, "pending", "nothing cancels a breaker order while the switch is off");
  }
});

Deno.test("ON: the EUR/USD flip becomes a Route 2 limit order at the flip's entry, stop and 1.5R target", () => {
  const eu = details(ON).find((d) => d.pair === "EUR/USD");
  assert(eu?.breaker, `EUR/USD has no breaker outcome: ${JSON.stringify(details(ON).map((d) => [d.pair, d.status, d.breaker]))}`);
  assertEquals(eu.breaker.outcome, "order_placed", JSON.stringify(eu.breaker));
  const placed = brkPlaced(ON);
  assertEquals(placed.map((o: any) => o.symbol), ["EUR/USD"]);
  const o = placed[0];
  assertEquals([o.direction, o.order_type, o.entry_price, o.stop_loss, o.take_profit, o.status, o.setup_type, o.entry_zone_type],
    ["long", "limit", EU.E, EU.S, EU.T, "pending", "breaker", "BRK-OB"]);
  assertEquals([o.refined_zone_low, o.refined_zone_high], [1.0992, 1.1]);
  assertEquals(o.expires_at, new Date(BASE - 40 * 60_000 + 48 * 3_600_000).toISOString(), "lives until 48h after the flip");
  const sr = JSON.parse(o.signal_reason);
  assertEquals(sr.breaker.zoneId, "eu1");
  assertEquals(sr.impulseZone, undefined, "no impulse: the hunt's impulse-broken rule must not judge it");
  assert(Number(o.size) > 0);
  const attr = ON.db.rows("trade_attribution").find((a: any) => a?.symbol === "EUR/USD" || a?.order?.symbol === "EUR/USD" || JSON.stringify(a).includes('"EUR/USD"'));
  assert(attr, "attribution written with the order");
});

Deno.test("ON: a flip whose order already filled is not placed again", () => {
  const gu = details(ON).find((d) => d.pair === "GBP/USD");
  assertEquals(gu?.breaker?.outcome, "order_kept", JSON.stringify(gu?.breaker));
  assert(String(gu.breaker.reason).includes("brkgu001"));
});

Deno.test("ON: an untouched order on a failed flip is cancelled with the reason", () => {
  const o = ON.db.rows("pending_orders").find((x) => x.order_id === "brkuj001")!;
  assertEquals(o.status, "cancelled");
  assertEquals(o.cancel_reason, "Breaker: the flip failed (a 30-minute candle closed back through the zone)");
});

Deno.test("hunt: a touched breaker order fills as a plain limit order — no 5m confirmation — in both switch states", async () => {
  for (const v of ["absent", "on"] as Variant[]) {
    // EUR/USD trades at ~1.1000; a long limit at 1.1002 has been touched and is awaiting its fill.
    const r = await run(v, [order({ id: "row-brkeu777", order_id: "brkeu777", symbol: "EUR/USD", direction: "long", entry_price: 1.1002, stop_loss: 1.098, take_profit: 1.1035,
      entry_zone_type: "BRK-OB", entry_zone_low: 1.0995, entry_zone_high: 1.1002, refined_zone_low: 1.0995, refined_zone_high: 1.1002,
      status: "awaiting_confirmation", zone_touch_time: iso(-3), placed_at: iso(-20), size: 1,
      exit_flags: { tpRatio: 1.5 }, signal_reason: JSON.stringify({ breaker: { zoneId: "eu0" } }) })]);
    const o = r.db.rows("pending_orders").find((x) => x.order_id === "brkeu777")!;
    assertEquals(o.status, "filled", `${v}: ${o.status} ${o.cancel_reason ?? ""}`);
    assertEquals(o.confirmation_type, "limit_touch");
    assertEquals(o.confirmation_tier, 1);
  }
});
