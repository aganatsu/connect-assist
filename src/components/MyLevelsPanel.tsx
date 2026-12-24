/**
 * My Levels — side panel: what the owner's swings say, paste daily / 4H lines from TradingView, and the lists.
 * Step 1 (2026-12-24): saved and drawn only — the bot does not trade from these yet.
 */
import { useState } from "react";
import { directionFromSwings, labelWarnings, levelRole, OWNER_LEVEL_COLOR, OWNER_LEVEL_NAME, parseLevelPaste, type LevelTf } from "../../supabase/functions/_shared/ownerMarks.ts";
import { useOwnerMarkActions, type OwnerMarks } from "@/lib/ownerMarksApi";
import type { SuggestedSwing } from "@/lib/myLevels";
import { formatPrice } from "@/lib/formatTime";

interface Props {
  symbol: string; marks: OwnerMarks | undefined; lastPrice: number | null; suggestions: SuggestedSwing[]; onTimeframe1h: () => void; is1h: boolean;
  loading?: boolean; error?: string | null;
  hideSuggestions: boolean; onHideSuggestions: (v: boolean) => void;
  /** The 1H close that broke the owner's structure (1H view only), if any. */
  broke?: { time: number; close: number } | null;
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

export function MyLevelsPanel({ symbol, marks, lastPrice, suggestions, onTimeframe1h, is1h, loading, error, hideSuggestions, onHideSuggestions, broke }: Props) {
  const act = useOwnerMarkActions(symbol);
  const levels = marks?.levels ?? [], swings = marks?.swings ?? [];
  const dir = directionFromSwings(swings);
  const dirColor = dir.direction === "long" ? "text-green-500" : dir.direction === "short" ? "text-red-500" : "text-muted-foreground";
  const warnings = labelWarnings(swings, (p) => formatPrice(p, symbol));

  return (
    <div className="flex-1 overflow-y-auto p-3 space-y-4 text-xs">
      <div className="text-[10px] text-muted-foreground bg-secondary/50 rounded px-2 py-1.5">
        The bot reads your swings for direction and messages you on Telegram when your structure breaks. It doesn't trade from your lines yet.
      </div>
      {error && <div className="text-destructive text-[11px]">Couldn't load your marks: {error}</div>}

      {/* What your swings say */}
      <div className="space-y-1">
        <div className="text-[10px] uppercase tracking-wider font-bold text-muted-foreground">Your structure (1H)</div>
        <div className={`text-sm font-bold ${dirColor}`}>
          {dir.direction === "long" ? "LONGS only" : dir.direction === "short" ? "SHORTS only" : "No trade"}
          <span className="text-xs font-normal text-muted-foreground"> · {dir.reason}</span>
        </div>
        {dir.invalidation != null && !broke && (
          <div className="text-[11px] text-muted-foreground">
            Breaks if a 1H candle closes {dir.direction === "long" ? "below" : "above"} <b>{formatPrice(dir.invalidation, symbol)}</b> (your last {dir.direction === "long" ? "HL" : "LH"})
          </div>
        )}
        {broke && dir.invalidation != null && (
          <div className="text-[11px] text-destructive font-semibold bg-destructive/10 border border-destructive/30 rounded px-2 py-1">
            ⚠ Structure broke: the {new Date(broke.time).toISOString().slice(5, 16).replace("T", " ")} UTC 1H candle closed {dir.direction === "long" ? "below" : "above"} {formatPrice(dir.invalidation, symbol)} at {formatPrice(broke.close, symbol)}. Redraw your swings.
          </div>
        )}
        {warnings.length > 0 && (
          <div className="space-y-0.5">
            {warnings.map((w) => <div key={w} className="text-[11px] text-amber-500">⚠ {w}</div>)}
          </div>
        )}
      </div>

      {/* Swings */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between">
          <div className="text-[10px] uppercase tracking-wider font-bold text-muted-foreground">Your swings · {swings.length}</div>
          {!is1h && <button onClick={onTimeframe1h} className="text-[10px] text-primary underline">Switch to 1H to edit</button>}
        </div>
        <label className="flex items-center gap-2 text-[11px] text-muted-foreground cursor-pointer">
          <input type="checkbox" checked={hideSuggestions} onChange={(e) => onHideSuggestions(e.target.checked)} />
          Hide bot suggestions (show only your swings)
        </label>
        {is1h && !hideSuggestions && suggestions.length > 0 && (
          <button onClick={() => act.acceptSwings.mutate(suggestions)} disabled={act.acceptSwings.isPending}
            className="w-full px-2 py-1 rounded border border-primary/40 text-primary text-[11px] hover:bg-primary/10">
            ✓ Accept all {suggestions.length} bot suggestion{suggestions.length === 1 ? "" : "s"}
          </button>
        )}
        {swings.length === 0 && <div className="text-[11px] text-muted-foreground">None yet — on the 1H, click a candle (or a grey “?” suggestion) to mark a swing.</div>}
        <div className="text-[10px] text-muted-foreground">H = potential first high of a new uptrend: a turn only if it's above your previous high, otherwise it reads as a lower high (retracement). L = the mirror: a turn only if it's below your previous low, otherwise it reads as a higher low.</div>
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
          <button onClick={() => { if (confirm(`Delete all ${swings.length} of your swings on ${symbol}?`)) act.clearSwings.mutate(); }}
            className="text-[10px] text-muted-foreground hover:text-destructive underline">Clear my swings</button>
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
