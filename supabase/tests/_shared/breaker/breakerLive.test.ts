// Breaker Live rules (pure): which flip to place, which untouched orders must go, how an order is matched to its flip.
import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  BREAKER_ORDER_TTL_MS, breakerTouchSignal, isBreakerOrder, orderForFlip, planBreakerOrders, resolveBreakerLive,
} from "../../../functions/_shared/breaker/breakerLive.ts";
import { breakerEnabled } from "../../../functions/_shared/breaker/breakerRun.ts";

const T0 = Date.parse("2026-12-09T10:00:00Z");
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
const seen = (z: string, min: number) => ({ zone_id: z, arm: "-", type: "seen", t: at(min), payload: { zone: { zoneType: "OB", zl: 1.096, zh: 1.098 } } });
const flip = (z: string, min: number, dir = "long", E = 1.098) => ({ zone_id: z, arm: "-", type: "flipped", t: at(min), payload: { flipDir: dir, E, S: 1.0958, T: 1.1013, tfMin: 30 } });
const arm = (z: string, min: number, type: string, payload: Record<string, unknown> = {}) => ({ zone_id: z, arm: "L", type, t: at(min), payload });

Deno.test("resolveBreakerLive: on only for strategy.breakerLiveEnabled === true", () => {
  assertEquals(resolveBreakerLive(null), false);
  assertEquals(resolveBreakerLive({ strategy: { breakerLiveEnabled: "true" } }), false);
  assertEquals(resolveBreakerLive({ strategy: { breakerLiveEnabled: false } }), false);
  assertEquals(resolveBreakerLive({ strategy: { breakerLiveEnabled: true } }), true);
});

Deno.test("the breaker runner works when Shadow OR Live is on", () => {
  assertEquals(breakerEnabled({ strategy: {} }), false);
  assertEquals(breakerEnabled({ strategy: { breakerShadowEnabled: true } }), true);
  assertEquals(breakerEnabled({ strategy: { breakerLiveEnabled: true } }), true);
});

Deno.test("isBreakerOrder: BRK- prefix only", () => {
  assert(isBreakerOrder({ entry_zone_type: "BRK-OB" }));
  assert(!isBreakerOrder({ entry_zone_type: "S15-OB" }));
  assert(!isBreakerOrder({ entry_zone_type: "BRKOB" }));
  assert(!isBreakerOrder({ entry_zone_type: null }));
});

Deno.test("plan: a fresh flip with no limit-arm activity is placed, with the zone from its seen row", () => {
  const p = planBreakerOrders([flip("z1", 0), seen("z1", -300)], T0 + 30 * 60_000);
  assertEquals(p.live.length, 1);
  assertEquals(p.place?.zoneId, "z1");
  assertEquals([p.place?.dir, p.place?.E, p.place?.S, p.place?.T, p.place?.zoneType, p.place?.zl, p.place?.zh], ["long", 1.098, 1.0958, 1.1013, "OB", 1.096, 1.098]);
});

Deno.test("plan: a flip whose limit arm already touched is live but not placed again", () => {
  const p = planBreakerOrders([seen("z1", -300), flip("z1", 0), arm("z1", 20, "touched")], T0 + 60 * 60_000);
  assertEquals(p.live.map((f) => f.zoneId), ["z1"]);
  assertEquals(p.place, null);
});

Deno.test("plan: closed / cancelled limit arm and the 48h window make a flip dead", () => {
  const rows = [
    seen("a", -300), flip("a", 0), arm("a", 30, "filled"), arm("a", 90, "closed"),
    seen("b", -300), flip("b", 0), arm("b", 40, "cancelled", { reason: "flip_failed" }),
    seen("c", -300), flip("c", 0),
  ];
  const p = planBreakerOrders(rows, T0 + BREAKER_ORDER_TTL_MS);
  assertEquals(p.live, []);
  assertEquals(p.place, null);
  assertEquals(Object.fromEntries(p.dead), { a: "closed", b: "flip_failed", c: "expired" });
});

Deno.test("plan: the runner's own position_open skip never kills a flip; L events BEFORE the flip don't count", () => {
  const rows = [seen("z", -300), arm("z", -200, "cancelled", { reason: "expired" }), flip("z", 0), { zone_id: "z", arm: "L", type: "skipped", t: at(5), payload: { reason: "position_open" } }];
  const p = planBreakerOrders(rows, T0 + 60 * 60_000);
  assertEquals(p.dead.size, 0);
  assertEquals(p.live.length, 1);
  assertEquals(p.place, null, "a skipped event still means the limit arm acted, so the flip is not placed late");
});

Deno.test("plan: newest live flip first; bad payloads are ignored", () => {
  const rows = [seen("old", -400), flip("old", -100), seen("new", -300), flip("new", -10, "short", 1.096),
    { zone_id: "bad", arm: "-", type: "flipped", t: at(-5), payload: { flipDir: "up", E: 1, S: 1, T: 1 } }];
  const p = planBreakerOrders(rows, T0);
  assertEquals(p.live.map((f) => f.zoneId), ["new", "old"]);
  assertEquals(p.place?.zoneId, "new");
});

Deno.test("orderForFlip: direction and entry within half a pip", () => {
  const f = planBreakerOrders([seen("z", -300), flip("z", 0)], T0).place!;
  const o = (dir: string, e: number, zt = "BRK-OB") => ({ order_id: "x", direction: dir, entry_price: e, entry_zone_type: zt });
  assert(orderForFlip([o("long", 1.09804)], f, 0.0001));
  assertEquals(orderForFlip([o("long", 1.0981)], f, 0.0001), null);
  assertEquals(orderForFlip([o("short", 1.098)], f, 0.0001), null);
  assertEquals(orderForFlip([o("long", 1.098, "S15-OB")], f, 0.0001), null);
});

Deno.test("breakerTouchSignal: a tier-1 limit_touch record at the entry", () => {
  const s = breakerTouchSignal(40, 1.098);
  assertEquals([s.type, s.tier, s.price, s.candleIndex, s.displacement], ["limit_touch", 1, 1.098, 39, 0]);
  assertEquals(breakerTouchSignal(0, 1).candleIndex, 0);
});
