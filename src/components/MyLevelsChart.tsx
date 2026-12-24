/**
 * MyLevelsChart — the owner's own chart work (owner request 2026-12-24):
 *   • pasted lines — daily RED, 4H DARK GREEN (a dead line: grey, dashed);
 *   • the owner's swings on this timeframe — a white zigzag with solid HH / HL / LH / LL markers;
 *   • on 30m / 15m / 10m / 5m, the owner's 1H (long-term) swings as a faint dashed zigzag for context;
 *   • the bot's suggested swings — grey markers ("HL?"), not used until accepted.
 * Clicking a candle reports it to the page (onBarClick), which opens the mark menu.
 */
import { useEffect, useMemo, useRef } from "react";
import { createChart, ColorType, CrosshairMode, LineStyle, type IChartApi, type Time, type SeriesMarker, type CandlestickData } from "lightweight-charts";
import { SPECS } from "../../supabase/functions/_shared/smcAnalysis.ts";
import { isFxClosedAt } from "../../supabase/functions/_shared/sessions.ts";
import { isHighLabel as isHigh, OWNER_LEVEL_COLOR, OWNER_LEVEL_NAME, type OwnerLevel, type OwnerSwing, type SwingLabel } from "../../supabase/functions/_shared/ownerMarks.ts";
import { useTheme } from "@/contexts/ThemeContext";
import { saveRange, restoreRange, barSpacingSec, type SavedRange } from "@/lib/chartRange";

export interface Bar { time: number; open: number; high: number; low: number; close: number }
export interface SuggestedSwing { barTime: string; price: number; label: SwingLabel }
export interface BarClick { bar: Bar; barTime: string; x: number; y: number }

interface Props {
  candles: Array<{ datetime: string; open: number; high: number; low: number; close: number }>;
  symbol: string;
  /** Swings are marked on 1H / 30m / 15m / 10m / 5m; on 1D / 4H they are not drawn and clicks do nothing. */
  swingsEditable: boolean;
  levels: OwnerLevel[];
  /** The owner's swings on THIS timeframe. */
  swings: OwnerSwing[];
  /** Long-term (1H) swings shown faintly on a lower timeframe; never clickable. */
  contextSwings?: OwnerSwing[];
  suggestions: SuggestedSwing[];
  onBarClick?: (c: BarClick) => void;
  loading?: boolean;
}

const GREEN = "#22c55e", RED = "#ef4444", GREY = "#94a3b8";
const VISIBLE_BARS = 160;
const toIso = (d: string) => (/[zZ]|[+-]\d\d:?\d\d$/.test(d) ? d : d.replace(" ", "T") + "Z");
export const toSec = (d: string) => Math.floor(Date.parse(toIso(d)) / 1000);

function precisionFor(sym: string): { precision: number; minMove: number } {
  const s = sym.toUpperCase();
  if (s.includes("JPY")) return { precision: 3, minMove: 0.001 };
  if (s.includes("XAU") || s.includes("BTC") || s.includes("ETH")) return { precision: 2, minMove: 0.01 };
  return { precision: 5, minMove: 0.00001 };
}

/** Candles as the bot reads them: deduped, sorted, forex weekend bars dropped. */
export function chartBars(candles: Props["candles"], symbol: string): Bar[] {
  const isForex = (SPECS as any)[symbol]?.type === "forex";
  const seen = new Set<number>();
  return (candles ?? [])
    .map((c) => ({ time: toSec(c.datetime), open: c.open, high: c.high, low: c.low, close: c.close }))
    .filter((b) => Number.isFinite(b.time) && !seen.has(b.time) && !!seen.add(b.time))
    .filter((b) => !isForex || !isFxClosedAt(b.time * 1000))
    .sort((a, b) => a.time - b.time);
}

