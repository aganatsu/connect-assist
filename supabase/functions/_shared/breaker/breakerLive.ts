// Breaker ON — real Route 2 orders on the breaker's flips. Owner decision 2026-12-09: "build ON now, like other trades",
// entry = plain limit order (no 5m confirmation). PURE (no I/O); bot-scanner places and hunts the orders, the tests pin the rules.
//
// The flips come from the breaker runner (breakerRun.ts → breaker_shadow_events), which works on settled 5m bars and so
// trails the market by ~25–35 minutes: an order is placed when the scanner first sees a flip whose limit-order arm has not
// started yet in the runner's own record. Each order is a Route 2 limit at the flip's entry E with the flip's stop S and
// 1.5R target T; it lives until 48 hours after the flip (the runner's watch window).
import { IOV3_PAIRS } from "../iov3/shadowEngine.ts";

export const BRK_ZONE_PREFIX = "BRK";
export const BREAKER_ORDER_TTL_MS = 48 * 3_600_000;
export const BREAKER_LIVE_PAIRS: readonly string[] = IOV3_PAIRS;

export const isBreakerOrder = (o: { entry_zone_type?: string | null }) =>
  typeof o.entry_zone_type === "string" && o.entry_zone_type.startsWith(`${BRK_ZONE_PREFIX}-`);

/** Bot Config → "Breaker Live". Off unless config_json.strategy.breakerLiveEnabled === true exactly. */
// deno-lint-ignore no-explicit-any
export const resolveBreakerLive = (raw: any) => raw?.strategy?.breakerLiveEnabled === true;

export interface BreakerFlip {
  zoneId: string; flipAt: number; dir: "long" | "short"; E: number; S: number; T: number; tfMin: number;
  zoneType: string; zl: number | null; zh: number | null;
}
// deno-lint-ignore no-explicit-any
export interface BreakerEventLike { zone_id: string; arm: string; type: string; t: string; payload: Record<string, any> | null }

/** Why a still-untouched live order on a flip must go, from the runner's record of the flip's limit-order arm. */
export const BREAKER_DEAD_REASON: Record<string, string> = {
  closed: "the flip already played out (the breaker's own limit trade closed)",
  flip_failed: "the flip failed (a 30-minute candle closed back through the zone)",
  expired: "48 hours passed without an entry",
  stop_before_entry: "price reached the stop before the entry",
  fill_beyond_stop: "price was already beyond the stop",
};

/**
 * From one pair's breaker events: the live flips (newest first), the one to place now (the newest live flip whose
 * limit-order arm has not started in the runner's record), and the flips whose untouched order must be cancelled.
 * "skipped: position_open" is the runner's OWN one-position rule, not a market event, so it never kills a live order.
 */
export function planBreakerOrders(rows: BreakerEventLike[], nowMs: number): { live: BreakerFlip[]; place: BreakerFlip | null; dead: Map<string, string> } {
  const byZone = new Map<string, BreakerEventLike[]>();
  for (const r of [...rows].sort((a, b) => Date.parse(a.t) - Date.parse(b.t))) {
    const list = byZone.get(r.zone_id) ?? []; list.push(r); byZone.set(r.zone_id, list);
  }
  const live: BreakerFlip[] = [], dead = new Map<string, string>(), started = new Set<string>();
  for (const [zoneId, list] of byZone) {
    const flipRow = [...list].reverse().find((r) => r.type === "flipped");
    if (!flipRow) continue;
    const p = flipRow.payload ?? {}, flipAt = Date.parse(flipRow.t);
    const seen = list.find((r) => r.type === "seen")?.payload?.zone ?? {};
    const flip: BreakerFlip = {
      zoneId, flipAt, dir: p.flipDir, E: Number(p.E), S: Number(p.S), T: Number(p.T), tfMin: Number(p.tfMin ?? 30),
      zoneType: String(seen.zoneType ?? ""), zl: Number.isFinite(Number(seen.zl)) ? Number(seen.zl) : null, zh: Number.isFinite(Number(seen.zh)) ? Number(seen.zh) : null,
    };
    if (!(flip.dir === "long" || flip.dir === "short") || ![flip.E, flip.S, flip.T].every(Number.isFinite)) continue;
    const after = list.filter((r) => r.arm === "L" && Date.parse(r.t) >= flipAt);
    if (after.length) started.add(zoneId);
    const end = after.find((r) => r.type === "closed" || r.type === "cancelled");
    if (end) { dead.set(zoneId, end.type === "closed" ? "closed" : String(end.payload?.reason ?? "cancelled")); continue; }
    if (nowMs - flipAt >= BREAKER_ORDER_TTL_MS) { dead.set(zoneId, "expired"); continue; }
    live.push(flip);
  }
  live.sort((a, b) => b.flipAt - a.flipAt);
  return { live, place: live.find((f) => !started.has(f.zoneId)) ?? null, dead };
}

/** The live order (untouched or touched) that belongs to a flip: a breaker order in the flip's direction at its entry. */
// deno-lint-ignore no-explicit-any
export function orderForFlip(orders: any[], flip: BreakerFlip, pipSize: number) {
  return orders.find((o) => isBreakerOrder(o) && o.direction === flip.dir && Math.abs(Number(o.entry_price) - flip.E) <= pipSize * 0.5) ?? null;
}

/**
 * A plain limit order needs no confirmation: once its touch has been recorded, the hunt fills it. This is the record the
 * fill path stores in place of a 5m confirmation (type "limit_touch"; confirmation_type is free text).
 */
export function breakerTouchSignal(candleCount: number, entryPrice: number) {
  return {
    type: "limit_touch" as const, tier: 1 as const, price: entryPrice, candleIndex: Math.max(0, candleCount - 1),
    displacement: 0, significance: undefined, closeBased: false, supportingSignals: ["breaker plain limit order"],
  };
}
