/**
 * My Levels — side panel: the side the bot trades from the owner's swings, paste daily / 4H lines from TradingView, and the lists.
 * Step 3 (2026-12-24): with Bot Config → My Levels Live on, the bot trades these lines (supabase/functions/_shared/myLevelsLive.ts).
 */
import { useState } from "react";
import { labelWarnings, levelRole, OWNER_LEVEL_COLOR, OWNER_LEVEL_NAME, ownerEntryLine, parseLevelPaste, swingTf, SWING_TF_LABEL, type LevelTf, type OwnerTradeState, type SwingTf } from "../../supabase/functions/_shared/ownerMarks.ts";
import { useOwnerMarkActions, type OwnerMarks } from "@/lib/ownerMarksApi";
import type { SuggestedSwing } from "@/lib/myLevels";
import { formatPrice } from "@/lib/formatTime";

interface Props {
  symbol: string; marks: OwnerMarks | undefined; lastPrice: number | null; suggestions: SuggestedSwing[]; onTimeframe1h: () => void;
  /** The swing timeframe on screen (null on 1D / 4H). */
  swingTf: SwingTf | null;
  loading?: boolean; error?: string | null;
  hideSuggestions: boolean; onHideSuggestions: (v: boolean) => void;
  /** The sides the bot trades: long-term (1H) and short-term (one lower timeframe); `checkedCandles` = flips checked on screen. */
  state?: { lt: OwnerTradeState & { checkedCandles: boolean }; st: (OwnerTradeState & { checkedCandles: boolean; tf: SwingTf }) | null } | null;
}

const fmtT = (iso: string) => new Date(iso).toISOString().slice(5, 16).replace("T", " ");

function PasteBox({ tf, symbol, existing }: { tf: LevelTf; symbol: string; existing: number[] }) {
  const act = useOwnerMarkActions(symbol);
  const [text, setText] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const parsed = parseLevelPaste(text);
  const add = async () => {
    setMsg(null);
    try {
      await act.addLevels.mutateAsync({ timeframe: tf, prices: parsed.prices, existing });
      const dup = parsed.prices.filter((p) => existing.includes(p)).length;
      setMsg(`Added ${parsed.prices.length - dup}${dup ? ` · ${dup} already there` : ""}`); setText("");
    } catch (e) { setMsg(`Couldn't save: ${(e as Error).message}`); }
  };
  return (
    <div className="space-y-1">
      <div className="text-[11px] font-semibold" style={{ color: OWNER_LEVEL_COLOR[tf] }}>{OWNER_LEVEL_NAME[tf]} lines</div>
      <textarea value={text} onChange={(e) => setText(e.target.value)} rows={3} placeholder={"Paste prices from TradingView\ne.g. 3,836.973  3,761.086"}
        className="w-full bg-background border border-border rounded px-2 py-1 text-[11px] font-mono" />
      <div className="flex items-center gap-2 text-[10px]">
        <button disabled={!parsed.prices.length || act.addLevels.isPending} onClick={add}
          className="px-2 py-1 rounded bg-primary/20 text-primary disabled:opacity-40">Add {parsed.prices.length || ""} line{parsed.prices.length === 1 ? "" : "s"}</button>
        {parsed.rejected.length > 0 && <span className="text-amber-500">Not a price: {parsed.rejected.slice(0, 3).join(", ")}</span>}
        {msg && <span className="text-muted-foreground">{msg}</span>}
      </div>
    </div>
  );
}

type Side = OwnerTradeState & { checkedCandles: boolean };
const sideText = (d: Side["direction"]) => (d === "long" ? "LONGS only" : d === "short" ? "SHORTS only" : "No trade");
const sideColor = (d: Side["direction"]) => (d === "long" ? "text-green-500" : d === "short" ? "text-red-500" : "text-muted-foreground");

