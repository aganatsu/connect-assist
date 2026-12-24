/**
 * My Levels — chart area: the owner's lines and swings, and the click menu that marks / edits swings on the timeframe shown
 * (1H = long-term structure; 30m / 15m / 10m / 5m = short-term structure, with the 1H swings drawn faintly underneath).
 */
import { useState } from "react";
import MyLevelsChart, { type BarClick } from "@/components/MyLevelsChart";
import { chartSwingTf, menuFor, type MenuItem, type SuggestedSwing } from "@/lib/myLevels";
import { swingTf, SWING_TF_LABEL } from "../../supabase/functions/_shared/ownerMarks.ts";
import { useOwnerMarkActions, type OwnerMarks } from "@/lib/ownerMarksApi";

interface Props {
  candles: Array<{ datetime: string; open: number; high: number; low: number; close: number }>;
  symbol: string;
  timeframe: string;
  marks: OwnerMarks | undefined;
  suggestions: SuggestedSwing[];
  loading?: boolean;
}

export function MyLevelsView({ candles, symbol, timeframe, marks, suggestions, loading }: Props) {
  const act = useOwnerMarkActions(symbol);
  const [menu, setMenu] = useState<(BarClick & ReturnType<typeof menuFor>) | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const tf = chartSwingTf(timeframe), editable = tf != null;
  const allSwings = marks?.swings ?? [];
  const here = tf ? allSwings.filter((s) => swingTf(s) === tf) : [];
  const context = tf && tf !== "1h" ? allSwings.filter((s) => swingTf(s) === "1h") : [];

  const choose = async (it: MenuItem, click: BarClick) => {
    setMenu(null); setErr(null);
    try {
      if (it.kind === "delete") await act.deleteMark.mutateAsync(it.id);
      else await act.setSwing.mutateAsync({ id: it.kind === "set" ? it.id : undefined, barTime: click.barTime, price: it.price, label: it.label, timeframe: tf ?? "1h" });
    } catch (e) { setErr((e as Error).message); }
  };

  return (
    <div className="relative w-full h-full">
      <MyLevelsChart candles={candles} symbol={symbol} swingsEditable={editable} levels={marks?.levels ?? []} swings={here} contextSwings={context}
        suggestions={editable ? suggestions : []} loading={loading}
        onBarClick={editable ? (c) => setMenu({ ...c, ...menuFor(c.bar, c.barTime, here, suggestions) }) : undefined} />
      <div className="absolute top-2 left-2 z-[3] text-[10px] bg-background/80 border border-border rounded px-2 py-1 pointer-events-none space-x-2">
        <span style={{ color: "#ef4444" }}>━ Daily</span>
        <span style={{ color: "#15803d" }}>━ 4H</span>
        <span>━ your {tf ? SWING_TF_LABEL[tf] : ""} swings</span>
        {context.length > 0 && <span className="text-muted-foreground">┄ your 1H swings</span>}
        <span className="text-muted-foreground">● ? = bot suggestion</span>
        <span className="text-muted-foreground">{editable ? "· click a candle to mark a swing" : "· swings are marked on 1H (long-term) or 30M–5M (short-term)"}</span>
      </div>
      {err && <div className="absolute top-9 left-2 z-[4] text-[11px] text-destructive bg-background/90 border border-destructive/40 rounded px-2 py-1">Couldn't save: {err}</div>}
      {menu && (
        <>
          <div className="absolute inset-0 z-[4]" onClick={() => setMenu(null)} />
          <div className="absolute z-[5] bg-card border border-border rounded shadow-xl text-xs min-w-[150px]"
            style={{ left: Math.max(4, menu.x + 8), top: Math.max(4, menu.y - 10) }}>
            <div className="px-3 py-1.5 border-b border-border/60 text-[10px] uppercase tracking-wider text-muted-foreground font-bold">{menu.title}</div>
            {menu.items.map((it) => (
              <button key={it.text} onClick={() => choose(it, menu)}
                className={`block w-full text-left px-3 py-1.5 hover:bg-secondary ${it.kind === "delete" ? "text-destructive" : it.kind === "accept" ? "text-primary font-semibold" : ""}`}>
                {it.text}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
