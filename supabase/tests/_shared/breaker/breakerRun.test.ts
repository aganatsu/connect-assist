import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { FakeDb } from "../scannerHarness.ts";
import { breakerEnabled, MAX_SCANS_PER_RUN, PAUSE_AFTER_MS, resolveBreakerParams, runBreakerShadow, zonesFromScan } from "../../../functions/_shared/breaker/breakerRun.ts";
import { resolveShadowParams } from "../../../functions/_shared/iov3/params.ts";

/** The breaker runner against an in-memory store: the switch, zones read from scan details, the 5m lifecycle, re-runs, no trading writes. */

const M5 = 300_000, USER = "00000000-0000-0000-0000-000000000001", iso = (t: number) => new Date(t).toISOString();
const SNAP = JSON.parse(Deno.readTextFileSync(new URL("../../../../docs/step16/step16e_config_before.json", import.meta.url)));
const config = (on: boolean) => { const r = structuredClone(SNAP.config_json ?? SNAP); r.strategy = { ...(r.strategy ?? {}), breakerShadowEnabled: on }; return r; };
const T0 = Date.parse("2026-11-10T08:00:00Z");
/** EUR/USD 5m: flat at 1.1030 for a day, then down through the 1.1000–1.1010 buy zone, back up to 1.1000, then down to 1.0965. */
function m5Rows() {
  const rows: Record<string, unknown>[] = [];
  const push = (t: number, o: number, h: number, l: number, c: number) => rows.push({ symbol: "EUR/USD", bar_time: iso(t), open: o, high: h, low: l, close: c, observed_at: iso(t + M5 + 20 * 60_000) });
  let t = T0 - 24 * 3600_000;
  for (; t < T0; t += M5) push(t, 1.1030, 1.1032, 1.1028, 1.1030);
  // 08:00–08:30 candle closes at 1.0992, below the zone (a 30-minute break), then price returns to 1.1000 and falls to 1.0965
  const path: [number, number, number, number][] = [[1.1030, 1.1031, 1.1012, 1.1013], [1.1013, 1.1014, 1.0990, 1.0992], [1.0992, 1.0998, 1.0990, 1.0997],
    [1.0997, 1.0998, 1.0993, 1.0994], [1.0994, 1.0996, 1.0991, 1.0993], [1.0993, 1.0994, 1.0990, 1.0992],
    [1.0992, 1.0998, 1.0991, 1.0997], [1.0997, 1.1001, 1.0996, 1.0999], [1.0999, 1.0999, 1.0985, 1.0986], [1.0986, 1.0987, 1.0965, 1.0966]];
  for (const [o, h, l, c] of path) { push(t, o, h, l, c); t += M5; }
  for (let i = 0; i < 24; i++, t += M5) push(t, 1.0966, 1.0968, 1.0964, 1.0966);
  return rows;
}
const detail = (pair: string, low: number, high: number, direction: string) => ({ pair, unifiedZone: { hasZone: true, state: "watching", selectedTF: "1H", zone: { type: "FVG", low, high }, impulse: { direction } } });
const withPrice = (d: ReturnType<typeof detail>, currentPrice: number) => ({ ...d, unifiedZone: { ...d.unifiedZone, price: { currentPrice } } });
function seed(on = true, tweak: (c: Record<string, any>) => void = () => {}) {
  const cfg = config(on); tweak(cfg);
  return new FakeDb({
    bot_configs: [{ user_id: USER, connection_id: null, config_json: cfg }],
    scan_logs: [{ user_id: USER, created_at: iso(T0 - 10 * 60_000), details_json: [{ __meta: true }, withPrice(detail("EUR/USD", 1.1000, 1.1010, "bullish"), 1.1030), { pair: "GBP/USD", unifiedZone: { hasZone: false } }] }],
    structure_bars_5m: m5Rows(),
  });
}
const NOW = T0 + 30 * M5 + 61 * 60_000 + 6 * 60_000;   // every bar above is settled (observed 20 min after close; window 60 min + grace)