function Layer({ title, d, symbol, tfLabel }: { title: string; d: Side; symbol: string; tfLabel: string }) {
  return (
    <div className="space-y-0.5">
      <div className="text-[10px] uppercase tracking-wider font-bold text-muted-foreground">{title}</div>
      <div className={`text-sm font-bold ${sideColor(d.direction)}`}>
        {sideText(d.direction)}<span className="text-xs font-normal text-muted-foreground"> · {d.reason}</span>
      </div>
      {d.invalidation != null && d.direction && (
        <div className="text-[11px] text-muted-foreground">
          Flips to {d.direction === "long" ? "SHORTS" : "LONGS"} if a {tfLabel} candle closes {d.direction === "long" ? "below" : "above"} <b>{formatPrice(d.invalidation, symbol)}</b>
        </div>
      )}
      {d.flip && (
        <div className="text-[11px] text-amber-500 font-semibold bg-amber-500/10 border border-amber-500/30 rounded px-2 py-1">
          🔁 Flipped to {d.flip.to === "long" ? "LONGS" : "SHORTS"}: the {new Date(d.flip.at).toISOString().slice(5, 16).replace("T", " ")} UTC {tfLabel} candle closed at {formatPrice(d.flip.close, symbol)}.
        </div>
      )}
      {!d.checkedCandles && d.direction !== null && <div className="text-[10px] text-muted-foreground">Open the {tfLabel} chart to check flips against the candles (the bot always checks).</div>}
    </div>
  );
}