export default function MyLevelsChart({ candles, symbol, swingsEditable, levels, swings, contextSwings = [], suggestions, onBarClick, loading }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const savedRange = useRef<SavedRange | null>(null);
  const clickRef = useRef(onBarClick);
  clickRef.current = onBarClick;
  const { resolvedTheme } = useTheme();
  const light = resolvedTheme === "light";
  const bars = useMemo(() => chartBars(candles, symbol), [candles, symbol]);
  const marksKey = JSON.stringify([levels, swings, contextSwings, suggestions, swingsEditable]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || bars.length === 0) return;
    const chart: IChartApi = createChart(el, {
      layout: { background: { type: ColorType.Solid, color: light ? "#ffffff" : "#0a0e17" }, textColor: light ? "#475569" : "#8b95a7",
        fontFamily: "'JetBrains Mono', 'IBM Plex Mono', monospace", fontSize: 11 },
      grid: { vertLines: { visible: false }, horzLines: { color: light ? "rgba(15,23,42,0.06)" : "rgba(42,49,68,0.25)" } },
      crosshair: { mode: CrosshairMode.Normal },
      rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.08, bottom: 0.08 } },
      timeScale: { borderVisible: false, timeVisible: true, secondsVisible: false, rightOffset: 8 },
      autoSize: true,
    });
    const series = chart.addCandlestickSeries({ upColor: GREEN, downColor: RED, borderVisible: false, wickUpColor: GREEN, wickDownColor: RED,
      priceFormat: { type: "price", ...precisionFor(symbol) } });
    series.setData(bars.map((b) => ({ ...b, time: b.time as Time })) as CandlestickData<Time>[]);
    const times = bars.map((b) => b.time);
    const snap = (iso: string): number | null => {
      const t = toSec(iso);
      if (!Number.isFinite(t) || t < times[0]) return null;
      let lo = 0, hi = times.length - 1;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (times[mid] <= t) lo = mid; else hi = mid - 1; }
      return times[lo];
    };

    // Lines: daily red, 4H dark green; dead lines grey + dashed.
    for (const l of levels) {
      const dead = l.status === "dead";
      series.createPriceLine({ price: l.price, color: dead ? GREY : OWNER_LEVEL_COLOR[l.timeframe], lineWidth: l.timeframe === "1d" ? 2 : 1,
        lineStyle: dead ? LineStyle.Dashed : LineStyle.Solid, axisLabelVisible: true, title: dead ? `${OWNER_LEVEL_NAME[l.timeframe]} (broken)` : "" });
    }

    const markers: SeriesMarker<Time>[] = [];
    if (swingsEditable && contextSwings.length) {
      const ctx = contextSwings.map((s) => ({ ...s, t: snap(s.barTime) })).filter((s) => s.t != null);
      const uniq = ctx.filter((s, i) => i === 0 || s.t !== ctx[i - 1].t);
      if (uniq.length >= 2) {
        const z = chart.addLineSeries({ color: light ? "rgba(15,23,42,0.35)" : "rgba(255,255,255,0.35)", lineWidth: 1, lineStyle: LineStyle.Dashed, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false });
        z.setData(uniq.map((s) => ({ time: s.t as Time, value: s.price })));
      }
      for (const s of uniq) markers.push({ time: s.t as Time, position: isHigh(s.label) ? "aboveBar" : "belowBar", color: GREY, shape: "square", size: 0.5, text: `1H ${s.label}` });
    }
    if (swingsEditable) {
      const own = swings.map((s) => ({ ...s, t: snap(s.barTime) })).filter((s) => s.t != null);
      if (own.length >= 2) {
        const zig = chart.addLineSeries({ color: light ? "#0f172a" : "#ffffff", lineWidth: 2, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false });
        zig.setData(own.map((s) => ({ time: s.t as Time, value: s.price })));
      }
      for (const s of own) {
        const up = s.label === "HH" || s.label === "HL" || s.label === "H";
        markers.push({ time: s.t as Time, position: isHigh(s.label) ? "aboveBar" : "belowBar", color: up ? GREEN : RED, shape: "circle", size: 1, text: s.label });
      }
      for (const s of suggestions) {
        const t = snap(s.barTime); if (t == null) continue;
        markers.push({ time: t as Time, position: isHigh(s.label) ? "aboveBar" : "belowBar", color: GREY, shape: "circle", size: 0.5, text: `${s.label}?` });
      }
    }
    markers.sort((a, b) => (a.time as number) - (b.time as number));
    series.setMarkers(markers);

    chart.subscribeClick((p) => {
      if (!p.time || !p.point || !clickRef.current) return;
      const t = p.time as number, bar = bars.find((b) => b.time === t);
      if (bar) clickRef.current({ bar, barTime: new Date(t * 1000).toISOString(), x: p.point.x, y: p.point.y });
    });

    const rangeKey = `${symbol}|${barSpacingSec(times)}|my-levels`;
    let rangeSet = false;
    const showLatest = () => {
      if (rangeSet || el.clientWidth === 0) return;
      rangeSet = true;
      const kept = restoreRange(savedRange.current, rangeKey, bars.length);
      chart.timeScale().setVisibleLogicalRange(kept ?? { from: Math.max(0, bars.length - VISIBLE_BARS), to: bars.length + 6 });
    };
    const raf = requestAnimationFrame(showLatest);
    const keepRange = (r: { from: number; to: number } | null) => { if (rangeSet && r) savedRange.current = saveRange(rangeKey, bars.length, r); };
    chart.timeScale().subscribeVisibleLogicalRangeChange(keepRange);
    const ro = new ResizeObserver(showLatest); ro.observe(el);
    return () => { cancelAnimationFrame(raf); ro.disconnect(); chart.timeScale().unsubscribeVisibleLogicalRangeChange(keepRange); chart.remove(); };
    // marksKey stands in for levels / swings / suggestions (same content → no rebuild)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bars, symbol, light, marksKey]);

  return (
    <div className="relative w-full h-full">
      <div ref={containerRef} className="absolute inset-0" />
      {(loading || bars.length === 0) && <div className="absolute inset-0 flex items-center justify-center text-xs text-muted-foreground">Loading chart…</div>}
    </div>
  );
}