Deno.test("switch: only config_json.strategy.breakerShadowEnabled === true counts", () => {
  assertEquals([breakerEnabled({ strategy: { breakerShadowEnabled: true } }), breakerEnabled({ strategy: {} }), breakerEnabled(null), breakerEnabled({ strategy: { breakerShadowEnabled: "true" } })], [true, false, false, false]);
});

Deno.test("zones from scan details: Unified zones with bounds and an impulse direction, per pair", () => {
  const z = zonesFromScan([{ __meta: true }, detail("EUR/USD", 1.1, 1.101, "bullish"), detail("USD/JPY", 157.6, 157.8, "bearish"), { pair: "GBP/USD", unifiedZone: { hasZone: false } }],
    T0, (p) => (p === "USD/JPY" ? 0.01 : 0.0001));
  assertEquals(z.map((x) => [x.id, x.dir, x.tf]), [["EUR/USD|long|11000.0|11010.0", "long", "1H"], ["USD/JPY|short|15760.0|15780.0", "short", "1H"]]);
});

Deno.test("zones from scan details: intact only when the scan's price is on the zone's side or inside it", () => {
  const withPrice = (price: number | undefined, dir: string) => ({ ...detail("USD/JPY", 157.653, 157.849, dir), unifiedZone: { ...detail("USD/JPY", 157.653, 157.849, dir).unifiedZone, price: price === undefined ? undefined : { currentPrice: price } } });
  const pipOf = () => 0.01;
  const intact = (d: unknown) => zonesFromScan([d], T0, pipOf)[0].intact;
  assertEquals([intact(withPrice(157.5, "bearish")), intact(withPrice(157.7, "bearish")), intact(withPrice(157.95, "bearish")), intact(withPrice(undefined, "bearish"))],
    [true, true, false, false], "sell zone: below or inside = intact; above (already broken, the 2026-11-03 case) or unknown = not");
});

Deno.test("switch off: nothing is read beyond the config and nothing is written", async () => {
  const db = seed(false);
  assertEquals(await runBreakerShadow(db.client(), NOW), []);
  assertEquals(db.writes.length, 0);
});

Deno.test("run: the zone is seen, flips on the half-hour close below it, the limit arm fills on the return and hits the 1.5R target", async () => {
  const db = seed();
  // first run within the pause window: start from a state 6h old is fresh; seed a state so the run covers the path
  db.rows("breaker_shadow_state").push({ user_id: USER, pair: "EUR/USD", seq: 1, as_of: iso(T0 - 20 * 60_000), last_scan_at: iso(T0 - 20 * 60_000), engine_version: "x",
    state: { last5mT: T0 - M5, zones: [], pos: { C: null, L: null }, known: {} } });
  await runBreakerShadow(db.client(), NOW);
  const ev = db.rows("breaker_shadow_events").filter((e) => e.pair === "EUR/USD");
  const kinds = ev.map((e) => `${e.type}:${e.arm}`);
  assert(kinds.includes("seen:-") && kinds.includes("flipped:-") && kinds.includes("filled:L") && kinds.includes("closed:L"), JSON.stringify(kinds));
  const closed = ev.find((e) => e.type === "closed" && e.arm === "L")!.payload as { result: string; gross: number };
  assertEquals([closed.result, closed.gross], ["TP", 1.5]);
  assert(ev.every((e) => e.user_id === USER && String(e.zone_id).startsWith("EUR/USD|long|")));
  assert(!db.writes.some((w) => !["breaker_shadow_events", "breaker_shadow_state"].includes(w.table)), "only breaker tables are written");
  // a repeat run adds nothing
  const n = db.rows("breaker_shadow_events").length;
  await runBreakerShadow(db.client(), NOW);
  assertEquals(db.rows("breaker_shadow_events").length, n);
});