export function MyLevelsPanel({ symbol, marks, lastPrice, suggestions, onTimeframe1h, swingTf: tfHere, loading, error, hideSuggestions, onHideSuggestions, state }: Props) {
  const act = useOwnerMarkActions(symbol);
  const levels = marks?.levels ?? [], allSwings = marks?.swings ?? [];
  const blank: Side = { direction: null, reason: "Loading…", invalidation: null, since: null, flip: null, checkedCandles: false };
  const lt = state?.lt ?? blank, st = state?.st ?? null;
  const listTf: SwingTf = tfHere ?? "1h";
  const swings = allSwings.filter((w) => swingTf(w) === listTf);
  const warnings = labelWarnings(swings, (p) => formatPrice(p, symbol));
  const activeLines = levels.filter((l) => l.status !== "dead");
  // What the bot does with the two layers (same rule as planMyLevelsOrders).
  const plan = (() => {
    if (lastPrice == null) return null;
    const ltD = lt.direction, stD = st?.direction ?? null;
    const near = (d: "long" | "short") => ownerEntryLine(activeLines, d, lastPrice);
    const f = (x: { price: number } | null) => (x ? formatPrice(x.price, symbol) : "—");
    if (st && stD && ltD && stD !== ltD) {
      const area = near(ltD), entry = near(stD);
      return `${stD === "short" ? "Sell" : "Buy"} the short-term line ${f(entry)} ${stD === "short" ? "down" : "up"} into your long-term ${ltD === "long" ? "buy" : "sell"} line ${f(area)} (that line is its target), and ${ltD === "long" ? "buy" : "sell"} ${f(area)} on the reversal.`;
    }
    const d = ltD ?? stD;
    if (!d) return "No trade until your swings give a side.";
    return `${d === "long" ? "Buy" : "Sell"} your nearest line ${d === "long" ? "below" : "above"} price: ${f(near(d))}, on the reversal.`;
  })();

  return (
    <div className="flex-1 overflow-y-auto p-3 space-y-4 text-xs">
      <div className="text-[10px] text-muted-foreground bg-secondary/50 rounded px-2 py-1.5">
        Your 1H swings are the long-term side; swings on 30M / 15M / 10M / 5M are the short-term side. A close beyond your last LH / HL flips a side. When the short-term side is against the long-term side, the bot sells (buys) the short-term lines into your long-term buy (sell) line, then trades that line the long-term way. With <b>My Levels Live</b> on in Bot Config it places the orders; off = it only reads and alerts.
      </div>
      {error && <div className="text-destructive text-[11px]">Couldn't load your marks: {error}</div>}

      <div className="space-y-2">
        <Layer title="Long-term structure (1H)" d={lt} symbol={symbol} tfLabel="1H" />
        {st && <Layer title={`Short-term structure (${SWING_TF_LABEL[st.tf]})`} d={st} symbol={symbol} tfLabel={SWING_TF_LABEL[st.tf]} />}
        {plan && <div className="text-[11px] bg-primary/10 border border-primary/30 rounded px-2 py-1"><b>The bot:</b> {plan}</div>}
      </div>

      {/* Swings on the timeframe shown */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between">
          <div className="text-[10px] uppercase tracking-wider font-bold text-muted-foreground">Your {SWING_TF_LABEL[listTf]} swings · {swings.length}</div>
          {!tfHere && <button onClick={onTimeframe1h} className="text-[10px] text-primary underline">Switch to 1H to edit</button>}
        </div>
        {warnings.length > 0 && (
          <div className="space-y-0.5">
            {warnings.map((w) => <div key={w} className="text-[11px] text-amber-500">⚠ {w}</div>)}
          </div>
        )}
        <label className="flex items-center gap-2 text-[11px] text-muted-foreground cursor-pointer">
          <input type="checkbox" checked={hideSuggestions} onChange={(e) => onHideSuggestions(e.target.checked)} />
          Hide bot suggestions (show only your swings)
        </label>
        {tfHere && !hideSuggestions && suggestions.length > 0 && (
          <button onClick={() => act.acceptSwings.mutate({ list: suggestions, timeframe: listTf })} disabled={act.acceptSwings.isPending}
            className="w-full px-2 py-1 rounded border border-primary/40 text-primary text-[11px] hover:bg-primary/10">
            ✓ Accept all {suggestions.length} bot suggestion{suggestions.length === 1 ? "" : "s"}
          </button>
        )}
        {swings.length === 0 && <div className="text-[11px] text-muted-foreground">None on {SWING_TF_LABEL[listTf]} yet — click a candle (or a grey “?” suggestion) to mark a swing.</div>}
        <div className="text-[10px] text-muted-foreground">H / L = swings inside a range: drawn, but they don't set the side. The side comes from your HH / HL / LH / LL. The short-term side uses the lower timeframe you marked most recently.</div>
        <div className="space-y-0.5 max-h-40 overflow-y-auto">
          {[...swings].reverse().map((s) => (
            <div key={s.id} className="flex items-center gap-2 font-mono text-[11px]">
              <span className={`w-7 font-bold ${s.label === "HH" || s.label === "HL" || s.label === "H" ? "text-green-500" : "text-red-500"}`}>{s.label}</span>
              <span className="text-muted-foreground">{fmtT(s.barTime)}</span>
              <span className="ml-auto">{formatPrice(s.price, symbol)}</span>
              <button onClick={() => act.deleteMark.mutate(s.id)} className="text-muted-foreground hover:text-destructive" title="Delete">✕</button>
            </div>
          ))}
        </div>
        {swings.length > 0 && (
          <button onClick={() => { if (confirm(`Delete all ${swings.length} of your ${SWING_TF_LABEL[listTf]} swings on ${symbol}?`)) act.clearSwings.mutate(listTf); }}
            className="text-[10px] text-muted-foreground hover:text-destructive underline">Clear my {SWING_TF_LABEL[listTf]} swings</button>
        )}
      </div>

      {/* Lines */}
      <PasteBox tf="1d" symbol={symbol} existing={levels.filter((l) => l.timeframe === "1d").map((l) => l.price)} />
      <PasteBox tf="4h" symbol={symbol} existing={levels.filter((l) => l.timeframe === "4h").map((l) => l.price)} />
      <div className="space-y-0.5">
        <div className="text-[10px] uppercase tracking-wider font-bold text-muted-foreground">Your lines · {levels.length}</div>
        {loading && <div className="text-[11px] text-muted-foreground">Loading…</div>}
        {levels.map((l) => (
          <div key={l.id} className={`flex items-center gap-2 font-mono text-[11px] ${l.status === "dead" ? "opacity-50 line-through" : ""}`}>
            <span className="w-2 h-2 rounded-full shrink-0" style={{ background: OWNER_LEVEL_COLOR[l.timeframe] }} />
            <span className="w-10 text-muted-foreground">{OWNER_LEVEL_NAME[l.timeframe]}</span>
            <span>{formatPrice(l.price, symbol)}</span>
            {lastPrice != null && <span className="text-[10px] text-muted-foreground">{levelRole(l.price, lastPrice)}</span>}
            <button onClick={() => act.deleteMark.mutate(l.id)} className="ml-auto text-muted-foreground hover:text-destructive" title="Delete">✕</button>
          </div>
        ))}
      </div>
    </div>
  );
}
