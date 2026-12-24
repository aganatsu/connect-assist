import { useState, useMemo, useEffect, useCallback, useRef } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { AppShell } from "@/components/AppShell";
import SMCChart, { type SMCOverlays } from "@/components/SMCChart";
import BotViewChart from "@/components/BotViewChart";
import { BotDecisionCard } from "@/components/BotDecisionCard";
import { buildBotView, BOT_VIEW_TIMEFRAMES, type BotView } from "@/lib/botView";
import { toChartTrades, timeframeForTrade, tradeExcursion, TRADE_TIMEFRAMES } from "@/lib/chartTrades";
import { TradesPanel } from "@/components/TradesPanel";
import { MyLevelsView } from "@/components/MyLevelsView";
import { MyLevelsPanel } from "@/components/MyLevelsPanel";
import { chartBars } from "@/components/MyLevelsChart";
import { suggestSwings, chartSwingTf } from "@/lib/myLevels";
import { useOwnerMarks } from "@/lib/ownerMarksApi";
import { aggregateBars, ownerLayers, ownerTradeState, SWING_TF_LABEL, SWING_TF_MINUTES } from "../../supabase/functions/_shared/ownerMarks.ts";
import type { OverlayLayer as SMCOverlayLayer } from "@/components/SMCChart";
import { ChartOverlayHUD, DEFAULT_VISIBILITY, type OverlayLayer, type OverlayVisibility } from "@/components/ChartOverlayHUD";
import { ChartContextPanel } from "@/components/ChartContextPanel";
import { INSTRUMENTS, TIMEFRAMES, getCurrentSession, isInKillzone, type Timeframe } from "@/lib/marketData";
import { marketApi, smcApi, paperApi, type CandleSource } from "@/lib/api";
import { DataSourceBadge } from "@/components/DataSourceBadge";
import { formatPrice } from "@/lib/formatTime";
import { supabase } from "@/integrations/supabase/client";
import {
  Accordion, AccordionContent, AccordionItem, AccordionTrigger,
} from "@/components/ui/accordion";
import { TrendingUp, TrendingDown, Target, Shield, Activity, Clock, CheckCircle, XCircle, Zap, Radio, ChevronRight, PanelRightOpen, PanelRightClose, ChevronDown, ChevronUp } from "lucide-react";
import { unifyConfluence } from "@/lib/confluenceUnify";

// My Levels: daily / 4H to see the lines; 1H = long-term swings; 30M / 15M / 10M / 5M = short-term swings.
const MY_LEVELS_TIMEFRAMES: { value: Timeframe; label: string }[] = [
  { value: '1day', label: '1D' }, { value: '4h', label: '4H' }, { value: '1h', label: '1H' },
  { value: '30min', label: '30M' }, { value: '15min', label: '15M' }, { value: '10min', label: '10M' }, { value: '5min', label: '5M' },
];

// Timeframe-aware refresh intervals
function getRefreshInterval(tf: Timeframe): number {
  switch (tf) {
    case '5min': case '15min': return 30_000;
    case '1h': case '4h': return 300_000;
    default: return 600_000;
  }
}