Deno.test("a state older than the pause window starts fresh, and what it still held is closed out as paused", async () => {
  const db = seed();
  const stalePos = { zoneId: "EUR/USD|short|1.0|2.0", dir: "short", fill: 1.2, fillT: T0 - PAUSE_AFTER_MS - 3600_000, sl: 1.21, tp: 1.185, zl: 1.19, zh: 1.2, conf: null };
  db.rows("breaker_shadow_state").push({ user_id: USER, pair: "EUR/USD", seq: 4, as_of: iso(NOW - PAUSE_AFTER_MS - 60_000), last_scan_at: iso(NOW - PAUSE_AFTER_MS - 60_000), engine_version: "x",
    state: { last5mT: NOW - PAUSE_AFTER_MS - 6 * M5, zones: [], pos: { C: null, L: stalePos }, known: {} } });
  await runBreakerShadow(db.client(), NOW);
  const paused = db.rows("breaker_shadow_events").filter((e) => e.type === "cancelled" && (e.payload as { reason: string }).reason === "paused");
  assertEquals(paused.map((e) => [e.zone_id, e.arm]), [[stalePos.zoneId, "L"]]);
  const st = db.rows("breaker_shadow_state").filter((x) => x.pair === "EUR/USD").sort((a, b) => (b.seq as number) - (a.seq as number))[0];
  assertEquals([st.seq, (st.state as { pos: { L: unknown } }).pos.L], [5, null]);
});

// 2026-12-09: the owner's account moved to day_trader (2026-11-04) and then to legacy style overrides (2026-11-05); the breaker borrowed
// the V3 resolver, which refuses both, so it stopped writing anything — silently — for five weeks with the switch on.
const legacy = (c: Record<string, any>) => { c.simplification = { ...(c.simplification ?? {}), styleOverridesMode: "legacy" }; };
const dayTrader = (c: Record<string, any>) => { c.tradingStyle = { ...(c.tradingStyle ?? {}), mode: "day_trader" }; };

Deno.test("breaker params: the same pip, cost and stop floor as before, whatever the style settings", () => {
  const off = config(true);
  for (const pair of ["EUR/USD", "GBP/USD", "USD/JPY", "CHF/JPY", "NZD/CAD", "NZD/CHF"]) {
    const v3 = resolveShadowParams(off, pair), b = resolveBreakerParams(off, pair);
    assert(v3.ok && b.ok, pair);
    assertEquals([b.params.pip, b.params.costPips, b.params.minSlPips], [v3.params.pip, v3.params.costPips, v3.params.minSlPips], pair);
    for (const tweak of [legacy, dayTrader]) {
      const c = config(true); tweak(c);
      const r = resolveBreakerParams(c, pair);
      assert(r.ok, `${pair} must not be refused`);
      assertEquals(r.params, b.params, pair);
    }
  }
  assertEquals(resolveBreakerParams(off, "AUD/USD"), { ok: false, reason: "pair AUD/USD has no canonical 5m bars" });
});

for (const [name, tweak] of [["legacy style overrides", legacy], ["the day_trader style", dayTrader]] as const) {
  Deno.test(`run with ${name}: still records (the V3 shadow refuses this config; the breaker does not need to)`, async () => {
    const db = seed(true, tweak);
    db.rows("breaker_shadow_state").push({ user_id: USER, pair: "EUR/USD", seq: 1, as_of: iso(T0 - 20 * 60_000), last_scan_at: iso(T0 - 20 * 60_000), engine_version: "x",
      state: { last5mT: T0 - M5, zones: [], pos: { C: null, L: null }, known: {} } });
    const res = await runBreakerShadow(db.client(), NOW);
    assert(!res.some((r) => r.skipped), JSON.stringify(res.filter((r) => r.skipped)));
    const kinds = db.rows("breaker_shadow_events").filter((e) => e.pair === "EUR/USD").map((e) => `${e.type}:${e.arm}`);
    assert(kinds.includes("flipped:-") && kinds.includes("closed:L"), JSON.stringify(kinds));
    assert(db.rows("breaker_shadow_state").some((x) => x.pair === "EUR/USD" && (x.seq as number) > 1), "state advanced");
  });
}

Deno.test("scan backlog is capped per run", () => {
  assert(MAX_SCANS_PER_RUN >= 6 && MAX_SCANS_PER_RUN <= 100);
});
