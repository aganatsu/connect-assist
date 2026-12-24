import { describe, expect, it } from "vitest";
import { menuFor, rowsToMarks, suggestSwings, type Bar } from "@/lib/myLevels";

// A wavy 1H series (period ~25 bars, rising slowly) so the detector finds clear swings.
function zigzag(n = 200): Bar[] {
  const out: Bar[] = [];
  for (let i = 0; i < n; i++) {
    const mid = (k: number) => 100 + 6 * Math.sin(k / 4) + k * 0.03;
    const o = mid(i), c = mid(i + 1);
    out.push({ time: 1_790_000_000 + i * 3600, open: o, high: mid(i + 0.5) + 0.9, low: mid(i + 0.5) - 0.9, close: c }); // unique peaks/troughs
  }
  return out;
}
const iso = (t: number) => new Date(t * 1000).toISOString();

describe("suggestSwings", () => {
  const bars = zigzag();
  it("offers the detector's labelled swings when the owner has marked none", () => {
    const s = suggestSwings(bars, []);
    expect(s.length).toBeGreaterThan(3);
    for (const x of s) expect(["HH", "HL", "LH", "LL"]).toContain(x.label); // never H / L
  });
  it("only after the owner's last swing, never on an owner-marked candle", () => {
    const all = suggestSwings(bars, []);
    const pick = all[Math.floor(all.length / 2)];
    const owner = [{ id: "a", symbol: "X", barTime: pick.barTime, price: pick.price, label: pick.label }];
    const after = suggestSwings(bars, owner);
    expect(after.every((s) => Date.parse(s.barTime) > Date.parse(pick.barTime))).toBe(true);
  });
  it("too few bars → none", () => expect(suggestSwings(bars.slice(0, 10), [])).toEqual([]));
});

describe("menuFor", () => {
  const bar: Bar = { time: 1_790_003_600, open: 10, high: 12, low: 9, close: 11 };
  it("an empty candle: mark HH/HL/LH/LL, snapped to its high or low", () => {
    const m = menuFor(bar, iso(bar.time), [], []);
    expect(m.items.map((i) => [i.text, (i as any).price])).toEqual([["HH", 12], ["HL", 9], ["LH", 12], ["LL", 9], ["H", 12], ["L", 9]]);
  });
  it("your swing: change label or delete", () => {
    const m = menuFor(bar, iso(bar.time), [{ id: "s1", symbol: "X", barTime: iso(bar.time), price: 9, label: "HL" }], []);
    expect(m.title).toBe("Your swing: HL");
    expect(m.items.map((i) => i.text)).toEqual(["Change to HH", "Change to LH", "Change to LL", "Change to H", "Change to L", "✕ Delete"]);
    expect(m.items.every((i) => i.kind === "delete" || (i as any).id === "s1")).toBe(true);
  });
  it("a bot suggestion: accept or mark as something else", () => {
    const m = menuFor(bar, iso(bar.time), [], [{ barTime: iso(bar.time), price: 12, label: "LH" }]);
    expect(m.items[0]).toMatchObject({ kind: "accept", label: "LH", price: 12 });
    expect(m.items.slice(1).map((i) => i.text)).toEqual(["Mark as HH", "Mark as HL", "Mark as LL", "Mark as H", "Mark as L"]);
  });
});

describe("rowsToMarks", () => {
  it("splits levels (highest first) and swings (oldest first), numeric prices", () => {
    const m = rowsToMarks([
      { id: "1", symbol: "XAU/USD", kind: "level", timeframe: "4h", price: "3700.5", label: null, bar_time: null, status: "active" },
      { id: "2", symbol: "XAU/USD", kind: "level", timeframe: "1d", price: 3836.973, label: null, bar_time: null, status: "dead" },
      { id: "3", symbol: "XAU/USD", kind: "swing", timeframe: "1h", price: 3650, label: "LL", bar_time: "2026-12-22T10:00:00+00:00", status: "active" },
      { id: "4", symbol: "XAU/USD", kind: "swing", timeframe: "1h", price: 3690, label: "LH", bar_time: "2026-12-20T08:00:00+00:00", status: "active" },
    ]);
    expect(m.levels.map((l) => [l.price, l.timeframe, l.status])).toEqual([[3836.973, "1d", "dead"], [3700.5, "4h", "active"]]);
    expect(m.swings.map((s) => s.label)).toEqual(["LH", "LL"]);
    expect(m.swings[0].barTime).toBe("2026-12-20T08:00:00.000Z");
  });
});

describe("My Levels style: swings per timeframe", () => {
  it("maps chart timeframes to swing timeframes (1D / 4H are lines only)", async () => {
    const { chartSwingTf } = await import("@/lib/myLevels");
    expect(["1h", "30min", "15min", "10min", "5min", "4h", "1day"].map(chartSwingTf)).toEqual(["1h", "30m", "15m", "10m", "5m", null, null]);
  });
  it("keeps each swing's timeframe (absent = 1H)", async () => {
    const { rowsToMarks } = await import("@/lib/myLevels");
    const m = rowsToMarks([
      { id: "a", symbol: "XAU/USD", kind: "swing", timeframe: "15m", price: 1, label: "LH", bar_time: "2026-12-24T10:00:00Z", status: "active" },
      { id: "b", symbol: "XAU/USD", kind: "swing", timeframe: "1h", price: 2, label: "HL", bar_time: "2026-12-24T09:00:00Z", status: "active" },
    ]);
    expect(m.swings.map((s) => [s.id, s.timeframe])).toEqual([["b", "1h"], ["a", "15m"]]);
  });
});
