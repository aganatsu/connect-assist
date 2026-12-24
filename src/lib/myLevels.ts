/**
 * My Levels helpers (pure): the bot's suggested 1H swings, and what the mark menu offers for a clicked candle.
 */
import { analyzeMarketStructure } from "../../supabase/functions/_shared/smcAnalysis.ts";
import { snapSwingPrice, SWING_LABELS, type LevelTf, type OwnerLevel, type OwnerSwing, type SwingLabel, swingTf, type SwingTf } from "../../supabase/functions/_shared/ownerMarks.ts";
import { labelSwings } from "@/lib/botView";

export interface Bar { time: number; open: number; high: number; low: number; close: number }
export interface SuggestedSwing { barTime: string; price: number; label: SwingLabel }
const sec = (iso: string) => Math.floor(Date.parse(iso) / 1000);

/**
 * The bot's own 1H swings (its structure detector + the same HH/HL/LH/LL labelling as Bot View), offered as
 * suggestions: only AFTER the owner's last marked swing (so they never contradict what the owner already marked),
 * never on a candle the owner marked, and only within the last `maxBars` candles.
 */
export function suggestSwings(bars: Bar[], owner: OwnerSwing[], maxBars = 200): SuggestedSwing[] {
  if (bars.length < 20) return [];
  let st: any;
  try {
    st = analyzeMarketStructure(bars.map((b) => ({ datetime: new Date(b.time * 1000).toISOString(), open: b.open, high: b.high, low: b.low, close: b.close, volume: 0 })) as never);
  } catch { return []; }
  const lastOwn = owner.reduce((m, s) => Math.max(m, sec(s.barTime)), -Infinity);
  const ownBars = new Set(owner.map((s) => sec(s.barTime)));
  const from = bars[Math.max(0, bars.length - maxBars)].time;
  return labelSwings(st?.swingPoints ?? [])
    // The bot suggests HH / HL / LH / LL only; H / L (a potential turn) are the owner's call.
    .filter((s) => ["HH", "HL", "LH", "LL"].includes(s.label))
    .map((s) => ({ barTime: new Date(sec(s.datetime) * 1000).toISOString(), price: s.price, label: s.label as SwingLabel }))
    .filter((s) => sec(s.barTime) > lastOwn && sec(s.barTime) >= from && !ownBars.has(sec(s.barTime)));
}

export type MenuItem =
  | { kind: "accept"; label: SwingLabel; price: number; text: string }
  | { kind: "set"; id?: string; label: SwingLabel; price: number; text: string }
  | { kind: "delete"; id: string; text: string };

/** What clicking a 1H candle offers: edit/delete your swing there, accept/relabel the bot's suggestion, or mark a new one. */
export function menuFor(bar: Bar, barTime: string, owner: (OwnerSwing & { id: string })[], suggestions: SuggestedSwing[]): { title: string; items: MenuItem[] } {
  const t = sec(barTime);
  const mine = owner.find((s) => sec(s.barTime) === t);
  if (mine) {
    return { title: `Your swing: ${mine.label}`, items: [
      ...SWING_LABELS.filter((l) => l !== mine.label).map((l) => ({ kind: "set" as const, id: mine.id, label: l, price: snapSwingPrice(bar, l), text: `Change to ${l}` })),
      { kind: "delete" as const, id: mine.id, text: "✕ Delete" },
    ] };
  }
  const sug = suggestions.find((s) => sec(s.barTime) === t);
  if (sug) {
    return { title: `Bot suggests: ${sug.label}`, items: [
      { kind: "accept" as const, label: sug.label, price: sug.price, text: `✓ Accept ${sug.label}` },
      ...SWING_LABELS.filter((l) => l !== sug.label).map((l) => ({ kind: "set" as const, label: l, price: snapSwingPrice(bar, l), text: `Mark as ${l}` })),
    ] };
  }
  return { title: "Mark a swing on this candle", items: SWING_LABELS.map((l) => ({ kind: "set" as const, label: l, price: snapSwingPrice(bar, l), text: l })) };
}

export interface OwnerMarks { levels: (OwnerLevel & { id: string })[]; swings: (OwnerSwing & { id: string })[] }
export interface OwnerMarkRow { id: string; symbol: string; kind: "level" | "swing"; timeframe: string; price: number | string; label: SwingLabel | null; bar_time: string | null; status: "active" | "dead" }


/** The swing timeframe a My Levels chart timeframe marks on (1D / 4H show lines only → null). */
export function chartSwingTf(tf: string): SwingTf | null {
  return ({ "1h": "1h", "30min": "30m", "15min": "15m", "10min": "10m", "5min": "5m" } as Record<string, SwingTf>)[tf] ?? null;
}

export function rowsToMarks(rows: OwnerMarkRow[]): OwnerMarks {
  const levels = rows.filter((r) => r.kind === "level")
    .map((r) => ({ id: r.id, symbol: r.symbol, timeframe: r.timeframe as LevelTf, price: Number(r.price), status: r.status }))
    .sort((a, b) => b.price - a.price);
  const swings = rows.filter((r) => r.kind === "swing" && r.bar_time && r.label)
    .map((r) => ({ id: r.id, symbol: r.symbol, barTime: new Date(r.bar_time!).toISOString(), price: Number(r.price), label: r.label!, timeframe: swingTf(r) }))
    .sort((a, b) => Date.parse(a.barTime) - Date.parse(b.barTime));
  return { levels, swings };
}

