/**
 * My Levels — read / write the owner's marks (public.owner_chart_marks, owner-only RLS). One React Query key per pair
 * so the chart and the side panel stay in sync.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import type { LevelTf, SwingLabel, SwingTf } from "../../supabase/functions/_shared/ownerMarks.ts";
import { rowsToMarks, type OwnerMarks, type OwnerMarkRow as Row } from "@/lib/myLevels";
export type { OwnerMarks };

// The table is newer than the generated Supabase types.
// deno-lint-ignore no-explicit-any
const table = () => (supabase as any).from("owner_chart_marks");

export const ownerMarksKey = (symbol: string) => ["owner-chart-marks", symbol];

export function useOwnerMarks(symbol: string, enabled = true) {
  return useQuery({
    enabled,
    queryKey: ownerMarksKey(symbol),
    queryFn: async (): Promise<OwnerMarks> => {
      const { data, error } = await table().select("id,symbol,kind,timeframe,price,label,bar_time,status").eq("symbol", symbol);
      if (error) throw new Error(error.message);
      return rowsToMarks((data ?? []) as Row[]);
    },
    staleTime: 30_000,
  });
}

export function useOwnerMarkActions(symbol: string) {
  const qc = useQueryClient();
  const done = () => qc.invalidateQueries({ queryKey: ownerMarksKey(symbol) });
  const check = (r: { error: { message: string } | null }) => { if (r.error) throw new Error(r.error.message); };

  return {
    /** Add pasted lines; prices already on this timeframe are skipped. */
    addLevels: useMutation({ onSuccess: done, mutationFn: async ({ timeframe, prices, existing }: { timeframe: LevelTf; prices: number[]; existing: number[] }) => {
      const fresh = prices.filter((p) => !existing.some((e) => Math.abs(e - p) < 1e-9));
      if (!fresh.length) return;
      check(await table().insert(fresh.map((price) => ({ symbol, kind: "level", timeframe, price }))));
    } }),
    deleteMark: useMutation({ onSuccess: done, mutationFn: async (id: string) => { check(await table().delete().eq("id", id)); } }),
    /** Set (add or relabel) the swing on a candle of `timeframe` (1H = long-term; 30m / 15m / 10m / 5m = short-term). */
    setSwing: useMutation({ onSuccess: done, mutationFn: async ({ id, barTime, price, label, timeframe = "1h" }: { id?: string; barTime: string; price: number; label: SwingLabel; timeframe?: SwingTf }) => {
      if (id) check(await table().update({ label, price, updated_at: new Date().toISOString() }).eq("id", id));
      else check(await table().insert({ symbol, kind: "swing", timeframe, bar_time: barTime, price, label }));
    } }),
    /** Accept many bot suggestions at once. */
    acceptSwings: useMutation({ onSuccess: done, mutationFn: async ({ list, timeframe = "1h" }: { list: { barTime: string; price: number; label: SwingLabel }[]; timeframe?: SwingTf }) => {
      if (!list.length) return;
      check(await table().insert(list.map((s) => ({ symbol, kind: "swing", timeframe, bar_time: s.barTime, price: s.price, label: s.label }))));
    } }),
    /** Delete the owner's swings on one timeframe. */
    clearSwings: useMutation({ onSuccess: done, mutationFn: async (timeframe: SwingTf = "1h") => { check(await table().delete().eq("symbol", symbol).eq("kind", "swing").eq("timeframe", timeframe)); } }),
  };
}