export default function Chart() {
  const [selectedSymbol, setSelectedSymbol] = useState('EUR/USD');
  const userPickedSymbol = useRef(false);  // set once the user (or the first Bot View load) picks a pair
  const [selectedTimeframe, setSelectedTimeframe] = useState<Timeframe>('1h');
  // Bot View (default): only what the SMC bot saw on its latest scan. Analysis: the chart's own engine.
  // Trades: open and recent closed trades, each with the bot's record at entry (?view=trades&trade=<id>).
  const [searchParams] = useSearchParams();
  const [viewMode, setViewMode] = useState<'bot' | 'analysis' | 'trades' | 'levels'>(
    searchParams.get('view') === 'trades' ? 'trades' : searchParams.get('view') === 'levels' ? 'levels' : 'bot');
  const [selectedTradeId, setSelectedTradeId] = useState<string | null>(searchParams.get('trade'));
  // The "Trades" nav item links to /chart?view=trades; follow it when the page is already open.
  const viewParam = searchParams.get('view');
  useEffect(() => { if (viewParam === 'trades') setViewMode('trades'); if (viewParam === 'levels') setViewMode('levels'); }, [viewParam]);
  const switchMode = useCallback((m: 'bot' | 'analysis' | 'trades' | 'levels') => {
    setViewMode(m);
    if (m === 'bot' && !BOT_VIEW_TIMEFRAMES.some(t => t.value === selectedTimeframe)) setSelectedTimeframe('1h');
    if (m === 'trades' && !TRADE_TIMEFRAMES.some(t => t.value === selectedTimeframe)) setSelectedTimeframe('1h');
    if (m === 'levels' && !MY_LEVELS_TIMEFRAMES.some(t => t.value === selectedTimeframe)) setSelectedTimeframe('1h');
  }, [selectedTimeframe]);
  const [panelOpen, setPanelOpen] = useState(true);
  const [panelMode, setPanelMode] = useState<'context' | 'detail'>('context');
  const [mobileSheetOpen, setMobileSheetOpen] = useState(false);
  const [overlayVisibility, setOverlayVisibility] = useState<OverlayVisibility>(DEFAULT_VISIBILITY);

  const toggleOverlay = useCallback((layer: OverlayLayer) => {
    setOverlayVisibility(prev => ({ ...prev, [layer]: !prev[layer] }));
  }, []);

  // Map HUD visibility → SMCChart layer set (controlled mode)
  const smcVisibleLayers = useMemo(() => {
    const s = new Set<SMCOverlayLayer>();
    if (overlayVisibility.iz) s.add('impulseZone');
    if (overlayVisibility.ob) s.add('orderBlocks');
    if (overlayVisibility.obV2) s.add('obV2');
    if (overlayVisibility.fvg) s.add('fvgs');
    if (overlayVisibility.sp) s.add('swingPoints');
    if (overlayVisibility.liq) s.add('liquidity');
    if (overlayVisibility.fib) s.add('fibs');
    if (overlayVisibility.sr) { s.add('support'); s.add('resistance'); }
    if (overlayVisibility.bos) s.add('bosChoch');
    if (overlayVisibility.disp) s.add('displacement');
    if (overlayVisibility.judas) s.add('judasSwing');
    if (overlayVisibility.sessions) s.add('sessions');
    if (overlayVisibility.killZones) s.add('killZones');
    // Always-on layers (no HUD chip)
    s.add('htfPOIs');
    s.add('trades');
    return s;
  }, [overlayVisibility]);

  // Listen for global symbol change
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail?.symbol) { userPickedSymbol.current = true; setSelectedSymbol(detail.symbol); }
    };
    window.addEventListener('smc-symbol-change', handler);
    return () => window.removeEventListener('smc-symbol-change', handler);
  }, []);

  const instrument = useMemo(
    () => INSTRUMENTS.find(i => i.symbol === selectedSymbol) || INSTRUMENTS[0],
    [selectedSymbol]
  );

  const refreshInterval = getRefreshInterval(selectedTimeframe);

  const { data: quote } = useQuery({
    queryKey: ['quote', selectedSymbol],
    queryFn: () => marketApi.quote(selectedSymbol),
    refetchInterval: 10000,
  });

  const { data: candleData } = useQuery({
    queryKey: ['chart-candles', selectedSymbol, selectedTimeframe],
    // 10M is not offered by the data provider: built from 5M (same rule as the scanner, aggregateBars).
    queryFn: async () => {
      if (selectedTimeframe !== '10min') return marketApi.candlesWithMeta(selectedSymbol, selectedTimeframe, 500);
      const r = await marketApi.candlesWithMeta(selectedSymbol, '5min', 1000);
      const ms = (d: string) => Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(d) ? d : d.replace(' ', 'T') + 'Z');
      const agg = aggregateBars((r.candles as any[]).map((c) => ({ time: ms(c.datetime), open: +c.open, high: +c.high, low: +c.low, close: +c.close })), 10);
      return { ...r, candles: agg.map((b) => ({ datetime: new Date(b.time).toISOString(), open: b.open, high: b.high, low: b.low, close: b.close, volume: 0 })) as any };
    },
    staleTime: refreshInterval / 2,
    refetchInterval: refreshInterval,
  });
  const candles = candleData?.candles;
  const candleSource: CandleSource = candleData?.source ?? "unknown";

  // My Levels: the owner's lines and swings, and the bot's swing suggestions on the timeframe shown.
  const ownerMarksQ = useOwnerMarks(selectedSymbol, viewMode === 'levels');
  const [hideSuggestions, setHideSuggestionsState] = useState(() => localStorage.getItem('myLevels.hideSuggestions') === '1');
  const setHideSuggestions = useCallback((v: boolean) => { setHideSuggestionsState(v); localStorage.setItem('myLevels.hideSuggestions', v ? '1' : '0'); }, []);
  const myLevelsSuggestions = useMemo(
    () => {
      const tf = chartSwingTf(selectedTimeframe);
      return viewMode === 'levels' && !hideSuggestions && tf && candles?.length && ownerMarksQ.data
        ? suggestSwings(chartBars(candles as any[], selectedSymbol), ownerMarksQ.data.swings.filter(s => (s.timeframe ?? '1h') === tf)) : [];
    },
    [viewMode, hideSuggestions, selectedTimeframe, candles, selectedSymbol, ownerMarksQ.data],
  );
  // The sides the bot trades from the owner's swings — same rules as the scanner (ownerLayers + ownerTradeState). Long-term =
  // 1H swings on 1H closes; short-term = the lower timeframe with the latest swing, on its own closes. A layer's flips are
  // checked against the candles only while its timeframe is on screen; otherwise the panel reads the swings alone.
  const myLevelsState = useMemo(() => {
    if (viewMode !== 'levels' || !ownerMarksQ.data) return null;
    const now = Date.now(), tfHere = chartSwingTf(selectedTimeframe);
    const closedFor = (tf: string) => tfHere === tf && candles?.length
      ? chartBars(candles as any[], selectedSymbol).filter(b => b.time * 1000 + SWING_TF_MINUTES[tf as keyof typeof SWING_TF_MINUTES] * 60_000 <= now).map(b => ({ time: b.time * 1000, high: b.high, low: b.low, close: b.close }))
      : [];
    const layers = ownerLayers(ownerMarksQ.data.swings);
    const ltBars = closedFor('1h');
    const lt = { ...ownerTradeState(layers.lt, ltBars), checkedCandles: ltBars.length > 0 };
    const st = layers.st ? (() => {
      const b = closedFor(layers.st!.tf);
      return { ...ownerTradeState(layers.st!.swings, b, { tfLabel: SWING_TF_LABEL[layers.st!.tf] }), checkedCandles: b.length > 0, tf: layers.st!.tf };
    })() : null;
    return { lt, st };
  }, [viewMode, selectedTimeframe, candles, selectedSymbol, ownerMarksQ.data]);

  const { data: dailyCandles } = useQuery({
    queryKey: ['chart-daily', selectedSymbol],
    queryFn: () => marketApi.candles(selectedSymbol, '1day', 30),
    staleTime: 300000,
  });

  const { data: analysis } = useQuery({
    queryKey: ['chart-smc', selectedSymbol, candles?.length],
    queryFn: () => smcApi.fullAnalysis(candles!, dailyCandles),
    enabled: !!candles && candles.length > 0,
    staleTime: refreshInterval / 2,
    refetchInterval: refreshInterval,
  });

  const { data: paperStatus, isLoading: paperLoading } = useQuery({
    queryKey: ['paper-status'],
    queryFn: () => paperApi.status(),
    staleTime: 10000,
    refetchInterval: 15000,   // open trades on the chart follow the position
  });

  // ── Trades on the chart ──
  const chartTrades = useMemo(() => toChartTrades(paperStatus), [paperStatus]);
  const openTradesHere = useMemo(
    () => chartTrades.filter(t => t.status === 'open' && t.symbol === selectedSymbol),
    [chartTrades, selectedSymbol],
  );
  const selectedTrade = useMemo(
    () => chartTrades.find(t => t.id === selectedTradeId) ?? null,
    [chartTrades, selectedTradeId],
  );
  // Trades tab with nothing chosen: the newest trade (open first).
  useEffect(() => {
    if (viewMode === 'trades' && !selectedTrade && chartTrades.length) setSelectedTradeId(chartTrades[0].id);
  }, [viewMode, selectedTrade, chartTrades]);
  // Choosing a trade moves the chart to its pair, on a timeframe whose window reaches the entry.
  const lastFocused = useRef<string | null>(null);
  useEffect(() => {
    if (viewMode !== 'trades' || !selectedTrade || lastFocused.current === selectedTrade.id) return;
    lastFocused.current = selectedTrade.id;
    userPickedSymbol.current = true;
    setSelectedSymbol(selectedTrade.symbol);
    setSelectedTimeframe(timeframeForTrade(selectedTrade) as Timeframe);
  }, [viewMode, selectedTrade]);
  const focusTrade = viewMode === 'trades' && selectedTrade?.symbol === selectedSymbol ? selectedTrade : null;

  // Latest bot scan signal for this symbol
  const { data: botScanSignal, error: botScanError, isLoading: botScanLoading } = useQuery({
    queryKey: ['chart-bot-scan', selectedSymbol],
    queryFn: async () => {
      // The latest SMC scan that included this pair. This took the newest row of any
      // bot and gave up if the pair was not in it. Bounded to 6 h so an unscanned pair
      // does not walk the whole table.
      const { data, error } = await supabase
        .from('scan_logs')
        .select('details_json, scanned_at')
        .eq('bot_id', 'smc')
        .gte('scanned_at', new Date(Date.now() - 6 * 3600_000).toISOString())
        .contains('details_json', JSON.stringify([{ pair: selectedSymbol }]))  // a string: supabase-js turns a JS array into a Postgres array literal, which jsonb rejects
        .order('scanned_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) throw error;
      const details = Array.isArray(data?.details_json) ? data.details_json : [];
      const match = (details as any[]).find((d) => d?.pair === selectedSymbol);
      return match ? { signal: match, scannedAt: data?.scanned_at as string } : null;
    },
    refetchInterval: 30000,
    staleTime: 25000,
  });

  // Pairs on the SMC bot's latest scan — Bot View is only useful for these.
  const { data: scannedPairs } = useQuery({
    queryKey: ['chart-bot-pairs'],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('scan_logs')
        .select('details_json')
        .eq('bot_id', 'smc')
        .gte('scanned_at', new Date(Date.now() - 6 * 3600_000).toISOString())
        .order('scanned_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) throw error;
      const details = Array.isArray(data?.details_json) ? (data.details_json as any[]) : [];
      return [...new Set(details.map((d) => d?.pair).filter((p): p is string => typeof p === 'string'))];
    },
    staleTime: 300_000,
  });

  // First load in Bot View: open on a pair the bot actually scans, not the EUR/USD default.
  const pickSymbol = useCallback((sym: string) => { userPickedSymbol.current = true; setSelectedSymbol(sym); }, []);
  useEffect(() => {
    if (userPickedSymbol.current || viewMode !== 'bot' || !scannedPairs?.length) return;
    userPickedSymbol.current = true;
    if (!scannedPairs.includes(selectedSymbol)) setSelectedSymbol(scannedPairs[0]);
  }, [scannedPairs, viewMode, selectedSymbol]);

  const botView = useMemo(
    () => (botScanSignal?.signal ? buildBotView(botScanSignal.signal, botScanSignal.scannedAt) : null),
    [botScanSignal],
  );

  // Trades tab: the chart shows the bot's impulse and zone as recorded at entry.
  const tradeView = useMemo<BotView | null>(() => focusTrade ? {
    scannedAt: focusTrade.openTime, status: 'trade_placed',
    decision: { headline: '', tone: 'go', direction: focusTrade.direction, directionLines: [], zoneLine: null, breakLine: null, waitingFor: null },
    zone: focusTrade.zone, impulse: focusTrade.impulse,
    levels: { entry: null, sl: null, tp: null, source: 'none' },
  } : null, [focusTrade]);
  const excursion = useMemo(
    () => (focusTrade && Array.isArray(candles) ? tradeExcursion(focusTrade, candles as any[]) : null),
    [focusTrade, candles],
  );

  const session = getCurrentSession();
  const kz = isInKillzone();
  const balance = paperStatus?.balance ?? 10000;
  const riskPct = 1.5;
  const riskAmount = balance * (riskPct / 100);

  const bias = analysis?.bias || 'neutral';
  const structure = analysis?.structure || {};
  const orderBlocks = analysis?.orderBlocks || [];
  const fvgs = analysis?.fvgs || [];
  const activeOBs = orderBlocks.filter((ob: any) => !ob.mitigated);
  const activeFVGs = fvgs.filter((f: any) => !f.mitigated);
  const pdLevels = analysis?.pdLevels;

  const unified = useMemo(
    () => unifyConfluence({ ...analysis, killZone: kz }),
    [analysis, kz]
  );

  // Transform analysis + bot scan signal into chart overlays
  const chartOverlays = useMemo<SMCOverlays | undefined>(() => {
    if (!analysis) return undefined;

    // Build impulse zone from bot scan signal if available
    let impulseZone: SMCOverlays["impulseZone"] = undefined;
    const sig = botScanSignal?.signal;
    if (sig?.impulseZone?.hasZone && sig.impulseZone.impulse) {
      const iz = sig.impulseZone;
      impulseZone = {
        impulse: { high: iz.impulse.high, low: iz.impulse.low, direction: iz.impulse.direction },
        bestZone: iz.bestZone ? {
          type: iz.bestZone.type, high: iz.bestZone.high, low: iz.bestZone.low,
          fibLevel: iz.bestZone.fibLevel ?? 0, fibDepth: iz.bestZone.fibDepth ?? 0,
          totalScore: iz.bestZone.totalScore ?? 0, refinedEntry: iz.bestZone.refinedEntry ?? null,
          refinedSL: iz.bestZone.refinedSL ?? null, priceAtZone: iz.bestZone.priceAtZone ?? false,
          distanceToZone: iz.bestZone.distanceToZone ?? 0,
        } : null,
        selectedTF: iz.selectedTF ?? null,
        hasZone: true,
      };
    }

    const htfPOIs = botScanSignal?.signal?.htfPOIs?.map((p: any) => ({
      timeframe: p.timeframe, type: p.type, high: p.high, low: p.low, direction: p.direction,
    })) ?? [];

    // ─── Compute Fib levels from swing structure (same as bot's premium/discount logic) ───
    let computedFibLevels: { level: number; price: number; label: string }[] | undefined;
    let computedFiftyPercent: number | undefined;
    if (overlayVisibility.fib && analysis.structure?.swingPoints?.length) {
      const swings = analysis.structure.swingPoints;
      const recentHighs = swings.filter((s: any) => s.type === 'high').slice(-5);
      const recentLows = swings.filter((s: any) => s.type === 'low').slice(-5);
      if (recentHighs.length > 0 && recentLows.length > 0) {
        const swingHighPoint = recentHighs.reduce((max: any, s: any) => s.price > max.price ? s : max, recentHighs[0]);
        const swingLowPoint = recentLows.reduce((min: any, s: any) => s.price < min.price ? s : min, recentLows[0]);
        const swingHigh = swingHighPoint.price;
        const swingLow = swingLowPoint.price;
        const startIndex = Math.min(swingHighPoint.index ?? 0, swingLowPoint.index ?? 0);
        const endIndex = Math.max(swingHighPoint.index ?? candles.length - 1, swingLowPoint.index ?? candles.length - 1);
        const range = swingHigh - swingLow;
        if (range > 0) {
          const FIB_RATIOS = [
            { ratio: 0, label: '0%' },
            { ratio: 0.236, label: '23.6%' },
            { ratio: 0.382, label: '38.2%' },
            { ratio: 0.5, label: '50%' },
            { ratio: 0.618, label: '61.8%' },
            { ratio: 0.786, label: '78.6%' },
            { ratio: 1, label: '100%' },
          ];
          computedFibLevels = FIB_RATIOS.map(f => ({
            level: f.ratio,
            price: swingHigh - range * f.ratio,
            label: f.label,
            startIndex,
            endIndex,
          }));
          computedFiftyPercent = swingHigh - range * 0.5;
        }
      }
    }

    // ─── Compute S/R from pdLevels (PDH/PDL/PWH/PWL — same levels the bot uses) ───
    let computedSupport: number[] | undefined;
    let computedResistance: number[] | undefined;
    if (overlayVisibility.sr && analysis.pdLevels) {
      const pd = analysis.pdLevels;
      const lastPrice = candles?.[candles.length - 1]?.close ?? 0;
      const allLevels = [
        { price: pd.pdh, label: 'PDH' },
        { price: pd.pdl, label: 'PDL' },
        { price: pd.pwh, label: 'PWH' },
        { price: pd.pwl, label: 'PWL' },
        ...(pd.dailyOpen ? [{ price: pd.dailyOpen, label: 'DO' }] : []),
        ...(pd.weeklyOpen ? [{ price: pd.weeklyOpen, label: 'WO' }] : []),
      ].filter(l => l.price != null && l.price > 0);
      computedResistance = allLevels.filter(l => l.price > lastPrice).map(l => l.price);
      computedSupport = allLevels.filter(l => l.price <= lastPrice).map(l => l.price);
    }

    return {
      orderBlocks: overlayVisibility.ob ? (analysis.orderBlocks || []).filter((ob: any) => !ob.mitigated).map((ob: any) => ({
        high: ob.high, low: ob.low, datetime: ob.datetime, direction: ob.type,
      })) : [],
      // V2 shadow blocks come from the scan record, not from the live analysis
      // call — the detector runs inside bot-scanner on Daily/4H. Display only;
      // toggled by the OB2 layer button, off unless asked for.
      structuralOrderBlocksV2: (sig?.structuralOrderBlocksV2 || []).map((b: any) => ({
        id: b.id, tf: b.tf, dir: b.dir,
        proximal: b.proximal, distal: b.distal, extent: b.extent,
        status: b.status, significance: b.significance,
        score: b.score, touches: b.touches, band: b.band, originTime: b.originTime,
      })),
      fvgs: overlayVisibility.fvg ? (analysis.fvgs || []).filter((f: any) => !f.mitigated).map((f: any) => ({
        high: f.high, low: f.low, datetime: f.datetime, direction: f.type,
      })) : [],
      swingPoints: overlayVisibility.sp ? (analysis.structure?.swingPoints || []).map((sp: any) => ({
        price: sp.price, index: sp.index, type: sp.type, datetime: sp.datetime,
      })) : [],
      liquidityPools: overlayVisibility.liq ? (analysis.liquidityPools || []).map((lp: any) => ({
        price: lp.price, type: lp.type, strength: lp.strength, swept: lp.swept,
      })) : [],
      fibLevels: computedFibLevels,
      fiftyPercentLevel: computedFiftyPercent,
      keySupport: computedSupport?.length ? computedSupport : undefined,
      keyResistance: computedResistance?.length ? computedResistance : undefined,
      impulseZone: overlayVisibility.iz ? impulseZone : undefined,
      htfPOIs: htfPOIs.length > 0 ? htfPOIs : undefined,
      // ─── New overlays ───
      bosLevels: overlayVisibility.bos ? (analysis.structure?.bos || []).map((b: any) => ({
        index: b.index, type: b.type, price: b.price, datetime: b.datetime, level: b.level, significance: b.significance,
      })) : [],
      chochLevels: overlayVisibility.bos ? (analysis.structure?.choch || []).map((c: any) => ({
        index: c.index, type: c.type, price: c.price, datetime: c.datetime, level: c.level, significance: c.significance,
      })) : [],
      displacementCandles: overlayVisibility.disp ? (analysis.extendedFactors?.displacement?.displacementCandles || []).map((d: any) => ({
        index: d.index, direction: d.direction, bodyRatio: d.bodyRatio, rangeMultiple: d.rangeMultiple,
      })) : [],
      judasSwing: overlayVisibility.judas ? (analysis.judasSwing ?? null) : null,
      trades: openTradesHere.map(t => ({ entryPrice: t.entryPrice, stopLoss: t.sl, takeProfit: t.tp, direction: t.direction, label: 'open' })),
    };
  }, [analysis, botScanSignal, overlayVisibility, candles, openTradesHere]);

  // Layer detail tooltips
  const layerDetails = useMemo(() => ({
    ob: activeOBs.length > 0 ? `${activeOBs.length} active` : 'none',
    fvg: activeFVGs.length > 0 ? `${activeFVGs.length} unfilled` : 'none',
    sp: `${(analysis?.structure?.swingPoints || []).length} points`,
    liq: `${(analysis?.liquidityPools || []).length} pools`,
    fib: analysis?.structure?.swingPoints?.length ? '5 levels' : 'no swings',
    iz: botScanSignal?.signal?.impulseZone?.hasZone ? `${botScanSignal.signal.impulseZone.selectedTF} zone` : 'no signal',
    sr: pdLevels ? 'PDH/PDL/PWH/PWL/DO/WO' : 'loading',
    bos: `${(analysis?.structure?.bos || []).length} BOS, ${(analysis?.structure?.choch || []).length} CHoCH`,
    disp: `${(analysis?.extendedFactors?.displacement?.displacementCandles || []).length} candles`,
    judas: analysis?.judasSwing?.detected ? `${analysis.judasSwing.type} ${analysis.judasSwing.confirmed ? '(confirmed)' : '(unconfirmed)'}` : 'none',
    sessions: 'Asian/London/NY boxes',
    killZones: 'London 02-05 / NY 08:30-12',
  }), [activeOBs, activeFVGs, analysis, botScanSignal, pdLevels]);

  const myLevelsPanel = (
    <MyLevelsPanel symbol={selectedSymbol} marks={ownerMarksQ.data} lastPrice={quote?.price ?? (candles?.length ? (candles as any[])[candles.length - 1].close : null)}
      suggestions={myLevelsSuggestions} swingTf={chartSwingTf(selectedTimeframe)} onTimeframe1h={() => setSelectedTimeframe('1h')}
      hideSuggestions={hideSuggestions} onHideSuggestions={setHideSuggestions} state={myLevelsState}
      loading={ownerMarksQ.isLoading} error={ownerMarksQ.error ? String((ownerMarksQ.error as any)?.message ?? ownerMarksQ.error) : null} />
  );

  return (
    <AppShell>
      <div className="flex flex-col lg:flex-row gap-0 h-page">
        {/* ═══════ Chart Area ═══════ */}
        <div className="flex-1 flex flex-col min-w-0">
          {/* Top toolbar */}
          <div className="flex items-center gap-2 px-3 py-2 border-b border-border/50 flex-wrap">
            <select value={selectedSymbol} onChange={(e) => pickSymbol(e.target.value)}
              className="bg-card border border-border rounded px-2 py-1 text-xs font-medium">
              {INSTRUMENTS.map(i => <option key={i.symbol} value={i.symbol}>{i.symbol}</option>)}
            </select>
            <div className="flex rounded border border-border overflow-hidden text-[10px] font-semibold">
              <button onClick={() => switchMode('bot')} className={`px-2 py-1 ${viewMode === 'bot' ? 'bg-primary/20 text-primary' : 'text-muted-foreground hover:text-foreground'}`} title="Only what the bot saw on its latest scan">Bot View</button>
              <button onClick={() => switchMode('analysis')} className={`px-2 py-1 border-l border-border ${viewMode === 'analysis' ? 'bg-primary/20 text-primary' : 'text-muted-foreground hover:text-foreground'}`} title="The chart's own analysis (all layers)">Analysis</button>
              <button onClick={() => switchMode('trades')} className={`px-2 py-1 border-l border-border ${viewMode === 'trades' ? 'bg-primary/20 text-primary' : 'text-muted-foreground hover:text-foreground'}`} title="Your open and recent trades, with what the bot saw at entry">
                Trades{chartTrades.some(t => t.status === 'open') ? ` · ${chartTrades.filter(t => t.status === 'open').length} open` : ''}
              </button>
              <button onClick={() => switchMode('levels')} className={`px-2 py-1 border-l border-border ${viewMode === 'levels' ? 'bg-primary/20 text-primary' : 'text-muted-foreground hover:text-foreground'}`} title="Your own daily / 4H lines and 1H swings">My Levels</button>
            </div>
            <div className="flex gap-0.5">
              {(viewMode === 'bot' ? (BOT_VIEW_TIMEFRAMES as unknown as typeof TIMEFRAMES)
                : viewMode === 'trades' ? (TRADE_TIMEFRAMES as unknown as typeof TIMEFRAMES)
                : viewMode === 'levels' ? MY_LEVELS_TIMEFRAMES : TIMEFRAMES).map(tf => (
                <button key={tf.value} onClick={() => setSelectedTimeframe(tf.value)}
                  className={`px-2 py-1 text-[10px] font-medium rounded transition-colors ${
                    selectedTimeframe === tf.value
                      ? 'bg-primary/20 text-primary border border-primary/40'
                      : 'text-muted-foreground hover:text-foreground hover:bg-secondary'
                  }`}>{tf.label}</button>
              ))}
            </div>
            <div className="ml-auto flex items-center gap-2 text-[10px] flex-wrap">
              <DataSourceBadge source={candleSource} />
              {quote && <span className="font-mono font-bold text-sm">{quote.price?.toFixed(instrument.pipSize < 0.01 ? 5 : 3)}</span>}
              {quote?.spread != null && <span className="text-muted-foreground">{quote.spread.toFixed(1)} sp</span>}
              <span className="hidden sm:flex items-center gap-1 text-muted-foreground"><Clock className="h-2.5 w-2.5" /> {session}</span>
              {kz.active && <span className="text-primary font-medium">⚡ {kz.name}</span>}
              {/* Panel toggle - desktop */}
              <button onClick={() => setPanelOpen(!panelOpen)} className="hidden lg:block text-muted-foreground hover:text-foreground" title={panelOpen ? 'Hide panel' : 'Show panel'}>
                {panelOpen ? <PanelRightClose className="h-4 w-4" /> : <PanelRightOpen className="h-4 w-4" />}
              </button>
              {/* Panel toggle - mobile */}
              <button onClick={() => setMobileSheetOpen(!mobileSheetOpen)} className="lg:hidden text-muted-foreground hover:text-foreground">
                {mobileSheetOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronUp className="h-4 w-4" />}
              </button>
            </div>
          </div>

          {/* Chart with HUD overlay */}
          <div className="flex-1 min-h-[250px] relative">
            {viewMode === 'bot' ? (
              <BotViewChart candles={(candles as any[]) ?? []} symbol={selectedSymbol} view={botView} loading={!candles} openTrades={openTradesHere} />
            ) : viewMode === 'levels' ? (
              <MyLevelsView candles={(candles as any[]) ?? []} symbol={selectedSymbol} timeframe={selectedTimeframe}
                marks={ownerMarksQ.data} suggestions={myLevelsSuggestions} loading={!candles} />
            ) : viewMode === 'trades' ? (
              <>
                <BotViewChart candles={(candles as any[]) ?? []} symbol={selectedSymbol} view={tradeView} loading={!candles}
                  focusTrade={focusTrade} excursion={excursion} openTrades={focusTrade?.status === 'open' ? [] : openTradesHere} />
                {selectedTrade && !focusTrade && (
                  <div className="absolute top-2 left-1/2 -translate-x-1/2 z-[3] text-[11px] bg-background/90 border border-border rounded px-2 py-1">
                    Viewing {selectedSymbol}. <button className="text-primary underline" onClick={() => pickSymbol(selectedTrade.symbol)}>Back to the {selectedTrade.symbol} trade</button>
                  </div>
                )}
              </>
            ) : (<>
            <SMCChart
              candles={(candles as any[]) ?? []}
              symbol={selectedSymbol}
              overlays={chartOverlays}
              loading={!candles}
              hideToolbar
              visibleLayers={smcVisibleLayers}
            />
            {/* Floating HUD */}
            <ChartOverlayHUD
              visibility={overlayVisibility}
              onToggle={toggleOverlay}
              confluenceScore={unified?.total}
              direction={unified?.direction === 'BUY' ? 'bullish' : unified?.direction === 'SELL' ? 'bearish' : 'neutral'}
              layerDetails={layerDetails}
            />
            </>)}
          </div>
        </div>

        {/* ═══════ Right Panel (Desktop) ═══════ */}
        {panelOpen && viewMode === 'bot' && (
          <div className="hidden lg:flex flex-col w-80 xl:w-96 border-l border-border/50 bg-card/50">
            <div className="px-3 py-2 border-b border-border/50 text-[10px] font-bold uppercase tracking-wider text-primary">Bot decision · {selectedSymbol}</div>
            <BotDecisionCard view={botView} symbol={selectedSymbol} scannedPairs={scannedPairs} onPickPair={pickSymbol} loading={botScanLoading} error={botScanError ? String((botScanError as any)?.message ?? botScanError) : null} />
          </div>
        )}
        {panelOpen && viewMode === 'trades' && (
          <div className="hidden lg:flex flex-col w-80 xl:w-96 border-l border-border/50 bg-card/50">
            <div className="px-3 py-2 border-b border-border/50 text-[10px] font-bold uppercase tracking-wider text-primary">Trades</div>
            <TradesPanel trades={chartTrades} selectedId={selectedTradeId} onSelect={setSelectedTradeId} excursion={excursion} loading={paperLoading} />
          </div>
        )}
        {panelOpen && viewMode === 'levels' && (
          <div className="hidden lg:flex flex-col w-80 xl:w-96 border-l border-border/50 bg-card/50">
            <div className="px-3 py-2 border-b border-border/50 text-[10px] font-bold uppercase tracking-wider text-primary">My Levels · {selectedSymbol}</div>
            {myLevelsPanel}
          </div>
        )}
        {panelOpen && viewMode === 'analysis' && (
          <div className="hidden lg:flex flex-col w-80 xl:w-96 border-l border-border/50 bg-card/50">
            {/* Panel mode toggle */}
            <div className="flex border-b border-border/50">
              <button
                onClick={() => setPanelMode('context')}
                className={`flex-1 px-3 py-2 text-[10px] font-bold uppercase tracking-wider transition-colors ${
                  panelMode === 'context' ? 'text-primary border-b-2 border-primary' : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                Context
              </button>
              <button
                onClick={() => setPanelMode('detail')}
                className={`flex-1 px-3 py-2 text-[10px] font-bold uppercase tracking-wider transition-colors ${
                  panelMode === 'detail' ? 'text-primary border-b-2 border-primary' : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                Detail
              </button>
            </div>

            {/* Context mode — clean, actionable */}
            {panelMode === 'context' && (
              <ChartContextPanel
                analysis={analysis}
                unified={unified}
                botScanSignal={botScanSignal}
                currentPrice={quote?.price}
                className="flex-1"
              />
            )}

            {/* Detail mode — full accordion breakdown */}
            {panelMode === 'detail' && (
              <div className="flex-1 overflow-y-auto">
                {/* Phase-1 cleanup: only the two most-used sections are open by default.
                    Users can expand the others on demand. */}
                <Accordion type="multiple" defaultValue={["confluence", "botscan"]}>
                  {/* Unified Confluence */}
                  <AccordionItem value="confluence">
                    <AccordionTrigger className="text-xs px-3 py-2">
                      <span className="flex items-center gap-2 w-full">
                        <Zap className="h-3.5 w-3.5 text-primary" />
                        Confluence
                        <span className="ml-auto flex items-center gap-2">
                          <span className={`text-[9px] font-bold px-1.5 py-0.5 rounded ${
                            unified.direction === 'BUY' ? 'bg-success/20 text-success' :
                            unified.direction === 'SELL' ? 'bg-destructive/20 text-destructive' :
                            'bg-muted text-muted-foreground'
                          }`}>{unified.direction}</span>
                          <span className={`font-mono font-bold ${
                            (unified.total > 10 ? (unified.total >= 65 ? 'text-success' : unified.total >= 40 ? 'text-warning' : 'text-destructive') : (unified.total >= 6.5 ? 'text-success' : unified.total >= 4 ? 'text-warning' : 'text-destructive'))
                          }`}>{unified.total > 10 ? `${unified.total.toFixed(1)}%` : `${unified.total.toFixed(1)}/10`}</span>
                        </span>
                      </span>
                    </AccordionTrigger>
                    <AccordionContent className="px-3 pb-2">
                      <div className="bg-secondary/30 border border-border p-2 space-y-2 text-[11px]">
                        <div className="flex items-center justify-between text-[10px] text-muted-foreground border-b border-border/50 pb-1.5">
                          <span>SMC <span className="font-mono text-foreground">{unified.smcScore > 10 ? `${unified.smcScore.toFixed(1)}%` : `${unified.smcScore}/10`}</span></span>
                          <span>·</span>
                          <span>Extended <span className="font-mono text-foreground">{unified.extScore > 10 ? `${unified.extScore.toFixed(1)}%` : `${unified.extScore}/10`}</span></span>
                          <span>·</span>
                          <span>{unified.passCount}/{unified.totalFactors} factors</span>
                        </div>
                        {unified.groups.map((g) => (
                          <div key={g.name} className="space-y-0.5">
                            <p className="text-[9px] uppercase tracking-wider font-bold text-muted-foreground flex items-center gap-1">
                              <ChevronRight className="h-2.5 w-2.5" />{g.name}
                            </p>
                            <div className="pl-3 space-y-0.5">
                              {g.items.map((it, i) => (
                                <FactorRow key={i} label={it.label} pass={it.pass} detail={it.detail} />
                              ))}
                            </div>
                          </div>
                        ))}
                        {analysis?.reasoning?.length > 0 && (
                          <div className="pt-1 border-t border-border/50 space-y-0.5">
                            {analysis.reasoning.slice(0, 3).map((r: string, i: number) => (
                              <p key={i} className="text-[10px] text-muted-foreground">• {r}</p>
                            ))}
                          </div>
                        )}
                      </div>
                    </AccordionContent>
                  </AccordionItem>

                  {/* Bot Scan */}
                  <AccordionItem value="botscan">
                    <AccordionTrigger className="text-xs px-3 py-2">
                      <span className="flex items-center gap-2">
                        <Radio className="h-3.5 w-3.5 text-primary" />
                        Bot Scan (live)
                      </span>
                    </AccordionTrigger>
                    <AccordionContent className="px-3 pb-2">
                      <div className="bg-secondary/30 border border-border p-2 text-[11px]">
                        {botScanSignal?.signal ? (
                          <BotScanInline signal={botScanSignal.signal} scannedAt={botScanSignal.scannedAt} />
                        ) : (
                          <p className="text-[10px] text-muted-foreground">No recent bot scan for {selectedSymbol}.</p>
                        )}
                      </div>
                    </AccordionContent>
                  </AccordionItem>

                  {/* Market Structure */}
                  <AccordionItem value="structure">
                    <AccordionTrigger className="text-xs px-3 py-2">
                      <span className="flex items-center gap-2">
                        <Activity className="h-3.5 w-3.5 text-primary" />
                        Market Structure
                      </span>
                    </AccordionTrigger>
                    <AccordionContent className="px-3 pb-2">
                      <div className="bg-secondary/30 border border-border p-2 space-y-1 text-[11px]">
                        <div className="flex justify-between"><span className="text-muted-foreground">BOS</span><span className="font-mono">{structure.bos?.length || 0}</span></div>
                        <div className="flex justify-between"><span className="text-muted-foreground">CHoCH</span><span className="font-mono">{structure.choch?.length || 0}</span></div>
                        <div className="flex justify-between"><span className="text-muted-foreground">Active OBs</span><span className="font-mono">{activeOBs.length}</span></div>
                        <div className="flex justify-between"><span className="text-muted-foreground">Unfilled FVGs</span><span className="font-mono">{activeFVGs.length}</span></div>
                        <div className="flex justify-between"><span className="text-muted-foreground">Liquidity Pools</span><span className="font-mono">{analysis?.liquidityPools?.length || 0}</span></div>
                      </div>
                    </AccordionContent>
                  </AccordionItem>

                  {/* Premium / Discount */}
                  {analysis?.premiumDiscount && (
                    <AccordionItem value="premium">
                      <AccordionTrigger className="text-xs px-3 py-2">
                        <span className="flex items-center gap-2">
                          <Target className="h-3.5 w-3.5 text-primary" />
                          Premium / Discount
                          <span className="text-[10px] font-medium ml-auto">{analysis.premiumDiscount.currentZone ?? '—'}</span>
                        </span>
                      </AccordionTrigger>
                      <AccordionContent className="px-3 pb-2">
                        <div className="bg-secondary/30 border border-border p-2 space-y-2">
                          <div className="relative h-20 border border-border overflow-hidden">
                            <div className="absolute top-0 left-0 right-0 h-1/3 bg-destructive/10 flex items-center px-2">
                              <span className="text-[10px] text-destructive font-medium">PREMIUM</span>
                            </div>
                            <div className="absolute top-1/3 left-0 right-0 h-1/3 bg-muted/20 flex items-center justify-center border-y border-dashed border-muted-foreground/30">
                              <span className="text-[10px] text-muted-foreground font-mono">{formatPrice(analysis.premiumDiscount.equilibrium)}</span>
                            </div>
                            <div className="absolute bottom-0 left-0 right-0 h-1/3 bg-success/10 flex items-center px-2">
                              <span className="text-[10px] text-success font-medium">DISCOUNT</span>
                            </div>
                            <div
                              className="absolute left-1/2 w-2.5 h-2.5 bg-primary -translate-x-1/2 -translate-y-1/2 z-10"
                              style={{ top: `${100 - (typeof analysis.premiumDiscount.zonePercent === 'number' ? analysis.premiumDiscount.zonePercent : 50)}%` }}
                            />
                          </div>
                          <div className="flex justify-between text-[10px] text-muted-foreground font-mono">
                            <span>H: {formatPrice(analysis.premiumDiscount.swingHigh)}</span>
                            <span className="text-primary">{formatPrice(analysis.premiumDiscount.zonePercent, undefined, 0)}%</span>
                            <span>L: {formatPrice(analysis.premiumDiscount.swingLow)}</span>
                          </div>
                          {analysis.premiumDiscount.oteZone && <p className="text-[10px] text-primary font-medium">✦ OTE Zone Active</p>}
                        </div>
                      </AccordionContent>
                    </AccordionItem>
                  )}

                  {/* Judas Swing */}
                  {analysis?.judasSwing?.detected && (
                    <AccordionItem value="judas">
                      <AccordionTrigger className="text-xs px-3 py-2">
                        <span className="flex items-center gap-2 text-primary">
                          ⚡ Judas Swing
                          <span className="text-[10px] ml-auto">{analysis.judasSwing.type}</span>
                        </span>
                      </AccordionTrigger>
                      <AccordionContent className="px-3 pb-2">
                        <div className="bg-primary/5 border border-primary/20 p-2 text-[11px]">
                          <p>{analysis.judasSwing.description}</p>
                          <p className="mt-1 text-muted-foreground font-mono">Midnight Open: {formatPrice(analysis.judasSwing.midnightOpen)}</p>
                        </div>
                      </AccordionContent>
                    </AccordionItem>
                  )}

                  {/* Key Levels */}
                  <AccordionItem value="levels">
                    <AccordionTrigger className="text-xs px-3 py-2">
                      <span className="flex items-center gap-2"><Target className="h-3.5 w-3.5 text-warning" /> Key Levels</span>
                    </AccordionTrigger>
                    <AccordionContent className="px-3 pb-2">
                      <div className="bg-secondary/30 border border-border p-2 space-y-1 text-[11px]">
                        {pdLevels ? (
                          <>
                            <div className="flex justify-between"><span className="text-muted-foreground">PDH</span><span className="font-mono">{pdLevels.pdh?.toFixed(5)}</span></div>
                            <div className="flex justify-between"><span className="text-muted-foreground">PDL</span><span className="font-mono">{pdLevels.pdl?.toFixed(5)}</span></div>
                            <div className="flex justify-between"><span className="text-muted-foreground">PWH</span><span className="font-mono">{pdLevels.pwh?.toFixed(5)}</span></div>
                            <div className="flex justify-between"><span className="text-muted-foreground">PWL</span><span className="font-mono">{pdLevels.pwl?.toFixed(5)}</span></div>
                          </>
                        ) : <span className="text-muted-foreground">Loading...</span>}
                      </div>
                    </AccordionContent>
                  </AccordionItem>

                  {/* Risk Calculator */}
                  <AccordionItem value="risk">
                    <AccordionTrigger className="text-xs px-3 py-2">
                      <span className="flex items-center gap-2"><Shield className="h-3.5 w-3.5 text-primary" /> Risk Calculator</span>
                    </AccordionTrigger>
                    <AccordionContent className="px-3 pb-2">
                      <div className="bg-secondary/30 border border-border p-2 space-y-1 text-[11px]">
                        <div className="flex justify-between"><span className="text-muted-foreground">Account</span><span className="font-mono">${balance.toFixed(2)}</span></div>
                        <div className="flex justify-between"><span className="text-muted-foreground">Risk %</span><span className="font-mono">{riskPct}%</span></div>
                        <div className="flex justify-between"><span className="text-muted-foreground">Risk $</span><span className="font-mono text-destructive">${riskAmount.toFixed(2)}</span></div>
                        <div className="flex justify-between"><span className="text-muted-foreground">1:2 Target</span><span className="font-mono text-success">${(riskAmount * 2).toFixed(2)}</span></div>
                        <div className="flex justify-between"><span className="text-muted-foreground">1:3 Target</span><span className="font-mono text-success">${(riskAmount * 3).toFixed(2)}</span></div>
                      </div>
                    </AccordionContent>
                  </AccordionItem>
                </Accordion>
              </div>
            )}
          </div>
        )}

        {/* ═══════ Mobile Bottom Sheet ═══════ */}
        {mobileSheetOpen && (
          <div className="lg:hidden fixed inset-x-0 bottom-0 z-40 max-h-[60vh] bg-card border-t border-border rounded-t-xl shadow-2xl overflow-y-auto">
            <div className="sticky top-0 bg-card border-b border-border/50 px-4 py-2 flex items-center justify-between">
              <span className="text-xs font-bold text-muted-foreground uppercase tracking-wider">{viewMode === 'bot' ? 'Bot decision' : viewMode === 'trades' ? 'Trades' : viewMode === 'levels' ? 'My Levels' : 'Analysis'}</span>
              <button onClick={() => setMobileSheetOpen(false)} className="text-muted-foreground hover:text-foreground">
                <ChevronDown className="h-4 w-4" />
              </button>
            </div>
            {viewMode === 'levels' ? myLevelsPanel
            : viewMode === 'trades' ? <TradesPanel trades={chartTrades} selectedId={selectedTradeId} onSelect={setSelectedTradeId} excursion={excursion} loading={paperLoading} />
            : viewMode === 'bot' ? <BotDecisionCard view={botView} symbol={selectedSymbol} scannedPairs={scannedPairs} onPickPair={pickSymbol} loading={botScanLoading} error={botScanError ? String((botScanError as any)?.message ?? botScanError) : null} /> : <ChartContextPanel
              analysis={analysis}
              unified={unified}
              botScanSignal={botScanSignal}
              currentPrice={quote?.price}
              onClose={() => setMobileSheetOpen(false)}
            />}
          </div>
        )}
      </div>
    </AppShell>
  );
}

function FactorRow({ label, pass, detail }: { label: string; pass: boolean; detail?: string }) {
  return (
    <div className="flex items-start gap-1.5 text-[10px]">
      {pass ? <CheckCircle className="h-3 w-3 text-success shrink-0 mt-0.5" /> : <XCircle className="h-3 w-3 text-muted-foreground/40 shrink-0 mt-0.5" />}
      <div className="flex-1">
        <span className={pass ? 'text-foreground font-medium' : 'text-muted-foreground'}>{label}</span>
        {detail && <span className="text-muted-foreground ml-1">— {detail}</span>}
      </div>
    </div>
  );
}

function BotScanInline({ signal: d, scannedAt }: { signal: any; scannedAt?: string }) {
  const status = d.status === 'trade_placed' ? 'PLACED' : d.status === 'rejected' ? 'REJECTED' : d.status === 'below_threshold' ? 'SKIP' : (d.status?.toUpperCase() || '—');
  const statusColor = d.status === 'trade_placed' ? 'text-success' : d.status === 'rejected' ? 'text-destructive' : 'text-muted-foreground';
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        {d.direction === 'long' ? <TrendingUp className="h-3 w-3 text-success" /> : d.direction === 'short' ? <TrendingDown className="h-3 w-3 text-destructive" /> : null}
        <span className="text-[10px] font-bold">{d.pair}</span>
        <span className={`text-[9px] font-bold ${statusColor}`}>{status}</span>
        {scannedAt && <span className="text-[9px] text-muted-foreground ml-auto">{new Date(scannedAt).toLocaleTimeString()}</span>}
      </div>
      {d.reason && (
        <div className="rounded border border-border bg-muted/20 px-2 py-1.5">
          <p className="text-[8px] text-muted-foreground uppercase tracking-wider font-bold">Why</p>
          <p className="mt-0.5 text-[10px]">{d.reason}</p>
        </div>
      )}
      {d.factors && (
        <div className="space-y-0.5">
          <p className="text-[8px] text-muted-foreground uppercase tracking-wider font-bold">Factors ({d.factorCount || d.factors.length})</p>
          {d.factors.map((f: any, i: number) => (
            <div key={i} className="flex items-start gap-1 text-[9px]">
              <span className={f.present ? 'text-success' : 'text-muted-foreground/50'}>{f.present ? '✓' : '✗'}</span>
              <div>
                <span className={f.present ? 'text-foreground' : 'text-muted-foreground/60'}>{f.name}</span>
                {f.detail && <span className="text-muted-foreground ml-1">— {f.detail}</span>}
              </div>
            </div>
          ))}
        </div>
      )}
      {d.rejectionReasons?.length > 0 && (
        <div className="space-y-0.5">
          <p className="text-[8px] text-destructive uppercase tracking-wider font-bold">Rejected</p>
          {d.rejectionReasons.map((r: string, i: number) => (
            <p key={i} className="text-[9px] text-destructive">⚠ {r}</p>
          ))}
        </div>
      )}
      {d.summary && <p className="text-[9px] text-muted-foreground italic">{d.summary}</p>}
    </div>
  );
}
