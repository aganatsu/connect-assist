import { createClient } from "https://esm.sh/@supabase/supabase-js@2.103.2";
import { corsHeaders } from "../_shared/cors.ts";
import { mapNestedToFlat, applyPairOverrides, isExplicitlySet } from "../_shared/configMapper.ts";
import { fetchCandlesWithFallback, beginScanSourceTally, endScanSourceTally, resetThrottleStats, peekThrottleStats, lastClosedCandle, type BrokerConn } from "../_shared/candleSource.ts";
import {
  summariseInvocation, accumulate, accumulateKeys, parseTelemetry, mgmtTelemetryKey,
  type FetchRecord, type FetchReason,
} from "../_shared/smcMgmtTelemetry.ts";
import {
  requiredRatePairs, resolveRates, parseRateCache, describeProvenance, rateCacheKey,
  type RateProvenance,
} from "../_shared/rateMapPolicy.ts";
import { setCreditCallerContext } from "../_shared/apiCreditBudget.ts";
import { stylePendingExpiryMinutes, styleConfirmationTimeframe, resolveConfirmationTimeframe, MIN_CONFIRMATION_CANDLES, STYLE_CONFIRMATION_TIMEFRAME } from "../_shared/styleTimeframes.ts";

// Attribute this isolate's TwelveData credits. Several functions reach the
// provider through candleSource; without this they are indistinguishable in
// api_credit_usage and the breakdown cannot say which one to tune.
setCreditCallerContext("bot-scanner");
import {
  computeFOTSI, getCurrencyAlignment, checkOverboughtOversoldVeto,
  parsePairCurrencies, getFOTSIPairNames,
  type FOTSIResult, type Currency,
} from "../_shared/fotsi.ts";
import { getFOTSIWithCache, setCachedFOTSI } from "../_shared/fotsiCache.ts";
import { batchGetCachedCandles, batchSetCachedCandles } from "../_shared/candleCache.ts";
import {
  classifyInstrumentRegime,
  // Types
  type Candle, type SwingPoint, type OrderBlock,
  type LiquidityPool, type BreakerBlock, type UnicornSetup,
  type SMTResult, type AMDResult, type SilverBulletResult, type MacroWindowResult,
  type ReasoningFactor, type GateResult,
  // Constants
  SPECS, SUPPORTED_SYMBOLS, SMT_PAIRS, ASSET_PROFILES, getAssetProfile,
  FALLBACK_RATES, MIN_SL_PIPS, ATR_SL_FLOOR_MULTIPLIER,
  // Analysis functions
  calculateATR, calculateAnchoredVWAP,
  detectSwingPoints, analyzeMarketStructure,
  detectOrderBlocks, detectFVGs, detectLiquidityPools,
  detectDisplacement, tagDisplacementQuality,
  detectBreakerBlocks, detectUnicornSetups,
  detectJudasSwing, detectReversalCandle,
  calculatePDLevels,
  computeOpeningRange, calculateSLTP,
  // Position sizing & rate conversion
  calculatePositionSize, getQuoteToUSDRate,
  // Confluence stacking, sweep reclaim, pullback decay
  computeConfluenceStacking, detectSweepReclaim, measurePullbackDecay,
  type ConfluenceStack, type SweepReclaim, type PullbackDecay,
  type FairValueGap,
  // ZigZag pivot detection & Fibonacci levels
  detectZigZagPivots, computeFibLevels,
  type ZigZagPivot, type FibLevel, type FibLevels,
  // Optimal style detection
  detectOptimalStyle,
  // Symbol normalization
  normalizeSymKey,
  // CLOSE_BASED_BREAKS
  setBreakDetectionMode, resolveBreakDetectionMode,
} from "../_shared/smcAnalysis.ts";
import {
  generateInstrumentGamePlan, buildSessionGamePlan, filterTradeByGamePlan,
  getCurrentSession, fetchNewsForGamePlan, enrichGamePlanWithNews,
  type SessionGamePlan, type InstrumentGamePlan, type SessionName,
} from "../_shared/gamePlan.ts";
import {
  classifySetupType, manageOpenPositions,
  type SetupClassification, type ManagementAction,
} from "../_shared/scannerManagement.ts";
import {
  analyzeNewsImpact, checkNewsAlignment, getNewsPairBias,
  type NewsEvent, type NewsImpactResult,
} from "../_shared/newsImpact.ts";
import { runConfluenceAnalysis } from "../_shared/confluenceScoring.ts";
import { recordStructureShadow } from "../_shared/structureShadow.ts";
import {
  runPropFirmGate, propFirmEmergencyClose,
  type PropFirmGateResult,
} from "../_shared/propFirmGate.ts";
import { type HTFConfluenceData, type TFSlotLabels, setImpulseOriginFallback, resolveImpulseOriginFallback } from "../_shared/impulseZoneEngine.ts";
import { buildSnapshot, buildContext, type SnapshotInput } from "../_shared/smcScanSnapshot.ts";
import {
  buildEntryTelemetry, entryConfigSnapshot, entryDecisionSnapshot, carryToHistory,
} from "../_shared/smcTradeTelemetry.ts";
import {
  ROUTE2_MAX_PENDING_DISTANCE_ATR, ROUTE2_TTL_MINUTES,
  pendingDistanceAtr, passesDistanceGuard, route2ExpiresAt,
  buildRoute2OrderTelemetry, zoneId as route2ZoneId, locatePoiFormation,
  buildPollRecord, expiryReason, configHash,
  type Route2EntrySource, type TerminalReason,
} from "../_shared/route2Forward.ts";
import {
  ROUTE2_LIFECYCLE_VERSION, classifyTouch, touchId as route2TouchId, touchExtreme,
  confirmationMinObservationUntil, mayResetNow,
} from "../_shared/route2Lifecycle.ts";
import {
  buildConfirmationRecord, buildRoute2Provenance, tierLabel, typeLabel,
} from "../_shared/route2Confirmation.ts";
import { claimRoute2Fill, describeClaimMiss } from "../_shared/route2FillClaim.ts";
import { settlePaperPosition, describeSettlementMiss } from "../_shared/paperSettlement.ts";
import { bosCloseGate, resolveMinBosClose } from "../_shared/bosCloseGate.ts";
import { fridayCutoffGate, resolveFridayCutoffMinutes } from "../_shared/fridayCutoff.ts";
import { fxRealBars, isForexSymbol, weekendAllowance } from "../_shared/fxWeekendBars.ts";
import { applyLoggedOnlyGates, effectiveRiskPercent, gateKeyOf, hardOrOff, orderEffectiveRR, resolveSimplification, unifiedVsImpulse, V3_LOGGED_ONLY_GATE_IDS } from "../_shared/simplification.ts";
import { fillTimeSize } from "../_shared/fillTimeSizing.ts";
import { resolvePositionCaps } from "../_shared/positionCaps.ts";
import { buildAttribution, marketFillSection } from "../_shared/attribution.ts";
import { placeRoute2Order } from "../_shared/route2Placement.ts";
import { splitByLevel } from "../_shared/route2SameLevel.ts";
import { route2StopFromLimit } from "../_shared/route2StopGeometry.ts";
import { dryRunFillGeometry } from "../_shared/route2FillReanchor.ts";
import {
  SHADOW_BOT_ID, SHADOW_ENV_VAR, SHADOW_POLLER_NAME, SHADOW_STRATEGY_VERSION,
  isShadowOrder, parseShadowMode, peekAll, shadowBookFromAttribution, shadowEligibleSource,
  shadowHunts, shadowOrderId, shadowPlaces, shadowRequiredSeries, shadowRoute2Geometry, writeShadowIntents, zoneMidLimit,
  type ShadowIntent,
} from "../_shared/shadowZoneMid.ts";
import { evaluateTpSmallGate } from "../_shared/tpSmallGate.ts";
import { isUnifiedConfirmed, requireUnifiedSkips } from "../_shared/unifiedGate.ts";
import { updateBlockStall } from "../_shared/blockStall.ts";
import {
  decideZone, buildHtfConfluence, hasMinZoneCandles,
  type ResolvedStyle as ZoneStyle,
} from "../_shared/smcZoneDecision.ts";
import {
  newCapture, toRow as decisionRow, slimPositions, sanitizeConfigForCapture, hashPart,
  type DecisionCapture,
} from "../_shared/smcDecisionCapture.ts";
import { decideDirection, type DirectionStyle } from "../_shared/smcDirectionDecision.ts";
import { buildHtfContext, type HtfStyle } from "../_shared/smcHtfContext.ts";
// V2 structural order blocks — SHADOW MODE. Detected, scored and stored; no
// gate, entry, exit or score reads them. See structuralOrderBlocks.ts.
import { runStructuralOrderBlocks, toRow as sobToRow, toScanDetail as sobToScanDetail } from "../_shared/structuralOrderBlockRunner.ts";
import { findCascadeZone, type CascadeResult } from "../_shared/cascadeZoneEngine.ts";
import { observeStructureLag } from "../_shared/structureLagObserver.ts";
import { detectZoneConfirmation, isPriceInZone, classifyZoneExit, isImpulseBroken, formatConfirmationSummary, resolveZoneConfirmationConfig, type ConfirmationSignal } from "../_shared/zoneConfirmation.ts";
import { determineDirection, determineDirectionStyleAware, STYLE_TF_LABELS, confirmedTrend as computeConfirmedTrend, type DirectionResult, type StyleDirectionResult } from "../_shared/directionEngine.ts";
import { computeDirectionVerdict, type DirectionVerdictResult } from "../_shared/directionVerdict.ts";
import { validatePendingOrderThesis, type ThesisValidationResult } from "../_shared/thesisValidator.ts";
import { loadThesisCandles, thesisValidationOpts } from "../_shared/thesisInputs.ts";
import { logRejectedSetup, type RejectedSetupParams } from "../_shared/rejectedSetupLogger.ts";
import { runICTHTFAnalysis, type ICTHTFResult, type ICTHTFConfig, DEFAULT_ICT_HTF_CONFIG } from "../_shared/ictHTFIntegration.ts";
import { validateRecentMSS, type MSSValidationResult, type DisplacementMSSConfig, DEFAULT_DISPLACEMENT_MSS_CONFIG } from "../_shared/ictDisplacementMSS.ts";
import { detectJudasSwing as detectICTJudasSwing, type JudasSwingResult, type JudasSwingConfig, DEFAULT_JUDAS_SWING_CONFIG } from "../_shared/ictJudasSwing.ts";
import { validateFVGBatch, type BatchFVGValidationResult, type FVGInvalidationConfig, DEFAULT_FVG_INVALIDATION_CONFIG } from "../_shared/ictFVGInvalidation.ts";
import { evaluateICTKillZone, type ICTKillZoneResult, type ICTKillZoneConfig, DEFAULT_ICT_KILLZONE_CONFIG } from "../_shared/ictKillZones.ts";
import { updateConviction, buildConvictionKey, saveConvictionState, loadConvictionState, type ConvictionInput, type ThesisConvictionState, type ConvictionResult, type ConvictionConfig, DEFAULT_CONVICTION_CONFIG } from "../_shared/thesisConviction.ts";
import { assessRisk, type ICTRiskAssessment, type ICTRiskConfig, DEFAULT_ICT_RISK_CONFIG } from "../_shared/ictRiskManagement.ts";
import { computePositionSize, calculatePositionRisk, type VolatilityContext, type PropFirmContext } from "../_shared/unifiedPositionSizing.ts";
import { isConnectionAvailable, updateHealth, createInitialHealth, type BrokerHealth, type ExecutionResult, DEFAULT_FAILOVER_CONFIG } from "../_shared/multiBrokerFailover.ts";
import { buildFrozenDecision } from "../_shared/frozenDecision.ts";
import { checkPortfolioConflict, getCorrelation, getDirectionalCorrelation } from "../_shared/portfolioCorrelation.ts";
import { adjustTPForRegime } from "../_shared/exitEngine.ts";
import { createScanCache } from "../_shared/dataCache.ts";
import { liveWriterConfig, writeLiveStructureBars } from "../_shared/structure/structureBarsWriter.ts";
import { liveWriter5mConfig, writeLiveStructureBars5m } from "../_shared/structure/structureBarsWriter5m.ts";
import { recordStructureBarsWhileFull } from "../_shared/structure/recordWhileFull.ts";
import { STRUCTURE_PAIRS } from "../_shared/structure/canonicalBars.ts";
import { recordBrokerClose, recordBrokerOpen, recordBrokerOpenSkipped } from "../_shared/brokerPriceLog.ts";
import { isV3Order, latestDecision, legAsImpulse, loadOnContext, planFromDecision, v3TrendNow, v3ZoneType, fxOpenAt, V3_ENGINE_VERSION, type OnContext, type ShadowDecisionRow } from "../_shared/iov3/onMode.ts";
import { biasNow as s15BiasNow, closedBars, isScalper15Order, planScalper15, plannedR as s15PlannedR, resolveScalper15, S15_ZONE_PREFIX } from "../_shared/scalper15.ts";
import { aggregateBars, ownerLayers, ownerLock, ownerTradeState, swingTf, SWING_TF_LABEL, SWING_TF_MINUTES, type Bar1h, type OwnerSwing, type SwingTf } from "../_shared/ownerMarks.ts";
import { isMyLevelsOrder, myLevelsFillGeometry, myLevelsOrderCancelReason, myLevelsRole, myLevelsTradeOverrides, myLevelsZoneType, MYL_ORDER_TTL_MS, MYL_ZONE_PREFIX, planMyLevelsOrders, resolveMyLevelsLive, resolveMyLevelsSettings, type MyLevelsLine, type MyLevelsOrderCtx, type MyLevelsPairState } from "../_shared/myLevelsLive.ts";
import { BREAKER_DEAD_REASON, BREAKER_LIVE_PAIRS, BREAKER_ORDER_TTL_MS, BRK_ZONE_PREFIX, breakerTouchSignal, isBreakerOrder, orderForFlip, planBreakerOrders, resolveBreakerLive } from "../_shared/breaker/breakerLive.ts";
import {
  detectSession as sharedDetectSession,
  toNYTime as sharedToNYTime,
  isFxClosedAt,
  normalizeSessionFilter,
  isSessionEnabled,
  type SessionResult,
} from "../_shared/sessions.ts";

declare const EdgeRuntime: { waitUntil: (promise: Promise<unknown>) => void };

// ─── Bot Identity ────────────────────────────────────────────────────
const BOT_ID = "smc";
// ─── Default Config (overridden by bot_configs) ─────────────────────
const DEFAULTS = {
  htfBiasRequired: true,
  htfBiasHardVeto: false,
  onlyBuyInDiscount: false,
  onlySellInPremium: false,
  maxDrawdown: 20,
  maxDailyLoss: 5,
  riskPerTrade: 1,
  maxOpenPositions: 3,
  maxPerSymbol: 2,
  allowSameDirectionStacking: false,
  portfolioHeat: 10,
  minRiskReward: 1.5,
  // ── Game Plan Gate ──
  // "soft" reproduces the behaviour this gate has had since the Phase 7
  // migration: it reports what a veto would have done and lets the trade
  // through. "hard" makes it a veto again, but only above the confidence floor.
  // Default stays "soft" so enabling it is an explicit decision.
  // NOTE: this DEFAULTS object no longer feeds config resolution — that lives in
  // _shared/configMapper.ts (RUNTIME_DEFAULTS + mapNestedToFlat). It is still
  // read by the STYLE_OVERRIDES loop, which decides "did the user set this?" by
  // comparing the resolved value against it. So entries here must MIRROR
  // RUNTIME_DEFAULTS or that detection silently misfires.
  zoneAnchoredStop: false,             // Stop beyond the zone edge, skip if over cap. OFF = current behaviour.
  zoneExitDirectionAware: false,       // A favourable exit from the zone does not reset the hunt. OFF = current behaviour.
  zoneChaseMaxZoneWidths: 1,           // How far a favourable exit may travel, in zone widths, before it resets anyway.
  atrDerivedFloorsEnabled: false,      // Consume analysis.atrValue. OFF = the zero everything saw while it was unpopulated.
  zoneEntryDepth: 1,                   // Entry depth into the zone from the near edge. 1 = far edge, the previous behaviour.
  thesisValidationEnabled: true,       // Master switch. Was read but never mapped, so it could not be turned off.
  thesisCheckDirectionFlip: true,      // Cancel a pending order when direction opposes it. 101 cancels in 60 days.
  thesisCheckFotsiVeto: true,          // Cancel on currency exhaustion.
  thesisCheckGpBiasReversal: true,     // Cancel when the game plan bias opposes. 101 cancels in 60 days.
  thesisDirectionStyleAware: false,    // Validate with the engine that CREATED the order. OFF = legacy D1/4H/1H, no config.
  structureTfAnalysis: false,          // Derive levels from the STRUCTURE timeframe, not the entry one. OFF = today's everything-on-5m.
  gamePlanGateMode: "soft" as "off" | "soft" | "hard",
  gamePlanGateMinConfidence: 50,
  // ── SL/TP Method Defaults ──
  slMethod: "structure" as "fixed_pips" | "atr_based" | "structure" | "below_ob",
  fixedSLPips: 25,
  slATRMultiple: 1.5,
  slATRPeriod: 14,
  slBufferPips: 2,
  // Per-instrument SL buffer overrides (pips). When set, the override is final — no asset-class multiplier applied.
  instrumentBuffers: {} as Record<string, { slBufferPips?: number }>,
  tpMethod: "rr_ratio" as "fixed_pips" | "rr_ratio" | "next_level" | "atr_multiple",
  fixedTPPips: 50,
  tpRatio: 2.0,
  tpATRMultiple: 2.0,
  breakEvenEnabled: true,
  breakEvenPips: 20,
  // Offset above/below entry when SL is moved to breakeven (pips). Default 3
  // covers typical spread + commission so BE exits net ~flat instead of slightly
  // negative on live brokers.
  breakEvenOffsetPips: 3,
  enabledSessions: ["london", "newyork"],
  enabledDays: [1, 2, 3, 4, 5], // Mon-Fri
  instruments: [
    "EUR/USD", "GBP/USD", "USD/JPY", "AUD/USD", "USD/CAD",
    "GBP/JPY", "EUR/JPY", "NZD/USD", "USD/CHF", "EUR/GBP",
    "XAU/USD", "BTC/USD",
  ],
  openingRange: {
    enabled: false,
    candleCount: 24,
    useBias: true,
    useJudasSwing: true,
    useKeyLevels: true,
    usePremiumDiscount: false,
    waitForCompletion: true,
  },
  tradingStyle: {
    mode: "day_trader" as "scalper" | "day_trader" | "swing_trader",
  },
  // ── Spread Filter ──
  spreadFilterEnabled: true,
  maxSpreadPips: 0, // 0 = use per-instrument defaults from SPECS.maxSpread
  // ── ATR Volatility Filter (H2) ──
  atrFilterEnabled: false,
  atrFilterMin: 0,   // min ATR in pips (0 = no min)
  atrFilterMax: 0,   // max ATR in pips (0 = no max)
  // ── News Event Filter ──
  newsFilterEnabled: true,
  newsFilterPauseMinutes: 30,
  // ── Entry behaviour ──
  scanIntervalMinutes: 15, // how often to scan (cron runs every 5m, but skips if interval not elapsed)
  cooldownMinutes: 0,
  closeOnReverse: false,
  // ── Exit toggles ──
  structureInvalidationEnabled: false, // CHoCH-against SL tightening (disabled: fires too often on retracements)
  trailingStopEnabled: false,
  trailingStopPips: 15,
  trailingStopActivation: "after_1r",
  partialTPEnabled: true,
  partialTPPercent: 50,
  partialTPLevel: 1.0,
  maxHoldEnabled: false,
  maxHoldHours: 0,
  // ── Sessions ──
  killZoneOnly: false,
  weekendCryptoEnabled: true,
  dropFxWeekendBars: true,      // SMC analysis drops FX weekend bars (WEEKEND_BARS_PREREG_V1); false = old behaviour
  closeBasedBreaks: true,       // BOS/CHoCH = first candle close beyond the latest swing (smcAnalysis); false = legacy peak-candle rule
  strictImpulseOrigin: true,    // impulse origin closed through = no leg (IMPULSE_STRETCH_PREREG_V1); false = reach back to older swings
  fridayCutoffMinutes: 0,       // No new FX/metal trades in the last N minutes before Friday's close (0 = off)
  // ── Protection ──
  maxConsecutiveLosses: 0,
  protectionMaxDailyLossDollar: 0,
  useSMT: true,
  smtOppositeVeto: true,  // When true, block trades where SMT divergence opposes signal direction
  useFOTSI: true,
  // ── Impulse Zone Scoring ──
  impulseZoneEnabled: true,       // When true, apply score penalty/bonus based on zone detection
  impulseZoneGateMode: "hard" as "hard" | "off",
  minZoneScore: 4,              // Minimum zone totalScore (/9) to accept — rejects weak zones below this threshold
  minBosCloseStrength: 0,       // Min BOS close strength, percent (0 = off) — bosCloseGate.ts
  impulseSlCapMultiplier: 4,    // Max SL distance as multiple of min SL (configurable per pair, e.g. 6 for Gold)
  originOBRetest: false,        // When true, allow entries at the OB that CAUSED the impulse (fib 1.0 re-test)
  fibMaxRetracement: 0.786,     // Max Fib retracement to accept a zone (0.5–1.0). Higher = deeper zones qualify
  // ── Simple Direction Engine ──
  useSimpleDirection: true,        // ICT top-down direction (Daily→4H→1H) with hysteresis — replaces old P/D logic
  simpleDirectionH4ChochLookback: 10,  // Recent 4H candles to check for CHoCH
  simpleDirectionH1BosLookback: 8,     // Recent 1H candles to check for BOS confirmation
  useConfirmedTrend: true,             // Use fib-extension-filtered MSBs for stable macro-trend (vs legacy swing-pair flip)
  confirmedTrendFibFactor: 0.25,       // Min extension as fraction of swing range to count as confirmed MSB (0.25 = 25%)
  confirmedTrendSwingLookback: 5,      // Swing detection lookback for confirmedTrend (coarser than entry-level lookback=3)
  // ── Structural Conviction Gate (Gate 3) ──
  // S2F (Structure-to-Fractal) thresholds: block trade when directionRate=0% AND S2F < threshold.
  // Asymmetric defaults: longs strict (35%), shorts loose (20%) per weekly advisor recommendation.
  structuralConvictionS2FLong: 0.35,
  structuralConvictionS2FShort: 0.20,
  // Opposite-fractal soft-block thresholds (used when directionRate=0% but S2F passes).
  structuralConvictionOppositeLong: 0.30,
  structuralConvictionOppositeShort: 0.45,
  // ── Regime-Adaptive Exit Engine ──
  regimeAdaptiveTPEnabled: false,  // When true, adjust TP based on market regime (trending → extend, ranging → tighten)
  trendingRRMultiplier: 1.5,      // R:R multiplier in trending regimes
  rangingRRMultiplier: 0.75,      // R:R multiplier in ranging regimes
  adaptiveTrailingEnabled: false, // When true, use momentum-fade trailing instead of fixed-pip trailing
  baseTrailATRMultiple: 1.5,      // Base trailing distance as ATR multiple
  momentumFadeThreshold: 0.4,     // Body/range ratio below this = fading momentum
  trailTightenFactor: 0.6,        // Multiply trail distance by this when momentum fading
  trailWidenFactor: 1.3,          // Multiply trail distance by this when momentum strong
  // ── Limit Orders ──
  limitOrderEnabled: false,     // When true, place limit orders at zone edges instead of market orders
  limitOrderExpiryMinutes: 60,  // How long a pending limit order stays active before expiring
  limitOrderMaxDistancePips: 30, // Max distance from current price to limit price (skip if too far)
  limitOrderMinDistancePips: 3,  // Min distance — if price is already at the zone, use market order instead
  limitOrderPreferZone: "ob" as "ob" | "fvg" | "nearest", // Which zone to use for limit price
  marketFillAtZone: true,        // When true + izGateMode="hard" + price IS at zone → market fill immediately (no CHoCH wait)
  marketFillStrictATRMult: 0.3,   // ATR multiplier for strict zone proximity (market fill). Range: 0.1-1.0
  // ── Per-pair scratch (set during scan) ──
  _currentSymbol: "" as string,
  _smtResult: null as any,
  // ── ICT HTF Framework (Weekly Bias + Daily Impulse + Containment) ──
  ictHTFEnabled: true,             // Enable ICT HTF analysis (weekly bias + daily impulse + containment)
  ictHTFGateMode: "off" as "hard" | "off",
  ictHTFMinContainment: 50,        // Min % overlap between LTF zone and Daily OB for containment pass
  ictWeeklyBiasRequired: true,     // Require weekly bias alignment (when gate != off)
  ictDailyContainmentRequired: true, // Require LTF zone to be inside Daily OB (when gate != off)
  // ── ICT Displacement MSS Validation ──
  ictDisplacementMSSEnabled: true,
  ictDisplacementMSSGateMode: "off" as "hard" | "off",
  ictDisplacementMSSMinBodyRatio: 0.6,
  ictDisplacementMSSMinRangeATR: 1.2,
  ictDisplacementMSSLookback: 3,
  // ── ICT Judas Swing (Liquidity Sweep before MSS) ──
  ictJudasSwingEnabled: true,
  ictJudasSwingGateMode: "off" as "hard" | "off",
  ictJudasSwingLookback: 10,
  ictJudasSwingMinDepthATR: 0.1,
  ictJudasSwingRequireCloseBack: true,
  // ── ICT FVG Invalidation ──
  ictFVGInvalidationEnabled: true,
  ictFVGInvalidationGateMode: "off" as "hard" | "off",
  ictFVGBodyCloseOnly: true,
  ictFVGRuleOfTwo: true,
  // ── ICT Kill Zone Time Filter ──
  ictKillZoneEnabled: true,
  ictKillZoneGateMode: "off" as "hard" | "off",
  ictKillZoneSilverBullet: true,
  ictKillZonePMSession: true,
  // ── ICT Risk Management ──
  ictRiskEnabled: true,
  ictRiskBasePercent: 0.01,
  ictRiskDrawdownHalving: true,
  ictRiskMaxConsecLosses: 3,
  ictRiskDailyLimit: 0.01,
  ictRiskWeeklyLimit: 0.025,
  ictRiskMaxTradesPerDay: 3,
  ictRiskFVGRuleOfTwoExit: true,
  // ── Entry/HTF timeframes (set by style) ──
  entryTimeframe: "15min",
  htfTimeframe: "1day",
  // ── Thesis Conviction Tracker ──
  thesisConvictionEnabled: true,       // Enable thesis conviction tracking
  thesisConvictionMode: "shadow" as "shadow" | "active", // "shadow" = log only; "active" = modulate impulse credit
  thesisConvictionDecayPerCycle: 8,    // Points lost per cycle when evidence opposes thesis
  thesisConvictionRecoveryPerCycle: 5, // Points gained per cycle when evidence supports thesis
  thesisConvictionRevokeThreshold: 50, // Below this → impulse credit revoked (in active mode)
  thesisConvictionKillThreshold: 30,   // Below this → thesis killed entirely (in active mode)
};
// ─── Resolve symbol name with per-symbol overrides or default suffix ──
// normalizeSymKey is now imported from ../_shared/smcAnalysis.ts
function resolveSymbol(pair: string, conn: any): string {
  const overrides = conn.symbol_overrides || {};
  const norm = normalizeSymKey(pair);
  for (const [k, v] of Object.entries(overrides)) {
    if (normalizeSymKey(k) === norm && v) return String(v);
  }
  const base = pair.trim().replace(/\s+/g, "").replace("/", "").toUpperCase();
  return base + (conn.symbol_suffix || "");
}
// ─── MetaAPI Region Failover ────────────────────────────────────────
const META_REGIONS = ["london", "new-york", "singapore"];
const regionCache = new Map<string, string>();
function metaBaseUrl(region: string, accountId: string) {
  return `https://mt-client-api-v1.${region}.agiliumtrade.ai/users/current/accounts/${accountId}`;
}
async function metaFetch(
  accountId: string,
  authToken: string,
  pathBuilder: (base: string) => string,
  init?: RequestInit,
): Promise<{ res: Response; body: string }> {
  const cached = regionCache.get(accountId);
  const order = cached ? [cached, ...META_REGIONS.filter(r => r !== cached)] : META_REGIONS;
  let lastBody = ""; let lastStatus = 504;
  for (const region of order) {
    const url = pathBuilder(metaBaseUrl(region, accountId));
    const headers = { ...(init?.headers || {}), "auth-token": authToken } as Record<string, string>;
    const res = await fetch(url, { ...init, headers });
    const body = await res.text();
    if (res.ok) { regionCache.set(accountId, region); return { res, body }; }
    lastBody = body; lastStatus = res.status;
    if (!/region|not connected to broker/i.test(body)) {
      return { res: new Response(body, { status: res.status }), body };
    }
    console.warn(`MetaAPI ${region} returned ${res.status} (region/connection mismatch), trying next...`);
  }
  return { res: new Response(lastBody, { status: lastStatus }), body: lastBody };
}

// ─── Unified Broker Spread Check ────────────────────────────────────
// Single function for both OANDA and MetaApi spread checks.
// Returns { bid, ask, spreadPips, passed, effectiveMax } or null on error.
interface SpreadCheckResult {
  bid: number;
  ask: number;
  spreadPips: number;
  passed: boolean;
  effectiveMax: number;
  halfSpreadPrice: number;
}
async function fetchBrokerSpread(
  conn: any,
  pair: string,
  config: { spreadFilterEnabled: boolean; maxSpreadPips: number },
  metaAccountId?: string,
  authToken?: string,
): Promise<SpreadCheckResult | null> {
  const pairSpec = SPECS[pair] || SPECS["EUR/USD"];
  const effectiveMax = config.maxSpreadPips > 0 ? config.maxSpreadPips : pairSpec.maxSpread;
  try {
    let bid = 0, ask = 0;
    if (conn.broker_type === "oanda") {
      const oandaBase = conn.is_live ? "https://api-fxtrade.oanda.com" : "https://api-fxpractice.oanda.com";
      const oandaSym = resolveSymbol(pair, conn).replace(/([A-Z]{3})([A-Z]{3})/, "$1_$2");
      const priceRes = await fetch(
        `${oandaBase}/v3/accounts/${conn.account_id}/pricing?instruments=${encodeURIComponent(oandaSym)}`,
        { headers: { Authorization: `Bearer ${conn.api_key}` } },
      );
      if (!priceRes.ok) {
        console.warn(`OANDA pricing fetch failed [${conn.display_name}]: ${priceRes.status}`);
        return null;
      }
      const priceData: any = await priceRes.json();
      const pricing = priceData.prices?.[0];
      if (!pricing) return null;
      bid = parseFloat(pricing.bids?.[0]?.price ?? "0");
      ask = parseFloat(pricing.asks?.[0]?.price ?? "0");
    } else if (conn.broker_type === "metaapi" && metaAccountId && authToken) {
      const brokerSymbol = resolveSymbol(pair, conn);
      const { res: priceRes, body: priceBody } = await metaFetch(
        metaAccountId, authToken,
        (base) => `${base}/symbols/${encodeURIComponent(brokerSymbol)}/current-price`,
      );
      if (!priceRes.ok) {
        console.warn(`MetaApi price fetch [${conn.display_name}] ${brokerSymbol}: HTTP ${priceRes.status}`);
        return null;
      }
      const priceData: any = JSON.parse(priceBody);
      bid = priceData.bid ?? 0;
      ask = priceData.ask ?? 0;
    } else {
      return null;
    }
    if (bid <= 0 || ask <= 0) return null;
    const spreadPips = (ask - bid) / pairSpec.pipSize;
    const halfSpreadPrice = (spreadPips * pairSpec.pipSize) / 2;
    const passed = !config.spreadFilterEnabled || spreadPips <= effectiveMax;
    const source = config.maxSpreadPips > 0 ? "user" : "per-instrument";
    console.log(`Spread check [${conn.display_name}] ${pair}: bid=${bid} ask=${ask} spread=${spreadPips.toFixed(2)}p (max=${effectiveMax} [${source}]) → ${passed ? "OK" : "BLOCKED"}`);
    return { bid, ask, spreadPips, passed, effectiveMax, halfSpreadPrice };
  } catch (err: any) {
    console.warn(`Spread check error [${conn.display_name}] ${pair}: ${err?.message}`);
    return null;
  }
}

// Adjust SL/TP for broker spread. Returns adjusted { sl, tp }.
function adjustSLTPForSpread(
  sl: number, tp: number, direction: string, halfSpreadPrice: number,
): { brokerSL: number; brokerTP: number } {
  if (direction === "long") {
    return { brokerSL: sl - halfSpreadPrice, brokerTP: tp + halfSpreadPrice };
  } else {
    return { brokerSL: sl + halfSpreadPrice, brokerTP: tp - halfSpreadPrice };
  }
}

// ─── Trading Style Execution Profiles ───────────────────────────────────────────────────────
// Each style has fundamentally different execution characteristics.
// Key principle: BE and trailing are now R-based (see scannerManagement.ts),
// so breakEvenPips here acts as a fallback — the actual trigger is max(1R, breakEvenPips/riskPips).
// trailingStopPips is a minimum — actual trail distance is max(configPips, 0.5× riskPips).
const STYLE_OVERRIDES: Record<string, Partial<typeof DEFAULTS>> = {
  scalper: {
    scanIntervalMinutes: 5,
    entryTimeframe: "5m",
    htfTimeframe: "1h",
    tpRatio: 2.0,                   // Validated: 2:1 R:R (ATR floor gives ~20p SL → 40p TP)
    slBufferPips: 1,
    riskPerTrade: 0.5,              // Lower risk per trade (high frequency)
    impulseSlCapMultiplier: 1.5,    // Tight SL cap for scalper (validated)
    // Scalper management: NO BE, NO trailing — let trades run to TP or SL.
    // Backtest validated: 44% WR × 2:1 R:R = profitable. BE/trailing hurt performance
    // by cutting winners short on 5m noise.
    trailingStopEnabled: false,
    trailingStopPips: 8,
    trailingStopActivation: "after_1r",
    breakEvenEnabled: false,        // Validated: disabling BE improves scalper P&L
    breakEvenPips: 8,
    partialTPEnabled: false,
    maxHoldEnabled: true,
    maxHoldHours: 4,
  },
  day_trader: {
    scanIntervalMinutes: 15,
    entryTimeframe: "15min",
    htfTimeframe: "1day",
    tpRatio: 2.0,
    slBufferPips: 2,
    // Day trader management: partial TP at 1R, then trailing kicks in, BE at 1R
    // On 15m chart with ~20-30 pip SL, BE at ~20-30 pips, trail at ~10-15 pips
    trailingStopEnabled: true,      // Changed: enable trailing AFTER partial TP
    trailingStopPips: 15,           // minimum trail; proportional (0.5× SL) may be larger
    trailingStopActivation: "after_1.5r", // Activates after partial TP at 1R + buffer
    breakEvenEnabled: true,
    breakEvenPips: 20,              // fallback; R-based trigger (min 1R) takes precedence
    partialTPEnabled: true,
    partialTPPercent: 50,
    partialTPLevel: 1.0,            // partial at 1R
    maxHoldEnabled: true,
    maxHoldHours: 24,
  },
  swing_trader: {
    scanIntervalMinutes: 60,
    entryTimeframe: "1h",
    htfTimeframe: "1w",
    tpRatio: 3.0,                   // Validated: 3:1 R:R (cascade SL gives proper structure-based risk)
    slBufferPips: 5,
    riskPerTrade: 1.5,              // Higher risk per trade (fewer trades, higher conviction)
    impulseSlCapMultiplier: 6,      // Wider SL cap for swing (larger impulses on Daily/4H)
    // Swing management: NO BE, NO trailing, NO partial — let trades run to TP or SL.
    // Backtest validated: 75% WR × 3:1 R:R = PF 8.88. BE was cutting XAU/USD winners
    // at breakeven (10/10 trades hit BE instead of TP). Cascade zone quality is high
    // enough that we trust the setup to reach TP without protective management.
    trailingStopEnabled: false,
    trailingStopPips: 25,
    trailingStopActivation: "after_2r",
    breakEvenEnabled: false,        // Validated: disabling BE dramatically improves swing P&L
    breakEvenPips: 40,
    partialTPEnabled: false,        // Validated: no partial TP — let full position reach 3R
    partialTPPercent: 33,
    partialTPLevel: 1.0,
    maxHoldEnabled: false,
    maxHoldHours: 0,                // no time limit for swings
  },
};

/**
 * The static stop floor for a pair, honouring a per-pair `minStopPips`
 * override before falling back to the MIN_SL_PIPS constant.
 *
 * Kept in one place because four call sites read this — the market entry
 * floor, the zone-route floor, the impulse SL cap derived from it, and the
 * shadow instrumentation. The cap moving with the floor is deliberate: it is
 * expressed as a multiple of the floor, so a pair whose floor is raised
 * should get proportionally more room before its stop is rejected as too wide.
 */
function resolveStaticFloorPips(cfg: any, pair: string): number {
  const override = cfg?.minStopPips;
  if (typeof override === "number" && Number.isFinite(override) && override > 0) return override;
  return MIN_SL_PIPS[pair] ?? 15;
}

function getEntryInterval(entryTf: string): string {
  const map: Record<string, string> = {
    "1m": "1m", "5m": "5m", "15m": "15m", "15min": "15m",
    "30m": "30m", "1h": "1h", "4h": "1h", "1d": "1d", "1day": "1d",
  };
  return map[entryTf] || "15m";
}
function getEntryRange(entryTf: string): string {
  const map: Record<string, string> = {
    "1m": "1d", "5m": "5d", "15m": "5d", "15min": "5d",
    "30m": "5d", "1h": "1mo", "4h": "1mo",
  };
  return map[entryTf] || "5d";
}


/**
 * Premium/discount readings across every timeframe we compute, for the
 * rejected_setups.raw_detail blob.
 *
 * The P/D gate only ever reads the entry timeframe. The HTF readings are
 * computed for the zone engine and then dropped, so a rejection has never
 * recorded whether the higher timeframes agreed with the one that blocked it.
 * Without that, "0 of 103 P/D rejections would have won" cannot distinguish a
 * gate that reads structure from one that reads 5m noise.
 *
 * Shape is deliberately flat and small — one row per rejection, queried with
 * raw_detail->'pd'->'h1'->>'zone'.
 */
function buildPdSnapshot(analysis: any, pairConfig: any, style: string) {
  const htf = (pairConfig as any)?._htfPD ?? {};
  // rawPct/outOfRange matter more than pct here. An HTF reading is undefined
  // whenever price has left its swing range, which in a trend is most of the
  // time — and it degenerates toward "premium" in uptrends and "discount" in
  // downtrends, i.e. against the trend. Any comparison of the entry reading
  // against an HTF one has to drop the out-of-range rows or it measures nothing.
  const read = (pd: any) =>
    pd
      ? {
        zone: pd.currentZone ?? null,
        pct: pd.zonePercent ?? null,
        ote: pd.oteZone ?? null,
        rawPct: pd.rawPercent ?? null,
        outOfRange: pd.outOfRange ?? null,
      }
      : null;
  return {
    style,
    pd: {
      // The reading the gate actually used.
      entry: read(analysis?.pd),
      h1: read(htf.h1),
      h4: read(htf.h4),
      d: read(htf.d),
    },
  };
}

// ─── Session & Time Helpers (delegated to _shared/sessions.ts) ──────
// All imported from _shared/sessions.ts — SINGLE SOURCE OF TRUTH.
// Local aliases for backward compatibility with existing call sites.
function toNYTime(utc: Date) { return sharedToNYTime(utc); }
function detectSession(_config?: any): SessionResult { return sharedDetectSession(); }

// ─── Silver Bullet Windows (DST-aware, NY local time) ────────────
function detectSilverBullet(): SilverBulletResult {
  const ny = toNYTime(new Date());
  const t = ny.t;
  const windows: { name: string; start: number; end: number }[] = [
    { name: "London Open SB", start: 3,  end: 4  },
    { name: "AM SB",          start: 10, end: 11 },
    { name: "PM SB",          start: 14, end: 15 },
  ];
  for (const w of windows) {
    if (t >= w.start && t < w.end) {
      return { active: true, window: w.name, minutesRemaining: Math.max(0, Math.round((w.end - t) * 60)) };
    }
  }
  return { active: false, window: null, minutesRemaining: 0 };
}

// ─── ICT Macro Windows (DST-aware, NY local time, ~20min each) ────
function detectMacroWindow(): MacroWindowResult {
  const ny = toNYTime(new Date());
  const tMin = ny.tMin;
  const windows: { name: string; start: number; end: number }[] = [
    { name: "London Macro 1",    start:  2 * 60 + 33, end:  2 * 60 + 50 },
    { name: "London Macro 2",    start:  4 * 60 +  3, end:  4 * 60 + 20 },
    { name: "NY Pre-Open Macro", start:  8 * 60 + 50, end:  9 * 60 + 10 },
    { name: "NY AM Macro",       start:  9 * 60 + 50, end: 10 * 60 + 10 },
    { name: "London Close Macro",start: 10 * 60 + 50, end: 11 * 60 + 10 },
    { name: "NY Lunch Macro",    start: 11 * 60 + 50, end: 12 * 60 + 10 },
    { name: "Last Hour Macro",   start: 13 * 60 + 10, end: 13 * 60 + 40 },
    { name: "PM Macro",          start: 15 * 60 + 15, end: 15 * 60 + 45 },
  ];
  for (const w of windows) {
    if (tMin >= w.start && tMin < w.end) {
      return { active: true, window: w.name, minutesRemaining: w.end - tMin };
    }
  }
  return { active: false, window: null, minutesRemaining: 0 };
}

// ─── ICT AMD Phase Detection (DST-aware, NY local time) ───────────
function detectAMDPhase(candles: Candle[]): AMDResult {
  if (candles.length < 5) return { phase: "unknown", bias: null, asianHigh: null, asianLow: null, sweptSide: null, detail: "Insufficient candles" };
  const nyHourOf = (c: Candle): number => {
    const utc = new Date(c.datetime.endsWith("Z") ? c.datetime : c.datetime + "Z");
    return toNYTime(utc).h;
  };
  const recent = candles.slice(-200);
  const asian  = recent.filter(c => { const h = nyHourOf(c); return h >= 20 || h < 2; });
  const london = recent.filter(c => { const h = nyHourOf(c); return h >= 2 && h < 9; });
  const nyCandles = recent.filter(c => { const h = nyHourOf(c); return h >= 9 && h < 16; });
  const asianHigh = asian.length > 0 ? Math.max(...asian.map(c => c.high)) : null;
  const asianLow  = asian.length > 0 ? Math.min(...asian.map(c => c.low))  : null;
  let sweptSide: "high" | "low" | null = null;
  let bias: "bullish" | "bearish" | null = null;
  if (asianHigh != null && asianLow != null && london.length > 0) {
    const lHigh = Math.max(...london.map(c => c.high));
    const lLow  = Math.min(...london.map(c => c.low));
    const lClose = london[london.length - 1].close;
    const tookHigh = lHigh > asianHigh;
    const tookLow  = lLow  < asianLow;
    if (tookHigh && !tookLow && lClose < asianHigh) { sweptSide = "high"; bias = "bearish"; }
    else if (tookLow && !tookHigh && lClose > asianLow) { sweptSide = "low"; bias = "bullish"; }
    else if (tookHigh && tookLow) {
      const tail = london.slice(-Math.max(1, Math.floor(london.length / 3)));
      const tailHigh = Math.max(...tail.map(c => c.high));
      const tailLow  = Math.min(...tail.map(c => c.low));
      if (tailHigh > asianHigh && tail[tail.length - 1].close < asianHigh) { sweptSide = "high"; bias = "bearish"; }
      else if (tailLow < asianLow && tail[tail.length - 1].close > asianLow) { sweptSide = "low"; bias = "bullish"; }
    }
  }
  const nowNY = toNYTime(new Date());
  const h = nowNY.h;
  let phase: AMDResult["phase"] = "unknown";
  if (h >= 20 || h < 2) phase = "accumulation";
  else if (h >= 2 && h < 9) phase = sweptSide ? "manipulation" : (asian.length > 0 ? "manipulation" : "accumulation");
  else if (h >= 9 && h < 16) {
    if (sweptSide && nyCandles.length > 0 && asianHigh != null && asianLow != null) {
      const nHigh = Math.max(...nyCandles.map(c => c.high));
      const nLow  = Math.min(...nyCandles.map(c => c.low));
      const expandedDown = sweptSide === "high" && nLow < asianLow;
      const expandedUp   = sweptSide === "low"  && nHigh > asianHigh;
      phase = (expandedDown || expandedUp) ? "distribution" : "manipulation";
    } else {
      phase = "distribution";
    }
  } else if (h >= 16 && h < 20) {
    phase = "distribution";
  }
  const detail = sweptSide
    ? `Asian range ${asianLow?.toFixed(5)}-${asianHigh?.toFixed(5)}, London swept ${sweptSide} → ${bias} bias, phase: ${phase}`
    : `Asian range ${asianLow?.toFixed(5)}-${asianHigh?.toFixed(5)}, no clear London sweep, phase: ${phase}`;
  return { phase, bias, asianHigh, asianLow, sweptSide, detail };
}

// ─── SMT Divergence (scanner-specific, uses local detectSwingPoints) ──
function detectSMTDivergence(symbol: string, candles: Candle[], correlatedCandles: Candle[]): SMTResult {
  const corrPair = SMT_PAIRS[symbol] || null;
  if (!corrPair) return { detected: false, type: null, correlatedPair: null, detail: "No SMT pair mapped" };
  if (candles.length < 30 || correlatedCandles.length < 30) {
    return { detected: false, type: null, correlatedPair: corrPair, detail: `Insufficient ${corrPair} data` };
  }
  const thisSwings = detectSwingPoints(candles, 3);
  const corrSwings = detectSwingPoints(correlatedCandles, 3);
  const thisHighs = thisSwings.filter(s => s.type === "high").slice(-3);
  const thisLows  = thisSwings.filter(s => s.type === "low").slice(-3);
  const corrHighs = corrSwings.filter(s => s.type === "high").slice(-3);
  const corrLows  = corrSwings.filter(s => s.type === "low").slice(-3);
  if (thisHighs.length < 2 || thisLows.length < 2 || corrHighs.length < 2 || corrLows.length < 2) {
    return { detected: false, type: null, correlatedPair: corrPair, detail: "Not enough swing points for SMT" };
  }
  const thisLatestLow = thisLows[thisLows.length - 1].price;
  const thisPriorLow  = thisLows[thisLows.length - 2].price;
  const corrLatestLow = corrLows[corrLows.length - 1].price;
  const corrPriorLow  = corrLows[corrLows.length - 2].price;
  if (thisLatestLow < thisPriorLow && corrLatestLow >= corrPriorLow) {
    return {
      detected: true, type: "bullish", correlatedPair: corrPair,
      detail: `${symbol} swing low ${thisLatestLow.toFixed(5)} < prior ${thisPriorLow.toFixed(5)}, but ${corrPair} held (${corrLatestLow.toFixed(5)} >= ${corrPriorLow.toFixed(5)}) — bullish SMT`,
    };
  }
  const thisLatestHigh = thisHighs[thisHighs.length - 1].price;
  const thisPriorHigh  = thisHighs[thisHighs.length - 2].price;
  const corrLatestHigh = corrHighs[corrHighs.length - 1].price;
  const corrPriorHigh  = corrHighs[corrHighs.length - 2].price;
  if (thisLatestHigh > thisPriorHigh && corrLatestHigh <= corrPriorHigh) {
    return {
      detected: true, type: "bearish", correlatedPair: corrPair,
      detail: `${symbol} swing high ${thisLatestHigh.toFixed(5)} > prior ${thisPriorHigh.toFixed(5)}, but ${corrPair} held (${corrLatestHigh.toFixed(5)} <= ${corrPriorHigh.toFixed(5)}) — bearish SMT`,
    };
  }
  return { detected: false, type: null, correlatedPair: corrPair, detail: `No swing-point SMT divergence vs ${corrPair}` };
}

// ─── Premium/Discount Zone Calculation ──────────────────────────────
function calculatePremiumDiscount(candles: Candle[]): { currentZone: string; zonePercent: number; oteZone: boolean } {
  if (candles.length < 10) return { currentZone: "equilibrium", zonePercent: 50, oteZone: false };
  const swings = detectSwingPoints(candles);
  const recentHighs = swings.filter(s => s.type === "high").slice(-5);
  const recentLows = swings.filter(s => s.type === "low").slice(-5);
  if (recentHighs.length === 0 || recentLows.length === 0) return { currentZone: "equilibrium", zonePercent: 50, oteZone: false };
  const swingHigh = Math.max(...recentHighs.map(s => s.price));
  const swingLow = Math.min(...recentLows.map(s => s.price));
  const range = swingHigh - swingLow;
  if (range === 0) return { currentZone: "equilibrium", zonePercent: 50, oteZone: false };
  const lastPrice = candles[candles.length - 1].close;
  const zonePercent = ((lastPrice - swingLow) / range) * 100;
  let currentZone = "equilibrium";
  if (zonePercent > 55) currentZone = "premium";
  else if (zonePercent < 45) currentZone = "discount";
  const oteZone = zonePercent >= 62 && zonePercent <= 79;
  return { currentZone, zonePercent, oteZone };
}

// ─── Fetch candles via shared multi-source helper ────────────────────
// Tries: MetaAPI (broker feed) → Twelve Data → Polygon.io
// Module-scoped reference set per-scan so the loop below can stay terse.
let _scanBrokerConn: BrokerConn | null = null;
/**
 * Per-interval candle depth.
 *
 * The `range` argument threaded through cachedFetch is DECORATIVE — it has
 * always been ignored here, and every timeframe got 300 bars regardless. So
 * "4h"/"1mo" was never a month; it was 300 bars, about 70 calendar days.
 *
 * 4H is deepened to ~6 months for the V2 order-block engine, which is required
 * to preserve structural zones for weeks or months. The reference NASDAQ chart
 * has live H4 blocks 86 days old — beyond the old window, so the detector would
 * have looked wrong when the real limit was missing candles.
 *
 * Providers bill per REQUEST, not per row, so this costs no extra API credit —
 * which matters, because the scanner is already refusing 200-440 fetches a
 * cycle.
 *
 * LEGACY CONSUMERS MUST NOT SEE THE EXTRA HISTORY. More candles changes swing
 * and structure detection, which changes which trades fire — and V2 is supposed
 * to change nothing. Every pre-existing 4H call site slices back to
 * LEGACY_H4_WINDOW; only V2 reads the full series.
 */
const CANDLE_LIMITS: Record<string, number> = { "4h": 800 };
const DEFAULT_CANDLE_LIMIT = 300;
export const LEGACY_H4_WINDOW = 300;

// WEEKEND_BARS_PREREG_V1: forex fetches go deeper so the weekend drop (fxRealBars,
// _shared/fxWeekendBars.ts) still leaves the usual count of real bars.
/** The deeper forex fetch, per symbol|interval, this scan. Read only by fxRealBars. */
const _deepFxCandles = new Map<string, Candle[]>();

async function fetchCandles(symbol: string, interval = "15m", _range = "5d"): Promise<Candle[]> {
  const limit = CANDLE_LIMITS[interval] ?? DEFAULT_CANDLE_LIMIT;
  const extra = isForexSymbol(symbol) ? weekendAllowance(interval, limit) : 0;
  const result = await fetchCandlesWithFallback({
    symbol,
    interval,
    limit: limit + extra,
    brokerConn: _scanBrokerConn,
    skipBroker: true,
  });
  if (extra > 0) _deepFxCandles.set(`${symbol}|${interval}`, result.candles);
  // Every consumer still gets exactly what it got before: the last `limit` raw bars.
  return result.candles.slice(-limit);
}

/** The SMC analysis series without FX weekend bars — see _shared/fxWeekendBars.ts. */
const realBars = (symbol: string, interval: string, bars: Candle[], enabled: boolean): Candle[] =>
  fxRealBars(symbol, bars, enabled, _deepFxCandles.get(`${symbol}|${interval}`));

// FALLBACK_RATES, getQuoteToUSDRate, MIN_SL_PIPS, ATR_SL_FLOOR_MULTIPLIER, calculatePositionSize
// are now imported from ../_shared/smcAnalysis.ts (single source of truth)

// ─── Load user config ───────────────────────────────────────────────
/**
 * Record a setup a gate refused, so outcome-tracker can grade it.
 *
 * Producers at the gates below have fed this table since 2026-08-10 — 1,527 graded setups by 2026-09-09, and the answer they
 * give is that rejected setups win 18.4% against a 33.3% break-even at 2:1.
 * The gate stack is collectively correct; every gate family in that sample is
 * net-negative to take.
 *
 * The zone-score gate was the one refusal with no producer. It alone refused 54
 * distinct zones in 7 days, 21 of which price then entered, and 10 of those
 * missed the threshold by half a point — so whether minZoneScore is set right
 * was the one question the table could not answer. This call closes that gap.
 *
 * Fails open and silently — a diagnostic must never cost a scan.
 */
async function recordRejectedSetup(
  supabase: any,
  userId: string,
  pair: string,
  analysis: any,
  opts: {
    rejectionType: "gate_blocked";
    failedGates: string[];
    zoneLow?: number | null;
    zoneHigh?: number | null;
    zoneScore?: number | null;
    zoneType?: string | null;
  },
): Promise<void> {
  try {
    if (!analysis?.direction || typeof analysis.lastPrice !== "number") return;

    // Dedup. The same zone is re-evaluated every cycle — 54 distinct zones
    // produced 421 rejection events over the same week — and grading the same
    // setup seven times would bias every statistic drawn from this table.
    const { data: dupe } = await supabase
      .from("rejected_setups")
      .select("id")
      .eq("user_id", userId).eq("bot_id", BOT_ID)
      .eq("symbol", pair).eq("direction", analysis.direction)
      .eq("outcome_status", "pending")
      .gte("rejected_at", new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString())
      .limit(1);
    if (dupe && dupe.length > 0) return;

    const sl = typeof analysis.stopLoss === "number" ? analysis.stopLoss : null;
    const tp = typeof analysis.takeProfit === "number" ? analysis.takeProfit : null;
    const risk = sl != null ? Math.abs(analysis.lastPrice - sl) : null;
    const reward = tp != null ? Math.abs(tp - analysis.lastPrice) : null;

    await supabase.from("rejected_setups").insert({
      user_id: userId,
      bot_id: BOT_ID,
      symbol: pair,
      direction: analysis.direction,
      rejection_type: opts.rejectionType,
      failed_gates: opts.failedGates,
      confluence_score: 0, // placeholder: NOT NULL legacy column — the confluence score no longer exists
      // What a market entry would have used at this moment. The executable
      // stop is computed much later in the pair loop, so analysis.stopLoss is
      // the honest answer here rather than a guess at the floored one.
      entry_price: analysis.lastPrice,
      stop_loss: sl,
      take_profit: tp,
      rr_ratio: risk && risk > 0 && reward ? Math.round((reward / risk) * 100) / 100 : null,
      session_name: analysis.session?.name ?? null,
      regime: analysis.regimeInfo?.regime ?? null,
      price_at_rejection: analysis.lastPrice,
      raw_detail: {
        // Both premium/discount measures, so the comparison accumulates on the
        // REFUSED side too — the side where the trailing-box gate has its
        // strongest evidence (0 wins in 26 sole-gate refusals) and where the
        // leg figure was previously impossible to reconstruct.
        legPd: analysis.legPd ?? null,
        boxPd: analysis.pd
          ? { percent: analysis.pd.zonePercent, zone: analysis.pd.currentZone,
              high: analysis.pd.swingHigh, low: analysis.pd.swingLow }
          : null,
        zoneLow: opts.zoneLow ?? null,
        zoneHigh: opts.zoneHigh ?? null,
        zoneScore: opts.zoneScore ?? null,
        zoneType: opts.zoneType ?? null,
      },
    });
  } catch (e: any) {
    console.warn(`[rejected-setups] insert failed for ${pair}: ${e?.message}`);
  }
}

/**
 * Record a setup the DIRECTION engine refused, so outcome-tracker can grade it.
 *
 * recordRejectedSetup above cannot do this. It opens with
 *
 *   if (!analysis?.direction || typeof analysis.lastPrice !== "number") return;
 *
 * and a direction block sets _overrideDirection = null, so analysis.direction
 * is null by construction. Every direction block has therefore been invisible
 * to the rejection table since it was built. The 1,527 graded setups behind
 * "refused setups win 18.4% against a 33.3% break-even" exclude this gate
 * entirely — not sampled out, structurally absent.
 *
 * That matters because 82 of 148 trend-gate blocks were retracements
 * (2026-09-15), and nothing in the system could say whether taking them would
 * have made money. This closes that gap so priceAwareStructureBlocks can be
 * decided on a win rate rather than on 55% sounding like a lot.
 *
 * THE LEVELS ARE SYNTHETIC, and this is the one thing to remember about these
 * rows. No setup was scored, so there is no structural stop to record. A 1.5x
 * ATR stop and a 2R target are used instead: the same ATR multiple the real
 * stop floor uses and the current era's target, applied identically to every
 * row so they are comparable with EACH OTHER. They are NOT comparable with
 * gate_blocked rows, whose levels came from scoring. Filter by rejection_type.
 *
 * Observational only. It inserts a row and changes no trade.
 *
 * Fails open and silently — a diagnostic must never cost a scan.
 */
const DIRECTION_BLOCK_R = 2;

async function recordDirectionBlock(
  supabase: any,
  userId: string,
  pair: string,
  analysis: any,
  dir: any,
): Promise<void> {
  try {
    // The bias is what the trade WOULD have been. Without one there is no
    // hypothesis to grade — that is a no-bias case, not a refused setup.
    const bias = dir?.bias;
    if (bias !== "bullish" && bias !== "bearish") return;
    // Only genuine blocks. If a direction resolved, the normal recorder owns it.
    if (analysis?.direction) return;

    const entry = analysis?.lastPrice;
    if (typeof entry !== "number" || !Number.isFinite(entry) || entry <= 0) return;

    // Grading needs BOTH levels. outcome-tracker only reaches would_have_won or
    // would_have_lost when a candle crosses one of them, so a row with nulls
    // grades "inconclusive" forever — a table that fills up and answers
    // nothing, which is the exact failure this is meant to fix. No ATR, no row.
    const atr = Number((analysis as any).atrValue ?? 0);
    if (!Number.isFinite(atr) || atr <= 0) return;

    const direction = bias === "bullish" ? "long" : "short";
    const sign = direction === "long" ? 1 : -1;
    const stopDistance = atr * ATR_SL_FLOOR_MULTIPLIER;
    const sl = entry - sign * stopDistance;
    const tp = entry + sign * stopDistance * DIRECTION_BLOCK_R;
    if (!Number.isFinite(sl) || !Number.isFinite(tp) || sl <= 0) return;

    // Same dedup as the confluence producers. A blocked pair is re-evaluated
    // every 5 minutes and would otherwise write ~12 identical rows an hour,
    // which would swamp every statistic drawn from the table.
    const { data: dupe } = await supabase
      .from("rejected_setups")
      .select("id")
      .eq("user_id", userId).eq("bot_id", BOT_ID)
      .eq("symbol", pair).eq("direction", direction)
      .eq("rejection_type", "direction_blocked")
      .eq("outcome_status", "pending")
      .gte("rejected_at", new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString())
      .limit(1);
    if (dupe && dupe.length > 0) return;

    await supabase.from("rejected_setups").insert({
      user_id: userId,
      bot_id: BOT_ID,
      symbol: pair,
      direction,
      rejection_type: "direction_blocked",
      failed_gates: ["direction_engine"],
      confluence_score: 0, // placeholder: NOT NULL legacy column — the confluence score no longer exists
      entry_price: entry,
      stop_loss: sl,
      take_profit: tp,
      rr_ratio: DIRECTION_BLOCK_R,
      session_name: analysis.session?.name ?? null,
      regime: analysis.regimeInfo?.regime ?? null,
      price_at_rejection: entry,
      raw_detail: {
        syntheticLevels: true,
        levelBasis: { atr, atrMultiple: ATR_SL_FLOOR_MULTIPLIER, targetR: DIRECTION_BLOCK_R },
        bias,
        biasSource: dir?.biasSource ?? null,
        // The question this table now exists to answer. True means the gate
        // refused a pullback within the bias direction, which is the case
        // priceAwareStructureBlocks would let through.
        blockedRetracement: dir?.blockedRetracement === true,
        reason: typeof dir?.reason === "string" ? dir.reason.slice(0, 500) : null,
      },
    });
  } catch (e: any) {
    console.warn(`[direction-blocks] insert failed for ${pair}: ${e?.message}`);
  }
}

async function loadConfig(supabase: any, userId: string, connectionId?: string) {
  let data: any = null;
  // Try connection-specific config first
  if (connectionId) {
    const res = await supabase.from("bot_configs").select("id, config_json, config_version").eq("user_id", userId).eq("connection_id", connectionId).maybeSingle();
    data = res.data;
  }
  // Fall back to global config
  if (!data) {
    const res = await supabase.from("bot_configs").select("id, config_json, config_version").eq("user_id", userId).is("connection_id", null).maybeSingle();
    data = res.data;
  }
  // Delegate to shared mapper (single source of truth for field resolution)
  const flat = mapNestedToFlat(data?.config_json || null);
  if (data?.id) (flat as any).id = data.id;
  // Carried so STYLE_OVERRIDES can ask whether the user WROTE a field rather
  // than whether its value happens to differ from a default. A reference, not
  // a copy, and read in exactly one place.
  (flat as any).__rawConfigJson = data?.config_json ?? null;
  // Step 15: md5(config_json::text) of exactly these bytes — the change log's
  // hash, read in the same statement as the config it describes.
  (flat as any).__configVersion = data?.config_version ?? null;
  return flat;
}

// ─── LEGACY loadConfig body preserved as reference (DO NOT USE) ──────
// The mapping logic below has been extracted to _shared/configMapper.ts.
// Keeping as dead code for one release cycle to aid debugging if needed.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
function _legacyLoadConfigMapping(_raw: any) {
  const raw = _raw;
  const strategy = raw.strategy || {};
  const risk = raw.risk || {};
  const entry = raw.entry || {};
  const exit = raw.exit || {};
  const instruments = raw.instruments || {};
  const sessions = raw.sessions || {};
  const protection = raw.protection || {};

  const enabledInstrumentMap = instruments.allowedInstruments && typeof instruments.allowedInstruments === "object"
    ? instruments.allowedInstruments
    : null;
  const enabledInstrumentList = enabledInstrumentMap
    ? Object.entries(enabledInstrumentMap)
        .filter(([, enabled]) => Boolean(enabled))
        .map(([symbol]) => symbol)
    : null;

  const merged = {
    ...DEFAULTS,
    // ── Strategy mappings ──
    // UI writes: requireHTFBias; legacy DB: htfBiasRequired
    htfBiasRequired: strategy.requireHTFBias ?? strategy.htfBiasRequired ?? raw.htfBiasRequired ?? DEFAULTS.htfBiasRequired,
    // UI writes: htfBiasHardVeto — when true, only allow longs in bullish HTF, shorts in bearish HTF (no ranging exception)
    htfBiasHardVeto: strategy.htfBiasHardVeto ?? raw.htfBiasHardVeto ?? DEFAULTS.htfBiasHardVeto,
    // UI writes: useOrderBlocks; legacy DB: enableOB
    enableOB: strategy.useOrderBlocks ?? strategy.enableOB ?? true,
    // UI writes: useFVG; legacy DB: enableFVG
    enableFVG: strategy.useFVG ?? strategy.enableFVG ?? true,
    // UI writes: useLiquiditySweep; legacy DB: enableLiquiditySweep
    enableLiquiditySweep: strategy.useLiquiditySweep ?? strategy.enableLiquiditySweep ?? true,
    // UI writes: useStructureBreak; legacy DB: enableBOS + enableCHoCH
    enableStructureBreak: strategy.useStructureBreak ?? (strategy.enableBOS !== undefined ? strategy.enableBOS : true),
    // Displacement scoring (defaults true)
    useDisplacement: strategy.useDisplacement ?? true,
    // Breaker Blocks + Unicorn Model (defaults true)
    useBreakerBlocks: strategy.useBreakerBlocks ?? true,
    useUnicornModel: strategy.useUnicornModel ?? true,
    // Silver Bullet macro windows (defaults true)
    useSilverBullet: strategy.useSilverBullet ?? true,
    // ICT Macro Windows (defaults true)
    useMacroWindows: strategy.useMacroWindows ?? true,
    // SMT Divergence (defaults true)
    useSMT: strategy.useSMT ?? true,
    // SMT Opposite Veto (defaults true — block trades where SMT opposes signal)
    smtOppositeVeto: strategy.smtOppositeVeto ?? raw.smtOppositeVeto ?? true,
    // VWAP confluence (defaults true)
    useVWAP: strategy.useVWAP ?? true,
    vwapProximityPips: strategy.vwapProximityPips ?? 15,
    // AMD Phase (defaults true)
    useAMD: strategy.useAMD ?? true,
    // FOTSI Currency Strength (defaults true)
    useFOTSI: strategy.useFOTSI ?? true,
    // Impulse Zone Scoring (defaults true)
    impulseZoneEnabled: strategy.impulseZoneEnabled ?? raw.impulseZoneEnabled ?? true,
    impulseZoneGateMode: hardOrOff(strategy.impulseZoneGateMode ?? raw.impulseZoneGateMode ?? "hard"),
    minZoneScore: strategy.minZoneScore ?? raw.minZoneScore ?? DEFAULTS.minZoneScore,
    minBosCloseStrength: strategy.minBosCloseStrength ?? raw.minBosCloseStrength ?? DEFAULTS.minBosCloseStrength,
    impulseSlCapMultiplier: strategy.impulseSlCapMultiplier ?? raw.impulseSlCapMultiplier ?? DEFAULTS.impulseSlCapMultiplier,
    originOBRetest: strategy.originOBRetest ?? raw.originOBRetest ?? DEFAULTS.originOBRetest,
    fibMaxRetracement: strategy.fibMaxRetracement ?? raw.fibMaxRetracement ?? DEFAULTS.fibMaxRetracement,
    // Simple Direction Engine
    useSimpleDirection: strategy.useSimpleDirection ?? raw.useSimpleDirection ?? true,
    simpleDirectionH4ChochLookback: strategy.simpleDirectionH4ChochLookback ?? raw.simpleDirectionH4ChochLookback ?? 10,
    simpleDirectionH1BosLookback: strategy.simpleDirectionH1BosLookback ?? raw.simpleDirectionH1BosLookback ?? 8,
    useConfirmedTrend: strategy.useConfirmedTrend ?? raw.useConfirmedTrend ?? true,
    confirmedTrendFibFactor: strategy.confirmedTrendFibFactor ?? raw.confirmedTrendFibFactor ?? 0.25,
    confirmedTrendSwingLookback: strategy.confirmedTrendSwingLookback ?? raw.confirmedTrendSwingLookback ?? 5,
    // Structural Conviction Gate (Gate 3) — configurable per-direction S2F + opposite thresholds
    structuralConvictionEnabled: strategy.structuralConvictionEnabled !== false,
    structuralConvictionS2FLong: strategy.structuralConvictionS2FLong ?? raw.structuralConvictionS2FLong ?? DEFAULTS.structuralConvictionS2FLong,
    structuralConvictionS2FShort: strategy.structuralConvictionS2FShort ?? raw.structuralConvictionS2FShort ?? DEFAULTS.structuralConvictionS2FShort,
    structuralConvictionOppositeLong: strategy.structuralConvictionOppositeLong ?? raw.structuralConvictionOppositeLong ?? DEFAULTS.structuralConvictionOppositeLong,
    structuralConvictionOppositeShort: strategy.structuralConvictionOppositeShort ?? raw.structuralConvictionOppositeShort ?? DEFAULTS.structuralConvictionOppositeShort,
    // ── Regime-Adaptive Exit Engine ──
    regimeAdaptiveTPEnabled: strategy.regimeAdaptiveTPEnabled ?? raw.regimeAdaptiveTPEnabled ?? false,
    trendingRRMultiplier: strategy.trendingRRMultiplier ?? raw.trendingRRMultiplier ?? 1.5,
    rangingRRMultiplier: strategy.rangingRRMultiplier ?? raw.rangingRRMultiplier ?? 0.75,
    adaptiveTrailingEnabled: strategy.adaptiveTrailingEnabled ?? raw.adaptiveTrailingEnabled ?? false,
    baseTrailATRMultiple: strategy.baseTrailATRMultiple ?? raw.baseTrailATRMultiple ?? 1.5,
    momentumFadeThreshold: strategy.momentumFadeThreshold ?? raw.momentumFadeThreshold ?? 0.4,
    trailTightenFactor: strategy.trailTightenFactor ?? raw.trailTightenFactor ?? 0.6,
    trailWidenFactor: strategy.trailWidenFactor ?? raw.trailWidenFactor ?? 1.3,
    // Volume Profile / Trend Direction / Daily Bias toggles (UI writes, scanner now respects)
    useVolumeProfile: strategy.useVolumeProfile ?? true,
    useTrendDirection: strategy.useTrendDirection ?? true,
    useDailyBias: strategy.useDailyBias ?? true,
    // Regime scoring (UI writes under strategy.*; scanner reads at top level)
    regimeScoringEnabled: strategy.regimeScoringEnabled ?? raw.regimeScoringEnabled ?? true,
    // ── P1 tuning fields (now wired to scanner) ──
    obLookbackCandles: strategy.obLookbackCandles ?? raw.obLookbackCandles ?? 50,
    fvgMinSizePips: strategy.fvgMinSizePips ?? raw.fvgMinSizePips ?? 0,
    fvgOnlyUnfilled: strategy.fvgOnlyUnfilled ?? raw.fvgOnlyUnfilled ?? true,
    structureLookback: strategy.structureLookback ?? raw.structureLookback ?? 50,
    liquidityPoolMinTouches: strategy.liquidityPoolMinTouches ?? raw.liquidityPoolMinTouches ?? 2,
    // Liquidity detection sensitivity (1-5 scale → ATR multiplier)
    // 1=tight (0.10×ATR), 2=moderate (0.15×ATR), 3=balanced (0.20×ATR), 4=loose (0.25×ATR), 5=wide (0.30×ATR)
    equalHighsLowsSensitivity: strategy.equalHighsLowsSensitivity ?? raw.equalHighsLowsSensitivity ?? 3,
    // Premium/Discount filters (legacy DB keys)
    onlyBuyInDiscount: strategy.onlyBuyInDiscount ?? DEFAULTS.onlyBuyInDiscount,
    onlySellInPremium: strategy.onlySellInPremium ?? DEFAULTS.onlySellInPremium,

    // ── Risk mappings ──
    riskPerTrade: risk.riskPerTrade ?? raw.riskPerTrade ?? DEFAULTS.riskPerTrade,
    positionSizingMethod: risk.positionSizingMethod ?? raw.positionSizingMethod ?? "percent_risk",
    fixedLotSize: risk.fixedLotSize ?? raw.fixedLotSize ?? 0.1,
    // UI writes: maxDailyDrawdown; legacy DB: maxDailyLoss
    maxDailyLoss: risk.maxDailyDrawdown ?? risk.maxDailyLoss ?? raw.maxDailyLoss ?? DEFAULTS.maxDailyLoss,
    // UI writes: maxConcurrentTrades; legacy DB: maxOpenPositions
    maxOpenPositions: risk.maxConcurrentTrades ?? risk.maxOpenPositions ?? raw.maxOpenPositions ?? DEFAULTS.maxOpenPositions,
    // UI writes: minRR; legacy DB: minRiskReward
    minRiskReward: risk.minRR ?? risk.minRiskReward ?? raw.minRiskReward ?? DEFAULTS.minRiskReward,
    // maxDrawdown is set later (combined with circuitBreakerPct)
    // tpRatio is set later (in SL/TP method block)
    // Legacy DB keys
    maxPerSymbol: risk.maxPositionsPerSymbol ?? DEFAULTS.maxPerSymbol,
    allowSameDirectionStacking: risk.allowSameDirectionStacking ?? DEFAULTS.allowSameDirectionStacking,
    portfolioHeat: risk.maxPortfolioHeat ?? DEFAULTS.portfolioHeat,
    // Conflict counter thresholds (bidirectional scoring)
    conflictBlockAt: risk.conflictBlockAt ?? raw.conflictBlockAt ?? 6,

    // ── Entry mappings ──
    scanIntervalMinutes: entry.scanIntervalMinutes ?? raw.scanIntervalMinutes ?? DEFAULTS.scanIntervalMinutes,
    cooldownMinutes: entry.cooldownMinutes ?? 0,
    closeOnReverse: entry.closeOnReverse ?? false,
    slBufferPips: entry.slBufferPips ?? raw.slBufferPips ?? DEFAULTS.slBufferPips,

    // ── SL/TP Method mappings ──
    slMethod: exit.stopLossMethod ?? exit.slMethod ?? raw.slMethod ?? DEFAULTS.slMethod,
    fixedSLPips: exit.fixedSLPips ?? raw.fixedSLPips ?? DEFAULTS.fixedSLPips,
    slATRMultiple: exit.slATRMultiple ?? raw.slATRMultiple ?? DEFAULTS.slATRMultiple,
    slATRPeriod: exit.slATRPeriod ?? raw.slATRPeriod ?? DEFAULTS.slATRPeriod,
    tpMethod: exit.takeProfitMethod ?? exit.tpMethod ?? raw.tpMethod ?? DEFAULTS.tpMethod,
    fixedTPPips: exit.fixedTPPips ?? raw.fixedTPPips ?? DEFAULTS.fixedTPPips,
    tpRatio: exit.tpRRRatio ?? risk.defaultRR ?? risk.minRiskReward ?? raw.tpRatio ?? DEFAULTS.tpRatio,
    tpATRMultiple: exit.tpATRMultiple ?? raw.tpATRMultiple ?? DEFAULTS.tpATRMultiple,

    // ── Exit mappings ──
    // Each of these three has TWO names for the same switch — a legacy short
    // form (trailingStop / breakEven / partialTP) and the current one. The
    // toggles in BotConfigModal write both, so using them directly is safe.
    // Presets do not: they set only the *Enabled form. Applying a preset
    // therefore updates one name and leaves the other stale, and with the
    // legacy name read first the stale value won.
    //
    // Observed 2026-09-04: trailing could not be switched off. Both keys read
    // true, config had genuinely saved (updated_at 01:05), and a position
    // opened at 02:40 still carried trailingStopEnabled: true. The current name
    // now takes precedence, so whichever surface wrote last is honoured and the
    // legacy name only applies to configs that never had the new one.
    trailingStopEnabled: exit.trailingStopEnabled ?? exit.trailingStop ?? raw.trailingStopEnabled ?? false,
    trailingStopPips: exit.trailingStopPips ?? raw.trailingStopPips ?? 15,
    trailingStopActivation: exit.trailingStopActivation ?? raw.trailingStopActivation ?? "after_1r",
    breakEvenEnabled: exit.breakEvenEnabled ?? exit.breakEven ?? raw.breakEvenEnabled ?? DEFAULTS.breakEvenEnabled,
    breakEvenPips: exit.breakEvenTriggerPips ?? exit.breakEvenPips ?? raw.breakEvenPips ?? DEFAULTS.breakEvenPips,
    breakEvenOffsetPips: exit.breakEvenOffsetPips ?? raw.breakEvenOffsetPips ?? DEFAULTS.breakEvenOffsetPips,
    partialTPEnabled: exit.partialTPEnabled ?? exit.partialTP ?? false,
    partialTPPercent: exit.partialTPPercent ?? raw.partialTPPercent ?? 50,
    partialTPLevel: exit.partialTPLevel ?? raw.partialTPLevel ?? 1.0,
    maxHoldEnabled: exit.maxHoldEnabled ?? raw.maxHoldEnabled ?? DEFAULTS.maxHoldEnabled,
    maxHoldHours: exit.timeExitHours ?? exit.maxHoldHours ?? 0,

    // ── Instruments ──
    // Priority: 1) instruments.enabled array (current UI, including explicit empty array), 2) allowedInstruments map (legacy), 3) defaults
    instruments: Array.isArray(instruments.enabled)
      ? instruments.enabled
      : enabledInstrumentList
        ? enabledInstrumentList
        : (Array.isArray(raw.instruments) ? raw.instruments : DEFAULTS.instruments),

    // ── Sessions ──
    // Session filter: use shared normalizeSessionFilter for consistent parsing.
    // Handles filter arrays, legacy boolean configs, and "sydney" → "offhours" migration.
    enabledSessions: (
      Array.isArray(sessions.filter)
        ? normalizeSessionFilter(sessions.filter)
        : sessions.asianEnabled !== undefined
          ? normalizeSessionFilter([
              ...(sessions.asianEnabled ? ["asian"] : []),
              ...(sessions.londonEnabled ? ["london"] : []),
              ...(sessions.newYorkEnabled || sessions.newyorkEnabled ? ["newyork"] : []),
              ...(sessions.sydneyEnabled ? ["sydney"] : []),  // migrated to "offhours" by normalizeSessionFilter
            ])
          : (Array.isArray(raw.enabledSessions) ? normalizeSessionFilter(raw.enabledSessions) : DEFAULTS.enabledSessions)
    ),
    killZoneOnly: sessions.killZoneOnly ?? false,
    weekendCryptoEnabled: sessions.weekendCryptoEnabled ?? raw.weekendCryptoEnabled ?? true,
    fridayCutoffMinutes: sessions.fridayCutoffMinutes ?? raw.fridayCutoffMinutes ?? 0,
    dropFxWeekendBars: raw.dropFxWeekendBars !== false,
    // Sessions block no longer passed through — detectSession() uses fixed DEFAULT_SESSION_WINDOWS.
    // The UI only toggles sessions on/off via the filter array.

    // ── Active Days (convert {mon:true,...} to day-of-week numbers) ──
    enabledDays: sessions.activeDays
      ? [
          ...(sessions.activeDays.sun ? [0] : []),
          ...(sessions.activeDays.mon ? [1] : []),
          ...(sessions.activeDays.tue ? [2] : []),
          ...(sessions.activeDays.wed ? [3] : []),
          ...(sessions.activeDays.thu ? [4] : []),
          ...(sessions.activeDays.fri ? [5] : []),
          ...(sessions.activeDays.sat ? [6] : []),
        ]
      : (Array.isArray(raw.enabledDays) ? raw.enabledDays : DEFAULTS.enabledDays),

    // ── Protection ──
    maxConsecutiveLosses: protection.maxConsecutiveLosses ?? 0,
    // UI writes: maxDailyLoss (dollar); legacy DB: dailyLossLimit
    protectionMaxDailyLossDollar: protection.maxDailyLoss ?? protection.dailyLossLimit ?? 0,
    // UI writes: circuitBreakerPct; legacy DB may not exist
    maxDrawdown: Math.min(
      risk.maxDrawdown ?? raw.maxDrawdown ?? DEFAULTS.maxDrawdown,
      protection.circuitBreakerPct ?? 100,
    ),

    // ── Opening Range & Trading Style (already nested, keep as-is) ──
    openingRange: { ...DEFAULTS.openingRange, ...(raw.openingRange || {}) },
    tradingStyle: { ...DEFAULTS.tradingStyle, ...(raw.tradingStyle || {}) },

    // ── Per-Instrument SL Buffer Overrides ──
    instrumentBuffers: raw.instrumentBuffers || entry.instrumentBuffers || {},

    // ── Spread Filter ──
    spreadFilterEnabled: instruments.spreadFilterEnabled ?? raw.spreadFilterEnabled ?? DEFAULTS.spreadFilterEnabled,
    maxSpreadPips: instruments.maxSpreadPips ?? raw.maxSpreadPips ?? DEFAULTS.maxSpreadPips,

    // ── Correlation Filter (Gate 22) ──
    correlationFilterEnabled: instruments.correlationFilterEnabled ?? raw.correlationFilterEnabled ?? false,
    maxCorrelation: instruments.maxCorrelation ?? raw.maxCorrelation ?? 0.8,
    maxCorrelatedPositions: instruments.maxCorrelatedPositions ?? raw.maxCorrelatedPositions ?? 1,

    // ── News Event Filter ──
    newsFilterEnabled: sessions.newsFilterEnabled ?? raw.newsFilterEnabled ?? DEFAULTS.newsFilterEnabled,
    newsFilterPauseMinutes: sessions.newsFilterPauseMinutes ?? raw.newsFilterPauseMinutes ?? DEFAULTS.newsFilterPauseMinutes,

    // ── ATR Volatility Filter (H2) ──
    atrFilterEnabled: instruments.volatilityFilterEnabled ?? raw.atrFilterEnabled ?? DEFAULTS.atrFilterEnabled,
    atrFilterMin: instruments.minATR ?? raw.atrFilterMin ?? DEFAULTS.atrFilterMin,
    atrFilterMax: instruments.maxATR ?? raw.atrFilterMax ?? DEFAULTS.atrFilterMax,


    // ── ICT HTF Framework (Weekly Bias + Daily Impulse + Containment) ──
    ictHTFEnabled: strategy.ictHTFEnabled ?? raw.ictHTFEnabled ?? DEFAULTS.ictHTFEnabled,
    ictHTFGateMode: hardOrOff(strategy.ictHTFGateMode ?? raw.ictHTFGateMode ?? DEFAULTS.ictHTFGateMode),
    ictHTFMinContainment: strategy.ictHTFMinContainment ?? raw.ictHTFMinContainment ?? DEFAULTS.ictHTFMinContainment,
    ictWeeklyBiasRequired: strategy.ictWeeklyBiasRequired ?? raw.ictWeeklyBiasRequired ?? DEFAULTS.ictWeeklyBiasRequired,
        ictDailyContainmentRequired: strategy.ictDailyContainmentRequired ?? raw.ictDailyContainmentRequired ?? DEFAULTS.ictDailyContainmentRequired,
    // ── ICT Displacement MSS Validation ──
    ictDisplacementMSSEnabled: strategy.ictDisplacementMSSEnabled ?? raw.ictDisplacementMSSEnabled ?? DEFAULTS.ictDisplacementMSSEnabled,
    ictDisplacementMSSGateMode: hardOrOff(strategy.ictDisplacementMSSGateMode ?? raw.ictDisplacementMSSGateMode ?? DEFAULTS.ictDisplacementMSSGateMode),
    ictDisplacementMSSMinBodyRatio: strategy.ictDisplacementMSSMinBodyRatio ?? raw.ictDisplacementMSSMinBodyRatio ?? DEFAULTS.ictDisplacementMSSMinBodyRatio,
    ictDisplacementMSSMinRangeATR: strategy.ictDisplacementMSSMinRangeATR ?? raw.ictDisplacementMSSMinRangeATR ?? DEFAULTS.ictDisplacementMSSMinRangeATR,
    ictDisplacementMSSLookback: strategy.ictDisplacementMSSLookback ?? raw.ictDisplacementMSSLookback ?? DEFAULTS.ictDisplacementMSSLookback,
    // ── ICT Judas Swing ──
    ictJudasSwingEnabled: strategy.ictJudasSwingEnabled ?? raw.ictJudasSwingEnabled ?? DEFAULTS.ictJudasSwingEnabled,
    ictJudasSwingGateMode: hardOrOff(strategy.ictJudasSwingGateMode ?? raw.ictJudasSwingGateMode ?? DEFAULTS.ictJudasSwingGateMode),
    ictJudasSwingLookback: strategy.ictJudasSwingLookback ?? raw.ictJudasSwingLookback ?? DEFAULTS.ictJudasSwingLookback,
    ictJudasSwingMinDepthATR: strategy.ictJudasSwingMinDepthATR ?? raw.ictJudasSwingMinDepthATR ?? DEFAULTS.ictJudasSwingMinDepthATR,
    ictJudasSwingRequireCloseBack: strategy.ictJudasSwingRequireCloseBack ?? raw.ictJudasSwingRequireCloseBack ?? DEFAULTS.ictJudasSwingRequireCloseBack,
    // ── ICT FVG Invalidation ──
    ictFVGInvalidationEnabled: strategy.ictFVGInvalidationEnabled ?? raw.ictFVGInvalidationEnabled ?? DEFAULTS.ictFVGInvalidationEnabled,
    ictFVGInvalidationGateMode: hardOrOff(strategy.ictFVGInvalidationGateMode ?? raw.ictFVGInvalidationGateMode ?? DEFAULTS.ictFVGInvalidationGateMode),
    ictFVGBodyCloseOnly: strategy.ictFVGBodyCloseOnly ?? raw.ictFVGBodyCloseOnly ?? DEFAULTS.ictFVGBodyCloseOnly,
    ictFVGRuleOfTwo: strategy.ictFVGRuleOfTwo ?? raw.ictFVGRuleOfTwo ?? DEFAULTS.ictFVGRuleOfTwo,
    // ── ICT Kill Zone ──
    ictKillZoneEnabled: strategy.ictKillZoneEnabled ?? raw.ictKillZoneEnabled ?? DEFAULTS.ictKillZoneEnabled,
    ictKillZoneGateMode: hardOrOff(strategy.ictKillZoneGateMode ?? raw.ictKillZoneGateMode ?? DEFAULTS.ictKillZoneGateMode),
    ictKillZoneSilverBullet: strategy.ictKillZoneSilverBullet ?? raw.ictKillZoneSilverBullet ?? DEFAULTS.ictKillZoneSilverBullet,
    ictKillZonePMSession: strategy.ictKillZonePMSession ?? raw.ictKillZonePMSession ?? DEFAULTS.ictKillZonePMSession,
    // ── ICT Risk Management ──
    ictRiskEnabled: strategy.ictRiskEnabled ?? raw.ictRiskEnabled ?? DEFAULTS.ictRiskEnabled,
    ictRiskBasePercent: strategy.ictRiskBasePercent ?? raw.ictRiskBasePercent ?? DEFAULTS.ictRiskBasePercent,
    ictRiskDrawdownHalving: strategy.ictRiskDrawdownHalving ?? raw.ictRiskDrawdownHalving ?? DEFAULTS.ictRiskDrawdownHalving,
    ictRiskMaxConsecLosses: strategy.ictRiskMaxConsecLosses ?? raw.ictRiskMaxConsecLosses ?? DEFAULTS.ictRiskMaxConsecLosses,
    ictRiskDailyLimit: strategy.ictRiskDailyLimit ?? raw.ictRiskDailyLimit ?? DEFAULTS.ictRiskDailyLimit,
    ictRiskWeeklyLimit: strategy.ictRiskWeeklyLimit ?? raw.ictRiskWeeklyLimit ?? DEFAULTS.ictRiskWeeklyLimit,
    ictRiskMaxTradesPerDay: strategy.ictRiskMaxTradesPerDay ?? raw.ictRiskMaxTradesPerDay ?? DEFAULTS.ictRiskMaxTradesPerDay,
    ictRiskFVGRuleOfTwoExit: strategy.ictRiskFVGRuleOfTwoExit ?? raw.ictRiskFVGRuleOfTwoExit ?? DEFAULTS.ictRiskFVGRuleOfTwoExit,
    // ── Limit Orders ──
    limitOrderEnabled: entry.limitOrderEnabled ?? raw.limitOrderEnabled ?? DEFAULTS.limitOrderEnabled,
    limitOrderExpiryMinutes: entry.limitOrderExpiryMinutes ?? raw.limitOrderExpiryMinutes ?? DEFAULTS.limitOrderExpiryMinutes,
    limitOrderMaxDistancePips: entry.limitOrderMaxDistancePips ?? raw.limitOrderMaxDistancePips ?? DEFAULTS.limitOrderMaxDistancePips,
    limitOrderMinDistancePips: entry.limitOrderMinDistancePips ?? raw.limitOrderMinDistancePips ?? DEFAULTS.limitOrderMinDistancePips,
    limitOrderPreferZone: entry.limitOrderPreferZone ?? raw.limitOrderPreferZone ?? DEFAULTS.limitOrderPreferZone,
        marketFillAtZone: entry.marketFillAtZone ?? raw.marketFillAtZone ?? DEFAULTS.marketFillAtZone,
    marketFillStrictATRMult: entry.marketFillStrictATRMult ?? raw.marketFillStrictATRMult ?? DEFAULTS.marketFillStrictATRMult,
    // ── Thesis Conviction Tracker ──
    thesisConvictionEnabled: strategy.thesisConvictionEnabled ?? raw.thesisConvictionEnabled ?? DEFAULTS.thesisConvictionEnabled,
    thesisConvictionMode: (strategy.thesisConvictionMode ?? raw.thesisConvictionMode ?? DEFAULTS.thesisConvictionMode) as "shadow" | "active",
    thesisConvictionDecayPerCycle: strategy.thesisConvictionDecayPerCycle ?? raw.thesisConvictionDecayPerCycle ?? DEFAULTS.thesisConvictionDecayPerCycle,
    thesisConvictionRecoveryPerCycle: strategy.thesisConvictionRecoveryPerCycle ?? raw.thesisConvictionRecoveryPerCycle ?? DEFAULTS.thesisConvictionRecoveryPerCycle,
    thesisConvictionRevokeThreshold: strategy.thesisConvictionRevokeThreshold ?? raw.thesisConvictionRevokeThreshold ?? DEFAULTS.thesisConvictionRevokeThreshold,
    thesisConvictionKillThreshold: strategy.thesisConvictionKillThreshold ?? raw.thesisConvictionKillThreshold ?? DEFAULTS.thesisConvictionKillThreshold,
  };
  return merged;
}

// ─── Safety Gates ───────────────────────────────────────────────────

export async function runSafetyGates(
  supabase: any, userId: string, symbol: string, direction: string,
  analysis: any, config: any, account: any, openPositions: any[],
  dailyCandles: Candle[] | null,
  rateMap?: Record<string, number>,
  convictionCandles?: Candle[] | null,
  directionVerdict?: DirectionVerdictResult | null,
  propFirmActive?: boolean,
): Promise<GateResult[]> {
  const gates: GateResult[] = [];

  // Gate 1: Direction Verdict (consolidated HTF Bias + Regime + Weekly + GP)
  // When directionVerdict is available, it replaces the legacy HTF bias check, regime gate,
  // falling knife guard, and game plan filter with a single confidence-based decision.
  // Legacy fallback preserved for when verdict computation fails.
  if (directionVerdict) {
    if (directionVerdict.shouldBlock) {
      // Say what the owner can do about it (owner request 2026-12-10). With no direction at all there is no side to trade,
      // so this one has no off switch — the hint says what feeds it instead.
      const dirHint = directionVerdict.confidence === 0
        ? " What to do: nothing can switch this off — with no direction the bot has no side (long or short) to trade. It clears when the trend read finds a trend: Bot Config → Strategy → \"Stable Bias Trend\" (and its swing settings), read on the 1H for Scalper style and the daily chart for other styles, plus the 4H CHoCH / 1H BOS lookbacks."
        : " What to do: this blocks when the direction read is too weak; it has no off switch. It is fed by Bot Config → Strategy → \"Stable Bias Trend\" and the 4H CHoCH / 1H BOS lookbacks.";
      gates.push({ gateKey: "direction_verdict", passed: false, reason: `Direction BLOCKED: ${directionVerdict.blockReason} (conf: ${directionVerdict.confidence}%, agreement: ${(directionVerdict.agreement * 100).toFixed(0)}%).${dirHint}` });
    } else if (directionVerdict.verdict !== "neutral" && directionVerdict.verdict !== direction) {
      // The verdict disagrees with the direction being traded.
      //
      // This gate replaced the legacy HTF bias check, which DID compare — see
      // the `htfTrend !== entryBias` branch below. The replacement only reported
      // the verdict and passed, so a contradiction was logged as approval.
      //
      // Measured 2026-09-02: four GBP/JPY entries recorded
      // "Direction OK: SHORT (conf: 60%, agreement: 67%)" on a LONG trade. All
      // four closed at stop, -1,110 of a -2,546 week. The system had the right
      // answer, said so in the gate reason, and traded the opposite way.
      gates.push({ gateKey: "direction_verdict",
        passed: false,
        reason: `Direction CONFLICT: verdict is ${directionVerdict.verdict.toUpperCase()} but entry is ${direction.toUpperCase()} (conf: ${directionVerdict.confidence}%, agreement: ${(directionVerdict.agreement * 100).toFixed(0)}%)`,
      });
    } else {
      gates.push({ gateKey: "direction_verdict", passed: true, reason: `Direction OK: ${directionVerdict.verdict.toUpperCase()} (conf: ${directionVerdict.confidence}%, agreement: ${(directionVerdict.agreement * 100).toFixed(0)}%)` });
    }
  } else if (config.htfBiasRequired && (analysis.cachedDailyStructure || (dailyCandles && dailyCandles.length >= 10))) {
    // Legacy fallback: original Gate 1 logic when verdict unavailable
    const htfStructure = analysis.cachedDailyStructure || analyzeMarketStructure(dailyCandles!);
    const htfTrend = htfStructure.trend;
    const entryBias = direction === "long" ? "bullish" : "bearish";
    const hardVeto = config.htfBiasHardVeto;
    if (hardVeto) {
      if (htfTrend !== entryBias) {
        gates.push({ gateKey: "htf_bias", passed: false, reason: `[legacy] HTF HARD VETO: Daily is ${htfTrend}, ${entryBias} entry blocked` });
      } else {
        gates.push({ gateKey: "htf_bias", passed: true, reason: `[legacy] HTF bias aligned (hard veto): Daily ${htfTrend}` });
      }
    } else {
      if (htfTrend !== "ranging" && htfTrend !== entryBias) {
        gates.push({ gateKey: "htf_bias", passed: false, reason: `[legacy] HTF bias mismatch: Daily is ${htfTrend}, entry is ${entryBias}` });
      } else if (htfTrend === "ranging" && analysis.regimeInfo) {
        const regBias = analysis.regimeInfo.bias;
        const regConf = analysis.regimeInfo.confidence ?? 0;
        const entryOpposesRegime =
          (regBias === "bullish" && direction === "short") ||
          (regBias === "bearish" && direction === "long");
        if (entryOpposesRegime && regConf >= 0.60) {
          gates.push({ gateKey: "htf_bias", passed: false, reason: `[legacy] HTF regime veto: Daily ranging but regime is ${regBias} (${(regConf * 100).toFixed(0)}% conf) — ${direction} entry blocked` });
        } else {
          gates.push({ gateKey: "htf_bias", passed: true, reason: `[legacy] HTF bias aligned: Daily ${htfTrend} (regime: ${regBias} ${(regConf * 100).toFixed(0)}%)` });
        }
      } else {
        gates.push({ gateKey: "htf_bias", passed: true, reason: `[legacy] HTF bias aligned: Daily ${htfTrend}` });
      }
    }
  } else {
    gates.push({ gateKey: "htf_bias", passed: true, reason: "HTF check skipped" });
  }

  // Gate 2: Premium/Discount zone filter
  {
    const pdZone = analysis.pd.currentZone;
    const pdPct = analysis.pd.zonePercent ?? 50;
    const curPrice = analysis.lastPrice;
    const fmtP = (p: number) => p > 10 ? p.toFixed(3) : p.toFixed(5);
    // "% of range" said nothing about WHICH range, and four different numbers in
    // the UI answer to the name premium/discount: this gate (last-5 swings on
    // the ENTRY timeframe), the "Premium/Discount & Fib" factor (a zigzag
    // retracement), the unused htfPDD/htfPD4H/htfPD1H, and the position within
    // the impulse leg shown by the zone story. On 2026-09-03 a XAU/USD setup
    // read 100.0% here, 60.0% in the factor, and 73.9% against the 1H impulse — all
    // correct, all differently defined, and impossible to reconcile from the
    // screen. Name the timeframe and print the bounds.
    //
    // rawPercent is surfaced when price has left the range entirely, because
    // zonePercent is clamped to 0-100 and "100.0%" hides how far outside it is.
    // Label from the series the numbers actually came from. This read
    // entryTimeframe unconditionally, so once structureTfAnalysis moved
    // premium/discount onto the structure series the reason printed "5m" over a
    // 15m range — a message written to end exactly this kind of ambiguity,
    // quietly reintroducing it.
    const tfLabel = (analysis as any).structuralSeriesUsed === true
      ? ((config as any)._structureTfLabel ?? "structure TF")
      : ((config as any).entryTimeframe ?? "entry TF");
    const sHigh = (analysis.pd as any).swingHigh;
    const sLow = (analysis.pd as any).swingLow;
    // "swing range" borrowed ICT's dealing-range meaning without its substance.
    // This is the bounding box of the last 5 swing highs and 5 swing lows, in
    // no particular order and possibly from different moves. Name it for what
    // it is so nobody reads a dealing range into it.
    const rangeStr = (typeof sHigh === "number" && typeof sLow === "number")
      ? ` of the ${tfLabel} 5-swing box ${fmtP(sLow)}–${fmtP(sHigh)}`
      : ` of the ${tfLabel} 5-swing box`;
    // The leg-relative figure, shown for comparison. Advisory — it gates nothing.
    const _legPd = (analysis as any).legPd;
    const legStr = _legPd && typeof _legPd.percent === "number"
      ? ` [impulse leg ${_legPd.percent.toFixed(1)}% of ${fmtP(_legPd.low)}–${fmtP(_legPd.high)}]`
      : "";
    const rawStr = (analysis.pd as any).outOfRange === true
      ? ` — price is OUTSIDE that range (raw ${Number((analysis.pd as any).rawPercent).toFixed(1)}%)`
      : "";

    if (config.onlyBuyInDiscount && direction === "long" && pdZone === "premium") {
      gates.push({ gateKey: "premium_discount", passed: false, reason: `Buying in premium zone rejected — price ${fmtP(curPrice)} at ${pdPct.toFixed(1)}%${rangeStr} (premium > 55%, need discount < 45% to buy)${rawStr}${legStr}` });
    } else if (config.onlySellInPremium && direction === "short" && pdZone === "discount") {
      gates.push({ gateKey: "premium_discount", passed: false, reason: `Selling in discount zone rejected — price ${fmtP(curPrice)} at ${pdPct.toFixed(1)}%${rangeStr} (discount < 45%, need premium > 55% to sell)${rawStr}${legStr}` });
    } else {
      gates.push({ gateKey: "premium_discount", passed: true, reason: `P/D zone OK (${pdZone}, ${pdPct.toFixed(1)}%${rangeStr})${rawStr}${legStr}` });
    }
  }

  // Gate 3: Structural Conviction — uses CONVICTION timeframe (one TF above entry) for fractal analysis.
  // Style-aware: scalper → 15m, day_trader → 1H, swing_trader → 4H.
  // This prevents the bot from taking trades where the CONVICTION timeframe shows zero structural support.
  // Previously used entry-TF which was too noisy and over-filtered valid trades on forex.
  if (!config.structuralConvictionEnabled) {
    gates.push({ gateKey: "conviction", passed: true, reason: `Structural Conviction: DISABLED by config` });
  } else {
    // Use conviction-TF candles if provided, otherwise fall back to entry-TF analysis
    let s2f: { overallRate: number; bullishRate: number; bearishRate: number } | undefined;
    let convictionTFLabel = "entry";
    if (convictionCandles && convictionCandles.length >= 20) {
      const convictionStructure = analyzeMarketStructure(convictionCandles);
      s2f = convictionStructure.structureToFractal;
      // Determine label based on style for logging
      const style = config.tradingStyle?.mode || "day_trader";
      convictionTFLabel = style === "scalper" ? "15m" : style === "swing_trader" ? "4H" : "1H";
    } else {
      // Fallback: use entry-TF structure (original behavior)
      s2f = analysis.structure?.structureToFractal;
    }
    const s2fOverall = s2f?.overallRate ?? 1; // default to 1 (pass) if unavailable
    const bullRate = s2f?.bullishRate ?? 0.5; // default to 0.5 (neutral) if unavailable
    const bearRate = s2f?.bearishRate ?? 0.5;
    const directionRate = direction === "long" ? bullRate : bearRate;
    const oppositeRate = direction === "long" ? bearRate : bullRate;
    // Block condition: 0% fractals in entry direction AND S2F < threshold (chaotic) AND opposite has activity.
    // Thresholds are configurable per direction in bot config (Structural Conviction Gate).
    const s2fBlockThreshold = direction === "short" ? config.structuralConvictionS2FShort : config.structuralConvictionS2FLong;
    const oppositeBlockThreshold = direction === "short" ? config.structuralConvictionOppositeShort : config.structuralConvictionOppositeLong;
    if (directionRate === 0 && s2fOverall < s2fBlockThreshold && oppositeRate > 0) {
      gates.push({ gateKey: "conviction", passed: false, reason: `Structural Conviction BLOCKED [${convictionTFLabel}]: ${direction === "long" ? "Bull" : "Bear"} fractals 0%, S2F ${(s2fOverall * 100).toFixed(0)}%, opposite ${(oppositeRate * 100).toFixed(0)}% — no structural support for ${direction}` });
    } else if (directionRate === 0 && oppositeRate > oppositeBlockThreshold) {
      // Softer block: 0% in direction + strong opposite (configurable per direction).
      gates.push({ gateKey: "conviction", passed: false, reason: `Structural Conviction BLOCKED [${convictionTFLabel}]: ${direction === "long" ? "Bull" : "Bear"} fractals 0% vs opposite ${(oppositeRate * 100).toFixed(0)}% — structure opposes ${direction}` });
    } else if (directionRate > 0 && oppositeRate > 0 && oppositeRate / directionRate >= 2.5) {
      // Bidirectional enhancement: block when opposing fractals are 2.5× or more than supporting.
      gates.push({ gateKey: "conviction", passed: false, reason: `Structural Conviction BLOCKED [${convictionTFLabel}]: opposing ${(oppositeRate * 100).toFixed(0)}% is ${(oppositeRate / directionRate).toFixed(1)}× supporting ${(directionRate * 100).toFixed(0)}% — structure overwhelmingly opposes ${direction}` });
    } else {
      gates.push({ gateKey: "conviction", passed: true, reason: `Structural Conviction [${convictionTFLabel}]: ${direction === "long" ? "Bull" : "Bear"} ${(directionRate * 100).toFixed(0)}% / ${direction === "long" ? "Bear" : "Bull"} ${(oppositeRate * 100).toFixed(0)}% (S2F ${(s2fOverall * 100).toFixed(0)}%)` });
    }
  }

  // Gate 3b: Reaction Confirmation in Ranging Markets
  // When entry-TF is ranging, require at least one "reaction" factor to be present.
  // Reaction factors prove that price RESPONDED at the level, not just arrived there.
  // Without reaction, the trade is based on position alone (coin flip in ranging markets).
  {
    const entryTrend = analysis.structure?.trend;
    if (entryTrend === "ranging") {
      const factors = analysis.factors || [];
      const reactionFactors = [
        "Displacement",         // Impulsive candle showing institutional aggression
        "Reversal Candle",     // Pin bar / engulfing showing rejection
        "Liquidity Sweep",     // Sweep + rejection = smart money entry
        "AMD Phase",           // Full Accumulation-Manipulation-Distribution sequence
      ];
      const hasReaction = factors.some((f: any) =>
        f.present && reactionFactors.some(rf => f.name?.includes(rf))
      );
      if (!hasReaction) {
        // Say what the owner can do about it (owner request 2026-12-10): which of the toggles that produce a reaction are
        // off, and the switch that turns this gate into record-only.
        const reactionOff = ([["Displacement Detection", config.useDisplacement === false], ["Liquidity Sweeps", config.enableLiquiditySweep === false], ["AMD Phase Detection", config.useAMD === false]] as [string, boolean][])
          .filter(([, off]) => off).map(([label]) => label);
        const reactionHint = ` What to do: ${reactionOff.length ? `turn on ${reactionOff.join(", ")} (Bot Config → Strategy; off now) so a reaction can be seen, or ` : ""}turn off Bot Config → Strategy → "Ranging-Market Reaction Gate" (it then only records).`;
        gates.push({ gateId: "reaction", passed: false, reason: `Reaction Confirmation BLOCKED: Ranging market with no reaction factor (need Displacement, Reversal, Sweep, or AMD).${reactionHint}` });
      } else {
        const presentReactions = factors
          .filter((f: any) => f.present && reactionFactors.some(rf => f.name?.includes(rf)))
          .map((f: any) => f.name);
        gates.push({ gateId: "reaction", passed: true, reason: `Reaction confirmed in ranging market: ${presentReactions.join(", ")}` });
      }
    } else {
      gates.push({ gateId: "reaction", passed: true, reason: `Reaction gate skipped: trend is ${entryTrend} (not ranging)` });
    }
  }

  // Gate 4: Instrument enabled
  if (!config.instruments.includes(symbol)) {
    gates.push({ gateKey: "instrument_enabled", passed: false, reason: `${symbol} not in enabled instruments` });
  } else {
    gates.push({ gateKey: "instrument_enabled", passed: true, reason: `${symbol} enabled` });
  }

  // Gate 4: Max open positions. Caps come from the single owner (step 12);
  // `config` here is the pair-overridden copy, used only in legacy mode.
  const caps = resolvePositionCaps((config as any).__rawConfigJson, "placement", config);
  if (openPositions.length >= caps.maxOpenPositions) {
    gates.push({ gateKey: "max_positions", passed: false, reason: `Max positions (${caps.maxOpenPositions}) reached` });
  } else {
    gates.push({ gateKey: "max_positions", passed: true, reason: `${openPositions.length}/${caps.maxOpenPositions} positions` });
  }

  // Gate 5: same-direction duplicate check (its own rule), then max per symbol
  const symbolPositions = openPositions.filter(p => p.symbol === symbol).length;
  const sameDirectionExists = openPositions.some(p => p.symbol === symbol && p.direction === direction);
  if (sameDirectionExists && !config.allowSameDirectionStacking) {
    gates.push({ gateKey: "per_symbol", passed: false, reason: `Already ${direction} on ${symbol} — no duplicate (enable stacking to allow)` });
  } else if (symbolPositions >= caps.maxPerSymbol) {
    gates.push({ gateKey: "per_symbol", passed: false, reason: `Max ${caps.maxPerSymbol} positions for ${symbol} reached` });
  } else {
    gates.push({ gateKey: "per_symbol", passed: true, reason: `${symbolPositions}/${caps.maxPerSymbol} for ${symbol}${sameDirectionExists ? " (stacking allowed)" : ""}` });
  }

  // Gate 6: Portfolio heat (actual risk per position)
  const balance = parseFloat(account.balance || "10000");
  let totalRiskDollars = 0;
  for (const p of openPositions) {
    const pEntry = parseFloat(p.entry_price || "0");
    const pSL = parseFloat(p.stop_loss || "0");
    const pSize = parseFloat(p.size || "0");
    const spec = SPECS[p.symbol] || SPECS["EUR/USD"];
    if (pSL > 0 && pEntry > 0) {
      // Actual risk in USD = |entry - SL| * lotUnits * size * quoteToUSD
      const quoteToUSD = getQuoteToUSDRate(p.symbol, rateMap);
      const riskPerUnit = Math.abs(pEntry - pSL) * spec.lotUnits * pSize * quoteToUSD;
      totalRiskDollars += riskPerUnit;
    } else {
      // Fallback: assume configured risk% if SL is missing (step 14: the one
      // risk owner — 0.5% under fill-time sizing, never a separate 1%).
      totalRiskDollars += balance * (effectiveRiskPercent(resolveSimplification((config as any).__rawConfigJson), config.riskPerTrade) / 100);
    }
  }
  const totalRiskPercent = balance > 0 ? (totalRiskDollars / balance) * 100 : 0;
  if (totalRiskPercent >= config.portfolioHeat) {
    gates.push({ gateKey: "portfolio_heat", passed: false, reason: `Portfolio heat ${totalRiskPercent.toFixed(1)}% >= ${config.portfolioHeat}% limit` });
  } else {
    gates.push({ gateKey: "portfolio_heat", passed: true, reason: `Portfolio heat ${totalRiskPercent.toFixed(1)}%` });
  }

  // Gate 7: Daily loss limit
  // Consolidation: When prop firm gate is active, it already enforces stricter daily loss
  // thresholds with graduated severity. Skip redundant check.
  if (propFirmActive) {
    gates.push({ gateKey: "daily_loss", passed: true, reason: `Daily loss delegated to prop firm gate (stricter thresholds)` });
  } else {
    const todayStr = new Date().toISOString().slice(0, 10);
    const dailyPnlBase = parseFloat(account.daily_pnl_base || account.balance || "10000");
    const actualBase = account.daily_pnl_base_date === todayStr ? dailyPnlBase : balance;
    const dailyLoss = actualBase - balance;
    const dailyLossPercent = actualBase > 0 ? (dailyLoss / actualBase) * 100 : 0;
    if (dailyLossPercent >= config.maxDailyLoss) {
      gates.push({ gateKey: "daily_loss", passed: false, reason: `Daily loss ${dailyLossPercent.toFixed(1)}% >= ${config.maxDailyLoss}% limit` });
    } else {
      gates.push({ gateKey: "daily_loss", passed: true, reason: `Daily loss ${dailyLossPercent.toFixed(1)}%` });
    }
  }

  // Gate 8: Max drawdown
  // Consolidation: When prop firm gate is active, it already enforces stricter drawdown
  // thresholds (trailing or fixed). Skip redundant check.
  if (propFirmActive) {
    gates.push({ gateKey: "drawdown", passed: true, reason: `Drawdown delegated to prop firm gate (stricter thresholds)` });
  } else {
    const peakBalance = parseFloat(account.peak_balance || account.balance || "10000");
    const drawdownPercent = peakBalance > 0 ? ((peakBalance - balance) / peakBalance) * 100 : 0;
    if (drawdownPercent >= config.maxDrawdown) {
      gates.push({ gateKey: "drawdown", passed: false, reason: `Drawdown ${drawdownPercent.toFixed(1)}% >= ${config.maxDrawdown}% limit` });
    } else {
      gates.push({ gateKey: "drawdown", passed: true, reason: `Drawdown ${drawdownPercent.toFixed(1)}%` });
    }
  }

  // Gate 9b: SMT Opposite Veto — block trades where SMT divergence opposes signal direction
  if (config.smtOppositeVeto !== false) {
    const smtFactor = analysis.factors?.find((f: any) => f.name === "SMT Divergence");
    if (smtFactor && smtFactor.detail && smtFactor.detail.includes("opposite to signal direction")) {
      gates.push({ gateKey: "smt", passed: false, reason: `SMT divergence opposite — vetoed` });
    } else {
      gates.push({ gateKey: "smt", passed: true, reason: `SMT veto: no opposition detected` });
    }
  }

  // Gate 10: Min R:R (spread + commission adjusted)
  // Subtract typical spread cost AND estimated commission cost from reward to get effective R:R.
  if (analysis.stopLoss && analysis.takeProfit) {
    const risk = Math.abs(analysis.lastPrice - analysis.stopLoss);
    const rawReward = Math.abs(analysis.takeProfit - analysis.lastPrice);
    const pairSpec = SPECS[symbol] || SPECS["EUR/USD"];
    const spreadCostInPrice = (pairSpec.typicalSpread ?? 1) * pairSpec.pipSize;
    // Estimate commission cost in price terms: commissionPerLot / (lotUnits * quoteToUSD)
    // This converts the dollar commission into price-movement equivalent
    const quoteToUSD = getQuoteToUSDRate(symbol, rateMap);
    const avgCommPerLot = (config as any)._avgCommissionPerLot ?? 0;
    const commCostInPrice = avgCommPerLot > 0 ? avgCommPerLot / (pairSpec.lotUnits * quoteToUSD) : 0;
    const totalCostInPrice = spreadCostInPrice + commCostInPrice;
    const effectiveReward = Math.max(0, rawReward - totalCostInPrice);
    const rawRR = risk > 0 ? rawReward / risk : 0;
    const effectiveRR = risk > 0 ? effectiveReward / risk : 0;
    const costDetail = avgCommPerLot > 0 ? `spread ${pairSpec.typicalSpread}p + comm $${avgCommPerLot.toFixed(1)}/lot` : `spread ${pairSpec.typicalSpread}p`;
    if (effectiveRR < config.minRiskReward) {
      gates.push({ gateId: "rr_legacy", passed: false, reason: `R:R ${rawRR.toFixed(2)} raw, ${effectiveRR.toFixed(2)} effective (${costDetail}) < ${config.minRiskReward} min` });
    } else {
      gates.push({ gateId: "rr_legacy", passed: true, reason: `R:R ${effectiveRR.toFixed(2)} effective (${rawRR.toFixed(2)} raw, ${costDetail})` });
    }
  } else {
    gates.push({ gateId: "rr_legacy", passed: false, reason: "No valid SL/TP for R:R check" });
  }

  // Gate 11: Opening Range — wait for completion (Fix #12: use interval-aware candle time)
  if (config.openingRange?.enabled && config.openingRange?.waitForCompletion) {
    const nyNow = toNYTime(new Date());
    const hoursSinceMidnight = nyNow.t; // NY local hours since midnight
    const candleCount = config.openingRange.candleCount || 24;
    // Convert candle count to hours based on entry timeframe
    const tfHours: Record<string, number> = { "1m": 1/60, "5m": 5/60, "15m": 0.25, "15min": 0.25, "30m": 0.5, "1h": 1, "4h": 4, "1d": 24 };
    const hoursPerCandle = tfHours[config.entryTimeframe] || 1;
    const requiredHours = candleCount * hoursPerCandle;
    if (hoursSinceMidnight < requiredHours) {
      gates.push({ gateKey: "opening_range", passed: false, reason: `OR not complete: ${hoursSinceMidnight.toFixed(1)}/${requiredHours.toFixed(1)}h elapsed` });
    } else {
      gates.push({ gateKey: "opening_range", passed: true, reason: `OR complete: ${requiredHours}h elapsed` });
    }
  }

  // Gate 12: Kill Zone Only
  if (config.killZoneOnly) {
    // Consolidation: ICT Kill Zone subsumes this gate when active (it has more granular windows).
    // Only apply legacy kill zone check when ICT KZ is disabled.
    const ictKZActive = config.ictKillZoneEnabled && config.ictKillZoneGateMode !== "off";
    if (ictKZActive) {
      gates.push({ gateKey: "kill_zone", passed: true, reason: `Kill zone delegated to ICT KZ (mode=${config.ictKillZoneGateMode})` });
    } else {
      const assetProfile = getAssetProfile(symbol);
      if (!assetProfile.skipSessionGate) {
        const sess = analysis.cachedSession || detectSession(config);
        if (!sess.isKillZone) {
          gates.push({ gateKey: "kill_zone", passed: false, reason: `Kill Zone Only: ${sess.name} session not in kill zone` });
        } else {
          gates.push({ gateKey: "kill_zone", passed: true, reason: `In ${sess.name} kill zone` });
        }
      } else {
        gates.push({ gateKey: "kill_zone", passed: true, reason: `Kill zone gate skipped for ${symbol} (crypto)` });
      }
    }
  }

  // Gates 13-15 derive cooldown, loss streak and daily loss from trade
  // history. History survives an account reset now (the ledger epoch separates
  // the periods), so these read only trades closed since the last reset —
  // otherwise a pre-reset losing streak would block the clean account.
  // ledger_reset_at is null until the first reset: no floor, as before.
  const historyFloor: string | null = account?.ledger_reset_at ?? null;
  const sinceReset = (q: any) => historyFloor ? q.gte("closed_at", historyFloor) : q;

  // Gate 13: Cooldown
  if (config.cooldownMinutes > 0) {
    const { data: recentTrades } = await sinceReset(supabase.from("paper_trade_history").select("closed_at")
      .eq("user_id", userId).eq("symbol", symbol)).order("closed_at", { ascending: false }).limit(1);
    if (recentTrades && recentTrades.length > 0) {
      const lastClose = new Date(recentTrades[0].closed_at).getTime();
      const elapsed = (Date.now() - lastClose) / 60000;
      if (elapsed < config.cooldownMinutes) {
        gates.push({ gateKey: "cooldown", passed: false, reason: `Cooldown: ${Math.ceil(config.cooldownMinutes - elapsed)}min remaining for ${symbol}` });
      } else {
        gates.push({ gateKey: "cooldown", passed: true, reason: `Cooldown passed (${Math.floor(elapsed)}min since last)` });
      }
    } else {
      gates.push({ gateKey: "cooldown", passed: true, reason: "No recent trades — cooldown OK" });
    }
  }

  // Gate 13b: Friday pre-close cutoff (Bot Config "No new trades before Friday close", 0 = off).
  // FX/metals only — crypto trades through the weekend. See _shared/fridayCutoff.ts.
  {
    const fridayCutoff = resolveFridayCutoffMinutes((config as any).fridayCutoffMinutes);
    if (fridayCutoff > 0) {
      const v = fridayCutoffGate(Date.now(), fridayCutoff, SPECS[symbol]?.type === "crypto");
      gates.push({ gateKey: "friday_cutoff", passed: v.pass, reason: v.reason });
    }
  }

  // Gate 14: Max Consecutive Losses (auto-reset after protection.consecutiveLossPauseHours, default 4)
  if (config.maxConsecutiveLosses > 0) {
    const { data: recentHistory } = await sinceReset(supabase.from("paper_trade_history").select("pnl, closed_at")
      .eq("user_id", userId)).order("closed_at", { ascending: false }).limit(config.maxConsecutiveLosses + 1);
    if (recentHistory && recentHistory.length > 0) {
      let consecutiveLosses = 0;
      for (const t of recentHistory) {
        if (parseFloat(t.pnl) < 0) consecutiveLosses++;
        else break;
      }
      if (consecutiveLosses >= config.maxConsecutiveLosses) {
        // Check if enough time has passed since the last loss to auto-reset (4 hours)
        const lastLossTime = new Date(recentHistory[0].closed_at).getTime();
        const hoursSinceLast = (Date.now() - lastLossTime) / (1000 * 60 * 60);
        const resetHours = Number((config as any).consecutiveLossPauseHours) > 0 ? Number((config as any).consecutiveLossPauseHours) : 4;
        if (hoursSinceLast >= resetHours) {
          gates.push({ gateKey: "consecutive_losses", passed: true, reason: `${consecutiveLosses} consecutive losses but auto-reset after ${resetHours}h cooldown (${Math.floor(hoursSinceLast)}h elapsed)` });
        } else {
          const remaining = Math.ceil((resetHours - hoursSinceLast) * 60);
          gates.push({ gateKey: "consecutive_losses", passed: false, reason: `${consecutiveLosses} consecutive losses >= ${config.maxConsecutiveLosses} limit — auto-resets in ${remaining}min` });
        }
      } else {
        gates.push({ gateKey: "consecutive_losses", passed: true, reason: `${consecutiveLosses} consecutive losses` });
      }
    } else {
      gates.push({ gateKey: "consecutive_losses", passed: true, reason: "No trade history for consecutive loss check" });
    }
  }

  // Gate 15: Dollar-based daily loss (net P&L)
  if (config.protectionMaxDailyLossDollar > 0) {
    const todayStr = new Date().toISOString().slice(0, 10);
    const { data: todayTrades } = await sinceReset(supabase.from("paper_trade_history").select("pnl")
      .eq("user_id", userId).gte("closed_at", todayStr));
    const trades = todayTrades || [];
    const netPnl = trades.reduce((sum: number, t: any) => sum + parseFloat(t.pnl || "0"), 0);
    const grossLoss = trades.reduce((sum: number, t: any) => sum + Math.min(0, parseFloat(t.pnl || "0")), 0);
    const netLoss = Math.min(0, netPnl); // only trigger if net negative
    if (Math.abs(netLoss) >= config.protectionMaxDailyLossDollar) {
      gates.push({ gateKey: "daily_dollar_loss", passed: false, reason: `Daily net P&L -$${Math.abs(netLoss).toFixed(2)} >= $${config.protectionMaxDailyLossDollar} limit (gross loss: $${Math.abs(grossLoss).toFixed(2)})` });
    } else {
      gates.push({ gateKey: "daily_dollar_loss", passed: true, reason: `Daily net P&L $${netPnl >= 0 ? '+' : ''}${netPnl.toFixed(2)} (gross loss: $${Math.abs(grossLoss).toFixed(2)})` });
    }
  }

  // Gate 16: News Event Filter — block trades near high-impact economic events
  if (config.newsFilterEnabled) {
    try {
      const supabaseUrl = Deno.env.get("SUPABASE_URL");
      const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
      if (supabaseUrl && serviceKey) {
        const newsRes = await fetch(`${supabaseUrl}/functions/v1/fundamentals`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${serviceKey}`,
          },
          body: JSON.stringify({
            action: "high_impact_check",
            pair: symbol,
            withinMinutes: config.newsFilterPauseMinutes || 30,
          }),
        });
        if (newsRes.ok) {
          const newsData: any = await newsRes.json();
          if (newsData.hasHighImpact) {
            const eventNames = (newsData.events || []).map((e: any) => e.name || e.title || "event").join(", ");
            gates.push({ gateId: "news_event", passed: false, reason: `News filter: high-impact event within ${config.newsFilterPauseMinutes}min — ${eventNames}` });
          } else {
            gates.push({ gateId: "news_event", passed: true, reason: `No high-impact news within ${config.newsFilterPauseMinutes}min for ${symbol}` });
          }
        } else {
          // Don't block trades if the news API is temporarily unavailable
          gates.push({ gateId: "news_event", passed: true, reason: "News filter: API unavailable — skipped" });
        }
      } else {
        gates.push({ gateId: "news_event", passed: true, reason: "News filter: env not configured — skipped" });
      }
    } catch (e: any) {
      console.warn(`News filter error for ${symbol}: ${e?.message}`);
      gates.push({ gateId: "news_event", passed: true, reason: `News filter error: ${e?.message} — skipped` });
    }
  }

  // Gate 17: FOTSI Overbought/Oversold — softened from hard veto to heavy score penalty.
  // Rationale: A structurally perfect setup (BOS + OB + FVG + sweep) should be able to override
  // a lagging TSI reading. But a marginal setup won't pass the min confluence threshold after penalty.
  // BUY penalized if base TSI > +50 (buying overbought currency)
  // SELL penalized if base TSI < -50 (selling oversold currency)
  {
    const fotsi = (config as any)._fotsiResult as FOTSIResult | null;
    if (fotsi && config.useFOTSI !== false) {
      const currencies = parsePairCurrencies(symbol);
      if (currencies) {
        const [base, quote] = currencies;
        const dir = direction === "long" ? "BUY" : "SELL";
        const veto = checkOverboughtOversoldVeto(
          base, quote, dir as "BUY" | "SELL",
          fotsi.strengths, fotsi.series,
        );
        if (veto.vetoed) {
          // Softened to a warning: the gate passes and records the veto reason.
          gates.push({ gateKey: "fotsi", passed: true, reason: `FOTSI WARNING (recorded, not blocking): ${veto.reason}` });
        } else {
          gates.push({ gateKey: "fotsi", passed: true, reason: veto.reason });
        }
      } else {
        gates.push({ gateKey: "fotsi", passed: true, reason: "FOTSI Gate: non-forex pair — skipped" });
      }
    } else {
      gates.push({ gateKey: "fotsi", passed: true, reason: "FOTSI Gate: data unavailable — skipped" });
    }
  }

  // Gate 18: ATR Volatility Filter (H2)
  // Blocks trades when ATR is outside the configured min/max range.
  if (config.atrFilterEnabled) {
    const spec = SPECS[symbol] || SPECS["EUR/USD"];
    // `analysis._candles` has never existed either, so this fell through to
    // calculateATR([], 14), which returns 0 for any array shorter than 15 —
    // meaning this gate blocked every trade whenever atrFilterMin was set.
    const atrValue = (config as any).atrDerivedFloorsEnabled === true
      ? (analysis.atrValue ?? 0) : 0;
    const atrPips = atrValue / spec.pipSize;
    const minPips = typeof config.atrFilterMin === "number" ? config.atrFilterMin : 0;
    const maxPips = typeof config.atrFilterMax === "number" ? config.atrFilterMax : 0;
    if (minPips > 0 && atrPips < minPips) {
      gates.push({ gateKey: "atr_range", passed: false, reason: `ATR ${atrPips.toFixed(1)} pips below minimum ${minPips}` });
    } else if (maxPips > 0 && atrPips > maxPips) {
      gates.push({ gateKey: "atr_range", passed: false, reason: `ATR ${atrPips.toFixed(1)} pips above maximum ${maxPips}` });
    } else {
      gates.push({ gateKey: "atr_range", passed: true, reason: `ATR ${atrPips.toFixed(1)} pips within range` });
    }
  }

  // Gate 22: Correlation Filter — block self-cancelling hedges; cap same-direction stacking
  // Uses the numeric correlation matrix (STATIC_CORRELATIONS in portfolioCorrelation.ts).
  // A position counts as "correlated" when |raw correlation| >= maxCorrelation threshold,
  // regardless of direction:
  //   - Effective correlation > +threshold  → doubling (same bet twice) — allowed, but
  //     counted toward maxCorrelatedPositions to cap concentration.
  //   - Effective correlation < −threshold  → hedge (bets cancel; wastes spread/margin)
  //     — always blocked, regardless of the cap.
  // Currency decomposition + SMT_PAIRS retained as belt-and-suspenders for pairs
  // that are absent from the matrix.
  // Config: correlationFilterEnabled, maxCorrelation (0-1 threshold), maxCorrelatedPositions
  if ((config as any).correlationFilterEnabled) {
    const maxCorrelatedPos = Number((config as any).maxCorrelatedPositions) || 1;
    const threshold = Number((config as any).maxCorrelation) || 0.8;
    const newPairCurrencies = parsePairCurrencies(symbol);
    const smtPair = SMT_PAIRS[symbol];

    type Hit = { detail: string; kind: "doubling" | "hedge"; effCorr: number };
    const hits: Hit[] = [];

    for (const pos of openPositions) {
      if (pos.symbol === symbol) continue; // same-symbol handled by Gate 5
      const posDir = pos.direction;

      // Numeric correlation from static matrix (returns 0 if pair unknown)
      const rawCorr = getCorrelation(symbol, pos.symbol);
      const effCorr = getDirectionalCorrelation(
        { symbol, direction },
        { symbol: pos.symbol, direction: posDir },
      );

      let matched = false;
      if (Math.abs(rawCorr) >= threshold) {
        if (effCorr >= threshold) {
          hits.push({
            kind: "doubling",
            effCorr,
            detail: `${pos.symbol} ${posDir} (raw ρ=${rawCorr.toFixed(2)}, eff=${(effCorr * 100).toFixed(0)}%) — doubling`,
          });
          matched = true;
        } else if (effCorr <= -threshold) {
          hits.push({
            kind: "hedge",
            effCorr,
            detail: `${pos.symbol} ${posDir} (raw ρ=${rawCorr.toFixed(2)}, eff=${(effCorr * 100).toFixed(0)}%) — hedge conflict`,
          });
          matched = true;
        }
      }

      // Fallback 1: SMT pair (positive-correlation proxy for pairs the matrix may miss)
      if (!matched && smtPair && pos.symbol === smtPair) {
        hits.push({
          kind: posDir === direction ? "doubling" : "hedge",
          effCorr: posDir === direction ? 0.85 : -0.85,
          detail: `${pos.symbol} ${posDir} — SMT pair ${posDir === direction ? "doubling" : "hedge"}`,
        });
        matched = true;
      }

      // Fallback 2: currency decomposition — full opposite exposure on same two currencies
      if (!matched && newPairCurrencies) {
        const posCurrencies = parsePairCurrencies(pos.symbol);
        if (posCurrencies) {
          const [nb, nq] = newPairCurrencies;
          const [pb, pq] = posCurrencies;
          const newBuying = direction === "long" ? nb : nq;
          const newSelling = direction === "long" ? nq : nb;
          const posBuying = posDir === "long" ? pb : pq;
          const posSelling = posDir === "long" ? pq : pb;
          if (newBuying === posSelling && newSelling === posBuying) {
            hits.push({
              kind: "hedge",
              effCorr: -1,
              detail: `${pos.symbol} ${posDir} — perfect currency hedge on ${newBuying}/${newSelling}`,
            });
          } else if (newBuying === posBuying && newSelling === posSelling) {
            hits.push({
              kind: "doubling",
              effCorr: 1,
              detail: `${pos.symbol} ${posDir} — identical currency exposure`,
            });
          }
        }
      }
    }

    const hedgeHits = hits.filter(h => h.kind === "hedge");
    const doublingHits = hits.filter(h => h.kind === "doubling");

    if (hedgeHits.length > 0) {
      // Hedges bet against yourself on correlated pairs — always block, regardless of cap.
      gates.push({ gateKey: "correlation",
        passed: false,
        reason: `Hedge conflict on correlated pair(s) blocked (threshold ${threshold}): ${hedgeHits.map(h => h.detail).join("; ")}`,
      });
    } else if (doublingHits.length >= maxCorrelatedPos) {
      // Same-direction correlated exposure exceeds the concentration cap.
      gates.push({ gateKey: "correlation",
        passed: false,
        reason: `Correlated same-direction cap hit (threshold ${threshold}): ${doublingHits.length}/${maxCorrelatedPos} — ${doublingHits.map(h => h.detail).join("; ")}`,
      });
    } else if (doublingHits.length > 0) {
      gates.push({ gateKey: "correlation",
        passed: true,
        reason: `Correlated same-direction positions: ${doublingHits.length}/${maxCorrelatedPos} — ${doublingHits.map(h => h.detail).join("; ")}`,
      });
    } else {
      gates.push({ gateKey: "correlation", passed: true, reason: `No correlated conflicts (threshold ${threshold})` });
    }
  }

  // Gate 20: Regime Alignment — subsumed by Direction Verdict (Gate 1) when active.
  // When verdict is available, regime check is already incorporated into the verdict's
  // confidence calculation and veto logic. Gate always passes to avoid double-blocking.
  if (directionVerdict) {
    gates.push({ gateKey: "regime", passed: true, reason: `Regime gate: subsumed by Direction Verdict (regime context: ${directionVerdict.sources.find(s => s.name === "regime")?.detail || "N/A"})` });
  } else if (analysis.regimeGate) {
    const rg = analysis.regimeGate;
    if (!rg.passed) {
      gates.push({ gateKey: "regime", passed: false, reason: rg.reason });
    } else {
      gates.push({ gateKey: "regime", passed: true, reason: rg.reason || "Regime gate: OK" });
    }
  }

  // Gate 21: Spread Quality (INFO-ONLY — never rejects, uses indicative market data)
  // Real spread check happens at execution time via broker API.
  if (analysis.spreadGate) {
    gates.push({ gateKey: "spread_info", passed: true, reason: `[Info] ${analysis.spreadGate.reason || "Spread data unavailable"}` });
  }

  return gates;
}

// ─── Main Handler ───────────────────────────────────────────────────────────
//
// Guarded so this module can be IMPORTED by an offline research harness to
// call `runSafetyGates` with the exact production implementation instead of a
// hand-rewritten copy. Supabase Edge Functions execute index.ts as the entry
// module, so `import.meta.main` is true in deployment and the server starts
// exactly as before. Behaviour under deployment is unchanged.
if (import.meta.main) Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

    const authHeader = req.headers.get("Authorization");
    let userId: string | null = null;

    if (authHeader?.startsWith("Bearer ")) {
      const token = authHeader.replace("Bearer ", "");
      // Skip if it's just the anon key (no user session)
      if (token !== Deno.env.get("SUPABASE_ANON_KEY")) {
        const userClient = createClient(supabaseUrl, Deno.env.get("SUPABASE_ANON_KEY")!, {
          global: { headers: { Authorization: authHeader } },
        });
        const { data, error } = await userClient.auth.getClaims(token);
        if (!error && data?.claims?.sub) {
          userId = data.claims.sub as string;
        }
      }
    }

    const body = await req.json().catch(() => ({}));
    const action = body.action || "scan";
    const adminClient = createClient(supabaseUrl, supabaseKey);

    if (action === "scan_logs") {
      if (!userId) return respond({ error: "Unauthorized" }, 401);
      const { data } = await adminClient.from("scan_logs").select("*")
        .eq("user_id", userId).order("scanned_at", { ascending: false }).limit(20);
      return respond(data || []);
    }

    if (action === "manual_scan") {
      if (!userId) return respond({ error: "Unauthorized" }, 401);
      EdgeRuntime.waitUntil(
        runScanForUser(adminClient, userId, { isManualScan: true })
          .catch((e: any) => console.error("[manual_scan] background error", e))
      );
      return respond({ started: true, message: "Scan started" });
    }

    // ── Pending Orders: Get all pending orders (active + resolved) ──
    if (action === "pending_orders") {
      if (!userId) return respond({ error: "Unauthorized" }, 401);
      const statusFilter = body.status || "all";
      let query = adminClient.from("pending_orders").select("*")
        .eq("user_id", userId).eq("bot_id", BOT_ID);
      if (statusFilter !== "all") {
        query = query.eq("status", statusFilter);
      }
      const { data } = await query.order("placed_at", { ascending: false }).limit(100);
      return respond(data || []);
    }

    // ── Pending Orders: Get only active pending orders ──
    if (action === "active_pending") {
      if (!userId) return respond({ error: "Unauthorized" }, 401);
      // Includes awaiting_confirmation. This selected `status = "pending"`
      // only, so an order that had touched its zone vanished from the panel
      // for exactly the stage worth watching — the Hunting section rendered
      // from this list and could never populate. Read-only; no lifecycle
      // behaviour depends on it.
      const { data } = await adminClient.from("pending_orders").select("*")
        .eq("user_id", userId).eq("bot_id", BOT_ID).in("status", ["pending", "awaiting_confirmation"])
        .order("placed_at", { ascending: false });
      return respond(data || []);
    }

    // ── Pending Orders: Cancel a pending order ──
    if (action === "cancel_pending") {
      if (!userId) return respond({ error: "Unauthorized" }, 401);
      const orderId = body.orderId;
      if (!orderId) return respond({ error: "Missing orderId" }, 400);
      const { error: updateErr } = await adminClient.from("pending_orders").update({
        status: "cancelled",
        cancel_reason: "Manually cancelled by user",
        resolved_at: new Date().toISOString(),
      }).eq("order_id", orderId).eq("user_id", userId).eq("status", "pending");
      if (updateErr) return respond({ error: updateErr.message }, 500);
      return respond({ success: true });
    }

    if (action === "manage") {
      const { data: allAccounts } = await adminClient.from("paper_accounts").select("*")
        .eq("is_running", true).eq("kill_switch_active", false);
      const accounts = (allAccounts || []).filter((a: any) => !a.bot_id || a.bot_id === BOT_ID);
      if (!accounts || accounts.length === 0) return respond({ message: "No active accounts", managed: 0 });
      const results = [];
      for (const account of accounts) {
        try {
          const result = await runScanForUser(adminClient, account.user_id, { isManagementOnly: true });
          results.push({ userId: account.user_id, ...result });
        } catch (e: any) {
          results.push({ userId: account.user_id, error: e.message });
        }
      }
      return respond({ managed: results.length, results });
    }

     if (action === "scan" || action === "cron") {
      const { data: allAccounts } = await adminClient.from("paper_accounts").select("*")
        .eq("is_running", true).eq("kill_switch_active", false);
      // Filter to SMC bot accounts only (or legacy accounts without bot_id)
      const accounts = (allAccounts || []).filter((a: any) => !a.bot_id || a.bot_id === BOT_ID);
      if (!accounts || accounts.length === 0) return respond({ message: "No active accounts", scanned: 0 });
      // Run scans in the background via waitUntil so the HTTP request can return
      // immediately. Without this, the cron caller's request timeout (~150s) was
      // killing the function mid-scan, leaving no scan_logs row written.
      EdgeRuntime.waitUntil((async () => {
        for (const account of accounts) {
          try {
            await runScanForUser(adminClient, account.user_id);
          } catch (e: any) {
            console.error(`[scan] background error for ${account.user_id}:`, e?.message || e);
          }
        }
      })());
      return respond({ started: true, accounts: accounts.length, message: "Scan started in background" });
    }

    console.warn("[bot-scanner] Unknown action received:", JSON.stringify(body));
    return respond({ error: "Unknown action", received: action, bodyKeys: Object.keys(body || {}) }, 400);
  } catch (error: any) {
    return new Response(JSON.stringify({ error: error.message }), {
      status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});

export async function runScanForUser(supabase: any, userId: string, opts?: { isManualScan?: boolean; isManagementOnly?: boolean }) {
  const specCache: Record<string, { minVolume: number; maxVolume: number; volumeStep: number }> = {};
  const balanceCache: Record<string, number> = {};
  const brokerHealthMap: Record<string, BrokerHealth> = {}; // Circuit breaker state per connection (in-memory, resets each invocation)
  const MAX_BROKER_RISK_PERCENT = 5; // hard safety cap per broker per trade
  const scanCycleId = crypto.randomUUID();

  // ── Data Cache: fetch candles once per (symbol, interval), reuse across game plan + scan loop ──
  const scanCache = createScanCache(fetchCandles);

  // ── Candidate C live shadow (_shared/shadowZoneMid.ts) ──
  // Env flag, default OFF. Off: nothing below runs — no query, no write.
  // The shadow reads candles with peek() only: never a provider call.
  const shadowMode = (() => {
    try { return parseShadowMode(Deno.env.get(SHADOW_ENV_VAR)); } catch { return "off" as const; }
  })();
  const shadowFetch = (sym: string, interval: string, _range?: string, _reason?: string) =>
    Promise.resolve(scanCache.peek(sym, interval) ?? []);
  const shadowIntents: ShadowIntent[] = [];

  // OBSERVATION ONLY. The wrapper records which call site asked for what and
  // whether the per-cycle cache already had it. It adds no fetch, removes none,
  // reorders none, and returns exactly what scanCache returns — the awaited
  // value and the rejection behaviour are unchanged.
  //
  // Hit/miss is read from scanCache's own counters around the call rather than
  // guessed, so an in-flight dedup counts as a hit exactly as the cache counts it.
  const _fetchLog: FetchRecord[] = [];
  const _mgmtStartedAt = Date.now();
  const cachedFetch = (sym: string, interval: string, range: string, reason: FetchReason = "untagged") => {
    const before = scanCache.stats();
    const t0 = Date.now();
    const p = scanCache.get(sym, interval, range);
    return p.then((candles) => {
      const after = scanCache.stats();
      _fetchLog.push({
        symbol: sym, interval, reason,
        cacheHit: after.hits > before.hits,
        bars: candles.length, ms: Date.now() - t0,
      });
      return candles;
    });
  };

  // ── Scan overlap lock (90s lease) ──
  // Prevents two cron invocations from racing — second cycle would otherwise see the first's
  // in-flight trades as orphans or double-process the same signals.
  // Management-only runs skip the lock entirely — they're lightweight and shouldn't block scans.
  //
  // For manual scans: force-clear any stale lock first. The user explicitly clicked
  // "Scan Now" — they should never be blocked by a lock left behind by a crashed cron scan.
  if (!opts?.isManagementOnly) {
  if (opts?.isManualScan) {
    await supabase
      .from("paper_accounts")
      .update({ scan_lock_until: null })
      .eq("user_id", userId);
    console.log(`[scan-lock] manual scan — cleared any existing lock for ${userId}`);
  }

  const lockHorizon = new Date(Date.now() + 90_000).toISOString();
  const nowIso = new Date().toISOString();
  const { data: lockRows, error: lockErr } = await supabase
    .from("paper_accounts")
    .update({ scan_lock_until: lockHorizon })
    .eq("user_id", userId)
    .or(`scan_lock_until.is.null,scan_lock_until.lt.${nowIso}`)
    .select("user_id");
  if (lockErr) console.warn(`[scan-lock] update error for ${userId}: ${lockErr.message}`);
  if (!lockRows || lockRows.length === 0) {
    console.log(`[scan-lock] skipped — overlap detected for user ${userId}`);
    return { pairsScanned: 0, signalsFound: 0, tradesPlaced: 0, skippedReason: "overlap", scanCycleId };
  }
  } // end scan-lock block (skipped for management-only)

  let account: any = null;
  try {
  const config = await loadConfig(supabase, userId);

  // ── Config versioning ──
  // bot_configs is a single MUTABLE row carrying only `updated_at`. In the
  // universe audit 11 of 35 live orders could not be attributed to a config
  // because no history existed. Hash the resolved config and record the body
  // the first time each hash is seen. Orders placed before step 15 carry this
  // 16-hex hash and resolve here; since step 15 new orders carry the canonical
  // bot_configs.config_version and resolve via bot_config_change_log.next_hash.
  // Observational; failures never block a scan.
  const _configHash = configHash(config);
  try {
    await supabase.from("bot_config_history").upsert({
      user_id: userId, bot_id: BOT_ID, config_hash: _configHash,
      config_json: config as unknown as Record<string, unknown>,
    }, { onConflict: "bot_id,config_hash", ignoreDuplicates: true });
  } catch (e: any) {
    console.warn(`[config-history] write failed (non-blocking): ${e?.message}`);
  }

  // ── Scan Interval Gate ──
  // Skip this scan if not enough time has elapsed since the last scan.
  // Manual scans and management-only runs always bypass this gate.
  // ── Scan interval, resolved the way STYLE_OVERRIDES will resolve it ──
  //
  // This read `config.scanIntervalMinutes` directly, and STYLE_OVERRIDES runs
  // forty lines BELOW — so the gate saw the pre-style value every time.
  // swing_trader declares 60 and got 15 (the mapper default), scanning four
  // times more often than the style intends, against Daily structure that
  // changes far more slowly. It also multiplies provider calls on a credit
  // budget that has been observed refusing 200-440 fetches per cycle.
  //
  // scanIntervalMinutes is NOT in userProtectedFields, so the style value
  // always wins in the loop below. Resolve it the same way here rather than
  // reordering a block that other things depend on.
  //
  // Step 14: with simplification.styleOverridesMode "off" the style writes
  // nothing — the interval is the stored entry.scanIntervalMinutes.
  // CLOSE_BASED_BREAKS: set the break rule before ANY structure read this scan (management,
  // pending-order confirmation, thesis checks run before the pair loop). Re-set per pair below.
  setBreakDetectionMode(resolveBreakDetectionMode((config as any).closeBasedBreaks));
  // IMPULSE_STRETCH: strict impulse origin (default on). Re-set per pair below.
  setImpulseOriginFallback(resolveImpulseOriginFallback((config as any).strictImpulseOrigin));
  const styleOverridesMode = resolveSimplification((config as any).__rawConfigJson).styleOverridesMode;
  const _intervalStyle = config.tradingStyle?.mode || "day_trader";
  const intervalMinutes = styleOverridesMode === "off"
    ? (config.scanIntervalMinutes ?? 15)
    : ((STYLE_OVERRIDES as any)[_intervalStyle]?.scanIntervalMinutes ?? config.scanIntervalMinutes ?? 15);
  // My Levels style (owner 2026-12-24): with My Levels Live on, the gate uses the interval set in Bot Config, not the style's.
  const gateMinutes = resolveMyLevelsLive((config as any).__rawConfigJson ?? null) ? (config.scanIntervalMinutes ?? 15) : intervalMinutes;
  if (!opts?.isManualScan && !opts?.isManagementOnly) {
    // IMPORTANT: management-only cycles (every 60s) and game-plan rows also write
    // scan_logs rows. If we take the newest row blindly, the elapsed time is always
    // ~1 min and every cron scan is skipped forever — the bot then only ever scans
    // when the user clicks "Scan Now". Only real scan rows count here.
    const { data: recentLogs } = await supabase
      .from("scan_logs")
      .select("created_at, details_json")
      .eq("user_id", userId)
      .eq("bot_id", BOT_ID)
      .order("created_at", { ascending: false })
      .limit(50);
    const isRealScan = (row: any) => {
      const d = row?.details_json;
      const type = Array.isArray(d) ? d[0]?.type : d?.type;
      return type !== "management_cycle" && type !== "game_plan";
    };
    const lastScan = (recentLogs || []).find(isRealScan);
    if (lastScan?.created_at) {
      const elapsedMs = Date.now() - new Date(lastScan.created_at).getTime();
      const elapsedMin = elapsedMs / 60_000;
      // 30 s of slack: the cron fires on the minute and the previous scan logged a few seconds after ITS start, so a strict
      // comparison skipped every other run (2026-12-24: 19:40:10 → 19:45:05 = 4.9 min, skipped; a 15-minute interval ran every 20).
      if (elapsedMin < gateMinutes - 0.5) {
        console.log(`[scan-interval] Skipping — only ${elapsedMin.toFixed(1)}min since last real scan (interval: ${gateMinutes}min)`);
        // Release the scan lock before returning
        await supabase.from("paper_accounts").update({ scan_lock_until: null }).eq("user_id", userId);
        return { pairsScanned: 0, signalsFound: 0, tradesPlaced: 0, skippedReason: `interval (${Math.ceil(gateMinutes - elapsedMin)}min remaining)`, scanCycleId };
      }
    }
  }


  // ── Resolve Trading Style ──
  const resolvedStyle = config.tradingStyle?.mode || "day_trader";

  // Apply style overrides as DEFAULTS — user-explicit values always win.
  // The management fields (trailing, BE, partial, maxHold) may have been
  // explicitly set by the user to accommodate broker-specific conditions.
  // We only fill in style defaults for fields the user hasn't touched.
  //
  // Step 14: styleOverridesMode "off" skips this entirely — no value is
  // written by the style. The style remains the declared timeframe profile
  // (zone slots, direction engine), so the explicit timeframes are checked
  // against it and a disagreement is logged, never silently resolved.
  const confirmationTF = resolveConfirmationTimeframe(resolvedStyle, (config as any).confirmationTimeframe, styleOverridesMode);
  if (styleOverridesMode === "off") {
    const prof = STYLE_OVERRIDES[resolvedStyle] as any;
    const mismatch = prof ? [
      prof.entryTimeframe !== config.entryTimeframe ? `entryTimeframe ${config.entryTimeframe} vs profile ${prof.entryTimeframe}` : null,
      prof.htfTimeframe !== config.htfTimeframe ? `htfTimeframe ${config.htfTimeframe} vs profile ${prof.htfTimeframe}` : null,
      confirmationTF !== styleConfirmationTimeframe(resolvedStyle) ? `confirmationTimeframe ${confirmationTF} vs profile ${styleConfirmationTimeframe(resolvedStyle)}` : null,
    ].filter(Boolean) : [];
    (config as any).__styleOverridesMode = "off";
    (config as any).__timeframeProfileMismatch = mismatch.length ? mismatch : null;
    console.log(`[config] Style overrides OFF — every value from stored config (profile "${resolvedStyle}", entry ${config.entryTimeframe}, htf ${config.htfTimeframe}, confirm ${confirmationTF})`);
    if (mismatch.length) console.warn(`[config] explicit timeframes disagree with the "${resolvedStyle}" profile: ${mismatch.join("; ")}`);
  } else if (STYLE_OVERRIDES[resolvedStyle]) {
    const styleDefaults = STYLE_OVERRIDES[resolvedStyle];
    // These fields should NEVER be overwritten by style if the user set them:
    const userProtectedFields = new Set([
      // I2 Fix: tpRatio is user-tunable — don't silently overwrite with style default
      "tpRatio",
      // Management fields the user can tune per-broker:
      "trailingStopEnabled", "trailingStopPips", "trailingStopActivation",
      "breakEvenEnabled", "breakEvenPips", "breakEvenOffsetPips",
      "partialTPEnabled", "partialTPPercent", "partialTPLevel",
      "maxHoldHours",
      // Added 2026-09-11. Both are risk inputs the user states explicitly in a
      // written strategy, and both were being silently discarded: swing forces
      // riskPerTrade 1.5 and slBufferPips 5, so "1% risk, 10-15 pip buffer"
      // never reached the engine. An audit of all 124 UI config keys found
      // these among four fields whose inputs were decorative — the value shown
      // in the form was not the value traded.
      "riskPerTrade", "slBufferPips",
    ]);
    // I1 Fix: Track provenance of each config field for debugging and transparency.
    const styleApplied: string[] = [];
    const userKept: string[] = [];
    for (const [key, val] of Object.entries(styleDefaults)) {
      if (userProtectedFields.has(key)) {
        // Apply the style default only if the user never wrote this field.
        //
        // This compared the RESOLVED VALUE against DEFAULTS, which for a
        // boolean leaves only two reachable outcomes — !DEFAULTS, or the
        // style's value — and collapses them into one whenever the style wants
        // the opposite of the default:
        //
        //   breakEvenEnabled    DEFAULTS true,  scalper false -> only false
        //   partialTPEnabled    DEFAULTS true,  scalper false -> only false
        //   trailingStopEnabled DEFAULTS false, scalper false -> both, so fine
        //
        // The break-even toggle therefore could not be switched on for a
        // scalper at all. Measured over Era C: 2 activations in 59 trades while
        // the stored config read `true`, and both came via per-position
        // trade_overrides. Numbers had the milder version of the same problem —
        // maxHoldHours deliberately set to 0 was indistinguishable from unset,
        // so the style applied 4 while the config screen said "no limit".
        //
        // Presence in the stored JSON is the honest question.
        if (!isExplicitlySet((config as any).__rawConfigJson, key)) {
          (config as any)[key] = val;
          styleApplied.push(`${key}=${val}`);
        } else {
          // User explicitly set a different value — keep it
          userKept.push(`${key}=${(config as any)[key]} (style wanted ${val})`);
        }
      } else {
        // Non-protected fields (entryTimeframe, htfTimeframe, tpRatio, slBufferPips)
        // always come from the style
        (config as any)[key] = val;
        styleApplied.push(`${key}=${val}`);
      }
    }
    if (styleApplied.length > 0) console.log(`[config] Style "${resolvedStyle}" applied: ${styleApplied.join(", ")}`);
    // Not part of STYLE_OVERRIDES — zone-confirmation-scanner owns the decision
    // — but logged here so one line says which timeframes this style is running.
    console.log(`[config] Style "${resolvedStyle}" confirmation timeframe: ${STYLE_CONFIRMATION_TIMEFRAME[resolvedStyle as keyof typeof STYLE_CONFIRMATION_TIMEFRAME] ?? "15m"}`);
    if (userKept.length > 0) console.log(`[config] User-protected overrides kept: ${userKept.join(", ")}`);
  }

  // Day-of-week check — skip for crypto-only instrument lists.
  // FX special case: market reopens Sunday 17:00 ET (Sydney open). Treat that window as Monday for gating.
  const now = new Date();
  const nyNow = toNYTime(now);
  const nyHour = nyNow.t;
  const nyDay = nyNow.nyDay; // 0=Sun … 6=Sat — NY local day, NOT UTC day
  const isFxOpenSundayEvening = nyDay === 0 && nyHour >= 17;
  const effectiveDay = isFxOpenSundayEvening ? 1 : nyDay; // pretend Sunday-evening is Monday
  // ── Weekend crypto mode ──
  // FX is shut Fri 17:00 ET → Sun 17:00 ET. When enabled, keep scanning but only crypto.
  // The shared rule (sessions.isFxClosedAt): Fri 17:00 → Sun 17:00 ET, DST-aware.
  // It also gates open-position price refresh, management and breach checks below.
  const fxMarketClosed = isFxClosedAt(now.getTime());
  let weekendCryptoMode = false;
  if (fxMarketClosed && config.weekendCryptoEnabled !== false && !opts?.isManagementOnly) {
    // INTERSECTED with the configured instruments, not substituted for them.
    // This list used to be assigned over config.instruments wholesale, so
    // disabling an instrument held Monday to Friday and silently lapsed every
    // weekend — the config said one thing and the scanner did another for 48
    // hours at a time. Anything disabled stays disabled.
    const weekendCryptoList = ["BTC/USD", "ETH/USD"].filter(
      (s) => SPECS[s]?.type === "crypto" && SUPPORTED_SYMBOLS[s] &&
        config.instruments.includes(s),
    );
    if (weekendCryptoList.length > 0) {
      weekendCryptoMode = true;
      config.instruments = weekendCryptoList;
      console.log(`[scan ${scanCycleId}] Weekend crypto mode: FX closed — scanning [${weekendCryptoList.join(", ")}] only`);
    }
  }

  const hasCrypto = config.instruments.some((s: string) => SPECS[s]?.type === "crypto");
  const hasNonCrypto = config.instruments.some((s: string) => SPECS[s]?.type !== "crypto");
  if (!weekendCryptoMode && !config.enabledDays.includes(effectiveDay) && !hasCrypto && !opts?.isManagementOnly) {
    return { pairsScanned: 0, signalsFound: 0, tradesPlaced: 0, skippedReason: "Day not enabled", activeStyle: resolvedStyle };
  }

  // S3 Fix: Capture session ONCE per scan cycle. detectSession() is time-based,
  // so calling it multiple times during a long scan could return different results
  // if the scan crosses a session boundary. Cache it here and reuse everywhere.
  const session = detectSession(config);
  const normalizedSession = session.filterKey;
  // Freeze the session snapshot for this entire scan cycle
  const cachedSession = { ...session };
  // Session gate is now checked per-instrument inside the loop, not globally
  // Try to load bot-specific account first; fall back to legacy single-row if bot_id column doesn't exist yet
  {
    const { data: botAccount } = await supabase.from("paper_accounts").select("*").eq("user_id", userId).eq("bot_id", BOT_ID).maybeSingle();
    if (botAccount) {
      account = botAccount;
    } else {
      const { data: legacyAccount } = await supabase.from("paper_accounts").select("*").eq("user_id", userId).maybeSingle();
      account = legacyAccount;
    }
  }
  if (!account) return { error: "No paper account" };

  // Fetch Telegram chat IDs for notifications (supports both new array + legacy single)
  const { data: userSettings } = await supabase.from("user_settings").select("preferences_json").eq("user_id", userId).maybeSingle();
  const prefs = (userSettings?.preferences_json as any) || {};
  const telegramChatIds: string[] = (() => {
    const list = Array.isArray(prefs.telegramChatIds) ? prefs.telegramChatIds : [];
    const ids = list.map((c: any) => typeof c === "string" ? c : String(c?.id ?? "")).filter(Boolean);
    if (ids.length > 0) return ids;
    return prefs.telegramChatId ? [String(prefs.telegramChatId)] : [];
  })();

  // Notification category toggles — read from preferences_json.telegramNotifyCategories
  // Default: all enabled (undefined/missing = true)
  const notifyCategories: Record<string, boolean> = prefs.telegramNotifyCategories || {};
  const shouldNotify = (category: string): boolean => notifyCategories[category] !== false;

  const balance = parseFloat(account.balance || "10000");
  // `entries_locked` is the post-reset lock (migration 20261006040000): after
  // the $100k reset the account must not trade the old configuration, and the
  // app's Resume button only clears `is_paused`. Locked counts as paused for
  // every new-entry path (placement).
  //
  // Step 8 switches (config_json.simplification; absent = legacy behaviour).
  // DRY RUN: while entries are locked and dryRunWhenLocked is set, the full
  // pipeline runs and Route 2 orders are inserted flagged dry_run — they go
  // through the real dedupe / supersede / expiry / cancel / confirmation path
  // but are never filled into positions (hunt marks a hypothetical fill; the
  // database refuses any position or non-dry-run order while locked).
  const simp = resolveSimplification((config as any).__rawConfigJson);
  const dryRunActive = account.entries_locked === true && simp.dryRunWhenLocked;
  const isPaused = dryRunActive ? false : (account.is_paused || account.entries_locked === true);

  // ── Impulse-on-V3 ON (step 4b) ── inert unless structure_mode.mode = 'ON' AND config_json.structure.owner = 'v3'
  // (onMode.ts). One read of structure_mode per cycle when OFF; any error reads as OFF (never blocks the scan).
  let v3On: OnContext = { on: false, reason: "not loaded" };
  try {
    v3On = await loadOnContext(supabase, userId, BOT_ID, (config as any).__rawConfigJson ?? null, resolvedStyle, simp.styleOverridesMode);
  } catch (e: any) {
    v3On = { on: false, reason: `load error: ${e?.message ?? e}` };
  }
  const _v3TrendCache = new Map<string, Promise<"bull" | "bear" | null>>();
  const v3TrendFor = (symbol: string) => {
    if (!_v3TrendCache.has(symbol)) _v3TrendCache.set(symbol, v3TrendNow(supabase, symbol, V3_ENGINE_VERSION).catch(() => null));
    return _v3TrendCache.get(symbol)!;
  };

  // ── Breaker Live (Bot Config → "Breaker Live") ── inert unless config_json.strategy.breakerLiveEnabled === true.
  const brkLive = resolveBreakerLive((config as any).__rawConfigJson ?? null);
  // ── Scalper15 (Bot Config → "15m Impulse Scalper") ── inert unless config_json.strategy.scalper15Enabled === true.
  // Scalper style only: its Route 2 hunt confirms on 5m, which is what the strategy was specified (and backtested) with.
  const s15 = resolveScalper15((config as any).__rawConfigJson ?? null);
  const s15On = s15.enabled && resolvedStyle === "scalper";
  if (s15.enabled && !s15On) console.warn(`[scalper15] enabled but trading style is ${resolvedStyle} — Scalper15 runs on the scalper style only; not active`);

  // ── Compute average commission per lot across active broker connections ──
  // Used in R:R gating and lot sizing. Reads commission_per_lot (user-set) or detected_commission_per_lot (auto-learned).
  let avgCommissionPerLot = 0;
  if (account.execution_mode === "live") {
    const { data: commConns } = await supabase.from("broker_connections")
      .select("commission_per_lot, detected_commission_per_lot")
      .eq("user_id", userId).eq("is_active", true);
    if (commConns && commConns.length > 0) {
      let totalComm = 0;
      let count = 0;
      for (const c of commConns) {
        const userComm = parseFloat(c.commission_per_lot ?? "0");
        const detectedComm = parseFloat(c.detected_commission_per_lot ?? "0") * 2; // detected is per-side, double for round-trip
        const effective = userComm > 0 ? userComm : detectedComm;
        if (effective > 0) { totalComm += effective; count++; }
      }
      avgCommissionPerLot = count > 0 ? totalComm / count : 0;
      if (avgCommissionPerLot > 0) console.log(`[scan ${scanCycleId}] Avg commission: $${avgCommissionPerLot.toFixed(2)}/lot round-trip (from ${count} broker(s))`);
    }
  }
  (config as any)._avgCommissionPerLot = avgCommissionPerLot;

  // Load the user's active MetaAPI connection (used as primary candle source).
  // Prefer rows where account_id is a clean UUID (correctly formed; avoids broken duplicates).
  const { data: brokerConns } = await supabase.from("broker_connections")
    .select("id, api_key, account_id, symbol_suffix, symbol_overrides, created_at")
    .eq("user_id", userId).eq("broker_type", "metaapi").eq("is_active", true)
    .order("created_at", { ascending: false });
  _deepFxCandles.clear();   // per-scan: fxRealBars reads only this scan's fetches
  if (brokerConns && brokerConns.length > 0) {
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const picked = (brokerConns.find((r: any) => uuidRe.test(r.account_id)) || brokerConns[0]) as any;
    _scanBrokerConn = { ...picked, user_id: userId } as BrokerConn;
  } else {
    _scanBrokerConn = null;
  }
  console.log(`[scan ${scanCycleId}] Candle source: ${_scanBrokerConn ? "MetaAPI→TwelveData→Polygon" : "TwelveData→Polygon"}`);
  // Start tallying which feed actually serves each pair this cycle.
  beginScanSourceTally();
  resetThrottleStats(); // Reset rate-limit throttle counter for clean per-scan stats

  const { data: openPositions } = await supabase.from("paper_positions").select("*")
    .eq("user_id", userId).eq("position_status", "open");
  // Filter to only this bot's positions (bot_id column or legacy without it)
  let openPosArr = (openPositions || []).filter((p: any) => !p.bot_id || p.bot_id === BOT_ID);

  // ── Refresh current_price for all open positions before management ──
  // Without this, management reads stale entry-time prices and can't fire trailing/BE/TP logic.
  // Uses the same fetchCandles chain (MetaAPI→TwelveData→Polygon) as the rest of the scanner.
  //
  // FX closed: no refresh for FX positions — providers keep quoting after the
  // Friday close, and a weekend quote written here would drive the breach check
  // and the Step 13 equity. The stored price stays the last one taken while the
  // market was open; the first cycle after the Sunday open refreshes it.
  const refreshablePositions = fxMarketClosed
    ? openPosArr.filter((p: any) => SPECS[p.symbol]?.type === "crypto")
    : openPosArr;
  if (refreshablePositions.length > 0) {
    const posSymbols: string[] = Array.from(new Set(refreshablePositions.map((p: any) => p.symbol as string)));
    const livePriceMap: Record<string, number> = {};
    // Fetch a minimal 1-day candle for each symbol — last close = current price
    await Promise.all(posSymbols.map(async (sym: string) => {
      try {
        const candles = await cachedFetch(sym, "15m", "5d", "open_position_price_refresh");
        if (candles.length > 0) {
          livePriceMap[sym] = candles[candles.length - 1].close;
        }
      } catch {}
    }));
    let priceUpdates = 0;
    for (const pos of refreshablePositions) {
      const livePrice = livePriceMap[pos.symbol];
      if (livePrice !== undefined && livePrice.toString() !== pos.current_price) {
        await supabase.from("paper_positions").update({ current_price: livePrice.toString() }).eq("id", pos.id);
        pos.current_price = livePrice.toString(); // Also update in-memory so management sees fresh price
        priceUpdates++;
      }
    }
    if (priceUpdates > 0) {
      console.log(`[scan ${scanCycleId}] Refreshed current_price for ${priceUpdates}/${refreshablePositions.length} open positions (${posSymbols.length} symbols)`);
    }
  }

  // ── Active Trade Management: manage existing positions before scanning for new ones ──
  // Weekend guard: skip management for non-crypto positions when FX market is closed
  // FX closed: Saturday all day, Sunday before 17:00 ET, Friday after 17:00 ET
  // (fxMarketClosed computed earlier in this scan cycle)
  const fxPositions = openPosArr.filter((p: any) => SPECS[p.symbol]?.type !== "crypto");
  const cryptoPositions = openPosArr.filter((p: any) => SPECS[p.symbol]?.type === "crypto");
  // Only manage crypto positions during FX closed hours; manage all when FX is open
  const positionsToManage = fxMarketClosed ? cryptoPositions : openPosArr;
  if (fxMarketClosed && fxPositions.length > 0) {
    console.log(`[scan ${scanCycleId}] FX market closed — skipping management for ${fxPositions.length} FX position(s): ${fxPositions.map((p: any) => p.symbol).join(", ")}`);
  }
  let managementActions: ManagementAction[] = [];
  if (positionsToManage.length > 0) {
    try {
      managementActions = await manageOpenPositions(supabase, positionsToManage, config, scanCycleId, cachedFetch, detectSession);
      const activeActions = managementActions.filter(a => a.action !== "no_change");
      if (activeActions.length > 0) {
        console.log(`[scan ${scanCycleId}] Trade management: ${activeActions.length} actions taken on ${openPosArr.length} positions`);
        for (const a of activeActions) {
          console.log(`  [mgmt] ${a.symbol}: ${a.action} — ${a.reason}`);
        }
        // ── BROKER SYNC: Mirror SL changes to MetaAPI immediately ──
        // Without this, the Telegram fires but the broker SL stays stale until paper-trading cron picks it up.
        if (account.execution_mode === "live") {
          const slActions = activeActions.filter(a => a.newSL != null);
          if (slActions.length > 0) {
            const { data: liveConns } = await supabase.from("broker_connections")
              .select("*").eq("user_id", userId).in("broker_type", ["metaapi", "oanda"]).eq("is_active", true);
            if (liveConns && liveConns.length > 0) {
              for (const a of slActions) {
                const pos = openPosArr.find((p: any) => p.position_id === a.positionId);
                if (!pos) continue;
                const mirroredIds: string[] = Array.isArray(pos.mirrored_connection_ids) ? pos.mirrored_connection_ids : [];
                // B2 Fix: Skip SL modify when no mirrored_connection_ids instead of trying all connections.
                // Legacy positions without mirrored IDs should be managed conservatively to avoid
                // modifying SL on broker positions that were not opened by this scanner.
                if (mirroredIds.length === 0) {
                  console.warn(`[mgmt-broker] ${a.symbol} (${a.positionId}): no mirrored_connection_ids — skipping SL modify (B2 safety)`);
                  continue;
                }
                const connsToModify = liveConns.filter((c: any) => mirroredIds.includes(c.id));
                const tp = parseFloat(pos.take_profit || "0") || undefined;
                // Apply safety buffer (1 pip) to avoid premature stops from spread
                const spec = SPECS[a.symbol] || SPECS["EUR/USD"];
                const safetyBuffer = spec.pipSize;
                const adjustedSL = pos.direction === "long" ? a.newSL! - safetyBuffer : a.newSL! + safetyBuffer;
                for (const conn of connsToModify) {
                  try {
                    // ── OANDA: route through broker-execute modify_trade ──
                    if (conn.broker_type === "oanda") {
                      // First fetch open trades to find the matching OANDA trade ID
                      const tradesRes = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/broker-execute`, {
                        method: "POST",
                        headers: { "Content-Type": "application/json", Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}` },
                        body: JSON.stringify({ action: "open_trades", connectionId: conn.id }),
                      });
                      if (!tradesRes.ok) { console.warn(`[mgmt-broker] ${conn.display_name}: OANDA open_trades fetch failed ${tradesRes.status}`); continue; }
                      const oandaTrades: any[] = await tradesRes.json();
                      // Match by instrument (EUR_USD format) + direction
                      const oandaInstrument = a.symbol.replace("/", "_");
                      const oandaTrade = oandaTrades.find((t: any) => {
                        const instMatch = t.instrument === oandaInstrument ||
                          t.instrument?.replace("_", "").toUpperCase() === a.symbol.replace("/", "").toUpperCase();
                        const dirMatch = (parseFloat(t.currentUnits || t.initialUnits || "0") > 0 && pos.direction === "long") ||
                          (parseFloat(t.currentUnits || t.initialUnits || "0") < 0 && pos.direction === "short");
                        return instMatch && dirMatch;
                      });
                      if (!oandaTrade) { console.warn(`[mgmt-broker] ${conn.display_name}: OANDA trade not found for ${a.symbol} SL modify`); continue; }
                      // Route SL modification through broker-execute
                      const modRes = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/broker-execute`, {
                        method: "POST",
                        headers: { "Content-Type": "application/json", Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}` },
                        body: JSON.stringify({
                          action: "modify_trade",
                          connectionId: conn.id,
                          tradeId: oandaTrade.id,
                          stopLoss: adjustedSL,
                          ...(tp && tp > 0 ? { takeProfit: tp } : {}),
                          symbol: a.symbol,
                        }),
                      });
                      const modBody = await modRes.text();
                      if (modRes.ok && !modBody.includes('"error"')) {
                        console.log(`[mgmt-broker] ${conn.display_name}: OANDA SL modified to ${adjustedSL} for ${a.symbol} (${a.action})`);
                      } else {
                        console.warn(`[mgmt-broker] ${conn.display_name}: OANDA SL modify failed: ${modBody.slice(0, 300)}`);
                      }
                      continue;
                    }
                    // ── MetaAPI: direct API call ──
                    let authToken = conn.api_key;
                    let metaAccountId = conn.account_id;
                    if (metaAccountId.startsWith("eyJ") && /^[0-9a-f-]{36}$/.test(authToken)) {
                      authToken = conn.account_id;
                      metaAccountId = conn.api_key;
                    }
                    // Find broker position by comment tag
                    const { res: posRes, body: posBody } = await metaFetch(metaAccountId, authToken, (base) => `${base}/positions`);
                    if (!posRes.ok) { console.warn(`[mgmt-broker] ${conn.display_name}: positions fetch failed ${posRes.status}`); continue; }
                    const brokerPositions: any[] = JSON.parse(posBody);
                    const commentTag = `paper:${a.positionId}`;
                    const shortTag = commentTag.slice(0, 28);
                    let brokerPos = brokerPositions.find((p: any) =>
                      p.comment && (p.comment.includes(commentTag) || p.comment.startsWith(shortTag))
                    );
                    // B1 Fix: Removed symbol+direction fallback — it could match the wrong position
                    // when multiple positions exist for the same symbol+direction.
                    // Now only matches by comment tag. If comment was truncated by broker, skip.
                    if (!brokerPos) {
                      console.warn(`[mgmt-broker] ${conn.display_name}: No comment-tag match for paper:${a.positionId} on ${a.symbol} — skipping SL modify (B1 safety)`);
                      continue;
                    }
                    // ── Freeze-level guard: query broker's current price and validate SL distance ──
                    const brokerSymbol = resolveSymbol(a.symbol, conn);
                    let brokerBid = 0, brokerAsk = 0;
                    try {
                      const { res: prRes, body: prBody } = await metaFetch(metaAccountId, authToken, (base) => `${base}/symbols/${encodeURIComponent(brokerSymbol)}/current-price`);
                      if (prRes.ok) {
                        const prData: any = JSON.parse(prBody);
                        brokerBid = prData.bid ?? 0;
                        brokerAsk = prData.ask ?? 0;
                      }
                    } catch {}
                    // Determine minimum SL distance (freeze level). MT5 default freeze = 0-3 pips.
                    // Use 3× pipSize as conservative minimum distance when we can't get the spec.
                    const slSpec = SPECS[a.symbol] || SPECS["EUR/USD"];
                    const minSLDistance = slSpec.pipSize * 3; // 3 pips minimum distance from price
                    let finalSL = adjustedSL;
                    if (brokerBid > 0 && brokerAsk > 0) {
                      const relevantPrice = pos.direction === "long" ? brokerBid : brokerAsk;
                      const slDistance = pos.direction === "long"
                        ? relevantPrice - adjustedSL
                        : adjustedSL - relevantPrice;
                      if (slDistance < minSLDistance) {
                        // SL is too close to broker price — widen it to minimum safe distance
                        finalSL = pos.direction === "long"
                          ? relevantPrice - minSLDistance
                          : relevantPrice + minSLDistance;
                        // Round to instrument precision
                        const precision = slSpec.pipSize < 0.01 ? 5 : slSpec.pipSize < 1 ? 3 : 1;
                        finalSL = parseFloat(finalSL.toFixed(precision));
                        console.log(`[mgmt-broker] ${conn.display_name}: SL ${adjustedSL} too close to broker price ${relevantPrice} (dist=${slDistance.toFixed(5)}, min=${minSLDistance.toFixed(5)}) — widened to ${finalSL}`);
                      }
                    }
                    const modifyBody: any = {
                      actionType: "POSITION_MODIFY",
                      positionId: brokerPos.id,
                      stopLoss: finalSL,
                    };
                    if (tp && tp > 0) modifyBody.takeProfit = tp;
                    const { res, body: resBody } = await metaFetch(metaAccountId, authToken, (base) => `${base}/trade`, {
                      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(modifyBody),
                    });
                    if (res.ok) {
                      // MetaAPI returns 200 even on broker rejection — must check stringCode
                      let modParsed: any = null;
                      try { modParsed = JSON.parse(resBody); } catch {}
                      if (modParsed?.stringCode && modParsed.stringCode !== "TRADE_RETCODE_DONE" && modParsed.stringCode !== "ERR_NO_ERROR") {
                        console.warn(`[mgmt-broker] ${conn.display_name}: SL modify REJECTED by broker — ${modParsed.stringCode}: ${modParsed.message || ""} | ${a.symbol} SL→${finalSL} (${a.action})`);
                      } else {
                        console.log(`[mgmt-broker] ${conn.display_name}: SL modified to ${finalSL} for ${a.symbol} (${a.action})`);
                      }
                    } else {
                      console.warn(`[mgmt-broker] ${conn.display_name}: SL modify failed [${res.status}]: ${resBody.slice(0, 300)}`);
                    }
                  } catch (e: any) {
                    console.warn(`[mgmt-broker] ${conn.display_name}: error modifying SL for ${a.symbol}: ${e?.message}`);
                  }
                }
              }
            }
          }
          // ── Partial TP broker sync ──
          const partialActions = activeActions.filter(a => a.action === "partial_enabled");
          if (partialActions.length > 0) {
            const { data: liveConnsP } = await supabase.from("broker_connections")
              .select("*").eq("user_id", userId).in("broker_type", ["metaapi", "oanda"]).eq("is_active", true);
            if (liveConnsP && liveConnsP.length > 0) {
              for (const a of partialActions) {
                const pos = openPosArr.find((p: any) => p.position_id === a.positionId);
                if (!pos) continue;
                const mirroredIds: string[] = Array.isArray(pos.mirrored_connection_ids) ? pos.mirrored_connection_ids : [];
                // B2 Fix: Skip partial TP when no mirrored_connection_ids (same safety as SL modify)
                if (mirroredIds.length === 0) {
                  console.warn(`[mgmt-broker] ${a.symbol} (${a.positionId}): no mirrored_connection_ids — skipping partial TP (B2 safety)`);
                  continue;
                }
                const connsToClose = liveConnsP.filter((c: any) => mirroredIds.includes(c.id));
                // Parse partial TP percent from the action's attribution
                const partialPercent = a.attribution?.detail?.match(/(\d+)%/)?.[1];
                const closeFraction = partialPercent ? parseInt(partialPercent) / 100 : 0.5;
                for (const conn of connsToClose) {
                  try {
                    // ── OANDA: route partial close through broker-execute ──
                    if (conn.broker_type === "oanda") {
                      // Fetch open trades to find the matching OANDA trade ID + current units
                      const tradesRes = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/broker-execute`, {
                        method: "POST",
                        headers: { "Content-Type": "application/json", Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}` },
                        body: JSON.stringify({ action: "open_trades", connectionId: conn.id }),
                      });
                      if (!tradesRes.ok) { console.warn(`[mgmt-broker] ${conn.display_name}: OANDA open_trades fetch failed ${tradesRes.status}`); continue; }
                      const oandaTrades: any[] = await tradesRes.json();
                      const oandaInstrument = a.symbol.replace("/", "_");
                      const oandaTrade = oandaTrades.find((t: any) => {
                        const instMatch = t.instrument === oandaInstrument ||
                          t.instrument?.replace("_", "").toUpperCase() === a.symbol.replace("/", "").toUpperCase();
                        const dirMatch = (parseFloat(t.currentUnits || t.initialUnits || "0") > 0 && pos.direction === "long") ||
                          (parseFloat(t.currentUnits || t.initialUnits || "0") < 0 && pos.direction === "short");
                        return instMatch && dirMatch;
                      });
                      if (!oandaTrade) { console.warn(`[mgmt-broker] ${conn.display_name}: OANDA trade not found for ${a.symbol} partial close`); continue; }
                      // Calculate partial close units (OANDA uses units, not lots)
                      const currentUnits = Math.abs(parseFloat(oandaTrade.currentUnits || oandaTrade.initialUnits || "0"));
                      const closeUnits = Math.round(currentUnits * closeFraction);
                      if (closeUnits <= 0) { console.warn(`[mgmt-broker] ${conn.display_name}: OANDA closeUnits=0 for ${a.symbol}`); continue; }
                      // Route partial close through broker-execute close_trade with units param
                      const closeRes = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/broker-execute`, {
                        method: "POST",
                        headers: { "Content-Type": "application/json", Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}` },
                        body: JSON.stringify({ action: "close_trade", connectionId: conn.id, tradeId: oandaTrade.id, units: closeUnits }),
                      });
                      const closeBody = await closeRes.text();
                      if (closeRes.ok && !closeBody.includes('"error"')) {
                        console.log(`[mgmt-broker] ${conn.display_name}: OANDA partial close ${closeUnits} units for ${a.symbol}`);
                      } else {
                        console.warn(`[mgmt-broker] ${conn.display_name}: OANDA partial close failed: ${closeBody.slice(0, 300)}`);
                      }
                      continue;
                    }
                    // ── MetaAPI: direct API call ──
                    let authToken = conn.api_key;
                    let metaAccountId = conn.account_id;
                    if (metaAccountId.startsWith("eyJ") && /^[0-9a-f-]{36}$/.test(authToken)) {
                      authToken = conn.account_id;
                      metaAccountId = conn.api_key;
                    }
                    const { res: posRes, body: posBody } = await metaFetch(metaAccountId, authToken, (base) => `${base}/positions`);
                    if (!posRes.ok) continue;
                    const brokerPositions: any[] = JSON.parse(posBody);
                    const commentTag = `paper:${a.positionId}`;
                    const shortTag = commentTag.slice(0, 28);
                    let brokerPos = brokerPositions.find((p: any) =>
                      p.comment && (p.comment.includes(commentTag) || p.comment.startsWith(shortTag))
                    );
                    if (!brokerPos) {
                      const brokerSymbol = resolveSymbol(a.symbol, conn);
                      brokerPos = brokerPositions.find((p: any) =>
                        (p.symbol === brokerSymbol || p.symbol === a.symbol.replace("/", "") ||
                         p.symbol?.replace(/[._\-]/g, "").toUpperCase() === a.symbol.replace("/", "").toUpperCase()) &&
                        ((p.type === "POSITION_TYPE_BUY" && pos.direction === "long") ||
                         (p.type === "POSITION_TYPE_SELL" && pos.direction === "short"))
                      );
                    }
                    if (!brokerPos) { console.warn(`[mgmt-broker] ${conn.display_name}: position not found for ${a.symbol} partial close`); continue; }
                    const brokerVolume = brokerPos.volume || brokerPos.currentVolume || 0;
                    const closeVolume = Math.max(0.01, Math.round(brokerVolume * closeFraction * 100) / 100);
                    const { res, body: resBody } = await metaFetch(metaAccountId, authToken, (base) => `${base}/trade`, {
                      method: "POST", headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ actionType: "POSITION_CLOSE_ID", positionId: brokerPos.id, volume: closeVolume }),
                    });
                    if (res.ok) {
                      console.log(`[mgmt-broker] ${conn.display_name}: partial close ${closeVolume} lots for ${a.symbol}`);
                    } else {
                      console.warn(`[mgmt-broker] ${conn.display_name}: partial close failed [${res.status}]: ${resBody.slice(0, 300)}`);
                    }
                  } catch (e: any) {
                    console.warn(`[mgmt-broker] ${conn.display_name}: error partial closing ${a.symbol}: ${e?.message}`);
                  }
                }
              }
            }
          }
        }

        // Send Telegram alerts for significant management actions
        if (telegramChatIds.length > 0 && shouldNotify("trade_management")) {
          for (const a of activeActions) {
            const emoji = a.action === "sl_tightened" ? "🛡️"
              : a.action === "be_enabled" ? "🔒"
              : a.action === "trailing_enabled" ? "📏"
              : a.action === "partial_enabled" ? "💰"
              : "⚙️";
            const actionLabel = a.action === "sl_tightened" ? "SL TIGHTENED"
              : a.action === "be_enabled" ? "BREAK-EVEN ACTIVATED"
              : a.action === "trailing_enabled" ? "TRAILING ENABLED"
              : a.action === "partial_enabled" ? "PARTIAL TP ENABLED"
              : a.action.toUpperCase().replace("_", " ");
            const msg = `${emoji} <b>Trade Management</b>\n\n` +
              `<b>Symbol:</b> ${a.symbol}\n` +
              `<b>Action:</b> ${actionLabel}\n` +
              (a.newSL ? `<b>New SL:</b> ${a.newSL}\n` : "") +
              (a.newTP ? `<b>New TP:</b> ${a.newTP}\n` : "") +
              `<b>Reason:</b> ${a.reason}`;
            await Promise.all(telegramChatIds.map(async (chatId) => {
              try {
                await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/telegram-notify`, {
                  method: "POST",
                  headers: { "Content-Type": "application/json", Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}` },
                  body: JSON.stringify({ chat_id: chatId, message: msg }),
                });
              } catch (e: any) {
                console.warn(`Telegram mgmt notify failed [${chatId}]:`, e?.message);
              }
            }));
          }
        }
      }
    } catch (e: any) {
      console.warn(`[scan ${scanCycleId}] Trade management error: ${e?.message}`);
    }
  }

  // Update daily PnL base if new day
  const todayStr = now.toISOString().slice(0, 10);
  if (account.daily_pnl_base_date !== todayStr) {
    const pnlUpdate = supabase.from("paper_accounts").update({
      daily_pnl_base_date: todayStr,
      daily_pnl_base: account.balance,
    }).eq("user_id", userId);
    // If account has bot_id, scope the update to this bot only
    if (account.bot_id) pnlUpdate.eq("bot_id", BOT_ID);
    await pnlUpdate;
  }

  const scanDetails: any[] = [];
  let signalsFound = 0;
  let tradesPlaced = 0;
  let rejectedCount = 0;

  // Observability counters. Reported in the scan meta so a silently failing
  // snapshot writer is visible rather than inferred from an empty table.
  let snapshotsWritten = 0;
  let snapshotFailures = 0;
  let decisionsWritten = 0;
  let decisionFailures = 0;
  // ── Thesis Conviction Tracker: in-memory state per pair+direction ──
  // Persisted to kv_cache at end of scan cycle. Loaded from kv_cache at start.
  const convictionStates = new Map<string, ThesisConvictionState>();
  if ((config as any).thesisConvictionEnabled) {
    try {
      const { data: kvRows } = await supabase
        .from("kv_cache")
        .select("key, value, expires_at")
        .like("key", `thesis_conviction:${userId}:${BOT_ID}:%`);
      if (kvRows) {
        const now = Date.now();
        for (const row of kvRows) {
          try {
            // Skip expired entries
            if (row.expires_at && new Date(row.expires_at).getTime() < now) continue;
            convictionStates.set(row.key, JSON.parse(row.value));
          } catch { /* skip corrupt entries */ }
        }
      }
      if (convictionStates.size > 0) {
        console.log(`[conviction] Loaded ${convictionStates.size} thesis conviction states from kv_cache`);
      }
    } catch (e: any) {
      console.warn(`[conviction] Failed to load conviction states: ${e?.message}`);
    }
  }

  // ── Build rateMap for cross-pair lot sizing & PnL conversion ──
  //
  // PAIRS ARE DERIVED, NOT LISTED. getQuoteToUSDRate returns 1.0 without reading
  // the map when the QUOTE currency is USD, so a book of */USD pairs needs no
  // rates at all. The old hardcoded six included GBP/USD, AUD/USD and NZD/USD,
  // which are reachable only through crosses like EUR/GBP — none enabled — so
  // they were fetched 1,440 times a day and never read.
  //
  // FALLBACK ORDER: live → last-known-good → the static constant. The constants
  // in FALLBACK_RATES are years stale (USD/JPY 142.0 against a live 157.59), and
  // lot size scales linearly with the error, so a refused fetch used to size a
  // $1,000-risk trade ~$99 wrong, silently. An hour-old observed rate is wrong by
  // at most 0.149%. A pair with no observation ever is left OUT of the map so
  // getQuoteToUSDRate's own existing constant branch fires unchanged.
  //
  // The cache is a FALLBACK, not a TTL: every required pair is still fetched
  // every cycle, exactly as before.
  //
  // OPEN POSITIONS ARE INCLUDED, not just enabled instruments. The map is read
  // for portfolio heat and for P&L at close, and an open position can sit
  // outside the enabled set — weekend crypto mode narrows `config.instruments`
  // to crypto while an FX position is still open, and an instrument can be
  // disabled after entry. Deriving from the enabled list alone would drop that
  // position's rate and silently close it at a static constant.
  const RATE_PAIRS = requiredRatePairs([
    ...(config.instruments ?? []),
    ...openPosArr.map((p: any) => p.symbol as string),
  ]);
  let rateMap: Record<string, number> = {};
  let rateProvenance: RateProvenance[] = [];
  let rateDegraded = false;
  try {
    const { data: rcRow, error: rcErr } = await supabase.from("kv_cache").select("value")
      .eq("key", rateCacheKey(userId, BOT_ID)).maybeSingle();
    // A failed read is not fatal — it degrades the fallback to the static
    // constants, which is exactly the old behaviour — but it must be visible,
    // because silently it looks identical to "no rate ever observed".
    if (rcErr) console.warn(`[scan ${scanCycleId}] rate cache read failed: ${rcErr.message}`);
    const rateCache = parseRateCache(rcRow?.value ?? null);
    const rateCacheBefore = JSON.stringify(rateCache);

    const live: Record<string, number> = {};
    if (RATE_PAIRS.length > 0) {
      const rateFetches = await Promise.all(
        RATE_PAIRS.map(p => cachedFetch(p, "1d", "5d", "rate_map"))
      );
      for (let i = 0; i < RATE_PAIRS.length; i++) {
        const candles = rateFetches[i];
        if (candles.length > 0) live[RATE_PAIRS[i]] = candles[candles.length - 1].close;
      }
    }

    // `attempted` is every required pair: this path always fetches. So a cache
    // read here means a fetch failed, and is reported as such.
    const resolved = resolveRates(RATE_PAIRS, live, rateCache, Date.now(), { attempted: RATE_PAIRS });
    rateMap = resolved.rateMap;
    rateProvenance = resolved.provenance;
    rateDegraded = resolved.degraded;

    // Persist last-known-good, but only when something was actually observed —
    // during a provider outage every pair falls back and `nextCache` is
    // unchanged, so writing would be a row update per minute saying nothing.
    const rateCacheAfter = JSON.stringify(resolved.nextCache);
    if (rateCacheAfter !== rateCacheBefore) {
      // Non-fatal: a failed write costs freshness of the fallback on a LATER
      // cycle, never correctness of this one. `.upsert()` resolves with an
      // error rather than throwing, so it is checked, not caught.
      const { error: wErr } = await supabase.from("kv_cache").upsert({
        key: rateCacheKey(userId, BOT_ID),
        value: rateCacheAfter,
        // Long expiry on purpose. This is a fallback of last resort; an entry
        // expiring would drop the pair back to the stale constant it exists to
        // avoid. Age is surfaced in provenance instead of being enforced here.
        expires_at: new Date(Date.now() + 365 * 24 * 3_600_000).toISOString(),
        updated_at: new Date().toISOString(),
      }, { onConflict: "key" });
      if (wErr) console.warn(`[scan ${scanCycleId}] rate cache write failed (non-fatal): ${wErr.message}`);
    }

    const summary = describeProvenance(rateProvenance);
    if (rateDegraded) {
      console.warn(`[scan ${scanCycleId}] rateMap DEGRADED: ${summary}`);
    } else if (RATE_PAIRS.length > 0) {
      console.log(`[scan ${scanCycleId}] rateMap built (${summary}): ${JSON.stringify(Object.fromEntries(Object.entries(rateMap).map(([k, v]) => [k, (v as number).toFixed(4)])))}`);
    }
  } catch (e: any) {
    console.warn(`[scan ${scanCycleId}] rateMap build failed: ${e?.message} — falling back to legacy sizing`);
  }

  // ── SL/TP Breach Check: close paper positions where price has crossed SL or TP ──
  // The management engine updates SL/TP in the DB but never closes positions.
  // For paper trading (no real broker SL enforcement), we must detect and close here.
  // Runs AFTER price refresh (current_price is fresh) and AFTER rateMap build (PnL conversion available).
  try {
    // FX closed: no settlement of an FX position off a price (the stored price
    // is frozen anyway). At the reopen the first refreshed price decides, with
    // the existing settlement semantics.
    const breachCandidates = openPosArr.filter((p: any) =>
      (p.stop_loss || p.take_profit) && p.current_price &&
      !(fxMarketClosed && SPECS[p.symbol]?.type !== "crypto")
    );
    const breachedIds: string[] = []; // track IDs to splice from openPosArr after loop
    for (const pos of breachCandidates) {
      const spec = SPECS[pos.symbol] || SPECS["EUR/USD"];
      const currentPrice = parseFloat(pos.current_price);
      const sl = parseFloat(pos.stop_loss || "0");
      const tp = parseFloat(pos.take_profit || "0");
      const isLong = pos.direction === "long";
      if (!currentPrice || isNaN(currentPrice)) continue;

      let hitPrice: number | null = null;
      let closeReason: string | null = null;

      // SL breach: long price <= SL, short price >= SL
      //
      // paper_positions.close_reason doubles as an SL-state tag while a position
      // is open: "" = original stop, "be" = moved to break-even, "trail" =
      // trailing stop active. paper-trading sets it and reads it back, so its
      // own closes correctly report trail_hit / be_hit. This breach check did
      // not, and it runs every scan cycle, so it usually closes the position
      // first — every trailing exit was recorded as sl_hit.
      //
      // Measured 2026-09-03: nine trades exited on a trailing stop, six of them
      // profitable, and all nine read as stop-outs. BotView already styles
      // trail_hit green and labels it "(trailing stop locked profit)", so the
      // display was waiting on a value the writer never produced.
      const slState = (pos.close_reason || "").toString();
      if (sl > 0 && ((isLong && currentPrice <= sl) || (!isLong && currentPrice >= sl))) {
        hitPrice = sl;
        closeReason = slState === "trail" ? "trail_hit" : slState === "be" ? "be_hit" : "sl_hit";
      }
      // TP breach: long price >= TP, short price <= TP
      // SL takes priority if both are breached simultaneously (shouldn't happen, but defensive)
      if (!hitPrice && tp > 0 && ((isLong && currentPrice >= tp) || (!isLong && currentPrice <= tp))) {
        hitPrice = tp;
        closeReason = "tp_hit";
      }

      if (hitPrice && closeReason) {
        const entry = parseFloat(pos.entry_price);
        const size = parseFloat(pos.size);
        const diff = isLong ? hitPrice - entry : entry - hitPrice;
        const quoteToUSD = getQuoteToUSDRate(pos.symbol, rateMap);
        const pnl = diff * spec.lotUnits * size * quoteToUSD;
        const pnlPips = diff / spec.pipSize;
        const nowClose = new Date().toISOString();

        // 1-3. Settle: history, ledger, balance and position delete in ONE
        // transaction (settle_paper_position, migration 20261006010000).
        //
        // Two scan cycles can select the same breach candidate. Measured
        // 2026-09-16: four positions closed twice, 0.7s apart — USD/JPY
        // credited 1742.38 for an 871.19 win, XAU 1138.92 for 569.46. #554
        // made the DELETE the claim here, but the balance was still a separate
        // read-modify-write and paper-trading's own close of the same position
        // credited with no claim at all. The settlement key
        // close:<bot>:<position_id> is unique in paper_account_ledger, so a
        // second settlement — from this cycle, another cycle, or paper-trading
        // — books nothing.
        //
        // The history row is written inside the same transaction, so a refused
        // insert can no longer lose the trade while the balance moves: if it
        // fails, nothing commits and the position stays open for the next cycle.
        const settlement = await settlePaperPosition(supabase, {
          positionRowId: pos.id, userId, botId: BOT_ID, source: "scanner_breach_check",
          history: {
            order_id: pos.order_id || "",
            symbol: pos.symbol, direction: pos.direction, size: pos.size,
            entry_price: pos.entry_price, exit_price: hitPrice.toString(),
            open_time: pos.open_time || nowClose, closed_at: nowClose,
            close_reason: closeReason,
            pnl: pnl.toFixed(2), pnl_pips: pnlPips.toFixed(1),
            // NOT streamlined_decision_origin. That column belongs to the
            // streamlined-decision-lifecycle.v1 contract and its trigger refuses
            // anything else, so writing the position's frozen-decision.v1 blob
            // there discarded the whole trade. The decision rides in
            // signal_reason instead, alongside sizing and slFloor.
            signal_reason: (() => {
              const fc = (pos as any).frozen_strategy_context;
              if (!fc) return pos.signal_reason || "";
              try {
                const base = typeof pos.signal_reason === "string" && pos.signal_reason
                  ? JSON.parse(pos.signal_reason)
                  : (pos.signal_reason ?? {});
                return JSON.stringify({ ...base, frozenDecision: fc });
              } catch {
                return pos.signal_reason || "";
              }
            })(),
            stop_loss: pos.stop_loss || null, take_profit: pos.take_profit || null,
            // Immutable entry block carried verbatim, plus realized R computed
            // from initial_risk_price — never from stop_loss, which by this
            // point is the stop at close.
            ...carryToHistory(pos as Record<string, unknown>, {
              exitPrice: hitPrice,
              direction: pos.direction as "long" | "short",
              costR: null,
            }),
          },
        });
        if (settlement.outcome !== "settled") {
          const msg = `[close] ${pos.symbol} ${pos.position_id} — ${describeSettlementMiss(settlement)}`;
          if (settlement.outcome === "failed") console.error(msg); else console.log(msg);
          continue;
        }
        if (settlement.historyFallbackError) {
          console.error(`[close] ${pos.symbol} ${pos.position_id} — history stored WITHOUT decision snapshot: ${settlement.historyFallbackError}`);
        }
        // Keep in-memory account in sync for subsequent position sizing
        if (settlement.balance !== null) {
          account.balance = settlement.balance.toFixed(2);
          account.peak_balance = Math.max(settlement.balance, parseFloat(account.peak_balance || "0")).toFixed(2);
        }

        // 4. Audit log
        const mirroredIds: string[] = Array.isArray(pos.mirrored_connection_ids) ? pos.mirrored_connection_ids : [];
        console.log("[close]", JSON.stringify({
          position_id: pos.position_id, symbol: pos.symbol, direction: pos.direction,
          broker_connection_ids: mirroredIds, pnl: pnl.toFixed(2), exit_price: hitPrice,
          close_reason: closeReason, close_source: "scanner_breach_check", scan_cycle_id: scanCycleId,
        }));
        try {
          const auditRows = (mirroredIds.length > 0 ? mirroredIds : [null]).map((cid: string | null) => ({
            user_id: userId, position_id: pos.position_id, symbol: pos.symbol,
            broker_connection_id: cid, close_reason: closeReason, close_source: "scanner_breach_check",
            pnl: pnl.toFixed(2), exit_price: hitPrice!.toString(),
            scan_cycle_id: scanCycleId,
            detail_json: { trigger: "price_breach", sl, tp, currentPrice, hitPrice },
          }));
          await supabase.from("close_audit_log").insert(auditRows);
        } catch (auditErr: any) {
          console.warn(`[close] audit insert failed for ${closeReason} ${pos.position_id}: ${auditErr?.message}`);
        }

        // 5. Mirror close to broker if live mode + mirrored connections exist
        if (account.execution_mode === "live" && mirroredIds.length > 0) {
          const { data: closeConns } = await supabase.from("broker_connections")
            .select("*").eq("user_id", userId).in("broker_type", ["metaapi", "oanda"])
            .eq("is_active", true).in("id", mirroredIds);
          if (closeConns && closeConns.length > 0) {
            for (const conn of closeConns) {
              try {
                let authToken = conn.api_key;
                let metaAccountId = conn.account_id;
                if (metaAccountId.startsWith("eyJ") && /^[0-9a-f-]{36}$/.test(authToken)) {
                  authToken = conn.account_id;
                  metaAccountId = conn.api_key;
                }
                const { res: posRes, body: posBody } = await metaFetch(metaAccountId, authToken, (base) => `${base}/positions`);
                if (!posRes.ok) { console.warn(`SL/TP close [${conn.display_name}]: positions fetch failed ${posRes.status}`); continue; }
                const brokerPositions: any[] = JSON.parse(posBody);
                const commentTag = `paper:${pos.position_id}`;
                const shortTag = commentTag.slice(0, 28);
                const brokerPos = brokerPositions.find((bp: any) =>
                  bp.comment && (bp.comment.includes(commentTag) || bp.comment.startsWith(shortTag))
                );
                // Step 4c (measurement only, never throws): MT5's price at the bot's close, or MT5's own earlier close when it no longer holds the trade
                if (conn.broker_type === "metaapi") {
                  await recordBrokerClose(supabase, (path, init) => metaFetch(metaAccountId, authToken, path, init), { userId, botId: BOT_ID, positionId: pos.position_id,
                    connectionId: conn.id, symbol: pos.symbol, direction: pos.direction, entryZoneType: (pos as any).entry_zone_timeframe ?? null, botExitPrice: hitPrice!,
                    botCloseReason: closeReason, openTime: pos.open_time ?? null, brokerPos: brokerPos ?? null, nowIso: new Date().toISOString() });
                }
                if (!brokerPos) {
                  console.log(`SL/TP close [${conn.display_name}]: no matching comment-tagged position for paper:${pos.position_id} — skipping`);
                  continue;
                }
                const { res: closeRes } = await metaFetch(metaAccountId, authToken, (base) => `${base}/trade`, {
                  method: "POST", headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ actionType: "POSITION_CLOSE_ID", positionId: brokerPos.id }),
                });
                console.log(`SL/TP close [${conn.display_name}]: ${closeRes.ok ? "closed" : "failed " + closeRes.status} paper:${pos.position_id}`);
              } catch (brokerErr: any) {
                console.warn(`SL/TP close [${conn.display_name}] error: ${brokerErr?.message}`);
              }
            }
          }
        } else if (account.execution_mode === "live" && mirroredIds.length === 0) {
          console.log(`SL/TP close: paper:${pos.position_id} had no mirrored_connection_ids — skipping broker fan-out`);
        }

        // 6. Telegram notification
        if (telegramChatIds.length > 0 && shouldNotify("trade_closed")) {
          const emoji = closeReason === "tp_hit" ? "🎯" : "🛑";
          const label = closeReason === "tp_hit" ? "TAKE PROFIT HIT" : "STOP LOSS HIT";
          const pnlEmoji = pnl >= 0 ? "✅" : "❌";
          const msg = `${emoji} <b>${label}</b>\n\n` +
            `<b>Symbol:</b> ${pos.symbol} (${pos.direction.toUpperCase()})\n` +
            `<b>Entry:</b> ${pos.entry_price}\n` +
            `<b>Exit:</b> ${hitPrice}\n` +
            `<b>P&L:</b> ${pnlEmoji} $${pnl.toFixed(2)} (${pnlPips.toFixed(1)} pips)\n` +
            `<b>Size:</b> ${pos.size} lots`;
          await Promise.all(telegramChatIds.map(async (chatId: string) => {
            try {
              await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/telegram-notify`, {
                method: "POST",
                headers: { "Content-Type": "application/json", Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}` },
                body: JSON.stringify({ chat_id: chatId, message: msg }),
              });
            } catch (tgErr: any) {
              console.warn(`Telegram ${closeReason} notify failed [${chatId}]:`, tgErr?.message);
            }
          }));
        }

        // Mark for removal from openPosArr
        breachedIds.push(pos.position_id);
        console.log(`[scan ${scanCycleId}] SL/TP BREACH: ${pos.symbol} ${pos.direction} closed at ${hitPrice} (${closeReason}), PnL: $${pnl.toFixed(2)} (${pnlPips.toFixed(1)} pips)`);
      }
    }
    // Remove closed positions from openPosArr so they aren't processed further this cycle
    if (breachedIds.length > 0) {
      for (let i = openPosArr.length - 1; i >= 0; i--) {
        if (breachedIds.includes(openPosArr[i].position_id)) {
          openPosArr.splice(i, 1);
        }
      }
      console.log(`[scan ${scanCycleId}] SL/TP breach check: closed ${breachedIds.length} position(s), ${openPosArr.length} remaining`);
    }
  } catch (breachErr: any) {
    console.warn(`[scan ${scanCycleId}] SL/TP breach check error: ${breachErr?.message}`);
  }

  // ── FOTSI: Fetch 28 pairs and compute currency strengths (with 4h cache) ──
  let _fotsiResult: FOTSIResult | null = null;
  if (config.useFOTSI === false) {
    console.log(`[scan ${scanCycleId}] FOTSI disabled by config — skipping 28-pair fetch (saves ~28 API calls)`);
  } else try {
    // Try cache first — avoids 28 API calls if result is fresh
    const { result: cachedFotsi, fromCache } = await getFOTSIWithCache(supabase);
    if (cachedFotsi && fromCache) {
      _fotsiResult = cachedFotsi;
      console.log(`[scan ${scanCycleId}] FOTSI loaded from cache (saves ~28 API calls)`);
    } else {
      // Cache miss or expired — compute fresh
      const fotsiPairs = getFOTSIPairNames();
      const fotsiCandleMap: Record<string, any[]> = {};
      // Batch fetch daily candles for all 28 FOTSI pairs in groups of 5 with 1.2s
      // inter-batch delay. At 50 req/min limit, 5 parallel requests per batch with
      // ~1.2s spacing keeps us well under budget (~50 req in first minute).
      const FOTSI_BATCH_SIZE = 5;
      const FOTSI_BATCH_DELAY_MS = 1200;
      for (let i = 0; i < fotsiPairs.length; i += FOTSI_BATCH_SIZE) {
        const batch = fotsiPairs.slice(i, i + FOTSI_BATCH_SIZE);
        const batchResults = await Promise.all(
          batch.map(p => cachedFetch(p, "1d", "6mo", "fotsi_daily"))
        );
        for (let j = 0; j < batch.length; j++) {
          if (batchResults[j] && batchResults[j].length >= 30) {
            fotsiCandleMap[batch[j]] = batchResults[j];
          }
        }
        // Delay between batches to stay within TwelveData rate limits
        if (i + FOTSI_BATCH_SIZE < fotsiPairs.length) await new Promise(r => setTimeout(r, FOTSI_BATCH_DELAY_MS));
      }
      const fetchedCount = Object.keys(fotsiCandleMap).length;
      if (fetchedCount >= 20) { // Need at least 20 of 28 pairs for meaningful FOTSI
        _fotsiResult = computeFOTSI(fotsiCandleMap);
        console.log(`[scan ${scanCycleId}] FOTSI computed fresh: ${fetchedCount}/28 pairs, missing: [${_fotsiResult.missingPairs.join(", ")}]`);
        console.log(`[scan ${scanCycleId}] FOTSI strengths: ${JSON.stringify(Object.fromEntries(Object.entries(_fotsiResult.strengths).map(([k, v]) => [k, (v as number).toFixed(1)])))}`); 
        // Store in cache for subsequent scan cycles
        await setCachedFOTSI(supabase, _fotsiResult);
        console.log(`[scan ${scanCycleId}] FOTSI result cached (TTL: 4h)`);
      } else {
        console.warn(`[scan ${scanCycleId}] FOTSI skipped: only ${fetchedCount}/28 pairs fetched (need ≥20)`);
      }
    }
  } catch (e: any) {
    console.warn(`[scan ${scanCycleId}] FOTSI computation error: ${e?.message}`);
  }

  // ── Limit Orders: Helper to compute optimal entry price from OB/FVG zones ──
  function computeLimitEntryPrice(
    analysis: any, pair: string, direction: string
  ): { price: number; zoneType: string; zoneLow: number; zoneHigh: number } | null {
    if (!config.limitOrderEnabled) return null;
    const lastPrice = analysis.lastPrice;
    const spec = SPECS[pair] || SPECS["EUR/USD"];
    const maxDistancePips = config.limitOrderMaxDistancePips || 30;
    const maxDistance = maxDistancePips * spec.pipSize;

    const candidates: { price: number; zoneType: string; low: number; high: number; distance: number }[] = [];

    // Order Blocks: use consequent encroachment (midpoint) of unmitigated OBs
    if (analysis.orderBlocks) {
      for (const ob of analysis.orderBlocks) {
        if (ob.mitigated) continue;
        if (direction === "long" && ob.type === "bullish") {
          const entryLevel = (ob.high + ob.low) / 2;
          if (entryLevel < lastPrice) {
            const dist = lastPrice - entryLevel;
            if (dist <= maxDistance) {
              candidates.push({ price: entryLevel, zoneType: "OB", low: ob.low, high: ob.high, distance: dist });
            }
          }
        } else if (direction === "short" && ob.type === "bearish") {
          const entryLevel = (ob.high + ob.low) / 2;
          if (entryLevel > lastPrice) {
            const dist = entryLevel - lastPrice;
            if (dist <= maxDistance) {
              candidates.push({ price: entryLevel, zoneType: "OB", low: ob.low, high: ob.high, distance: dist });
            }
          }
        }
      }
    }

    // FVGs: use consequent encroachment (midpoint) of unfilled FVGs
    if (analysis.fvgs) {
      for (const fvg of analysis.fvgs) {
        if (fvg.mitigated) continue;
        const ce = (fvg.high + fvg.low) / 2;
        if (direction === "long" && fvg.type === "bullish" && ce < lastPrice) {
          const dist = lastPrice - ce;
          if (dist <= maxDistance) {
            candidates.push({ price: ce, zoneType: "FVG", low: fvg.low, high: fvg.high, distance: dist });
          }
        } else if (direction === "short" && fvg.type === "bearish" && ce > lastPrice) {
          const dist = ce - lastPrice;
          if (dist <= maxDistance) {
            candidates.push({ price: ce, zoneType: "FVG", low: fvg.low, high: fvg.high, distance: dist });
          }
        }
      }
    }

    if (candidates.length === 0) return null;

    // Pick the closest candidate to current price (best fill probability)
    candidates.sort((a, b) => a.distance - b.distance);
    const best = candidates[0];
    return { price: best.price, zoneType: best.zoneType, zoneLow: best.low, zoneHigh: best.high };
  }

  // ── Thesis Validation: Load last game plan for pending order checks ──
  // This runs BEFORE the game plan generation section (which is after management-only return).
  // One lightweight DB query to get the most recent game plan for thesis validation.
  let _lastGamePlanForValidation: SessionGamePlan | null = null;
  if ((config as any).thesisValidationEnabled !== false) {
    try {
      // This used to fetch the last 20 scan_logs rows and look for a game plan
      // among them. Plans regenerate roughly every 4 hours; scans write a row
      // every cycle — so the plan was visible only briefly after it was written
      // and absent the rest of the time. The gp_bias_reversal check therefore
      // fired on scan timing rather than on bias reversing, and still cancelled
      // 101 orders in 60 days. Filter by type the way the game-plan reader 700
      // lines below already does.
      //
      // Bounded by AGE. Filtering by type alone finds the most recent plan even
      // if it is days old, so a stale bias could cancel a live setup — the
      // 20-row window used to bound that accidentally, and removing it removed
      // the bound with it. A plan is treated as live for twice its refresh
      // interval; beyond that gp_bias_reversal simply does not run, which is
      // the fail-open behaviour the validator documents.
      const gpRefreshHours = Number((config as any).gamePlanRefreshHours) || 4;
      const gpMaxAgeMs = gpRefreshHours * 2 * 60 * 60 * 1000;
      const gpCutoff = new Date(Date.now() - gpMaxAgeMs).toISOString();
      const { data: recentGPLogs } = await supabase
        .from("scan_logs")
        .select("details_json, created_at")
        .eq("user_id", userId)
        .eq("bot_id", BOT_ID)
        .contains("details_json", { type: "game_plan" })
        .gte("created_at", gpCutoff)
        .order("created_at", { ascending: false })
        .limit(1);
      const gpLog = (recentGPLogs || []).find((log: any) => log.details_json?.type === "game_plan");
      if (!gpLog) {
        console.log(`[scan ${scanCycleId}] Thesis validation: no game plan within ${gpRefreshHours * 2}h — gp_bias_reversal will not run`);
      }
      if (gpLog?.details_json) {
        const cached = gpLog.details_json;
        _lastGamePlanForValidation = {
          session: cached.session,
          generatedAt: cached.generated_at,
          plans: cached.plans || [],
          focusPairs: cached.focus_pairs || [],
          newsEvents: cached.newsEvents || [],
          summary: cached.summary || "",
        } as SessionGamePlan;
      }
    } catch (gpErr: any) {
      // Fail-open: if game plan load fails, thesis validation still runs (just without GP check)
      console.warn(`[scan ${scanCycleId}] Thesis validation: failed to load game plan: ${gpErr?.message}`);
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // ── ACCOUNT RISK GATE (step 13) ──
  // Equity-based daily loss and overall floor from the active risk profile
  // (prop_firm_config). Evaluated ONCE per cycle, BEFORE the Route 2 hunt, so
  // its decision applies to fills as well as to new placement. Missing data
  // blocks entries and fills and never liquidates; only a successful
  // calculation crossing a flatten threshold closes positions.
  // ═══════════════════════════════════════════════════════════════════════════
  const propFirmGateResult: PropFirmGateResult = await runPropFirmGate(
    supabase, userId, BOT_ID, account, openPosArr, scanCycleId,
    { rateMap, commissionPerLotRoundTrip: avgCommissionPerLot },
  );
  if (propFirmGateResult.enabled) {
    // Emergency close-all
    if (propFirmGateResult.shouldCloseAll && openPosArr.length > 0) {
      console.log(`[prop-firm-gate] 🚨 EMERGENCY CLOSE-ALL triggered: ${propFirmGateResult.reason}`);
      const closedCount = await propFirmEmergencyClose(
        supabase, userId, BOT_ID, openPosArr, propFirmGateResult.reason, scanCycleId,
        {
          fxMarketClosed,
          // Same P&L as the breach close: contract size and quote->USD
          // conversion per instrument, not the flat 100,000 approximation.
          pnlFor: (p: any, exitPrice: number) => {
            const pSpec = SPECS[p.symbol] || SPECS["EUR/USD"];
            const d = p.direction === "long" ? exitPrice - parseFloat(p.entry_price) : parseFloat(p.entry_price) - exitPrice;
            return d * pSpec.lotUnits * parseFloat(p.size) * getQuoteToUSDRate(p.symbol, rateMap);
          },
        },
      );
      // Notify via Telegram
      if (telegramChatIds.length > 0 && shouldNotify("prop_firm_alert")) {
        const msg = `🚨 PROP FIRM EMERGENCY\n\n${propFirmGateResult.reason}\n\nClosed ${closedCount} position(s) to protect account.`;
        await Promise.all(telegramChatIds.map(async (chatId: string) => {
          try {
            await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/telegram-notify`, {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}` },
              body: JSON.stringify({ chat_id: chatId, message: msg }),
            });
          } catch {} // Non-fatal
        }));
      }
      // Return early — no new entries after emergency close
      const summaryPayload: any = {
        scan_cycle_id: scanCycleId,
        scanned_at: new Date().toISOString(),
        mode: "prop_firm_emergency",
        reason: propFirmGateResult.reason,
        positions_closed: closedCount,
      };
      await supabase.from("scan_history").insert({ user_id: userId, bot_id: BOT_ID, payload: summaryPayload });
      return new Response(JSON.stringify({ ok: true, mode: "prop_firm_emergency", reason: propFirmGateResult.reason, positions_closed: closedCount }), { headers: { "Content-Type": "application/json" } });
    }
  }

  // ── Limit Orders: Monitor active pending orders for fills/expiry ──
  let pendingFilled = 0;
  let pendingExpired = 0;
  let pendingCancelled = 0;
  let pendingPlaced = 0;
  const { data: activePendingOrders } = await supabase.from("pending_orders").select("*")
    .eq("user_id", userId).eq("bot_id", BOT_ID).in("status", ["pending", "awaiting_confirmation"])
    .order("placed_at", { ascending: true });
  let pendingConfirmationHunting = 0;  // orders currently in confirmation hunt mode
  const thesisObservations: any[] = [];
  const touchChecks: any[] = [];
  /**
   * Why the confirmation hunt ended, per order, per cycle.
   *
   * The hunt has produced ZERO fills in the system's history — every one of the
   * 27 recorded fills came from routes that no longer exist (26 plain limit
   * touches in May 2026, one nested_poi_market in August). Both live fill paths
   * require status `awaiting_confirmation` plus a confirmation signal, and that
   * pair has never once occurred.
   *
   * Five checks stand between a touch and a fill, each of which `continue`s,
   * and none of them recorded anything durable: the branch logs to console on
   * management cycles, and those return before the scan_logs insert. So which
   * check kills the hunt has never been observable.
   */
  const confirmationHunt: any[] = [];
  /**
   * APPEND-ONLY poll log. One row per order per lifecycle evaluation.
   *
   * The absence of exactly this record is why Route 2 cannot be causally
   * backtested: poll instants, candle availability and which of the two
   * pollers acted were never persisted. Buffered and flushed once per cycle.
   */
  const route2PollRows: Record<string, unknown>[] = [];
  const pollAt = new Date().toISOString();
  // FX market hours for this poll — the shared rule (sessions.isFxClosedAt), the
  // same Fri 17:00 → Sun 17:00 ET window as the pair loop's market_closed skip.
  const fxClosedAtPoll = isFxClosedAt(Date.parse(pollAt));

  // ── Candidate C shadow orders ──
  // Loaded only when the flag is on/drain, and only AFTER every A order has
  // been processed (the generator below yields A's list first, unchanged in
  // order and content, then queries for C). With the flag off the generator
  // yields exactly A's list and nothing is queried. Every shadow branch below
  // writes to its own sinks (poll rows, observations), never A's; A's counters
  // are never touched for a shadow order.
  const shadowPollRows: Record<string, unknown>[] = [];
  const shadowObservations: any[] = [];
  let shadowBook: { symbol: string; direction: string }[] | null = null;
  const huntOrders = async function* (): AsyncGenerator<any> {
    if (activePendingOrders) yield* activePendingOrders;
    if (!shadowHunts(shadowMode)) return;
    let shadowPendingOrders: any[] = [];
    try {
      const { data, error } = await supabase.from("pending_orders").select("*")
        .eq("user_id", userId).eq("bot_id", SHADOW_BOT_ID).eq("dry_run", true)
        .in("status", ["pending", "awaiting_confirmation"])
        .order("placed_at", { ascending: true });
      if (error) console.warn(`[shadow-zonemid] order load failed (shadow skipped this cycle): ${error.message}`);
      else shadowPendingOrders = data ?? [];
    } catch (e: any) {
      console.warn(`[shadow-zonemid] order load threw (shadow skipped this cycle): ${e?.message}`);
    }
    yield* shadowPendingOrders;
  };

  if ((activePendingOrders && activePendingOrders.length > 0) || shadowHunts(shadowMode)) {
    if (activePendingOrders && activePendingOrders.length > 0) {
      console.log(`[scan ${scanCycleId}] Monitoring ${activePendingOrders.length} pending orders`);
    }
    for await (const pending of huntOrders()) {
      // Per-order routing: identity for A (the same arrays, poller name and
      // fetch as before); the shadow's own sinks and cache-only reads for C.
      const isShadow = isShadowOrder(pending);
      const pollSink = isShadow ? shadowPollRows : route2PollRows;
      const pollerName = isShadow ? SHADOW_POLLER_NAME : "bot-scanner";
      const thesisObs = isShadow ? shadowObservations : thesisObservations;
      const touchObs = isShadow ? shadowObservations : touchChecks;
      const huntObs = isShadow ? shadowObservations : confirmationHunt;
      const huntFetch = isShadow ? shadowFetch : cachedFetch;
      // Guarantees ONE poll row per order per cycle. The loop has ~14 exit
      // points and the specific branches below only cover the interesting
      // ones; the commonest outcome by far — still pending, price has not
      // reached the zone — used to emit nothing, so an order under active
      // watch looked identical to one nothing ever looked at. That ambiguity
      // is the whole reason Route 2 could not be replayed.
      //
      // A `finally` is what makes this airtight: every `continue` inside the
      // try runs it on the way out, so a branch added later cannot silently
      // escape the log.
      const pollMark = pollSink.length;
      const pollCtx: { candles: number; price: number | null; branch: string; after: string } =
        { candles: 0, price: null, branch: "watching_no_change", after: pending.status };
      try {
        // Check expiry first
        if (pending.expires_at && new Date(pending.expires_at) <= new Date()) {
          await supabase.from("pending_orders").update({
            status: "expired",
            terminal_reason: expiryReason(!!pending.zone_touch_time || !!pending.market_touch_time),
            cancel_reason: "TTL expired",
            resolved_at: new Date().toISOString(),
          }).eq("order_id", pending.order_id).eq("user_id", userId);
          pollSink.push(buildPollRecord({
            pendingId: pending.order_id, pollTimestamp: pollAt, pollerName,
            candlesAvailable: 0, currentPrice: null, statusBefore: pending.status,
            branchTaken: "ttl_expiry", statusAfter: "expired",
          }));
          if (!isShadow) pendingExpired++;
          console.log(`[pending] Expired ${pending.symbol} ${pending.direction} limit @ ${pending.entry_price}`);
          continue;
        }

        // Fetch current price to check if limit order should fill
        // Normalise the timeframe the same way every other call site does.
        // This passed `config.entryTimeframe` raw while the scan loop passes it
        // through getEntryInterval(). For the default and day_trader styles that
        // is "15min" here versus "15m" there, and dataCache keys on the raw
        // string (`${symbol}|${interval}`, no canonicalisation) — so the same
        // candles were fetched and cached twice per cycle, once per spelling.
        // Every pending order therefore forced a second provider call it did not
        // need, on a budget that is already refusing fetches.
        const pendingInterval = getEntryInterval(config.entryTimeframe || "15min");
        const pendingRange = getEntryRange(config.entryTimeframe || "15min");
        // ── Market closed: no candle-driven lifecycle step ──
        // Providers keep returning bars after the Friday close: order 4324c6b3
        // touched at 23:50 and confirmed + filled at 23:51 UTC on post-close
        // USD/JPY quotes while the pair loop said market_closed. While FX is
        // shut, no order may touch, arm, confirm, fill, or be invalidated off
        // market data, and nothing is fetched for it. Pure time expiry (above)
        // still runs. Same condition as the pair loop: everything but crypto.
        if (fxClosedAtPoll && SPECS[pending.symbol]?.type !== "crypto") {
          pollCtx.branch = "market_closed_hold";
          continue;
        }

        // Candidate C: a minute is evaluated only if EVERY series A's code
        // would read for this order is already in the cycle cache (fetched by
        // A). Otherwise the order is left untouched and the gap is recorded —
        // coverage is a validity condition of the C-vs-A comparison.
        if (isShadow) {
          if ((pending as any).dry_run !== true) {
            pollCtx.branch = "shadow_not_dry_run";
            continue;
          }
          const need = shadowRequiredSeries({
            pendingInterval, status: pending.status,
            thesisValidationEnabled: (config as any).thesisValidationEnabled !== false,
            thesisStyleAware: (config as any).thesisDirectionStyleAware === true,
            isManagementOnly: !!opts?.isManagementOnly, style: resolvedStyle, confirmTF: confirmationTF,
          });
          const have = peekAll((sym, iv) => scanCache.peek(sym, iv), pending.symbol, need);
          if (!have.ok) {
            pollSink.push(buildPollRecord({
              pendingId: pending.order_id, pollTimestamp: pollAt, pollerName,
              candlesAvailable: 0, currentPrice: null, statusBefore: pending.status,
              branchTaken: "shadow_no_data", statusAfter: pending.status,
              lifecycleVersion: ROUTE2_LIFECYCLE_VERSION,
            }));
            continue;
          }
        }
        const pendingCandles = await huntFetch(pending.symbol, pendingInterval, pendingRange, "pending_fill_check");
        if (pendingCandles.length === 0) {
          // A refused fetch skips this order for the cycle. Recorded with
          // candles_available = 0 so it cannot be mistaken for "nothing
          // happened" — that ambiguity is the core replayability defect.
          pollSink.push(buildPollRecord({
            pendingId: pending.order_id, pollTimestamp: pollAt, pollerName,
            candlesAvailable: 0, currentPrice: null, statusBefore: pending.status,
            branchTaken: "no_candles_skipped", statusAfter: pending.status,
          }));
          // dataCache caches the empty result for the rest of the cycle, so a
          // single refused fetch silently skips this order until the next run.
          // Say so — this used to be a bare `continue` and looked like nothing
          // happened.
          console.warn(`[pending] ${pending.symbol} — no ${pendingInterval} candles this cycle; touch detection skipped (order still ${pending.status})`);
          continue;
        }
        const currentPrice = pendingCandles[pendingCandles.length - 1].close;
        const lastCandle = pendingCandles[pendingCandles.length - 1];
        pollCtx.candles = pendingCandles.length;
        pollCtx.price = currentPrice;

        // Update current price on the pending order
        await supabase.from("pending_orders").update({ current_price: currentPrice }).eq("order_id", pending.order_id).eq("user_id", userId);

        const entryPrice = parseFloat(pending.entry_price);
        const slLevel = parseFloat(pending.stop_loss);

        // ── SL invalidation ──
        //
        // Measured 2026-09-09: 4 of the 15 orders placed since 09-08 died here,
        // and every breach was marginal — BTC 79076.1 against SL 79051.99 (24
        // points, 0.03%), GBP/JPY 208.99985 against 208.96602 (3.4 pips). That
        // is intrabar noise, because `currentPrice` is the close of the LAST
        // bar in the series and providers return the in-progress bar there. The
        // rule read as "a bar closed beyond the stop" and behaved as "price
        // ticked beyond the stop at some point in the last five minutes".
        //
        // A pending order holds no position, so invalidating it late costs
        // nothing but a setup we were already waiting on; invalidating it early
        // costs the setup outright. Decide on a bar that has actually closed.
        const closedBar = lastClosedCandle(pendingCandles, pendingInterval);
        const slPrice = closedBar?.candle.close;
        const slBreached = slPrice != null &&
          (pending.direction === "long" ? slPrice < slLevel : slPrice > slLevel);

        // Shadow the old rule so the change is measurable without a second
        // deploy: these are the orders that used to die here and now survive.
        const spotBreached = pending.direction === "long"
          ? currentPrice < slLevel
          : currentPrice > slLevel;
        if (spotBreached && !slBreached) {
          console.log(`[pending] ${pending.symbol} ${pending.direction} — spot ${currentPrice} is past SL ${slLevel} but the last closed bar (${closedBar?.candle.datetime ?? "none"}) is not; order kept`);
        }

        if (slBreached) {
          // Whether price reached the zone before the setup died is the single
          // measurement this loop keeps losing. The touch test below runs ~170
          // lines later and never executes on this path, so three of those four
          // cancels recorded zone_touch_time as null on orders price had in
          // fact reached. Stamp it here — nothing selects cancelled orders for
          // the confirmation hunt, so this is a record, not a state change.
          const reachedEntry = pending.direction === "long"
            ? lastCandle.low <= entryPrice
            : lastCandle.high >= entryPrice;
          const stampTouch = pending.status === "pending" && reachedEntry &&
            !pending.zone_touch_time;
          await supabase.from("pending_orders").update({
            status: "cancelled",
            terminal_reason: "CANCELLED_SL_INVALIDATION" as TerminalReason,
            reset_reason: "sl_invalidation",
            hard_invalidation: true,
            cancel_reason: `Price ${slPrice} breached SL ${slLevel}${reachedEntry ? " (entry reached first)" : ""}`,
            resolved_at: new Date().toISOString(),
            ...(stampTouch ? { zone_touch_time: new Date().toISOString() } : {}),
          }).eq("order_id", pending.order_id).eq("user_id", userId);
          pollCtx.branch = "sl_invalidation"; pollCtx.after = "cancelled";
          if (!isShadow) pendingCancelled++;
          console.log(`[pending] Cancelled ${pending.symbol} ${pending.direction} — closed bar ${slPrice} past SL ${slLevel}${reachedEntry ? " (had reached entry)" : ""}`);
          continue;
        }
        if (!closedBar) {
          // Only a forming bar available. Fail open — falling back to spot is
          // exactly the behaviour being removed.
          console.warn(`[pending] ${pending.symbol} — no closed ${pendingInterval} bar; SL invalidation skipped this cycle`);
        }

        // ═══════════════════════════════════════════════════════════════════
        // ── THESIS VALIDATION: Re-check structural conditions ──
        // Runs on every cycle (including management-only). Cancels pending
        // orders whose original trade thesis has been invalidated.
        // Fail-open: errors/missing data never cause cancellation.
        // ═══════════════════════════════════════════════════════════════════
        // ── Impulse-on-V3 ON (step 4b): a V3 order's structural thesis is the V3 trend, not the legacy direction engine ──
        // The legacy thesis checks (direction re-run, FOTSI, Game Plan) are strategy filters: for V3 orders they do not cancel
        // (owner decision D1 = a). The one structural cancel is "V3 trend flipped" (the leg-broken cancel is the existing
        // impulse-broken check, fed the V3 leg). Fail-open: no snapshot → keep the order.
        // ── Scalper15: the order's thesis is the 1H direction it was placed in (_shared/scalper15.ts), not the legacy
        // direction engine — the legacy thesis checks are a different strategy's filters and do not cancel these orders.
        // The structural cancel is "1H direction no longer agrees" (the same rule as the backtest). Fail-open on thin data.
        if (isScalper15Order(pending)) {
          try {
            const s15H1 = closedBars(await huntFetch(pending.symbol, "1h", "5d", "pending_thesis_htf"), "1h", Date.now());
            const s15Bias = s15H1.length >= 30 ? s15BiasNow(s15H1).bias : null;
            if (s15Bias !== null && s15Bias !== (pending.direction === "long" ? 1 : -1)) {
              const why = s15Bias === 0 ? "1H direction no longer set (no close beyond a confirmed 1H swing in the window)" : `1H direction flipped to ${s15Bias === 1 ? "long" : "short"}`;
              await supabase.from("pending_orders").update({
                status: "cancelled",
                terminal_reason: "CANCELLED_DIRECTION_FLIP" as TerminalReason,
                reset_reason: "direction_flip",
                hard_invalidation: true,
                cancel_reason: `Scalper15: ${why}`,
                resolved_at: new Date().toISOString(),
              }).eq("order_id", pending.order_id).eq("user_id", userId);
              pollCtx.branch = "scalper15_direction_flip"; pollCtx.after = "cancelled";
              if (!isShadow) pendingCancelled++;
              console.log(`[pending] SCALPER15 DIRECTION: ${pending.symbol} ${pending.direction} — ${why}`);
              continue;
            }
          } catch (s15Err: any) {
            console.warn(`[pending] Scalper15 1H check error for ${pending.symbol}: ${s15Err?.message}`);
          }
        }
        if (isV3Order(pending)) {
          try {
            const v3Trend = await v3TrendFor(pending.symbol);
            if (v3Trend && (v3Trend === "bull") !== (pending.direction === "long")) {
              const why = `V3 trend flipped to ${v3Trend === "bull" ? "bullish" : "bearish"}`;
              await supabase.from("pending_orders").update({
                status: "cancelled",
                terminal_reason: "CANCELLED_DIRECTION_FLIP" as TerminalReason,
                reset_reason: "direction_flip",
                hard_invalidation: true,
                cancel_reason: why,
                resolved_at: new Date().toISOString(),
              }).eq("order_id", pending.order_id).eq("user_id", userId);
              pollCtx.branch = "v3_trend_flip"; pollCtx.after = "cancelled";
              if (!isShadow) pendingCancelled++;
              console.log(`[pending] V3 TREND FLIP: ${pending.symbol} ${pending.direction} — ${why}`);
              if (!isShadow && telegramChatIds.length > 0 && shouldNotify("thesis_invalidated")) {
                const msg = `⚠️ <b>V3 Trend Flipped — Order Cancelled</b>\n\n<b>Symbol:</b> ${pending.symbol}\n<b>Direction:</b> ${pending.direction.toUpperCase()}\n<b>Reason:</b> ${why}`;
                await Promise.all(telegramChatIds.map(async (chatId: string) => {
                  try {
                    await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/telegram-notify`, {
                      method: "POST",
                      headers: { "Content-Type": "application/json", Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}` },
                      body: JSON.stringify({ chat_id: chatId, message: msg }),
                    });
                  } catch (e: any) { console.warn(`Telegram notify failed [${chatId}]:`, e?.message); }
                }));
              }
              continue;
            }
          } catch (v3Err: any) {
            console.warn(`[pending] V3 trend check error for ${pending.symbol}: ${v3Err?.message}`);
          }
        }
        // My Levels orders: the thesis is the owner's side / lock — checked every full scan above the position-cap exit
        // (myLevelsCancelReason); the legacy direction engine's thesis is another strategy's and never cancels them.
        if ((config as any).thesisValidationEnabled !== false && !isV3Order(pending) && !isScalper15Order(pending) && !isBreakerOrder(pending) && !isMyLevelsOrder(pending)) {
          try {
            const thesisStyleAware = (config as any).thesisDirectionStyleAware === true;
            // Inputs built by _shared/thesisInputs.ts — the SAME builder the scanner's
            // pre-placement check uses, so both ask one question of one data set.
            // Style candles are supplied even when the style-aware flag is OFF, so
            // BOTH engines are judged and their disagreement is recorded; only on
            // full scans, where the 15m series is already in scanCache (on
            // management-only cycles it would be an extra fetch every minute).
            const thesisCandles = await loadThesisCandles(huntFetch, pending.symbol, {
              style: resolvedStyle,
              wantStyleCandles: thesisStyleAware || !opts?.isManagementOnly,
              confirmCandles: pendingCandles,
              h4Window: LEGACY_H4_WINDOW,
            });
            const thesisResult: ThesisValidationResult = validatePendingOrderThesis(
              {
                order_id: pending.order_id,
                symbol: pending.symbol,
                direction: pending.direction as "long" | "short",
                entry_price: pending.entry_price,
                signal_reason: pending.signal_reason,
              },
              thesisValidationOpts(config, thesisCandles, { fotsiResult: _fotsiResult, lastGamePlan: _lastGamePlanForValidation, style: resolvedStyle }),
            );

            // Recorded whether or not a check is allowed to act, so the firing
            // rate of each is answerable from scan_logs.
            thesisObs.push({
              symbol: pending.symbol,
              direction: pending.direction,
              acted: !thesisResult.valid,
              checks: thesisResult.checks,
            });
            if (!thesisResult.valid) {
              await supabase.from("pending_orders").update({
                status: "cancelled",
                terminal_reason: (thesisResult.checkType === "direction_flip"
                  ? "CANCELLED_DIRECTION_FLIP" : "CANCELLED_THESIS_FOTSI") as TerminalReason,
                reset_reason: thesisResult.checkType === "direction_flip" ? "direction_flip" : "thesis_invalid",
                hard_invalidation: true,
                cancel_reason: thesisResult.reason,
                thesis_cancel_reason: thesisResult.cancelReason,
                resolved_at: new Date().toISOString(),
              }).eq("order_id", pending.order_id).eq("user_id", userId);
          pollCtx.branch = "thesis_invalid"; pollCtx.after = "cancelled";
              if (!isShadow) pendingCancelled++;
              console.log(`[pending] THESIS INVALID: ${pending.symbol} ${pending.direction} — ${thesisResult.checkType}: ${thesisResult.reason}`);
              // Telegram notification for thesis cancellation
              if (!isShadow && telegramChatIds.length > 0 && shouldNotify("thesis_invalidated")) {
                const msg = `⚠️ <b>Thesis Invalidated — Order Cancelled</b>\n\n` +
                  `<b>Symbol:</b> ${pending.symbol}\n` +
                  `<b>Direction:</b> ${pending.direction.toUpperCase()}\n` +
                  `<b>Check:</b> ${thesisResult.checkType}\n` +
                  `<b>Reason:</b> ${thesisResult.reason}`;
                await Promise.all(telegramChatIds.map(async (chatId: string) => {
                  try {
                    await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/telegram-notify`, {
                      method: "POST",
                      headers: { "Content-Type": "application/json", Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}` },
                      body: JSON.stringify({ chat_id: chatId, message: msg }),
                    });
                  } catch (e: any) { console.warn(`Telegram notify failed [${chatId}]:`, e?.message); }
                }));
              }
              continue;
            }
          } catch (tvErr: any) {
            // Fail-open: thesis validation error — keep order alive
            console.warn(`[pending] Thesis validation error for ${pending.symbol}: ${tvErr?.message}`);
          }
        }

        // ═══════════════════════════════════════════════════════════════════
        // ── ZONE CONFIRMATION ENTRY STATE MACHINE ──
        // States: "pending" → "awaiting_confirmation" → "filled"/"cancelled"
        // When price touches the zone, instead of immediately filling, we
        // transition to "awaiting_confirmation" and wait for a 5m CHoCH
        // confirming reversal before entering at live price.
        // ═══════════════════════════════════════════════════════════════════

        // Parse impulse data from signal_reason for invalidation check
        let impulseData: { high: number; low: number } | null = null;
        try {
          const signalReasonParsed = typeof pending.signal_reason === "string" ? JSON.parse(pending.signal_reason) : pending.signal_reason;
          if (signalReasonParsed?.impulseZone?.impulse) {
            impulseData = signalReasonParsed.impulseZone.impulse;
          }
        } catch { /* ignore parse errors */ }

        // ── Branch A: Order is in "pending" status — check if price touched zone ──
        if (pending.status === "pending") {
          const filled = pending.direction === "long"
            ? lastCandle.low <= entryPrice
            : lastCandle.high >= entryPrice;

          // ── Touch-detection provenance ──
          // Measured 2026-09-07: 31 pending orders over 48 hours, 0 filled, and
          // confirmation_attempts 0 on EVERY one — while 110 evaluations that
          // day had price inside a zone. So orders never reach zone touch, and
          // four theories for why have now been wrong: the zone-exit reset (2
          // orders in 60 days), supersession (the level did not move), credit
          // starvation (refusals retry; only gaveUp abandons), and a CHECK
          // constraint (the live schema already allowed the value).
          //
          // The comparison itself has never been observed. It reads ONE bar —
          // the last of the entry-timeframe series — so it fails silently if
          // that bar is stale, if the series lags, or if price dipped through
          // the level and recovered inside a bar this loop did not see.
          // Record the inputs rather than infer from the outcome again.
          const tdBarTimeMs = lastCandle.datetime ? Date.parse(lastCandle.datetime) : NaN;
          const tdStalenessMin = Number.isFinite(tdBarTimeMs)
            ? (Date.now() - tdBarTimeMs) / 60000 : null;
          // The pending loop runs outside the per-pair scope, so `spec` is not
          // in scope here — resolve it from the order's own symbol.
          const tdSpec = SPECS[pending.symbol] || SPECS["EUR/USD"];
          const tdDistancePips = (pending.direction === "long"
            ? lastCandle.low - entryPrice
            : entryPrice - lastCandle.high) / tdSpec.pipSize;
          touchObs.push({
            symbol: pending.symbol,
            direction: pending.direction,
            orderId: pending.order_id,
            entryPrice,
            barLow: lastCandle.low,
            barHigh: lastCandle.high,
            barClose: lastCandle.close,
            barTime: lastCandle.datetime ?? null,
            barStalenessMin: tdStalenessMin,
            interval: pendingInterval,
            barsInSeries: pendingCandles.length,
            // How far the bar was from triggering, in pips. Negative means it
            // DID reach the level, so a negative value here with filled=false
            // would mean the comparison itself is wrong rather than the data.
            distancePips: tdDistancePips,
            filled,
          });

          // ── V2 ARM GATE (route2Lifecycle) ──
          // `filled` above is the bar-state test: lastCandle.high >= entry on
          // the FORMING bar, which stays true for the rest of that bar once it
          // spikes through. On b64d4d7b that re-armed the hunt 60 s after a
          // reset with no new market touch — the 1m tape showed highs 7.8 pips
          // short of the entry. Classify the touch as an event instead.
          const touchVerdict = filled
            ? classifyTouch({
              direction: pending.direction as "long" | "short",
              entryPrice,
              barTime: lastCandle.datetime ?? null,
              barHigh: lastCandle.high, barLow: lastCandle.low,
              lastConsumedBarTime: pending.last_touch_bar_time ?? null,
              lastConsumedExtreme: pending.last_consumed_touch_extreme != null
                ? Number(pending.last_consumed_touch_extreme) : null,
            })
            : null;
          if (filled && touchVerdict === "ALREADY_CONSUMED_TOUCH") {
            pollCtx.branch = "rearm_suppressed_stale_bar";
            pollSink.push(buildPollRecord({
              pendingId: pending.order_id, pollTimestamp: pollAt, pollerName,
              candlesAvailable: pendingCandles.length, currentPrice, statusBefore: pending.status,
              zoneTouchDetected: false, zoneTouchBarTime: lastCandle.datetime ?? null,
              branchTaken: "rearm_suppressed_stale_bar", statusAfter: pending.status,
              touchId: route2TouchId(pending.order_id, lastCandle.datetime ?? null, pending.confirmation_arm_count ?? 0),
              touchVerdict, lifecycleVersion: ROUTE2_LIFECYCLE_VERSION,
            }));
            console.log(`[pending] ${pending.symbol} ${pending.direction} — re-arm suppressed: touch on bar ${lastCandle.datetime} already consumed (no new crossing)`);
            continue;
          }

          if (filled && touchVerdict !== null) {
            // Price touched the zone! Transition to confirmation hunting mode.
            const nowStr = new Date().toISOString();
            const armCount = (pending.confirmation_arm_count ?? 0) + 1;
            const tId = route2TouchId(pending.order_id, lastCandle.datetime ?? null, armCount);
            // The protected window: ORDINARY zone departures cannot end the
            // hunt before one complete confirm-TF candle has closed after the
            // touch. Measured hunts before this were 3.4 s and 60.0 s against
            // a 5m confirmation requirement — the two clocks were in
            // incompatible units.
            const minUntil = confirmationMinObservationUntil(nowStr, confirmationTF);
            const { error: touchErr } = await supabase.from("pending_orders").update({
              status: "awaiting_confirmation",
              zone_touch_time: nowStr,
              // The market event and the system noticing it are different
              // instants. Only the wall clock was recorded before, so poll
              // detection latency was invisible.
              //
              // `market_touch_bar_time` is the ENTRY-TF bar that contained the
              // touch — its OPEN stamp, so up to one bar interval before the
              // touch itself. Verified on NZD/CAD b64d4d7b: bar stamp 21:45,
              // true 1m touch 21:48, detection 21:51 — the bar stamp
              // overstates latency by 3 of the 6 minutes it implies.
              //
              // `market_touch_time` is therefore left NULL. The scanner does
              // not fetch 1m on this path and cannot observe the instant, and
              // a value that reads as the touch time but is really the bar
              // open makes every latency figure wrong. The tight bound comes
              // from route2_poll_log instead: the touch lies between the last
              // poll that saw none and the poll that detected it.
              market_touch_bar_time: lastCandle.datetime ?? null,
              market_touch_time: null,
              system_detection_time: nowStr,
              zone_story_at_touch: (pending as any).zone_story_at_creation ?? null,
              confirmation_attempts: 0,
              // ── V2 lifecycle state ──
              last_touch_bar_time: lastCandle.datetime ?? null,
              last_touch_detection_time: nowStr,
              last_consumed_touch_id: tId,
              last_consumed_touch_extreme: touchExtreme(
                pending.direction as "long" | "short", lastCandle.high, lastCandle.low),
              confirmation_arm_count: armCount,
              confirmation_armed_at: nowStr,
              confirmation_min_observation_until: minUntil,
              rearm_reason: touchVerdict,
              touch_consumed: true,
              strategy_version: ROUTE2_LIFECYCLE_VERSION,
            }).eq("order_id", pending.order_id).eq("user_id", userId);
            pollSink.push(buildPollRecord({
              pendingId: pending.order_id, pollTimestamp: pollAt, pollerName,
              candlesAvailable: pendingCandles.length, currentPrice, statusBefore: pending.status,
              zoneTouchDetected: true, zoneTouchBarTime: lastCandle.datetime ?? null,
              branchTaken: "zone_touched", statusAfter: "awaiting_confirmation",
              touchId: tId, touchVerdict, minObservationUntil: minUntil,
              lifecycleVersion: ROUTE2_LIFECYCLE_VERSION,
            }));
            if (touchErr) {
              // This write has never been checked. If the database rejects it
              // the order silently stays 'pending' and the confirmation hunt
              // never starts — indistinguishable from price never arriving,
              // which is the shape of every dead end so far.
              console.error(`[pending] ZONE TOUCH WRITE FAILED for ${pending.symbol} ${pending.direction}: ${touchErr.message}`);
              (touchObs[touchObs.length - 1] as any).writeError = touchErr.message;
            }
            if (!isShadow) pendingConfirmationHunting++;
            console.log(`[pending] ${pending.symbol} ${pending.direction} — ZONE TOUCHED @ ${entryPrice}, entering confirmation hunt mode (5m CHoCH)`);

            // Send Telegram notification: zone touched, hunting confirmation
            if (!isShadow && telegramChatIds.length > 0 && shouldNotify("zone_touched")) {
              const emoji = pending.direction === "long" ? "🟡" : "🟡";
              const msg = `${emoji} <b>Zone Touched — Hunting Confirmation</b>\n\n` +
                `<b>Symbol:</b> ${pending.symbol}\n` +
                `<b>Direction:</b> ${pending.direction.toUpperCase()}\n` +
                `<b>Zone:</b> ${pending.entry_zone_type} [${parseFloat(pending.entry_zone_low || "0").toFixed(5)} - ${parseFloat(pending.entry_zone_high || "0").toFixed(5)}]\n` +
                `<b>Waiting for:</b> ${pending.direction === "short" ? "Bearish" : "Bullish"} CHoCH on 5m\n` +
                `<b>Entry Level:</b> ${entryPrice}`;
              await Promise.all(telegramChatIds.map(async (chatId: string) => {
                try {
                  await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/telegram-notify`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json", Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}` },
                    body: JSON.stringify({ chat_id: chatId, message: msg }),
                  });
                } catch (e: any) { console.warn(`Telegram notify failed [${chatId}]:`, e?.message); }
              }));
            }
            continue;
          }
          // Price hasn't touched zone yet — nothing to do, keep waiting
          continue;
        }

        // ── Branch B: Order is in "awaiting_confirmation" — check for CHoCH ──
        if (pending.status === "awaiting_confirmation") {
          if (!isShadow) pendingConfirmationHunting++;

          // Check if impulse is broken (zone invalidation)
          if (impulseData && isImpulseBroken(currentPrice, impulseData.high, impulseData.low, pending.direction as "long" | "short")) {
            await supabase.from("pending_orders").update({
              status: "cancelled",
              terminal_reason: "CANCELLED_IMPULSE_BROKEN" as TerminalReason,
              reset_reason: "impulse_broken",
              hard_invalidation: true,
              cancel_reason: `Impulse broken — price ${currentPrice} exceeded origin (high: ${impulseData.high}, low: ${impulseData.low})`,
              resolved_at: new Date().toISOString(),
            }).eq("order_id", pending.order_id).eq("user_id", userId);
          pollCtx.branch = "impulse_broken"; pollCtx.after = "cancelled";
            if (!isShadow) pendingCancelled++;
            console.log(`[pending] Cancelled ${pending.symbol} ${pending.direction} — impulse broken at ${currentPrice}`);
            continue;
          }

          // Check if price left the zone (use refined zone bounds when available)
          const rawRefLow = parseFloat(pending.refined_zone_low || "0");
          const rawRefHigh = parseFloat(pending.refined_zone_high || "0");
          const hasRefZone = rawRefLow > 0 && rawRefHigh > 0;
          const zoneLow = hasRefZone ? rawRefLow : parseFloat(pending.entry_zone_low || "0");
          const zoneHigh = hasRefZone ? rawRefHigh : parseFloat(pending.entry_zone_high || "0");
          // `zoneExitDirectionAware` (default OFF): leaving a demand zone UPWARD
          // is the bounce the setup is waiting for, not a failure. Resetting
          // there clears zone_touch_time, which seeds zoneTouchIdx below, so the
          // CHoCH hunt is abandoned exactly when the CHoCH is forming. Fills
          // happen at market on confirmation, so price having moved away is not
          // itself a reason to stop. The hunt stays bounded by expires_at.
          // The pending-order loop runs outside the per-pair scope, so this
          // reads the mapped global config rather than pairConfig.
          const zoneExitAware = (config as any).zoneExitDirectionAware === true;
          const zoneExit = (zoneLow > 0 && zoneHigh > 0)
            ? classifyZoneExit(
              currentPrice, zoneLow, zoneHigh, pending.direction as "long" | "short",
              undefined, (config as any).zoneChaseMaxZoneWidths,
            )
            : "inside";
          // A favourable exit keeps the hunt alive only while price is still
          // near the zone. Beyond zoneChaseMaxZoneWidths it resets like any
          // other exit — filling at market that far away is a chase against a
          // zone-derived stop, not the setup that was staged.
          // A Breaker Live order is a plain limit order: once touched it fills on this poll, so leaving the zone never resets it.
          // A My Levels order (owner's line ± room) is always direction-aware: price leaving the band the right way is the
          // reaction the hunt waits for; only leaving it the wrong way (through the line) resets the hunt.
          const resetsHuntRaw = isBreakerOrder(pending) ? false
            : (zoneExitAware || isMyLevelsOrder(pending)) ? zoneExit !== "inside" && zoneExit !== "left_favourable" : zoneExit !== "inside";
          if (zoneExit !== "inside" && !resetsHuntRaw) {
            console.log(`[pending] ${pending.symbol} ${pending.direction} — price left zone favourably (${currentPrice}), keeping the hunt alive`);
          }
          // ── V2: ORDINARY departures cannot pre-empt the first confirm close ──
          // A zone departure is normal retest texture across a refined zone
          // whose median width is 1.60 pips (0.094 H1 ATR); it is not evidence
          // against the setup. Terminating on it in seconds made a close-based
          // CHoCH unreachable. HARD invalidations are unaffected and still
          // fire immediately — see route2Lifecycle.RESET_SEVERITY.
          const r2Gate = mayResetNow(zoneExit, pollAt,
            pending.confirmation_min_observation_until ?? null);
          const resetsHunt = resetsHuntRaw && r2Gate.allowed;
          if (resetsHuntRaw && r2Gate.deferred) {
            console.log(`[pending] ${pending.symbol} ${pending.direction} — ${zoneExit} DEFERRED until ${pending.confirmation_min_observation_until} (V2 min confirmation window)`);
            pollSink.push(buildPollRecord({
              pendingId: pending.order_id, pollTimestamp: pollAt, pollerName,
              candlesAvailable: pendingCandles.length, currentPrice, statusBefore: pending.status,
              zoneExit, branchTaken: "reset_deferred_min_window", statusAfter: pending.status,
              touchId: pending.last_consumed_touch_id ?? null,
              minObservationUntil: pending.confirmation_min_observation_until ?? null,
              resetDeferred: true, resetSeverity: r2Gate.severity,
              lifecycleVersion: ROUTE2_LIFECYCLE_VERSION,
            }));
          }
          if (resetsHunt) {
            // Price left zone without confirming — reset to pending, wait for next approach
            const attempts = (pending.confirmation_attempts || 0) + 1;
            // NOTE confirmation_attempts counts ABANDONMENTS, not hunts. Reading
            // it as hunting activity inverts its meaning.
            huntObs.push({
              symbol: pending.symbol, direction: pending.direction, orderId: pending.order_id,
              outcome: "reset_zone_exit", zoneExit, currentPrice, zoneLow, zoneHigh, attempts,
            });
            await supabase.from("pending_orders").update({
              status: "pending",
              zone_touch_time: null,
              confirmation_attempts: attempts,
              // last_touch_bar_time / last_consumed_touch_extreme are
              // DELIBERATELY retained: they are what stops this same bar from
              // re-arming. They are overwritten by the next genuine touch.
              reset_reason: zoneExit,
              hard_invalidation: false,
              confirmation_min_observation_until: null,
            }).eq("order_id", pending.order_id).eq("user_id", userId);
            pollSink.push(buildPollRecord({
              pendingId: pending.order_id, pollTimestamp: pollAt, pollerName,
              candlesAvailable: pendingCandles.length, currentPrice, statusBefore: pending.status,
              zoneExit, branchTaken: "zone_exit_reset", statusAfter: "pending",
              touchId: pending.last_consumed_touch_id ?? null,
              resetDeferred: false, resetSeverity: r2Gate.severity,
              lifecycleVersion: ROUTE2_LIFECYCLE_VERSION,
            }));
            if (!isShadow) pendingConfirmationHunting--;
            console.log(`[pending] ${pending.symbol} ${pending.direction} — price left zone (${currentPrice}, ${zoneExit}), reset to pending (attempt ${attempts})`);
            continue;
          }

          // Fetch 5m candles for CHoCH detection
          // ── Confirmation timeframe: the style's, not a literal 5m ──
          //
          // This read "5m" unconditionally while zone-confirmation-scanner —
          // the other half of the same lifecycle — resolved it per style at
          // :304. Harmless for a scalper, whose confirmation TF IS 5m. For a
          // swing trader it meant a Weekly-bias, Daily-structure, 4H/1H zone
          // being adjudicated by five-minute candles: "a setup decided on noise
          // the style deliberately ignores", in the words of the module that
          // defines the mapping.
          //
          // bot-scanner already IMPORTED STYLE_CONFIRMATION_TIMEFRAME and used
          // it in exactly one place — a console.log at :2174 announcing the
          // right timeframe before hunting on the wrong one.
          // My Levels: each order carries the My Levels style's reversal-check timeframe (signal_reason.myLevels.confirmTf).
          let confirmTF = confirmationTF;
          if (isMyLevelsOrder(pending)) {
            try {
              const c = (typeof pending.signal_reason === "string" ? JSON.parse(pending.signal_reason) : pending.signal_reason)?.myLevels?.confirmTf;
              if (c === "1m" || c === "5m" || c === "15m" || c === "30m") confirmTF = c;
            } catch { /* the style's timeframe */ }
          }
          const confirmRange = getEntryRange(confirmTF);
          const confirmCandles = await huntFetch(pending.symbol, confirmTF, confirmRange, "pending_confirmation");
          if (confirmCandles.length < MIN_CONFIRMATION_CANDLES) {
            console.log(`[pending] ${pending.symbol} — insufficient ${confirmTF} candles for confirmation (${confirmCandles.length})`);
            huntObs.push({
              symbol: pending.symbol, direction: pending.direction, orderId: pending.order_id,
              outcome: "insufficient_candles", candles: confirmCandles.length, confirmTF,
            });
            continue;
          }

          // Determine the candle index when zone was touched (approximate from zone_touch_time)
          let zoneTouchIdx: number | undefined;
          if (pending.zone_touch_time) {
            const touchTime = new Date(pending.zone_touch_time).getTime();
            for (let i = confirmCandles.length - 1; i >= 0; i--) {
              const candleTime = new Date(confirmCandles[i].datetime).getTime();
              if (candleTime <= touchTime) { zoneTouchIdx = i; break; }
            }
          }

          // Run zone confirmation detection (delegates to confirmationHierarchy first, falls back to legacy tiers)
          // Breaker Live (plain limit order, owner decision 2026-12-09): the recorded touch IS the entry — no 5m confirmation.
          const confirmationSignal = isBreakerOrder(pending)
            ? breakerTouchSignal(confirmCandles.length, entryPrice) as any
            : detectZoneConfirmation(
              confirmCandles,
              pending.direction as "long" | "short",
              resolveZoneConfirmationConfig((config as any).__rawConfigJson),
              zoneTouchIdx,
              pending.symbol,
              (zoneLow > 0 && zoneHigh > 0) ? { zoneHigh, zoneLow } : undefined,
            );

          if (!confirmationSignal) {
            // No confirmation yet — keep hunting (all 3 tiers checked)
            console.log(`[pending] ${pending.symbol} ${pending.direction} — awaiting confirmation (no tier passed)`);
            // zoneTouchIdx undefined means the hunt is scanning the WHOLE series
            // rather than the window since the touch — the shape of the
            // TwelveData timezone bug, worth seeing if it returns.
            pollSink.push(buildPollRecord({
              pendingId: pending.order_id, pollTimestamp: pollAt, pollerName,
              candlesAvailable: confirmCandles.length, currentPrice, statusBefore: pending.status,
              confirmationChecked: true, confirmationResult: "no_tier_passed",
              branchTaken: "awaiting_confirmation", statusAfter: pending.status,
              touchId: pending.last_consumed_touch_id ?? null,
              minObservationUntil: pending.confirmation_min_observation_until ?? null,
              lifecycleVersion: ROUTE2_LIFECYCLE_VERSION,
            }));
            await supabase.from("pending_orders").update({
              confirmation_checks_count: (pending.confirmation_checks_count ?? 0) + 1,
              // Compare-and-set. The other poller can cancel this row in the
              // same minute; an unguarded counter bump would write to an order
              // that is already resolved. Under contention the counter may
              // under-count, which is the safe direction — route2_poll_log
              // holds the authoritative per-check record either way.
            }).eq("order_id", pending.order_id).eq("user_id", userId)
              .eq("status", "awaiting_confirmation");
            huntObs.push({
              symbol: pending.symbol, direction: pending.direction, orderId: pending.order_id,
              outcome: "no_tier_passed", hasRefZone,
              zoneTouchIdxFound: zoneTouchIdx !== undefined,
              candlesSinceTouch: zoneTouchIdx !== undefined ? confirmCandles.length - 1 - zoneTouchIdx : null,
              candles: confirmCandles.length, confirmTF,
            });
            continue;
          }

          // ── Tier gate: require Tier 1 when no refined zone is available ──
          // Without a refined zone, we're watching a broad HTF zone (20-30 pips).
          // Tier 2 (wick-based CHoCH) and Tier 3 (reversal pattern) are too weak
          // for such an imprecise area. Only a close-based CHoCH (Tier 1) provides
          // enough evidence that the level is holding.
          if (!hasRefZone && confirmationSignal.tier !== 1) {
            console.log(`[pending] ${pending.symbol} ${pending.direction} — T${confirmationSignal.tier} signal rejected (no refined zone, Tier 1 required)`);
            // A confirmation WAS found and thrown away. If this is the common
            // outcome, the Tier 1 requirement is the binding constraint rather
            // than the market failing to confirm.
            huntObs.push({
              symbol: pending.symbol, direction: pending.direction, orderId: pending.order_id,
              outcome: "tier_rejected_no_refined_zone", tier: confirmationSignal.tier,
              signalType: confirmationSignal.type, displacement: confirmationSignal.displacement,
            });
            continue;
          }

          // ═══════════════════════════════════════════════════════════════
          // CHoCH CONFIRMED! Enter the trade at live price.
          // ═══════════════════════════════════════════════════════════════
          console.log(`[pending] ${pending.symbol} ${pending.direction} — CONFIRMED! ${formatConfirmationSummary(confirmationSignal)}`);
          console.log(`[pending] Confirmation tier: ${confirmationSignal.tier}, type: ${confirmationSignal.type}`);

          // L3 Fix: Check Gate 4/5 (max positions, max per symbol) at fill time,
          // with the same caps as placement (step 12 single owner).
          const huntCaps = resolvePositionCaps((config as any).__rawConfigJson, "hunt_fill", config);
          // Candidate C is capped against its OWN hypothetical book (C fills
          // not yet closed), never A's positions; A reads openPosArr as before.
          let capBook: any[] = openPosArr;
          if (isShadow) {
            if (shadowBook === null) {
              const { data: bookRows, error: bookErr } = await supabase.from("trade_attribution")
                .select("symbol, direction")
                .eq("user_id", userId).eq("bot_id", SHADOW_BOT_ID)
                .not("filled_at", "is", null).is("closed_at", null);
              if (bookErr) {
                pollCtx.branch = "shadow_book_unavailable";
                continue;
              }
              shadowBook = shadowBookFromAttribution(bookRows);
            }
            capBook = shadowBook;
          }
          const currentOpenCount = capBook.length;
          const currentSymbolCount = capBook.filter((p: any) => p.symbol === pending.symbol).length;
          if (currentOpenCount >= huntCaps.maxOpenPositions) {
            console.log(`[pending] SKIPPED confirmed fill ${pending.symbol} ${pending.direction} — max open positions reached (${currentOpenCount}/${huntCaps.maxOpenPositions})`);
            await supabase.from("pending_orders").update({
              status: "cancelled",
              terminal_reason: "CANCELLED_POSITION_CAP" as TerminalReason,
              cancel_reason: `Max open positions reached (${currentOpenCount}/${huntCaps.maxOpenPositions}) at confirmation time`,
              resolved_at: new Date().toISOString(),
            }).eq("order_id", pending.order_id).eq("user_id", userId);
            if (!isShadow) pendingCancelled++;
            // A confirmed setup, killed at the last step. The most expensive
            // outcome in the list: everything worked and the trade still did
            // not happen.
            huntObs.push({
              symbol: pending.symbol, direction: pending.direction, orderId: pending.order_id,
              outcome: "blocked_max_open_positions", tier: confirmationSignal.tier,
              openCount: currentOpenCount, cap: huntCaps.maxOpenPositions, capsMode: huntCaps.mode,
            });
            continue;
          }
          if (currentSymbolCount >= huntCaps.maxPerSymbol) {
            console.log(`[pending] SKIPPED confirmed fill ${pending.symbol} ${pending.direction} — max per symbol reached (${currentSymbolCount}/${huntCaps.maxPerSymbol})`);
            await supabase.from("pending_orders").update({
              status: "cancelled",
              terminal_reason: "CANCELLED_POSITION_CAP" as TerminalReason,
              cancel_reason: `Max per symbol reached (${currentSymbolCount}/${huntCaps.maxPerSymbol}) at confirmation time`,
              resolved_at: new Date().toISOString(),
            }).eq("order_id", pending.order_id).eq("user_id", userId);
            if (!isShadow) pendingCancelled++;
            huntObs.push({
              symbol: pending.symbol, direction: pending.direction, orderId: pending.order_id,
              outcome: "blocked_max_per_symbol", tier: confirmationSignal.tier,
              symbolCount: currentSymbolCount, cap: huntCaps.maxPerSymbol, capsMode: huntCaps.mode,
            });
            continue;
          }
          // Same-direction stacking, checked here as well as on the market path.
          // Gate 4/5 above only count positions; the market path additionally
          // refuses a second position in the same direction (see the
          // sameDirectionExists check in evaluateGates) and this path did not.
          // A pending order that armed while an identical position was already
          // open therefore filled anyway. Measured 2026-09-02: four GBP/JPY
          // longs and two EUR/USD longs, opened across separate cycles with
          // near-identical entries, all closed at SL — 1,666 of a 3,406
          // drawdown, or 49%, from four duplicated ideas on two symbols.
          const sameDirOpen = capBook.some((p: any) =>
            p.symbol === pending.symbol && p.direction === pending.direction
          );
          if (sameDirOpen && !config.allowSameDirectionStacking) {
            console.log(`[pending] SKIPPED confirmed fill ${pending.symbol} ${pending.direction} — same-direction position already open`);
            await supabase.from("pending_orders").update({
              status: "cancelled",
              terminal_reason: "CANCELLED_POSITION_CAP" as TerminalReason,
              cancel_reason: `Same-direction ${pending.direction} position already open at confirmation time`,
              resolved_at: new Date().toISOString(),
            }).eq("order_id", pending.order_id).eq("user_id", userId);
            if (!isShadow) pendingCancelled++;
            continue;
          }

          // Scalper15: the target is a fixed 1H level, so the R it offers depends on where the fill lands. Re-check the
          // placement's minimum at the real price; below it, the trade the setting asked for no longer exists.
          if (isScalper15Order(pending)) {
            const s15R = s15PlannedR(pending.direction === "long" ? 1 : -1, currentPrice, Number(pending.stop_loss), Number(pending.take_profit));
            if (!(s15R >= s15.minPlannedR)) {
              const why = `Scalper15: ${Number.isFinite(s15R) ? s15R.toFixed(2) : "no"}R to the 1H target at the confirmation price ${currentPrice} < ${s15.minPlannedR}R`;
              await supabase.from("pending_orders").update({
                status: "cancelled", cancel_reason: why, resolved_at: new Date().toISOString(),
              }).eq("order_id", pending.order_id).eq("user_id", userId);
              pollCtx.branch = "scalper15_r_below_min"; pollCtx.after = "cancelled";
              if (!isShadow) pendingCancelled++;
              huntObs.push({ symbol: pending.symbol, direction: pending.direction, orderId: pending.order_id, outcome: "SCALPER15_R_BELOW_MIN", tier: confirmationSignal.tier });
              console.log(`[pending] ${pending.symbol} ${pending.direction} — ${why}`);
              continue;
            }
          }

          // My Levels: stop and target re-anchored to the real fill (stop beyond the line + room, at least the pair's minimum
          // stop from the fill; target re-picked from the owner's lines), size scaled to keep the money at risk. The owner
          // then adjusts them on the position (owner decision 2026-12-24).
          let mylFill: Record<string, unknown> | null = null;
          let mylOverrides: Record<string, unknown> | null = null;
          if (isMyLevelsOrder(pending)) {
            let mylSr: any = {};
            try { mylSr = typeof pending.signal_reason === "string" ? JSON.parse(pending.signal_reason) : (pending.signal_reason || {}); } catch { /* keep planned geometry */ }
            const ctx = mylSr?.myLevels as MyLevelsOrderCtx | undefined;
            if (ctx && Number.isFinite(ctx.line) && Number.isFinite(ctx.room) && Number.isFinite(ctx.minStop) && Array.isArray(ctx.levels)) {
              const g = myLevelsFillGeometry({
                direction: pending.direction as "long" | "short", fill: currentPrice, ctx,
                plannedEntry: entryPrice, plannedStop: Number(pending.stop_loss), plannedSize: Number(pending.size),
              });
              mylFill = { plannedStop: Number(pending.stop_loss), plannedTarget: Number(pending.take_profit), plannedSize: Number(pending.size), ...g };
              if (ctx.management) mylOverrides = myLevelsTradeOverrides(ctx.management);
              pending.stop_loss = g.stop; pending.take_profit = g.target; pending.size = g.size;
              console.log(`[my-levels] ${pending.symbol} fill ${currentPrice}: SL ${g.stop} · TP ${g.target} (${g.targetWhy}, ${g.ratio.toFixed(2)}R) · ${g.size} lots`);
            }
          }

          // Confirmation is go/no-go — fill at current market price (already inside refined zone)
          const actualFillPrice = currentPrice;
          console.log(`[pending] CONFIRMED FILL ${pending.symbol} ${pending.direction} — confirmed @ refined zone, fill at ${actualFillPrice} (zone entry was ${entryPrice})`);


          const positionId = pending.order_id;
          const orderId = crypto.randomUUID().slice(0, 8);
          const nowStr = new Date().toISOString();
          const exitFlags = pending.exit_flags || {};

          // Build signal_reason with limit order provenance + confirmation data
          let parsedSignalReason: any = {};
          try { parsedSignalReason = typeof pending.signal_reason === "string" ? JSON.parse(pending.signal_reason) : (pending.signal_reason || {}); } catch {}
          // ONE canonical record — see route2Confirmation.ts. Pending row,
          // position snapshot, signal_reason and Telegram all read this.
          const confirmationRecord = buildConfirmationRecord(confirmationSignal, confirmTF, {
            candleTime: confirmCandles[confirmationSignal.candleIndex]?.datetime ?? null,
            zoneTouchTime: pending.zone_touch_time ?? null,
          });
          const route2Provenance = buildRoute2Provenance(pending as Record<string, unknown>);
          // Step 9: size at the ACTUAL fill — fill price, the order's stop, the
          // balance now, one fixed risk %. If it cannot be computed exactly
          // (missing FX rate), do not fill this cycle; the order stays armed.
          const fillSizing = simp.sizingMode === "fill_time"
            ? fillTimeSize({
                balance, riskPercent: simp.riskPercent, fillPrice: actualFillPrice, stop: Number(pending.stop_loss),
                symbol: pending.symbol, rateMap, commissionPerLot: avgCommissionPerLot, maxLotsPerTrade: simp.maxLotsPerTrade,
              })
            : null;
          if (fillSizing && !fillSizing.ok) {
            console.warn(`[pending] ${pending.symbol} ${pending.direction} — fill-time sizing unavailable (${fillSizing.reason}); not filling ${pending.order_id} this cycle`);
            pollCtx.branch = "fill_sizing_unavailable";
            pollCtx.after = pending.status;
            huntObs.push({ symbol: pending.symbol, direction: pending.direction, orderId: pending.order_id, outcome: "FILL_SIZING_UNAVAILABLE", tier: confirmationSignal.tier });
            continue;
          }
          // Step 15: the fill-sizing record attribution stores (section F). Stop
          // distance in pips and whether the fill landed inside the floor are
          // RECORDED only — the fill-floor policy is unchanged (open decision).
          const fillFloorPips = Number(((pending as any).dry_run_context?.route2Stop?.floorPips) ?? NaN);
          const fillSizingRecord = fillSizing ? {
            ...fillSizing,
            stopDistancePips: fillSizing.stopDistance / (SPECS[pending.symbol] || SPECS["EUR/USD"]).pipSize,
            insideFloor: Number.isFinite(fillFloorPips)
              ? fillSizing.stopDistance / (SPECS[pending.symbol] || SPECS["EUR/USD"]).pipSize < fillFloorPips - 1e-9
              : null,
          } : null;
          const signalReason = {
            ...(fillSizing ? { fillSizing } : {}),
            ...parsedSignalReason,
            ...(mylFill ? { myLevelsFill: mylFill, originalSL: mylFill.stop, originalTP: mylFill.target } : {}),
            filledFromLimitOrder: true,
            confirmationEntry: true,
            confirmation: {
              ...confirmationRecord,
              zoneTouchTime: pending.zone_touch_time,
              // Counts ABANDONMENTS, not hunts; kept for existing readers.
              confirmationAttempts: pending.confirmation_attempts || 0,
              confirmationArmCount: route2Provenance.confirmationArmCount,
              confirmationChecksCount: route2Provenance.confirmationChecksCount,
            },
            limitOrderOrigin: {
              orderType: pending.order_type,
              entryPrice,
              placedAt: pending.placed_at,
              filledAt: nowStr,
              zoneType: pending.entry_zone_type,
              zoneLow: parseFloat(pending.entry_zone_low || "0"),
              zoneHigh: parseFloat(pending.entry_zone_high || "0"),
            },
          };

          const r2Spec = SPECS[pending.symbol] || SPECS["EUR/USD"];
          const r2Telemetry = buildEntryTelemetry({
            route: "route2_pending",
            direction: pending.direction as "long" | "short",
            entryPrice: actualFillPrice,
            entryStopLoss: Number(pending.stop_loss),
            entryTakeProfit: pending.take_profit != null ? Number(pending.take_profit) : null,
            entryTime: nowStr,
            strategyBarTime: null,
            pipSize: r2Spec.pipSize,
            tradingStyle: (config as any)?.tradingStyle?.mode ?? null,
            zoneTimeframe: (pending as any).entry_zone_type ?? null,
            configSnapshot: entryConfigSnapshot(config as Record<string, unknown>),
            decisionSnapshot: entryDecisionSnapshot({
              zoneHigh: (pending as any).entry_zone_high ?? null,
              zoneLow: (pending as any).entry_zone_low ?? null,
              zoneType: (pending as any).entry_zone_type ?? null,
              setupId: (pending as any).order_id ?? null,
              route2: route2Provenance as unknown as Record<string, unknown>,
              confirmation: confirmationRecord as unknown as Record<string, unknown>,
            }),
            // From the ORIGINATING pending order, not a hard-coded default.
            strategyVersion: (pending as any).strategy_version ?? null,
            sourcePendingOrderId: (pending as any).id ?? null,
          });
          // ── ATOMIC FILL (route2_claim_and_fill) ──
          //
          // This path used to INSERT the position (error discarded) and then
          // mark the order filled with NO status guard at all. The claim and
          // the insert now commit in ONE transaction, guarded on
          // awaiting_confirmation AND the arm count this poll read; only a
          // `filled` result may continue to reasoning, counters, Telegram and
          // the broker mirror.
          const positionRow = {
            user_id: userId,
            position_id: positionId,
            symbol: pending.symbol,
            direction: pending.direction,
            size: (fillSizing ? fillSizing.lots : Number(pending.size)).toString(),
            ...r2Telemetry,
            // Inherited, not rebuilt. The decision was made when the order was
            // placed; rebuilding here would record the market at fill time and
            // quietly answer a different question.
            frozen_strategy_context: (pending as any).frozen_strategy_context ?? null,
            entry_price: actualFillPrice.toString(),  // L1: use actual fill price, not limit price
            current_price: currentPrice.toString(),
            stop_loss: pending.stop_loss.toString(),
            take_profit: pending.take_profit.toString(),
            open_time: nowStr,
            signal_reason: JSON.stringify(signalReason),
            order_id: orderId,
            position_status: "open",
            bot_id: BOT_ID,
            order_type: "limit",
            trigger_price: entryPrice.toString(),
            // Step 15: the order's lifecycle identity follows it into the position.
            signal_id: (pending as any).signal_id ?? null,
            // My Levels style: the position's own management (both managers read trade_overrides before the live config).
            ...(mylOverrides ? { trade_overrides: mylOverrides } : {}),
          };

          const pendingFillPatch = {
            terminal_reason: "FILLED" as TerminalReason,
            confirmation_checked_at: nowStr,
            confirmation_timeframe: confirmTF,
            confirmation_type: confirmationSignal.type,
            confirmation_tier: confirmationSignal.tier,
            confirmation_accepted: true,
            confirmation_accepted_at: nowStr,
            // Confirmation is go/no-go and the fill is immediate, so trigger
            // and fill are the same instant. Recorded separately anyway: if
            // they ever diverge, the record must be able to say so.
            trigger_timestamp: nowStr,
            fill_timestamp: nowStr,
            fill_price: actualFillPrice,
            entry_confirmation: confirmationRecord,
            zone_story_at_confirmation: (pending as any).zone_story_at_creation ?? null,
            zone_story_at_fill: (pending as any).zone_story_at_creation ?? null,
            fill_reason: `Confirmed ${confirmationSignal.type} @ ${actualFillPrice.toFixed(5)} (displacement: ${confirmationSignal.displacement.toFixed(2)}, signals: ${confirmationSignal.supportingSignals.join(", ")})`,
            filled_at: nowStr,
            resolved_at: nowStr,
            // Step 15: read by the order lifecycle trigger to write section F
            // atomically with the fill (same transaction as the position insert).
            fill_sizing: fillSizingRecord,
          };

          // Step 13: the account risk gate decides fills too (dry-run included,
          // so the dry run measures what the live account would do).
          if (propFirmGateResult.enabled && !propFirmGateResult.allowed) {
            console.warn(`[pending] ${pending.symbol} ${pending.direction} — account risk gate: ${propFirmGateResult.reason} — not filling ${pending.order_id}`);
            pollCtx.branch = "prop_firm_locked";
            pollCtx.after = pending.status;
            huntObs.push({ symbol: pending.symbol, direction: pending.direction, orderId: pending.order_id, outcome: "PROP_FIRM_LOCKED", tier: confirmationSignal.tier, reason: propFirmGateResult.reason });
            continue;
          }

          // DRY RUN order: record a hypothetical fill at the confirmation price.
          // Never a position — not even after unlock.
          if (isShadow) {
            // Candidate C: NO 17-A re-anchor. A's live fills keep the planned
            // stop and target, so C is recorded on the same terms: the fill at
            // the confirmation price, the order's stop/target, live fill-time
            // sizing. Never a position (dry_run = true, refused by the database).
            const shadowSizing = (fillSizingRecord ?? fillSizing) as Record<string, unknown> | null;
            const { error: shadowFillErr } = await supabase.from("pending_orders").update({
              ...pendingFillPatch,
              status: "filled",
              fill_sizing: shadowSizing,
              fill_reason: `[SHADOW C — hypothetical] ${pendingFillPatch.fill_reason}`,
              dry_run_context: {
                ...((pending as any).dry_run_context ?? {}), fillSizing: shadowSizing, fillPrice: actualFillPrice,
                fillReanchor: { status: "not_applied", reason: "shadow_arm_c" },
              },
            }).eq("id", (pending as any).id).eq("status", pending.status).eq("bot_id", SHADOW_BOT_ID).eq("dry_run", true);
            if (shadowFillErr) console.warn(`[shadow-zonemid] fill record failed for ${pending.order_id}: ${shadowFillErr.message}`);
            else shadowBook?.push({ symbol: pending.symbol, direction: pending.direction });
            pollCtx.branch = shadowFillErr ? "shadow_fill_write_failed" : "dry_run_fill";
            pollCtx.after = shadowFillErr ? pending.status : "filled";
            huntObs.push({ symbol: pending.symbol, direction: pending.direction, orderId: pending.order_id, outcome: "DRY_RUN_FILL", tier: confirmationSignal.tier });
            continue;
          }
          if ((pending as any).dry_run === true) {
            // Step 17-A (DRY RUN ONLY): a fill inside the pair's floor re-anchors
            // the stop to fill ∓ floor, the target to 1.1R from the fill, and is
            // re-sized at 0.5%; a re-anchor that would break the stop cap or the
            // order R:R gate is rejected and tagged, keeping the original geometry.
            // The live fill path below does not do this.
            const r2StopCtx = (pending as any).dry_run_context?.route2Stop ?? {};
            const dryGeo = dryRunFillGeometry({
              input: {
                symbol: pending.symbol, direction: pending.direction as "long" | "short", fillPrice: actualFillPrice,
                stop: Number(pending.stop_loss), target: Number(pending.take_profit),
                floorPips: Number.isFinite(fillFloorPips) ? fillFloorPips : null,
                capPips: typeof r2StopCtx.capPips === "number" ? r2StopCtx.capPips : null,
                pipSize: r2Spec.pipSize, tpRatio: config.tpRatio, orderRRMin: simp.orderRRMin, rateMap, commissionPerLot: avgCommissionPerLot,
              },
              baseSizing: (fillSizingRecord ?? fillSizing) as Record<string, unknown> | null,
              resize: (stop) => simp.sizingMode === "fill_time"
                ? fillTimeSize({
                    balance, riskPercent: simp.riskPercent, fillPrice: actualFillPrice, stop,
                    symbol: pending.symbol, rateMap, commissionPerLot: avgCommissionPerLot, maxLotsPerTrade: simp.maxLotsPerTrade,
                  }) as any
                : null,
            });
            const { error: dryErr } = await supabase.from("pending_orders").update({
              ...pendingFillPatch,
              status: "filled",
              stop_loss: dryGeo.stop,
              take_profit: dryGeo.target,
              fill_sizing: dryGeo.sizing,
              fill_reason: `[DRY RUN — hypothetical] ${pendingFillPatch.fill_reason}`,
              dry_run_context: { ...((pending as any).dry_run_context ?? {}), fillSizing: dryGeo.sizing, fillPrice: actualFillPrice, fillReanchor: dryGeo.record },
            }).eq("id", (pending as any).id).eq("status", pending.status);
            if (dryGeo.record.status !== "not_needed") {
              console.log(`[pending] ${pending.symbol} ${pending.direction} dry-run fill re-anchor: ${dryGeo.record.status}${dryGeo.record.reason ? ` (${dryGeo.record.reason})` : ""} — stop ${pending.stop_loss} → ${dryGeo.stop}`);
            }
            if (dryErr) console.warn(`[pending] dry-run fill record failed for ${pending.order_id}: ${dryErr.message}`);
            pollCtx.branch = "dry_run_fill";
            pollCtx.after = "filled";
            huntObs.push({ symbol: pending.symbol, direction: pending.direction, orderId: pending.order_id, outcome: "DRY_RUN_FILL", tier: confirmationSignal.tier });
            continue;
          }
          // Post-reset lock: no fills at all, not even of an order that
          // somehow survived the reset's cancellation.
          if (account.entries_locked === true) {
            console.warn(`[pending] ${pending.symbol} ${pending.direction} — entries locked (post-reset), not filling ${pending.order_id}`);
            pollCtx.branch = "entries_locked";
            pollCtx.after = pending.status;
            huntObs.push({ symbol: pending.symbol, direction: pending.direction, orderId: pending.order_id, outcome: "ENTRIES_LOCKED", tier: confirmationSignal.tier });
            continue;
          }

          const claim = await claimRoute2Fill(supabase, {
            pendingRowId: (pending as any).id,
            userId,
            expectedArmCount: (pending as any).confirmation_arm_count ?? null,
            pendingPatch: pendingFillPatch,
            position: positionRow,
          });
          if (claim.outcome !== "filled") {
            // No position was created and nothing committed. Do not notify,
            // mirror, count a trade, or add to openPosArr.
            const why = describeClaimMiss(claim);
            if (claim.outcome === "failed") console.error(`[pending] ${pending.symbol} ${pending.direction} — ${why}`);
            else console.warn(`[pending] ${pending.symbol} ${pending.direction} — ${why}`);
            pollCtx.branch = `fill_${claim.outcome}`;
            pollCtx.after = claim.outcome === "lost_race" ? (claim.currentStatus ?? pending.status) : pending.status;
            huntObs.push({
              symbol: pending.symbol, direction: pending.direction, orderId: pending.order_id,
              outcome: `FILL_${claim.outcome.toUpperCase()}`, tier: confirmationSignal.tier,
            });
            continue;
          }

          await supabase.from("trade_reasonings").insert({
            user_id: userId,
            position_id: positionId,
            symbol: pending.symbol,
            direction: pending.direction,
            confluence_score: 0, // placeholder: NOT NULL legacy column — the confluence score no longer exists
            summary: `[CONFIRMED ENTRY] ${confirmationSignal.type} @ ${actualFillPrice.toFixed(5)} (zone: ${pending.entry_zone_type}, limit was ${entryPrice})`,
            bias: pending.direction === "long" ? "bullish" : "bearish",
            session: "confirmation_fill",
            timeframe: "5m",
          });

          // Marked filled by the claim, atomically with the insert.
          pollSink.push(buildPollRecord({
            pendingId: pending.order_id, pollTimestamp: pollAt, pollerName,
            candlesAvailable: confirmCandles.length, currentPrice, statusBefore: pending.status,
            confirmationChecked: true, confirmationResult: confirmationSignal.type,
            confirmationTier: confirmationSignal.tier,
            branchTaken: "confirmed_fill", statusAfter: "filled",
          }));

          pendingFilled++;
          tradesPlaced++;
          huntObs.push({
            symbol: pending.symbol, direction: pending.direction, orderId: pending.order_id,
            outcome: "FILLED", tier: confirmationSignal.tier, signalType: confirmationSignal.type,
            displacement: confirmationSignal.displacement, hasRefZone,
          });

          openPosArr.push({ symbol: pending.symbol, size: pending.size.toString(), entry_price: actualFillPrice.toString(), direction: pending.direction, position_id: positionId, position_status: "open", order_id: orderId, open_time: nowStr });

          // Send Telegram notification for confirmed entry
          if (telegramChatIds.length > 0 && shouldNotify("confirmed_entry")) {
            const emoji = pending.direction === "long" ? "🟢" : "🔴";
            const mode = account.execution_mode === "live" ? "LIVE" : "PAPER";
            // Labels come from the stored record, via the same module the
            // dashboard uses, so the two cannot disagree about the tier.
            const confTierLabel = tierLabel(confirmationRecord.tier) ? ` ${tierLabel(confirmationRecord.tier)}` : "";
            const confSupporting = confirmationRecord.supportingSignals.length > 0
              ? `\n<b>Supporting:</b> ${confirmationRecord.supportingSignals.map((s: string) => s.replace(/_/g, " ")).join(", ")}`
              : "";
            const confAttempts = (pending.confirmation_attempts || 0) > 0
              ? ` | ${pending.confirmation_attempts} attempt${pending.confirmation_attempts > 1 ? "s" : ""}`
              : "";
            const msg = `${emoji} <b>${mode} CONFIRMED Entry${confTierLabel}</b>\n\n` +
              `<b>Symbol:</b> ${pending.symbol}\n` +
              `<b>Direction:</b> ${pending.direction.toUpperCase()}\n` +
              `<b>Size:</b> ${pending.size} lots\n` +
              `<b>Entry:</b> ${actualFillPrice.toFixed(5)}\n` +
              `<b>SL:</b> ${pending.stop_loss}\n` +
              `<b>TP:</b> ${pending.take_profit}\n` +
              `\n` +
              `🎯 <b>Confirmation</b>\n` +
              `<b>Signal:</b> ${typeLabel(confirmationRecord.type) ?? confirmationRecord.type} · ${confirmationRecord.timeframe ?? ""}` +
              (confirmationRecord.displacement !== null ? ` (disp: ${(confirmationRecord.displacement * 100).toFixed(0)}%${confirmationRecord.significance ? ", " + confirmationRecord.significance : ""})` : "") +
              confAttempts +
              confSupporting + `\n` +
              `<b>Zone:</b> ${pending.entry_zone_type} [${parseFloat(pending.entry_zone_low || "0").toFixed(5)} – ${parseFloat(pending.entry_zone_high || "0").toFixed(5)}]`;
            await Promise.all(telegramChatIds.map(async (chatId: string) => {
              try {
                await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/telegram-notify`, {
                  method: "POST",
                  headers: { "Content-Type": "application/json", Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}` },
                  body: JSON.stringify({ chat_id: chatId, message: msg }),
                });
              } catch (e: any) { console.warn(`Telegram notify failed [${chatId}]:`, e?.message); }
            }));
          }

          // Mirror to brokers for limit order fills
          if (account.execution_mode === "live") {
            const { data: connections } = await supabase.from("broker_connections")
              .select("*").eq("user_id", userId).in("broker_type", ["metaapi", "oanda"]).eq("is_active", true);
            if (connections && connections.length > 0) {
              const mirroredConnIds: string[] = [];
              for (const conn of connections) {
                try {
                  // B4 Fix: Add spread check before mirroring limit fills to brokers.
                  // Market order path checks spread; limit fills should too.
                  let metaAccountIdForSpread: string | undefined;
                  let authTokenForSpread: string | undefined;
                  if (conn.broker_type === "metaapi") {
                    metaAccountIdForSpread = conn.account_id;
                    authTokenForSpread = conn.api_key;
                    if (metaAccountIdForSpread?.startsWith("eyJ") && authTokenForSpread && /^[0-9a-f-]{36}$/.test(authTokenForSpread)) {
                      authTokenForSpread = conn.account_id;
                      metaAccountIdForSpread = conn.api_key;
                    }
                  }
                  const spreadResult = await fetchBrokerSpread(conn, pending.symbol, config, metaAccountIdForSpread, authTokenForSpread);
                  if (spreadResult && !spreadResult.passed) {
                    console.warn(`[limit-fill-mirror] ${conn.display_name}: spread too wide (${spreadResult.spreadPips.toFixed(2)}p > ${spreadResult.effectiveMax}p) — skipping broker mirror for ${pending.symbol} (B4 safety)`);
                    // Step 4c (measurement only): the paper position runs with no broker copy
                    await recordBrokerOpenSkipped(supabase, { userId, botId: BOT_ID, positionId, connectionId: conn.id, symbol: pending.symbol, direction: pending.direction,
                      entryZoneType: (pending as any).entry_zone_type ?? null, botPrice: actualFillPrice, reason: "spread", detail: { spreadPips: spreadResult.spreadPips, maxPips: spreadResult.effectiveMax } });
                    continue;
                  }

                  if (conn.broker_type !== "metaapi") {
                    const exRes = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/broker-execute`, {
                      method: "POST",
                      headers: { "Content-Type": "application/json", Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}` },
                      body: JSON.stringify({ action: "place_order", connectionId: conn.id, symbol: pending.symbol, direction: pending.direction, size: parseFloat(pending.size), stopLoss: parseFloat(pending.stop_loss), takeProfit: parseFloat(pending.take_profit), userId }),
                    });
                    if (exRes.ok) { mirroredConnIds.push(conn.id); }
                    continue;
                  }
                  let authToken = conn.api_key;
                  let metaAccountId = conn.account_id;
                  if (metaAccountId.startsWith("eyJ") && /^[0-9a-f-]{36}$/.test(authToken)) {
                    authToken = conn.account_id;
                    metaAccountId = conn.api_key;
                  }
                  const brokerSymbol = resolveSymbol(pending.symbol, conn);
                  const mt5Body: any = {
                    actionType: pending.direction === "long" ? "ORDER_TYPE_BUY" : "ORDER_TYPE_SELL",
                    symbol: brokerSymbol,
                    volume: parseFloat(pending.size),
                    comment: `paper:${positionId}`,
                  };
                  if (pending.stop_loss) mt5Body.stopLoss = parseFloat(pending.stop_loss);
                  if (pending.take_profit) mt5Body.takeProfit = parseFloat(pending.take_profit);
                  const { res: mt5Res, body: mt5Reply } = await metaFetch(metaAccountId, authToken, (base: string) => `${base}/trade`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(mt5Body) });
                  if (mt5Res.ok) { mirroredConnIds.push(conn.id); }
                  // Step 4c (measurement only, never throws): MT5's open price next to the bot's fill
                  await recordBrokerOpen(supabase, (path, init) => metaFetch(metaAccountId, authToken, path, init), { userId, botId: BOT_ID, positionId, connectionId: conn.id,
                    symbol: pending.symbol, direction: pending.direction, entryZoneType: (pending as any).entry_zone_type ?? null, botPrice: actualFillPrice,
                    ok: mt5Res.ok, status: mt5Res.status, reply: mt5Reply, spread: spreadResult });
                } catch (e: any) { console.warn(`Limit fill broker mirror [${conn.display_name}] error: ${e?.message}`); }
              }
              if (mirroredConnIds.length > 0) {
                await supabase.from("paper_positions").update({ mirrored_connection_ids: mirroredConnIds }).eq("position_id", positionId).eq("user_id", userId);
              }
            }
          }
        }
      } catch (e: any) {
        console.warn(`[pending] Error monitoring ${pending.symbol}: ${e?.message}`);
        // An order that threw was still evaluated. Record the poll, or the
        // gap reads as "this order was never looked at".
        pollSink.push(buildPollRecord({
          pendingId: pending.order_id, pollTimestamp: pollAt, pollerName,
          candlesAvailable: 0, currentPrice: null, statusBefore: pending.status,
          branchTaken: `error:${String(e?.message ?? "unknown").slice(0, 80)}`,
          statusAfter: pending.status,
        }));
      } finally {
        if (pollSink.length === pollMark) {
          pollSink.push(buildPollRecord({
            pendingId: pending.order_id, pollTimestamp: pollAt, pollerName,
            candlesAvailable: pollCtx.candles, currentPrice: pollCtx.price,
            statusBefore: pending.status, branchTaken: pollCtx.branch,
            statusAfter: pollCtx.after,
            touchId: (pending as any).last_consumed_touch_id ?? null,
            minObservationUntil: (pending as any).confirmation_min_observation_until ?? null,
            lifecycleVersion: ROUTE2_LIFECYCLE_VERSION,
          }));
        }
      }
    }
    if (activePendingOrders && activePendingOrders.length > 0) console.log(`[scan ${scanCycleId}] Pending orders: ${pendingFilled} filled, ${pendingExpired} expired, ${pendingCancelled} cancelled, ${pendingConfirmationHunting} awaiting confirmation`);
  }

  // ── Flush the Route 2 poll log ──
  // One insert per cycle rather than one per order. Failures are logged and
  // never block the scan: this is observability, and it must not be able to
  // change which trades happen.
  if (route2PollRows.length > 0) {
    const { error: pollErr } = await supabase.from("route2_poll_log").insert(route2PollRows);
    if (pollErr) console.error(`[route2-poll-log] insert failed (${route2PollRows.length} rows): ${pollErr.message}`);
    else console.log(`[route2-poll-log] wrote ${route2PollRows.length} poll rows`);
  }
  // Candidate C poll rows: a separate insert AFTER A's, so a shadow row can
  // never fail A's batch. Own try/catch; never rethrows.
  if (shadowPollRows.length > 0) {
    try {
      const { error: shadowPollErr } = await supabase.from("route2_poll_log").insert(shadowPollRows);
      const noData = shadowPollRows.filter((r) => r.branch_taken === "shadow_no_data").length;
      if (shadowPollErr) console.warn(`[shadow-zonemid] poll insert failed (${shadowPollRows.length} rows): ${shadowPollErr.message}`);
      else console.log(`[shadow-zonemid] hunt: ${shadowPollRows.length} poll rows, ${noData} without cached data`);
    } catch (e: any) {
      console.warn(`[shadow-zonemid] poll insert threw: ${e?.message}`);
    }
  }

  // ── Management-Only Early Return ──
  // When called with isManagementOnly, we've already done: config load, style resolve,
  // price refresh, management (trailing/BE/partial/structure), broker sync, telegram,
  // and pending order monitoring. Skip the full pair analysis loop.
  if (opts?.isManagementOnly) {
    const activeActions = managementActions.filter(a => a.action !== "no_change");

    // ── Persist observations from management-only cycles ──
    //
    // This function returned here without writing scan_logs, so everything the
    // pending loop observed was discarded. Management runs every minute and
    // full scans every scanIntervalMinutes, so at most 1 evaluation in 5 was
    // recorded — and not a random 1 in 5. If a check wants to kill an order a
    // management cycle gets there first, so by the next full scan the order is
    // resolved and no longer in the pending set. The recorded sample could
    // only ever contain orders nothing killed.
    //
    // Measured 2026-09-09: a 3-day query over thesisObservations returned a
    // 0.0% firing rate for all three checks across 66 evaluations, while
    // pending_orders showed 24 real thesis kills in the same window. The
    // instrumentation was structurally incapable of observing the event it
    // existed to observe.
    //
    // Guarded on having something to say, so this is a handful of rows a day
    // rather than 1,440. Same details_json shape as a full scan — meta at
    // index 0 — so existing queries read both without changing.
    // Guarded on PENDING-ORDER diagnostics only. `activeActions.length` was in
    // this condition and it is the wrong trigger: with trailing enabled and a
    // position open, the trail ratchets every cycle, so every minute produced
    // an action and therefore a row. Those rows then appeared in the scan
    // viewer as scans — same timestamp cadence, "0 pairs, 0 signals, 0 trades",
    // empty detail — and looked like the scan interval had dropped to 60s.
    // Management actions are already carried on the position's exitAttribution;
    // this row exists for the confirmation hunt, which is invisible elsewhere.
    if (thesisObservations.length || touchChecks.length || confirmationHunt.length) {
      try {
        await supabase.from("scan_logs").insert({
          user_id: userId,
          bot_id: BOT_ID,
          pairs_scanned: 0,
          signals_found: 0,
          trades_placed: pendingFilled,
          details_json: [{
            type: "management_cycle",
            scanCycleId,
            thesisObservations,
            touchChecks,
            confirmationHunt,
            managementActions: activeActions,
            pendingOrders: {
              filled: pendingFilled, expired: pendingExpired,
              cancelled: pendingCancelled, awaitingConfirmation: pendingConfirmationHunting,
            },
          }],
        });
      } catch (e: any) {
        // Never let a diagnostic break the management cycle.
        console.warn(`[manage ${scanCycleId}] observation write failed (non-fatal): ${e?.message}`);
      }
    }

    console.log(`[manage ${scanCycleId}] Management-only complete: ${activeActions.length} actions, ${pendingFilled} fills, ${pendingExpired} expired, ${confirmationHunt.length} hunt outcomes`);

    // ── management market-data telemetry. OBSERVATION ONLY. ──
    // Never throws: a measurement must not be able to fail a management cycle.
    await recordMgmtTelemetry(supabase, userId, "manage", _mgmtStartedAt, _fetchLog, {
      openPositions: openPosArr.length,
      pendingOrders: activePendingOrders?.length ?? 0,
      managementActions: activeActions.length,
    });

    return {
      pairsScanned: 0,
      signalsFound: 0,
      tradesPlaced: pendingFilled,
      mode: "management_only",
      managementActions: activeActions,
      pendingOrders: { filled: pendingFilled, expired: pendingExpired, cancelled: pendingCancelled, awaitingConfirmation: pendingConfirmationHunting },
      scanCycleId,
    };
  }

  // ── My Levels (owner request 2026-12-24): the owner's own 1H structure and lines ─────────────────────────────────────
  // For EVERY pair the owner has marked swings on (scanned or not), the side the bot trades (_shared/ownerMarks.ts
  // ownerTradeState — the owner's HH/HL/LH/LL; H / L are range swings; a CLOSED 1H candle beyond the last LH / HL flips
  // the side) and the stop-out lock (ownerLock). A fresh flip is sent to Telegram once (kv_cache remembers it). Step 3
  // (My Levels Live, Bot Config switch, off by default): live My Levels orders that no longer fit the side / lock are
  // cancelled here, and the pair loop places new ones from ownerStates. Recorded in the scan meta (ownerStructure).
  // Fail-open: its own try/catch, never affects the scan.
  // Runs HERE — before the prop-firm lock and the max-positions early exit — so it runs on EVERY full scan
  // (2026-12-24: at the position cap the scan returned before the old spot and no alert could ever fire).
  const ownerStructureChecks: any[] = [];
  const myLevelsLive = resolveMyLevelsLive((config as any).__rawConfigJson ?? null);
  const ownerStates = new Map<string, MyLevelsPairState>();
  try {
    const { data: omRows, error: omErr } = await supabase.from("owner_chart_marks")
      .select("symbol,kind,timeframe,label,price,bar_time,status").eq("user_id", userId);
    if (omErr) throw new Error(omErr.message);
    const omBySym = new Map<string, { swings: OwnerSwing[]; levels: MyLevelsLine[] }>();
    for (const r of (omRows ?? []) as any[]) {
      const g = omBySym.get(r.symbol) ?? { swings: [], levels: [] };
      if (r.kind === "swing") g.swings.push({ symbol: r.symbol, barTime: new Date(r.bar_time).toISOString(), price: Number(r.price), label: r.label, timeframe: swingTf(r) });
      else if (r.kind === "level" && r.status === "active" && (r.timeframe === "1d" || r.timeframe === "4h")) g.levels.push({ timeframe: r.timeframe, price: Number(r.price) });
      omBySym.set(r.symbol, g);
    }
    // The bot's closed My Levels trades (the lock) and its live My Levels orders (cancel what no longer fits).
    const [{ data: mylClosed, error: mylClosedErr }, { data: mylLiveOrders, error: mylOrdErr }] = await Promise.all([
      supabase.from("paper_trade_history").select("symbol,direction,closed_at,close_reason,pnl,entry_zone_timeframe")
        .eq("user_id", userId).eq("bot_id", BOT_ID).like("entry_zone_timeframe", `${MYL_ZONE_PREFIX}-%`)
        .gte("closed_at", new Date(Date.now() - 14 * 86_400_000).toISOString()).order("closed_at", { ascending: false }).limit(200),
      supabase.from("pending_orders").select("order_id,symbol,direction,entry_price,entry_zone_type,status")
        .eq("user_id", userId).eq("bot_id", BOT_ID).like("entry_zone_type", `${MYL_ZONE_PREFIX}-%`).in("status", ["pending", "awaiting_confirmation"]),
    ]);
    if (mylClosedErr) throw new Error(`My Levels trades: ${mylClosedErr.message}`);
    if (mylOrdErr) throw new Error(`My Levels orders: ${mylOrdErr.message}`);
    // Filtered in code as well as in the query: only My Levels rows may ever be read or cancelled here.
    const mylClosedRows = ((mylClosed ?? []) as any[]).filter((t) => typeof t.entry_zone_timeframe === "string" && t.entry_zone_timeframe.startsWith(`${MYL_ZONE_PREFIX}-`));
    const mylLiveRows = ((mylLiveOrders ?? []) as any[]).filter((o) => isMyLevelsOrder(o));
    for (const [sym, g] of omBySym) {
      if (!g.swings.length) continue;
      const check: any = { symbol: sym, swings: g.swings.length, lines: g.levels.length };
      ownerStructureChecks.push(check);
      if (!SUPPORTED_SYMBOLS[sym]) { check.reason = "symbol not supported by the scanner"; continue; }
      // Long-term layer = the owner's 1H swings on 1H closes; short-term layer = their swings on ONE lower timeframe, on that
      // timeframe's closes (10m built from 5m). Each layer has its own stop-out lock (trades tagged MYL-<tf> / MYL-ST-<tf>).
      const layers = ownerLayers(g.swings);
      const toBars = (rows: any[]): Bar1h[] => rows.map((c: any) => ({ time: Date.parse(c.datetime), open: c.open, high: c.high, low: c.low, close: c.close }));
      const closedOf = (b: Bar1h[], tf: SwingTf) => b.filter((x) => x.time + SWING_TF_MINUTES[tf] * 60_000 <= Date.now());
      const bars = closedOf(toBars(await cachedFetch(sym, "1h", "5d", "owner_structure")), "1h");
      const state = ownerTradeState(layers.lt, bars);
      const tradesOf = (st: boolean) => mylClosedRows.filter((t) => t.symbol === sym && (t.direction === "long" || t.direction === "short") && t.entry_zone_timeframe.startsWith(`${MYL_ZONE_PREFIX}-ST-`) === st)
        .map((t) => ({ direction: t.direction, closedAt: Date.parse(t.closed_at), stoppedOut: t.close_reason === "sl_hit" && Number(t.pnl) < 0 }));
      const lock = ownerLock(state, layers.lt, bars, tradesOf(false));
      let stLayer: MyLevelsPairState["st"] = null;
      if (layers.st) {
        const tf = layers.st.tf, label = SWING_TF_LABEL[tf];
        const raw = tf === "10m" ? aggregateBars(toBars(await cachedFetch(sym, "5m", "5d", "owner_structure")), 10) : toBars(await cachedFetch(sym, tf, "5d", "owner_structure"));
        const stBars = closedOf(raw, tf);
        const stState = ownerTradeState(layers.st.swings, stBars, { tfLabel: label });
        const stLock = ownerLock(stState, layers.st.swings, stBars, tradesOf(true), { barMs: SWING_TF_MINUTES[tf] * 60_000, tfLabel: label });
        stLayer = { tf, state: stState, lock: stLock };
        check.shortTerm = { tf, direction: stState.direction, reason: stState.reason, invalidation: stState.invalidation, flip: stState.flip, lock: stLock.locked ? stLock.reason : null };
      }
      ownerStates.set(sym, { lt: { state, lock }, st: stLayer, levels: g.levels });
      Object.assign(check, { direction: state.direction, reason: state.reason, invalidation: state.invalidation, flip: state.flip, lock: lock.locked ? lock.reason : null });
      // A fresh flip (≤ 6 h old) is sent once. Older flips are history (e.g. the first scan after this deploys).
      const f = state.flip;
      if (!f || Date.now() - (f.at + 3_600_000) > 6 * 3_600_000) continue;
      const alertKey = `owner_structure_alert:${userId}:${sym}`;
      const alertVal = JSON.stringify({ flipAt: new Date(f.at).toISOString(), to: f.to });
      const { data: prevAlert } = await supabase.from("kv_cache").select("value").eq("key", alertKey).maybeSingle();
      if (prevAlert?.value === alertVal) { check.alerted = "already"; continue; }
      console.log(`[owner-structure] ${sym}: ${state.reason}`);
      if (telegramChatIds.length > 0 && shouldNotify("owner_structure")) {
        const next = myLevelsLive
          ? `My Levels Live is ON: the bot now looks for ${f.to === "long" ? "BUYS" : "SELLS"} at your lines (the broken line is the retest).`
          : "My Levels Live is off — no orders. Bot Config → My Levels Live to let the bot trade your lines.";
        const msg = `🔁 <b>Your structure flipped — ${sym}</b>\n\nThe ${new Date(f.at).toISOString().slice(5, 16).replace("T", " ")} UTC 1H candle closed at ${f.close} — ${f.to === "long" ? "above" : "below"} the ${f.from === "short" ? "LH" : "HL"}.\nThe bot now reads <b>${f.to === "long" ? "LONGS" : "SHORTS"} only</b>, until a 1H close ${f.to === "long" ? "below" : "above"} ${f.level}.\n\n${next}\nMark your new swings in Chart → My Levels when you're ready.`;
        await Promise.all(telegramChatIds.map(async (chatId: string) => {
          try {
            await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/telegram-notify`, {
              method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}` },
              body: JSON.stringify({ chat_id: chatId, message: msg }),
            });
          } catch (e: any) { console.warn(`Telegram notify failed [${chatId}]:`, e?.message); }
        }));
      }
      const { error: kvErr } = await supabase.from("kv_cache").upsert({
        key: alertKey, value: alertVal, expires_at: new Date(Date.now() + 30 * 86_400_000).toISOString(), updated_at: new Date().toISOString(),
      }, { onConflict: "key" });
      check.alerted = kvErr ? `sent; remember failed: ${kvErr.message}` : "sent";
    }
    // Live My Levels orders that no longer fit: switch off, swings removed, side changed, or locked by a stop-out.
    for (const o of mylLiveRows) {
      const why = myLevelsOrderCancelReason(o, myLevelsLive, ownerStates.get(o.symbol));
      if (!why) continue;
      const { error: cErr } = await supabase.from("pending_orders").update({
        status: "cancelled", terminal_reason: "CANCELLED_DIRECTION_FLIP" as TerminalReason, reset_reason: "direction_flip",
        hard_invalidation: true, cancel_reason: why, resolved_at: new Date().toISOString(),
      }).eq("order_id", o.order_id).eq("user_id", userId).in("status", ["pending", "awaiting_confirmation"]);
      ownerStructureChecks.push({ symbol: o.symbol, cancelledOrder: o.order_id, reason: why, error: cErr?.message ?? null });
      console.log(`[my-levels] ${o.symbol} cancelled ${o.order_id}: ${why}`);
    }
  } catch (e: any) {
    console.warn(`[owner-structure] check failed (non-fatal): ${e?.message ?? e}`);
    ownerStructureChecks.push({ error: String(e?.message ?? e) });
  }


  // ═══════════════════════════════════════════════════════════════════════════
  // ── PROP FIRM COMPLIANCE GATE (Gate 0) ──
  // If entries are not allowed: skips the entire scan loop (no new placement).
  // ═══════════════════════════════════════════════════════════════════════════
  // Step 13: the gate was evaluated (and any flatten done) once at the start
  // of the cycle, before the Route 2 hunt — see "ACCOUNT RISK GATE" above.
  // Here it only stops new placement for the rest of the cycle.
  let propFirmSizeMultiplier = 1.0;
  try {
    if (propFirmGateResult.enabled) {
      propFirmSizeMultiplier = propFirmGateResult.maxPositionSizeMultiplier;

      // Block new entries (entry stop, flatten, lock, or missing risk data)
      if (!propFirmGateResult.allowed) {
        console.log(`[prop-firm-gate] ⛔ New entries BLOCKED: ${propFirmGateResult.reason}`);
        const summaryPayload: any = {
          scan_cycle_id: scanCycleId,
          scanned_at: new Date().toISOString(),
          mode: "prop_firm_locked",
          reason: propFirmGateResult.reason,
          open_positions: openPosArr.length,
        };
        await supabase.from("scan_history").insert({ user_id: userId, bot_id: BOT_ID, payload: summaryPayload });
        return new Response(JSON.stringify({ ok: true, mode: "prop_firm_locked", reason: propFirmGateResult.reason }), { headers: { "Content-Type": "application/json" } });
      }

      // Size reduction warning
      if (propFirmSizeMultiplier < 1.0) {
        console.log(`[prop-firm-gate] ⚠️ Position size reduced to ${(propFirmSizeMultiplier * 100).toFixed(0)}%: ${propFirmGateResult.reason}`);
      }
    }
  } catch (e: any) {
    // runPropFirmGate never throws (it fails closed); this only guards the
    // scan_history write above.
    console.warn(`[prop-firm-gate] Error: ${e?.message}`);
  }

  // ── Dynamic Scan Skip: management-only mode when max positions reached ──
  // Reads the global cap from the single owner (step 12) each cycle — fully dynamic.
  // If positions close or the cap increases, scanning resumes next cycle.
  // Note: openPosArr was already filtered to position_status="open" by the Supabase query (line 3607),
  // so .length IS the true open count. The redundant filter was removed to prevent edge-case miscount.
  const currentOpenCount = openPosArr.length;
  const scanStopCaps = resolvePositionCaps((config as any).__rawConfigJson, "scan_stop", config);
  const maxOpen = scanStopCaps.maxOpenPositions;
  console.log(`[scan ${scanCycleId}] SCAN-STOP CHECK: ${currentOpenCount} open positions, maxOpen=${maxOpen} (${scanStopCaps.mode}: ${scanStopCaps.source})`);
  if (currentOpenCount >= maxOpen) {
    console.log(`[scan ${scanCycleId}] MAX POSITIONS REACHED (${currentOpenCount}/${maxOpen}) — management only, skipping new entry scan. Saves API credits & compute.`);
    // Still ran: price refresh + management (trailing SL, break-even, partial TP, close-on-reverse, structure invalidation)
    // Skipped: per-pair candle fetch, SMC analysis, scoring, gate checks, new entry placement
    const summaryPayload: any = {
      scan_cycle_id: scanCycleId,
      scanned_at: new Date().toISOString(),
      mode: "management_only",
      reason: `Max positions reached (${currentOpenCount}/${maxOpen})`,
      open_positions: currentOpenCount,
      max_open_positions: maxOpen,
      management_actions: managementActions?.filter((a: any) => a.action !== "none").length || 0,
      scan_details: [],
      ownerStructure: ownerStructureChecks,
    };
    await supabase.from("scan_history").insert({ user_id: userId, bot_id: BOT_ID, payload: summaryPayload });
    // Structure-bar recorders keep running while full (owner approval 2026-10-26): the per-pair loop that normally feeds them is
    // skipped here. Observational only — default-off writers, telemetry logged, never thrown, reaches no decision.
    const fullRec = await recordStructureBarsWhileFull(supabase, config.instruments, (s, i, r) => cachedFetch(s, i, r, "structure_record"),
      { entryInterval: getEntryInterval(config.entryTimeframe), nowMs: Date.now() });
    if (Object.keys(fullRec).length) console.log(`[structure-bars-while-full] ${JSON.stringify(fullRec)}`);
    return new Response(JSON.stringify({ ok: true, mode: "management_only", reason: summaryPayload.reason, management_actions: summaryPayload.management_actions }), { headers: { "Content-Type": "application/json" } });
  }
  console.log(`[scan ${scanCycleId}] Positions: ${currentOpenCount}/${maxOpen} — room for ${maxOpen - currentOpenCount} new entries, proceeding with full scan`);

  // ═══════════════════════════════════════════════════════════════════════════
  // ── Conflict counter thresholds (configurable via bot config) ──
  // Declared here (function scope) so they're accessible in both game plan and scoring sections.
  const conflictBlockAt = Number((config as any).conflictBlockAt) || 6; // hard block when N+ factors oppose

  // ── PREMARKET GAME PLAN: Auto-generate session bias + DOL for each instrument ──
  // Runs ONCE per session (deduped). Uses HTF data (D1/4H).
  // Config: gamePlanEnabled (bool), gamePlanNotify (bool), gamePlanRefreshHours (number)
  // ═══════════════════════════════════════════════════════════════════════════
  let activeGamePlan: SessionGamePlan | null = null;
  try {
    const currentSessionName = getCurrentSession();
    const gamePlanEnabled = (config as any).gamePlanEnabled !== false; // ON by default
    const gamePlanNotify = (config as any).gamePlanNotify !== false; // Telegram ON by default
    const gamePlanRefreshHours = Number((config as any).gamePlanRefreshHours) || 4; // regenerate after N hours
    const ipdaRangesEnabled = (config as any).ipdaRangesEnabled !== false; // ON by default
    const dolTPExtensionEnabled = (config as any).dolTPExtensionEnabled !== false; // ON by default
    if (gamePlanEnabled) {
      // ── Session dedup: check if a game plan already exists for this session ──
      // Primary approach: use contains filter on JSONB
      let lastGP: any = null;
      const { data: existingGP, error: gpQueryError } = await supabase
        .from("scan_logs")
        .select("id, created_at, details_json")
        .eq("user_id", userId)
        .eq("bot_id", BOT_ID)
        .contains("details_json", { type: "game_plan" })
        .order("created_at", { ascending: false })
        .limit(1);
      
      if (gpQueryError || !existingGP || existingGP.length === 0) {
        // Fallback: if contains filter fails or returns nothing, fetch recent scan_logs and filter in JS
        if (gpQueryError) {
          console.warn(`[scan ${scanCycleId}] Game Plan dedup: contains query failed (${gpQueryError.message}), using fallback`);
        }
        const { data: recentLogs } = await supabase
          .from("scan_logs")
          .select("id, created_at, details_json")
          .eq("user_id", userId)
          .eq("bot_id", BOT_ID)
          .order("created_at", { ascending: false })
          .limit(20);
        // Find the most recent game_plan entry by checking in JS
        lastGP = (recentLogs || []).find((log: any) => log.details_json?.type === "game_plan") || null;
        console.log(`[scan ${scanCycleId}] Game Plan dedup fallback: searched ${recentLogs?.length || 0} recent logs, found game_plan: ${!!lastGP}`);
      } else {
        lastGP = existingGP[0];
        console.log(`[scan ${scanCycleId}] Game Plan dedup: found existing plan from ${lastGP?.created_at}`);
      }

      const lastGPSession = lastGP?.details_json?.session;
      const lastGPType = lastGP?.details_json?.type;
      const lastGPTime = lastGP?.created_at ? new Date(lastGP.created_at).getTime() : 0;
      const hoursSinceLastGP = (Date.now() - lastGPTime) / (1000 * 60 * 60);
      const isSameSession = lastGPType === "game_plan" && lastGPSession === currentSessionName;
      const isStillFresh = hoursSinceLastGP < gamePlanRefreshHours;

      console.log(`[scan ${scanCycleId}] Game Plan dedup check: session=${currentSessionName}, lastSession=${lastGPSession}, sameSession=${isSameSession}, hoursSince=${hoursSinceLastGP.toFixed(2)}, fresh=${isStillFresh}, refreshHours=${gamePlanRefreshHours}`);

      if (isSameSession && isStillFresh) {
        // Reuse existing game plan for trade filtering — don't regenerate or notify
        try {
          const cached = lastGP.details_json;
          activeGamePlan = {
            session: cached.session,
            generatedAt: cached.generated_at,
            plans: cached.plans || [],
            focusPairs: cached.focus_pairs || [],
            newsEvents: cached.newsEvents || [],
            summary: cached.summary || "",
          } as SessionGamePlan;
          console.log(`[scan ${scanCycleId}] ✅ Game Plan: REUSING ${currentSessionName} plan (${hoursSinceLastGP.toFixed(1)}h old, refresh after ${gamePlanRefreshHours}h) — NO notification sent`);
        } catch (e: any) {
          console.warn(`[scan ${scanCycleId}] Game Plan: failed to parse cached plan, will regenerate: ${e?.message}`);
        }
      } else {
        console.log(`[scan ${scanCycleId}] Game Plan: will generate NEW plan — reason: ${!lastGP ? 'no existing plan found' : !isSameSession ? `session changed (${lastGPSession} → ${currentSessionName})` : `plan expired (${hoursSinceLastGP.toFixed(1)}h > ${gamePlanRefreshHours}h)`}`);
      }

      if (!activeGamePlan) {
      console.log(`[scan ${scanCycleId}] Game Plan: generating NEW plan for ${currentSessionName} session...`);
      const instrumentPlans: InstrumentGamePlan[] = [];
      // Fetch HTF data for each enabled instrument (batched to respect rate limits)
      const GP_BATCH_SIZE = 3;
      const GP_BATCH_DELAY = 1200;
      for (let i = 0; i < config.instruments.length; i += GP_BATCH_SIZE) {
        const batch = config.instruments.slice(i, i + GP_BATCH_SIZE);
        const batchPlans = await Promise.all(batch.map(async (sym: string) => {
          try {
            // Fetch D1, 4H, entry TF, and 1H candles for game plan analysis
            const [gpDaily, gpH4, gpEntry, gpHourly] = await Promise.all([
              cachedFetch(sym, "1d", "1y"),
              cachedFetch(sym, "4h", "1mo").then(c => c.slice(-LEGACY_H4_WINDOW)),
              cachedFetch(sym, getEntryInterval(config.entryTimeframe), getEntryRange(config.entryTimeframe)),
              cachedFetch(sym, "1h", "5d"),
            ]);
            if (gpDaily.length < 10 || gpEntry.length < 10) return null;
            return generateInstrumentGamePlan(sym, gpDaily, gpH4, gpEntry, gpHourly, currentSessionName, { ipdaRangesEnabled, equalHighsLowsSensitivity: config.equalHighsLowsSensitivity, liquidityPoolMinTouches: config.liquidityPoolMinTouches });
          } catch (e: any) {
            console.warn(`[game-plan] Error generating plan for ${sym}: ${e?.message}`);
            return null;
          }
        }));
        for (const plan of batchPlans) {
          if (plan) instrumentPlans.push(plan);
        }
        if (i + GP_BATCH_SIZE < config.instruments.length) await new Promise(r => setTimeout(r, GP_BATCH_DELAY));
      }
      if (instrumentPlans.length > 0) {
        activeGamePlan = buildSessionGamePlan(currentSessionName, instrumentPlans);
        console.log(`[scan ${scanCycleId}] Game Plan: ${currentSessionName} — ${activeGamePlan.focusPairs.length} focus pairs: [${activeGamePlan.focusPairs.join(", ")}]`);
        for (const plan of instrumentPlans) {
          const emoji = plan.bias === "bullish" ? "🟢" : plan.bias === "bearish" ? "🔴" : "⚪";
          console.log(`[scan ${scanCycleId}] Game Plan ${emoji} ${plan.symbol}: ${plan.bias} (${plan.biasConfidence}%) | DOL: ${plan.dol?.description || "none"} | Regime: ${plan.regime} | Trade: ${plan.tradeable}`);
        }
        // Fetch economic calendar events and enrich game plan with news awareness
        try {
          const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
          const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
          const newsEvents = await fetchNewsForGamePlan(supabaseUrl, serviceRoleKey, config.instruments);
          if (newsEvents.length > 0) {
            activeGamePlan = enrichGamePlanWithNews(activeGamePlan, newsEvents);
            console.log(`[scan ${scanCycleId}] Game Plan: ${newsEvents.length} news events found (${newsEvents.filter(e => e.impact === "high").length} high-impact)`);
            // ── News Impact Analysis: understand WHAT the news means ──
            try {
              const newsImpacts = analyzeNewsImpact(newsEvents as any);
              const impactSummaries: string[] = [];
              for (const impact of newsImpacts) {
                if (impact.directionalImpact !== "unknown" && impact.directionalImpact !== "neutral") {
                  impactSummaries.push(impact.reasoning);
                }
              }
              // Enrich each instrument plan with news directional bias
              for (const plan of activeGamePlan.plans) {
                const pairBias = getNewsPairBias(plan.symbol, newsImpacts);
                (plan as any).newsBias = {
                  pairBias: pairBias.pairBias,
                  strength: pairBias.netStrength,
                  summary: pairBias.summary,
                  baseBias: pairBias.baseBias.bias,
                  quoteBias: pairBias.quoteBias.bias,
                };
                // If news strongly supports or opposes the technical bias, note it
                if (pairBias.netStrength >= 40) {
                  const aligned = (plan.bias === "bullish" && pairBias.pairBias === "bullish") ||
                                  (plan.bias === "bearish" && pairBias.pairBias === "bearish");
                  if (aligned) {
                    (plan as any).newsConfirmation = `NEWS CONFIRMS: ${pairBias.summary}`;
                  } else if (plan.bias !== "neutral" && pairBias.pairBias !== "neutral") {
                    (plan as any).newsConflict = `⚠ NEWS CONFLICTS: ${pairBias.summary}`;
                  }
                }
              }
              if (impactSummaries.length > 0) {
                activeGamePlan.summary += `\n\n📊 News Impact Analysis:\n` + impactSummaries.join("\n");
              }
              // Store impacts for the trade filter to use
              (activeGamePlan as any).newsImpacts = newsImpacts.map(i => ({
                name: i.event.name, currency: i.event.currency, impact: i.event.impact,
                directionalImpact: i.directionalImpact, confidence: i.confidence,
                reasoning: i.reasoning, category: i.category,
                actual: i.event.actual, forecast: i.event.forecast, previous: i.event.previous,
              }));
              console.log(`[scan ${scanCycleId}] News Impact: ${newsImpacts.length} events analyzed, ${impactSummaries.length} with directional signal`);
            } catch (nie: any) {
              console.warn(`[scan ${scanCycleId}] News Impact analysis error (non-fatal): ${nie?.message}`);
            }
          } else {
            console.log(`[scan ${scanCycleId}] Game Plan: no relevant news events today`);
          }
        } catch (e: any) {
          console.warn(`[scan ${scanCycleId}] Game Plan: news fetch error (non-fatal): ${e?.message}`);
        }
        // Store game plan in scan_logs for dashboard retrieval
        await supabase.from("scan_logs").insert({
          user_id: userId,
          bot_id: BOT_ID,
          pairs_scanned: 0,
          signals_found: 0,
          trades_placed: 0,
          details_json: {
            type: "game_plan",
            session: currentSessionName,
            generated_at: activeGamePlan.generatedAt,
            focus_pairs: activeGamePlan.focusPairs,
            plans: activeGamePlan.plans.map(p => ({
              symbol: p.symbol, bias: p.bias, biasConfidence: p.biasConfidence,
              biasReasoning: p.biasReasoning, dol: p.dol, regime: p.regime,
              amdPhase: p.amdPhase, zone: p.zone, htfTrend: p.htfTrend,
              h4Trend: p.h4Trend, tradeable: p.tradeable, skipReason: p.skipReason,
              scenarios: p.scenarios, keyLevels: p.keyLevels.slice(0, 10),
              newsBias: (p as any).newsBias || null,
              newsConfirmation: (p as any).newsConfirmation || null,
              newsConflict: (p as any).newsConflict || null,
            })),
            newsEvents: activeGamePlan.newsEvents || [],
            newsImpacts: (activeGamePlan as any).newsImpacts || [],
            summary: activeGamePlan.summary,
          },
        });
        // Send Telegram notification with game plan summary (only for NEW plans, respects gamePlanNotify toggle)
        if (gamePlanNotify && telegramChatIds.length > 0 && shouldNotify("game_plan") && activeGamePlan.summary) {
          await Promise.all(telegramChatIds.map(async (chatId: string) => {
            try {
              await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/telegram-notify`, {
                method: "POST",
                headers: { "Content-Type": "application/json", Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}` },
                body: JSON.stringify({ chat_id: chatId, message: activeGamePlan!.summary }),
              });
            } catch (e: any) {
              console.warn(`[game-plan] Telegram send error [${chatId}]: ${e?.message}`);
            }
          }));
        } else if (!gamePlanNotify) {
          console.log(`[scan ${scanCycleId}] Game Plan: Telegram notifications disabled by config`);
        }
      } else {
        console.warn(`[scan ${scanCycleId}] Game Plan: no valid plans generated (insufficient data)`);
      }
      } // close if (!activeGamePlan) — new plan generation block
    }
  } catch (e: any) {
    console.warn(`[scan ${scanCycleId}] Game Plan generation error (non-fatal): ${e?.message}`);
  }

  // ── Phase 6: Focus Pair Priority ──
  // Reorder instruments so game-plan focus pairs are scanned first.
  // When max positions are limited, this gives focus pairs first shot at available slots.
  // Non-focus pairs are still scanned if capacity remains.
  let scanOrder = [...config.instruments];
  if (activeGamePlan && activeGamePlan.focusPairs && activeGamePlan.focusPairs.length > 0) {
    const focusSet = new Set(activeGamePlan.focusPairs);
    const focusPairs = scanOrder.filter(p => focusSet.has(p));
    const nonFocusPairs = scanOrder.filter(p => !focusSet.has(p));
    scanOrder = [...focusPairs, ...nonFocusPairs];
    console.log(`[scan ${scanCycleId}] Focus pair priority: ${focusPairs.length} focus pairs scanned first: [${focusPairs.join(", ")}]`);
  }

  // ── Persistent Candle Cache: pre-warm daily/weekly from kv_cache ──
  // Daily candles change once/day, weekly once/week. Loading from DB saves
  // ~34 TwelveData API calls per cycle, keeping us within the 50/min limit.
  const cacheableRequests: Array<{ symbol: string; interval: string }> = [];
  for (const pair of scanOrder) {
    if (!SUPPORTED_SYMBOLS[pair]) continue;
    cacheableRequests.push({ symbol: pair, interval: "1d" });
    if ((config as any).ictHTFEnabled !== false) cacheableRequests.push({ symbol: pair, interval: "1w" });
  }
  const persistentCache = await batchGetCachedCandles(supabase, cacheableRequests);
  // Inject cached candles into the scan-cycle dataCache so cachedFetch() finds them
  let persistentCacheHits = 0;
  for (const [mapKey, candles] of persistentCache.entries()) {
    const [sym, interval] = mapKey.split(":");
    if (sym && interval && candles.length >= 30) {
      // Directly seed the scanCache so cachedFetch won't re-fetch from API
      scanCache.seed(sym, interval, candles, "kv_cache");
      persistentCacheHits++;
    }
  }
  if (persistentCacheHits > 0) {
    console.log(`[scan ${scanCycleId}] Persistent candle cache: ${persistentCacheHits}/${cacheableRequests.length} pre-warmed from DB`);
  }

  // Track which daily/weekly candles were freshly fetched (to persist after scan)
  const freshlyFetchedCandles: Array<{ symbol: string; interval: string; candles: Candle[] }> = [];

  // Decision-input capture, one per symbol. Pushed once at the top of the loop
  // and MUTATED as stages run — held by reference, so the 24 different exit
  // paths below need no changes and a pair that stops early simply has fewer
  // stages filled in. Observational only; every write is a plain assignment.
  const decisionCaptures: DecisionCapture[] = [];

  // V3.2c PR2: canonical 1H structure-bar writer, DEFAULT OFF (STRUCTURE_BARS_LIVE_WRITE / STRUCTURE_BARS_RELEASE_AT).
  // Observational only: it reuses the 1H candles this loop already fetched (zero provider calls), is awaited with a
  // bounded timeout, never throws, and its result reaches no gate, score, entry or decision (console telemetry only).
  const structureBarsCfg = liveWriterConfig();
  // Impulse-on-V3 shadow (owner decision 2026-10-26, option A): canonical 5m bars from the 5m entry candles this loop already
  // fetches, DEFAULT OFF (STRUCTURE_BARS_5M_LIVE_WRITE). Observational exactly like the 1H writer above: zero provider calls,
  // awaited with a bounded timeout, never throws, and its result reaches no gate, score, entry or decision (console only).
  const structureBars5mCfg = liveWriter5mConfig();

  for (const pair of scanOrder) {
    const cap = newCapture(scanCycleId, userId, BOT_ID, pair, null);
    // Step 15: the decision row's id, known before any write (rows are flushed
    // at the end of the cycle). signal_id is set only if this decision placed
    // or re-detected a tracked Route 2 order.
    cap.id = crypto.randomUUID();
    decisionCaptures.push(cap);
    if (!SUPPORTED_SYMBOLS[pair]) {
      scanDetails.push({ pair, status: "skipped", reason: "No data source" });
      continue;
    }

    // Per-instrument session gate check (Fix #7)
    // Fix: When current time falls in "Off-Hours" gap (e.g. 16:00-17:00 NY between NY close
    // and Sydney open), allow scanning if user has all 3 core sessions enabled — their intent
    // is clearly 24/5 scanning and the gap is an artefact of non-overlapping session windows.
    const pairAssetProfile = getAssetProfile(pair);
    // Session gate: empty enabledSessions = NOTHING enabled (bot pauses).
    // Off-hours is implicitly allowed when all 3 core sessions are enabled (user wants 24/5).
    const coreSessionsEnabled = ["asian", "london", "newyork"].every(s => config.enabledSessions.includes(s));
    const offHoursImplicitlyAllowed = normalizedSession === "offhours" && coreSessionsEnabled;
    if (!pairAssetProfile.skipSessionGate && !isSessionEnabled(session, config.enabledSessions) && !offHoursImplicitlyAllowed) {
      cap.reached_stage = "session_skipped";
      cap.session_news_input = { session: session.name, enabled: false, weekday: new Date().getUTCDay() };
      scanDetails.push({ pair, status: "skipped", reason: `${session.name} session not enabled for ${pair}` });
      continue;
    }

    // Skip non-crypto instruments on weekends (Fri 17:00 ET → Sun 17:00 ET).
    // BUG FIX: use nyDay (NY local day) instead of utcDay to avoid UTC/NY day mismatch
    // e.g. Thursday 9PM NY = Friday 01:00 UTC → utcDay was 5 (Fri), triggering false weekend close
    const fxIsClosed = (nyDay === 6) || (nyDay === 0 && nyHour < 17) || (nyDay === 5 && nyHour >= 17);
    if (fxIsClosed && SPECS[pair]?.type !== "crypto") {
      cap.reached_stage = "market_closed";
      scanDetails.push({ pair, status: "skipped", reason: "FX market closed (weekend)" });
      continue;
    }

    // Delay between instruments to stay within TwelveData rate limits.
    // Each instrument fetches 3-5 candle sets in parallel, so spacing
    // instruments 1.5s apart keeps us at ~2-3 req/s = well under 50/min.
    // (Increased from 1s after persistent cache reduced daily/weekly fetches.)
    if (scanDetails.length > 0) await new Promise(r => setTimeout(r, 1500));

    // Clone config per-instrument to prevent style mutation (Fix #6)
    let pairConfig = { ...config };
    // Step 14: the one risk-percent owner for every planning / record / market use.
    const pairRiskPercent = effectiveRiskPercent(simp, pairConfig.riskPerTrade);
    // Apply per-pair gate overrides (if configured for this symbol)
    applyPairOverrides(pairConfig, pair);
    // CLOSE_BASED_BREAKS: one break rule for every structure read of this pair (default on).
    setBreakDetectionMode(resolveBreakDetectionMode((pairConfig as any).closeBasedBreaks));
    setImpulseOriginFallback(resolveImpulseOriginFallback((pairConfig as any).strictImpulseOrigin));

    // Determine entry TF based on style
    const entryInterval = getEntryInterval(pairConfig.entryTimeframe);
    const entryRange = getEntryRange(pairConfig.entryTimeframe);

    // Fetch entry TF, daily, 4H (for multi-TF regime), optionally 1h, and SMT correlated pair candles in parallel
    const orFlag = pairConfig.openingRange?.enabled ? 1 : 0;
    const smtPair = pairConfig.useSMT !== false ? SMT_PAIRS[pair] : undefined;
    const smtFlag = smtPair && SUPPORTED_SYMBOLS[smtPair] ? 1 : 0;
    const multiTFRegimeEnabled = (pairConfig as any).multiTFRegimeEnabled !== false; // ON by default
    // Style-aware: scalper needs 15m for structure TF, swing needs weekly for bias TF
    const needsM15 = resolvedStyle === "scalper" && entryInterval !== "15m";
    const needsWeekly = resolvedStyle === "swing_trader" || pairConfig.ictHTFEnabled !== false;
    const structureBarsFetchStartedAt = structureBarsCfg.enabled ? Date.now() : 0;
    const structureBars5mFetchStartedAt = structureBars5mCfg.enabled ? Date.now() : 0;
    const fetchPromises: Promise<Candle[]>[] = [
      cachedFetch(pair, entryInterval, entryRange),
      cachedFetch(pair, "1d", "1y"),
    ];
    // Always fetch 4H for multi-TF regime + HTF POI detection
    if (multiTFRegimeEnabled) fetchPromises.push(cachedFetch(pair, "4h", "1mo"));
    // Always fetch 1H for HTF POI detection (also used by Opening Range if enabled)
    fetchPromises.push(cachedFetch(pair, "1h", "5d"));
    // Scalper structure TF: fetch 15m candles (separate from 5m entry)
    if (needsM15) fetchPromises.push(cachedFetch(pair, "15m", "5d"));
    if (smtFlag) fetchPromises.push(cachedFetch(smtPair!, entryInterval, entryRange));
    // Fetch weekly candles for ICT HTF framework OR swing_trader bias (cached — same data reused across pairs)
    if (needsWeekly) fetchPromises.push(cachedFetch(pair, "1w", "1y"));
    const fetched = await Promise.all(fetchPromises);
    // WEEKEND_BARS_PREREG_V1: forex analysis series without weekend bars (default on;
    // Bot Config dropFxWeekendBars: false restores them). Weekly is stamped Monday and
    // is untouched. The structure-bar recorders below keep the raw series.
    const dropWk = (pairConfig as any).dropFxWeekendBars !== false;
    const rawCandles = fetched[0];
    const candles = realBars(pair, entryInterval, rawCandles, dropWk);
    const dailyCandles = realBars(pair, "1d", fetched[1], dropWk);
    // Full 4H history (~6 months) — read ONLY by the V2 order-block engine.
    const h4Full: Candle[] = multiTFRegimeEnabled ? realBars(pair, "4h", fetched[2], dropWk) : [];
    // The window every pre-existing consumer has always had. Slicing here keeps
    // swing/structure detection byte-identical, so deepening the fetch cannot
    // change which trades fire.
    const h4Candles: Candle[] = h4Full.slice(-LEGACY_H4_WINDOW);
    const h4Offset = multiTFRegimeEnabled ? 1 : 0;
    // 1H candles always fetched (index = 2 + h4Offset)
    const rawHourly: Candle[] = fetched[2 + h4Offset] || [];
    const hourlyCandles: Candle[] = realBars(pair, "1h", rawHourly, dropWk);
    if (structureBarsCfg.enabled) {
      const sb = await writeLiveStructureBars(supabase, pair, rawHourly, { cfg: structureBarsCfg, fetchStartedAtMs: structureBarsFetchStartedAt });
      console.log(`[structure-bars] ${pair} ${JSON.stringify(sb)}`);
    }
    if (structureBars5mCfg.enabled && entryInterval === "5m") {
      const sb5 = await writeLiveStructureBars5m(supabase, pair, rawCandles, { cfg: structureBars5mCfg, fetchStartedAtMs: structureBars5mFetchStartedAt });
      console.log(`[structure-bars-5m] ${pair} ${JSON.stringify(sb5)}`);
    }
    // 15m candles for scalper structure TF (only fetched when needsM15)
    const m15Offset = needsM15 ? 1 : 0;
    const m15Candles: Candle[] = needsM15 ? realBars(pair, "15m", fetched[3 + h4Offset] || [], dropWk) : [];
    const smtCandles = smtFlag ? realBars(smtPair!, entryInterval, fetched[3 + h4Offset + m15Offset], dropWk) : null;
    // Weekly candles (last in fetch array when needed)
    const weeklyCandles: Candle[] | null = needsWeekly ? (fetched[fetched.length - 1] || null) : null;
    // Legacy alias for ICT HTF active check (used downstream)
    const ictHTFActive = pairConfig.ictHTFEnabled !== false;

    if (candles.length < 30) {
      // "Insufficient data" alone cannot tell a credit refusal from a provider
      // error from a genuinely thin series, and the three need different
      // responses. Observed 2026-09-08: XAU/USD showed a zone setup on one scan
      // and this on the next — transient, so the instrument is fine and the
      // fetch is not.
      //
      // Recording every series separates them: if they are ALL short the fetch
      // layer failed for this pair, if only the entry timeframe is short the
      // provider is missing that interval, and dataCache caches an empty result
      // for the rest of the cycle either way so one failure silences the pair.
      const seriesCounts = {
        entry: candles.length,
        entryInterval,
        daily: dailyCandles.length,
        hourly: hourlyCandles.length,
        h4: h4Candles.length,
        m15: m15Candles.length,
        weekly: weeklyCandles?.length ?? null,
      };
      const allShort = candles.length < 30 && dailyCandles.length < 30 && hourlyCandles.length < 30;
      const reason = allShort
        ? `Insufficient data — EVERY series short for ${pair} (entry ${entryInterval}: ${candles.length}, 1d: ${dailyCandles.length}, 1h: ${hourlyCandles.length}). The fetch layer failed for this pair, not the instrument.`
        : `Insufficient data — only the ${entryInterval} series is short (${candles.length}/30); other timeframes fetched fine (1d: ${dailyCandles.length}, 1h: ${hourlyCandles.length}).`;
      console.warn(`[scan ${scanCycleId}] ${pair}: ${reason}`);
      scanDetails.push({
        pair, status: "skipped", reason,
        insufficientData: { ...seriesCounts, allSeriesShort: allShort },
      });
      continue;
    }

    // Track freshly-fetched daily/weekly candles for persistent cache write-back
    if (dailyCandles.length >= 30 && !persistentCache.has(`${pair}:1d`)) {
      freshlyFetchedCandles.push({ symbol: pair, interval: "1d", candles: dailyCandles });
    }
    if (weeklyCandles && weeklyCandles.length >= 30 && !persistentCache.has(`${pair}:1w`)) {
      freshlyFetchedCandles.push({ symbol: pair, interval: "1w", candles: weeklyCandles });
    }

    // Apply asset-class profile adjustments
    const pairAssetProfileInner = getAssetProfile(pair);
    // Per-instrument SL buffer override: if set, use it directly (no multiplier).
    // Otherwise fall back to global slBufferPips × asset-class multiplier.
    const symbolBufferOverride = pairConfig.instrumentBuffers?.[pair]?.slBufferPips;
    const adjustedSlBuffer = symbolBufferOverride != null
      ? symbolBufferOverride
      : pairConfig.slBufferPips * pairAssetProfileInner.slBufferMultiplier;

    // Pass current symbol so SL calc uses correct pip size (Fix #3)
    pairConfig._currentSymbol = pair;
    // Compute SMT divergence vs correlated pair (if available) and inject into config
    pairConfig._smtResult = smtCandles ? detectSMTDivergence(pair, candles, smtCandles) : null;
    // Inject FOTSI result for Factor 18 (Currency Strength)
    (pairConfig as any)._fotsiResult = _fotsiResult;
    // Inject 4H candles for multi-TF regime classification
    (pairConfig as any)._h4Candles = h4Candles.length >= 20 ? h4Candles : null;

    // ── Structure-timeframe series for confluence analysis ──
    // runConfluenceAnalysis derived every SMC concept from the ENTRY candles,
    // which on scalper is 5m — so order blocks, FVGs, premium/discount,
    // liquidity and the ATR that floors the stop were all 5-minute features.
    // The style model is bias/structure/confirm and determineDirectionStyleAware
    // already honours it; this hands the same structure series to the
    // confluence engine.
    //
    // Pinned to STYLE_TF_LABELS, the mapping the direction engine trusts.
    // STYLE_OVERRIDES.entryTimeframe disagrees with STYLE_TF_LABELS.confirm for
    // day_trader ("15min" vs 1H) and swing_trader ("1h" vs 4H); scalper is the
    // only style where the two agree. Rather than silently pick a winner the
    // structure slot comes from STYLE_TF_LABELS, and the mismatch is left for a
    // separate decision.
    // structureSeries + its label now come from _shared/smcHtfContext, below.
    // ── HTF context (POIs, Fib, Premium/Discount, Liquidity on D + 4H + 1H) ──
    // Assembly lives in _shared/smcHtfContext so the historical replay builds
    // it identically instead of re-deriving it from guessed parameters — the
    // Stage 2E failure. Proven at 152/152 against the bundle production
    // actually passed to the engine.
    const htfCtx = buildHtfContext({
      style: resolvedStyle as HtfStyle,
      m15Candles, hourlyCandles, h4Candles, dailyCandles,
      equalHighsLowsSensitivity: pairConfig.equalHighsLowsSensitivity,
      liquidityPoolMinTouches: pairConfig.liquidityPoolMinTouches,
    });
    const h4FVGs = htfCtx.h4FVGs, h4OBs = htfCtx.h4OBs, h4Breakers = htfCtx.h4Breakers;
    const htfFibLevelsD = htfCtx.htfFibLevelsD, htfFibLevels4H = htfCtx.htfFibLevels4H,
      htfFibLevels1H = htfCtx.htfFibLevels1H;
    const htfPDD = htfCtx.htfPDD, htfPD4H = htfCtx.htfPD4H, htfPD1H = htfCtx.htfPD1H;
    const htfLiquidityPoolsD = htfCtx.htfLiquidityPoolsD,
      htfLiquidityPools4H = htfCtx.htfLiquidityPools4H,
      htfLiquidityPools1H = htfCtx.htfLiquidityPools1H;

    console.log(`[scan ${scanCycleId}] ${pair} HTF POIs found: ${htfCtx.htfPOIs?.length ?? 0}`);
    (pairConfig as any)._htfPOIs = htfCtx.htfPOIs;
    (pairConfig as any)._htfFibLevels = { d: htfFibLevelsD, h4: htfFibLevels4H, h1: htfFibLevels1H };
    (pairConfig as any)._htfPD = { d: htfPDD, h4: htfPD4H, h1: htfPD1H };
    (pairConfig as any)._htfLiquidityPools = { d: htfLiquidityPoolsD, h4: htfLiquidityPools4H, h1: htfLiquidityPools1H };
    // Still referenced by the chart-overlay and structure-intel payloads below.
    const htfPOIs = htfCtx.htfPOIs ?? [];
    const dFVGs = htfCtx.dFVGs, dOBs = htfCtx.dOBs, dBreakers = htfCtx.dBreakers;
    const structureSeries = htfCtx.structureSeries;
    (pairConfig as any)._structureCandles = structureSeries;
    (pairConfig as any)._structureTfLabel = htfCtx.structureTfLabel;
    if ((pairConfig as any).structureTfAnalysis === true && !structureSeries) {
      // Falling back silently would look like the flag was on and doing
      // nothing — the failure mode this whole session kept running into.
      console.warn(`[${pair}] structureTfAnalysis ON but no ${htfCtx.structureTfLabel ?? "structure"} candles — using the entry timeframe`);
    }

    // ── Simple Direction Engine (opt-in via useSimpleDirection toggle) ──
    // Style-aware: scalper uses 1H/15m/5m, swing uses Weekly/Daily/4H, day_trader uses Daily/4H/1H (original)
    let simpleDirectionResult: DirectionResult | null = null;
    let styleDirectionResult: StyleDirectionResult | null = null;
    if (pairConfig.useSimpleDirection) {
      try {
        const dirConfig = {
          h4ChochLookback: pairConfig.simpleDirectionH4ChochLookback ?? 10,
          h1BosLookback: pairConfig.simpleDirectionH1BosLookback ?? 8,
          useConfirmedTrend: pairConfig.useConfirmedTrend ?? true,
          fibFactor: pairConfig.confirmedTrendFibFactor ?? 0.25,
          trendSwingLookback: pairConfig.confirmedTrendSwingLookback ?? 5,
          // Default false — current behaviour. When true the two structural
          // hard blocks respect price instead of candle count: a CHoCH price
          // has reclaimed stops blocking, the trend block uses confirmedTrend
          // rather than the last-2-swings read, and it is skipped entirely
          // while the structure timeframe is retracing. See directionEngine.
          priceAwareStructureBlocks: pairConfig.priceAwareStructureBlocks === true,
          // Default true (fixed 2026-11-11): a newer structure-TF CHoCH with the bias lifts
          // the CHoCH block. Bot Config can set false to restore the old rule.
          structureLatestChochDecides: (pairConfig as any).structureLatestChochDecides !== false,
        };

        cap.style = resolvedStyle;
        cap.reached_stage = "direction";
        // The three candle arrays are already captured by the zone snapshot
        // (1h / 15m / 5m), so only the config and the null-gating are recorded
        // here — storing the bars twice would be a second copy that can drift.
        cap.direction_input = {
          style: resolvedStyle,
          dirConfig,
          tfLabels: STYLE_TF_LABELS[resolvedStyle as keyof typeof STYLE_TF_LABELS] ?? null,
          seriesLengths: {
            hourly: hourlyCandles.length, m15: m15Candles.length, entry: candles.length,
            daily: dailyCandles.length, h4: h4Candles.length, weekly: weeklyCandles?.length ?? 0,
          },
          useSimpleDirection: pairConfig.useSimpleDirection === true,
        };
        // The decision now lives in _shared/smcDirectionDecision so bot-scanner
        // and the historical replay run ONE implementation. Proven at 152/152
        // against production's own recorded simpleDirection.
        const dirDecision = decideDirection({
          style: resolvedStyle as DirectionStyle,
          series: {
            candles, m15Candles, hourlyCandles, h4Candles, dailyCandles,
            weeklyCandles: weeklyCandles ?? null,
          },
          dirConfig,
          useSimpleDirection: true,
        });
        styleDirectionResult = dirDecision.styleDirection;
        // Non-null by construction: `useSimpleDirection: true` is passed
        // literally above, and this block only runs when production would have
        // run the engine. An engine throw still lands in the catch below,
        // exactly as before.
        simpleDirectionResult = dirDecision.simpleDirection!;

        console.log(`[scan ${scanCycleId}] ${pair} SimpleDirection(${resolvedStyle}): ${simpleDirectionResult.direction ?? "null"} | bias=${simpleDirectionResult.bias}(${simpleDirectionResult.biasSource}) | struct-retrace=${simpleDirectionResult.h4Retrace} | struct-choch-against=${simpleDirectionResult.h4ChochAgainst} | confirm-bos=${simpleDirectionResult.h1Confirmed} | ${simpleDirectionResult.reason}`);
        // Pass override direction to confluenceScoring
        if (simpleDirectionResult.direction !== null) {
          (pairConfig as any)._overrideDirection = simpleDirectionResult.direction;
        } else {
          // No direction = skip this pair (direction engine says no trade)
          (pairConfig as any)._overrideDirection = null; // explicit null = force no-direction
        }
      } catch (err) {
        console.warn(`[scan ${scanCycleId}] ${pair} SimpleDirection error (falling back to old logic):`, err);
        // On error, don't set override — old logic runs as fallback
      }
    }

    // ── Game Plan Context Injection ──
    // Pass the per-instrument game plan data into the confluence engine so it can
    // use bias, DOL, key levels, and focus-pair status for scoring and TP placement.
    // The game plan is generated once per session (Layer 2) and consumed here (Layer 3).
    if (activeGamePlan) {
      const pairPlan = activeGamePlan.plans.find((p: InstrumentGamePlan) => p.symbol === pair) || null;
      (pairConfig as any)._gamePlanContext = pairPlan ? {
        bias: pairPlan.bias,
        biasConfidence: pairPlan.biasConfidence,
        dol: pairPlan.dol,
        keyLevels: pairPlan.keyLevels,
        regime: pairPlan.regime,
        htfTrend: pairPlan.htfTrend,
        h4Trend: pairPlan.h4Trend,
        tradeable: pairPlan.tradeable,
        atr: pairPlan.atr,
        isFocusPair: activeGamePlan.focusPairs.includes(pair),
      } : null;
     } else {
      (pairConfig as any)._gamePlanContext = null;
     }
    // Pass DOL TP extension toggle into pairConfig for confluenceScoring to read
    (pairConfig as any).dolTPExtensionEnabled = (config as any).dolTPExtensionEnabled !== false;
    // Confluence inputs. The candle arrays are already snapshotted; what was
    // never recorded is the resolved pairConfig the scorer actually saw,
    // including the _htf* fields injected into it a few lines above.
    cap.reached_stage = "confluence";
    cap.confluence_input = {
      dailyPassed: dailyCandles.length >= 10,
      hourlyPassed: hourlyCandles.length > 0,
      pairConfig: sanitizeConfigForCapture(pairConfig),
    };
    // ── Impulse-on-V3 ON (step 4b): the V3 trend owns direction on V3 pairs — the shadow's decision at the last 1H close ──
    let v3Decision: ShadowDecisionRow | null = null;
    const v3OwnsPair = v3On.on && (STRUCTURE_PAIRS as readonly string[]).includes(pair);
    if (v3On.on && v3OwnsPair) {
      try { v3Decision = await latestDecision(supabase, v3On.cohortId, v3On.arm, pair); } catch { v3Decision = null; }
      (pairConfig as any)._overrideDirection = v3Decision?.dir ?? null;
    }
    const analysis = runConfluenceAnalysis(candles, dailyCandles.length >= 10 ? dailyCandles : null, pairConfig, hourlyCandles.length > 0 ? hourlyCandles : undefined);

    // ── Structure shadow telemetry (flag: STRUCTURE_CANONICAL_SHADOW) ──
    // analysis.structureShadow was already being COMPUTED here and thrown
    // away: nothing in this file referenced it, and neither scan_logs insert
    // touches the analysis object, so every diff the scanner produced was
    // discarded. This persists the disagreements only.
    //
    // Fire-and-forget on purpose. It is awaited so the row lands before the
    // function can be frozen between invocations, but recordStructureShadow
    // never throws and returns "failed" instead — telemetry must not be able
    // to fail a scan. Agreements are skipped, so the table counts
    // disagreements, NOT scans.
    //
    // Nothing below reads the return value or the telemetry. `analysis` is
    // untouched and every downstream decision sees exactly what it saw before.
    await recordStructureShadow(supabase, {
      userId, botId: BOT_ID, symbol: pair,
      timeframe: pairConfig.entryTimeframe ?? null,
      diff: (analysis as any).structureShadow ?? null,
    });

    // ── ATR consumption (flag: atrDerivedFloorsEnabled, default OFF) ──
    // `atrValue` was computed inside runConfluenceAnalysis but never returned,
    // so every `analysis.atrValue` here was undefined and every `?? 0` fell to
    // zero. That silently disabled the ATR stop floor, the regime TP
    // adjustment, volatility-adjusted sizing and the ATR volatility gate — and
    // it is why a 1354-point BTC zone got the bare 150-point static stop.
    //
    // The field is now populated, but consuming it turns four dormant
    // behaviours on at once, including stop distance and position size. So the
    // read goes through one gate: off means the same zero everything has been
    // seeing, on means the floors actually apply.
    const atrForConsumers = (pairConfig as any).atrDerivedFloorsEnabled === true
      ? ((analysis as any).atrValue ?? 0)
      : 0;
    (analysis as any).atrConsumed = atrForConsumers;
    // S3 Fix: Attach the scan-cycle cached session to analysis for downstream use
    (analysis as any).cachedSession = cachedSession;

    // ── Setup Classifier: determine scalp/day/swing from the actual setup structure (informational only) ──
    const setupClassification = classifySetupType(analysis);

    // Shadow measurement: what the ATR floors WOULD demand, recorded whether
    // or not they are consumed. `atrConsumed` is 0 while the flag is off, so
    // without this there is nothing to judge the flag by before flipping it.
    const atrSpec = SPECS[pair] || SPECS["EUR/USD"];
    const atrMeasured = (analysis as any).atrValue ?? 0;

    // Shadow: premium/discount and ATR read off BOTH timeframes, so the effect
    // of moving structural analysis is visible before the flag moves. P/D is
    // the one to watch — 103 of 103 premium/discount rejections lost, and it
    // was being measured across a 5-minute range.
    const _sSeries = (pairConfig as any)._structureCandles as Candle[] | null;
    const _sSpec = SPECS[pair] || SPECS["EUR/USD"];
    const _structPd = _sSeries ? calculatePremiumDiscount(_sSeries) : null;
    // analysis.pd FOLLOWS structureTfAnalysis — confluenceScoring:327 computes
    // it from `sc`, which is the structure series whenever the flag is on. So
    // comparing analysis.pd against _structPd compared the structure series
    // with itself: entryZone was mislabelled and zonesDisagree could only ever
    // report false. The one measurement that decides whether this flag earns
    // its place was structurally incapable of saying yes.
    //
    // Compute the entry series explicitly so the two sides are genuinely
    // different series.
    const _entryPd = calculatePremiumDiscount(candles);

    const detail: any = {
      structureTf: {
        enabled: (pairConfig as any).structureTfAnalysis === true,
        structureLabel: STYLE_TF_LABELS[resolvedStyle]?.structureTFLabel ?? null,
        structureBars: _sSeries?.length ?? 0,
        entryZone: _entryPd?.currentZone ?? null,
        entryZonePercent: _entryPd?.zonePercent ?? null,
        structZone: _structPd?.currentZone ?? null,
        structZonePercent: _structPd?.zonePercent ?? null,
        zonesDisagree: !!_structPd && !!_entryPd
          && _structPd.currentZone !== _entryPd.currentZone,
        // Which series the P/D gate actually judged on, so a disagreement can
        // be attributed rather than inferred from the flag.
        gateUsedSeries: (analysis as any).structuralSeriesUsed === true ? "structure" : "entry",
        entryAtrPips: calculateATR(candles, 14) / _sSpec.pipSize,
        structAtrPips: _sSeries ? calculateATR(_sSeries, 14) / _sSpec.pipSize : null,
      },
      atr: {
        enabled: (pairConfig as any).atrDerivedFloorsEnabled === true,
        measured: atrMeasured,
        measuredPips: atrMeasured / atrSpec.pipSize,
        floorPips: atrMeasured > 0
          ? (atrMeasured * ATR_SL_FLOOR_MULTIPLIER) / atrSpec.pipSize : 0,
        staticFloorPips: resolveStaticFloorPips(pairConfig, pair),
      },
      pair,
      // Scan detail carried no price at all, so nothing about where price sat
      // relative to a zone could be reconstructed after the fact — every such
      // question had to be inferred from pending_orders.current_price, which is
      // overwritten every cycle and only survives as the last value before
      // resolution. One number makes the history answerable.
      lastPrice: analysis.lastPrice,
      direction: analysis.direction,
      trend: analysis.structure.trend,
      zone: analysis.pd.currentZone,
      zonePercent: analysis.pd.zonePercent,
      session: analysis.session.name,
      killZone: analysis.session.isKillZone,
      bias: analysis.bias,
      summary: analysis.summary,
      factorCount: analysis.factors.filter(f => f.present).length,
      factors: analysis.factors,
      // ── analysis_snapshot: per-factor + new-factor breakdown for dashboard ──
      analysis_snapshot: {
        factorScores: analysis.factors.map((f: any) => ({ name: f.name, present: f.present, detail: f.detail })),
        displacement: analysis.displacement ? { isDisplacement: analysis.displacement.isDisplacement, lastDirection: analysis.displacement.lastDirection } : null,
        breakerBlocks: (analysis.breakerBlocks || []).length,
        unicornSetups: (analysis.unicornSetups || []).length,
        silverBullet: analysis.silverBullet || null,
        macroWindow: analysis.macroWindow || null,
        smt: analysis.smt || null,
        vwap: analysis.vwap ? { value: analysis.vwap.value, distancePips: analysis.vwap.distancePips, rejection: analysis.vwap.rejection } : null,
        amd: analysis.amd || null,
        fotsi: analysis.fotsiAlignment || null,
        // ── Entity Lifecycle Summaries ──
        entityLifecycles: {
          orderBlocks: (() => {
            const obs = analysis.orderBlocks || [];
            return {
              total: obs.length,
              byState: { active: obs.filter((o: any) => o.state === "active").length, tested: obs.filter((o: any) => o.state === "tested").length, mitigating: obs.filter((o: any) => o.state === "mitigating").length, broken: obs.filter((o: any) => o.state === "broken").length },
            };
          })(),
          fvgs: (() => {
            const fs = analysis.fvgs || [];
            return {
              total: fs.length,
              byState: { open: fs.filter((f: any) => f.state === "open").length, respected: fs.filter((f: any) => f.state === "respected").length, partially_filled: fs.filter((f: any) => f.state === "partially_filled").length, filled: fs.filter((f: any) => f.state === "filled").length },
              avgFillPercent: fs.length > 0 ? (fs.reduce((s: number, f: any) => s + (f.fillPercent || 0), 0) / fs.length) : 0,
            };
          })(),
          swingPoints: (() => {
            const sps = analysis.structure?.swingPoints || [];
            return {
              total: sps.length,
              byState: { active: sps.filter((s: any) => s.state === "active").length, tested: sps.filter((s: any) => s.state === "tested").length, swept: sps.filter((s: any) => s.state === "swept").length, broken: sps.filter((s: any) => s.state === "broken").length },
            };
          })(),
          liquidityPools: (() => {
            const lps = analysis.liquidityPools || [];
            return {
              total: lps.length,
              byState: { active: lps.filter((l: any) => l.state === "active").length, swept_rejected: lps.filter((l: any) => l.state === "swept_rejected").length, swept_absorbed: lps.filter((l: any) => l.state === "swept_absorbed").length, retested: lps.filter((l: any) => l.state === "retested").length },
            };
          })(),
          breakerBlocks: (() => {
            const bbs = analysis.breakerBlocks || [];
            return {
              total: bbs.length,
              byState: { active: bbs.filter((b: any) => b.state === "active").length, tested: bbs.filter((b: any) => b.state === "tested").length, respected: bbs.filter((b: any) => b.state === "respected").length, broken: bbs.filter((b: any) => b.state === "broken").length },
            };
          })(),
          unicornSetups: (() => {
            const us = analysis.unicornSetups || [];
            return {
              total: us.length,
              byState: { active: us.filter((u: any) => u.state === "active").length, invalidated: us.filter((u: any) => u.state === "invalidated").length },
              invalidationReasons: us.filter((u: any) => u.state === "invalidated").map((u: any) => u.invalidationReason).filter(Boolean),
            };
          })(),
        },
      },
      status: "analyzed",
      tradingStyle: resolvedStyle,
      // FIX #10: detectOptimalStyle — suggests the best style based on current market conditions
      suggestedStyle: (() => {
        try {
          return detectOptimalStyle(candles, dailyCandles);
        } catch { return null; }
      })(),
      styleMismatch: (() => {
        try {
          const suggested = detectOptimalStyle(candles, dailyCandles);
          return suggested !== resolvedStyle ? `Using ${resolvedStyle} but market suggests ${suggested}` : null;
        } catch { return null; }
      })(),
      setupClassification: {
        setupType: setupClassification.setupType,
        confidence: setupClassification.confidence,
        rationale: setupClassification.rationale,
        executionProfile: setupClassification.executionProfile,
      },
      // ── Regime Detection Data (for frontend display) ──
      regimeData: analysis.regimeInfo ? {
        daily: {
          regime: analysis.regimeInfo.regime,
          confidence: analysis.regimeInfo.confidence,
          atrTrend: analysis.regimeInfo.atrTrend,
          bias: analysis.regimeInfo.bias,
          transition: analysis.regimeInfo.transition || null,
        },
        h4: analysis.regime4HInfo ? {
          regime: analysis.regime4HInfo.regime,
          confidence: analysis.regime4HInfo.confidence,
          atrTrend: analysis.regime4HInfo.atrTrend,
          bias: analysis.regime4HInfo.bias,
          transition: analysis.regime4HInfo.transition || null,
        } : null,
        multiTFAlignment: analysis.regimeInfo && analysis.regime4HInfo
          ? ((analysis.regimeInfo.regime.includes("trend") && analysis.regime4HInfo.regime.includes("trend"))
            || (analysis.regimeInfo.regime.includes("range") && analysis.regime4HInfo.regime.includes("range")))
            ? "agree" : (analysis.regimeInfo.regime === "transitional" || analysis.regime4HInfo.regime === "transitional")
            ? "mixed" : "disagree"
          : null,
      } : null,
      // ── Confluence Stacking Data (for frontend display) ──
      confluenceStacking: analysis.confluenceStacks && analysis.confluenceStacks.length > 0 ? {
        stacks: analysis.confluenceStacks.slice(0, 5).map((s: any) => ({
          layerCount: s.layerCount,
          label: s.label,
          overlapZone: s.overlapZone,
          fibLevels: s.fibLevels,
          directionalAlignment: s.directionalAlignment,
        })),
        bestStack: analysis.confluenceStacks[0] ? {
          label: analysis.confluenceStacks[0].label,
          layerCount: analysis.confluenceStacks[0].layerCount,
          overlapZone: analysis.confluenceStacks[0].overlapZone,
          fibLevels: analysis.confluenceStacks[0].fibLevels,
          alignment: analysis.confluenceStacks[0].directionalAlignment,
        } : null,
        totalStacks: analysis.confluenceStacks.length,
      } : null,
      // ── Sweep Reclaim Data (for frontend display) ──
      sweepReclaim: analysis.sweepReclaims && analysis.sweepReclaims.length > 0 ? {
        sweeps: analysis.sweepReclaims.slice(0, 5).map((sr: any) => ({
          type: sr.type,
          sweptLevel: sr.sweptLevel,
          reclaimed: sr.reclaimed,
          reclaimStrength: sr.reclaimStrength,
          createdFVG: sr.createdFVG,
          createdDisplacement: sr.createdDisplacement,
          datetime: sr.datetime,
        })),
        bestReclaim: analysis.sweepReclaims.find((sr: any) => sr.reclaimed) || null,
        totalSweeps: analysis.sweepReclaims.length,
        reclaimedCount: analysis.sweepReclaims.filter((sr: any) => sr.reclaimed).length,
      } : null,
      // ── Pullback Decay Data (for frontend display) ──
      pullbackHealth: analysis.pullbackDecay ? {
        trend: analysis.pullbackDecay.trend,
        decayRate: analysis.pullbackDecay.decayRate,
        detail: analysis.pullbackDecay.detail,
        measurements: analysis.pullbackDecay.measurements.map((m: any) => ({
          depthPercent: m.depthPercent,
          nearestFibLevel: m.nearestFibLevel,
        })),
      } : null,
      // ── Structure Intelligence Data (for frontend display) ──
      structureIntel: {
        // Internal vs External BOS/CHoCH counts
        counts: analysis.structure.structureCounts || { internalBOS: 0, externalBOS: 0, internalCHoCH: 0, externalCHoCH: 0 },
        // Structure-to-Fractal conversion rate
        s2f: analysis.structure.structureToFractal || null,
        // BOS-derived S/R levels with lifecycle status
        derivedSR: analysis.structure.derivedSR ? {
          active: analysis.structure.derivedSR.active.map((sr: any) => ({ price: sr.price, type: sr.type })),
          broken: analysis.structure.derivedSR.broken.map((sr: any) => ({ price: sr.price, type: sr.type })),
        } : null,
        // ── Structure lag observation (measurement only, changes nothing) ──
        // analyzeMarketStructure records a break at the NEXT SWING's candle and
        // tests that candle's close against the previous swing level, rather
        // than the candle that actually closed through. confirmedTrend does the
        // same. So breaks are seen late, and a close-through can be filed as a
        // sweep when the swing candle closes back inside.
        //
        // Structure sits under every gate in the system, so this measures the
        // size of the problem before anything is changed. Nothing here feeds a
        // gate, a score or a direction.
        lagObservation: (() => {
          try {
            // MUST be the same slice analyzeMarketStructure saw. runConfluence-
            // Analysis computes structure on candles.slice(-structureLookback),
            // so analysis.structure indices are relative to that window, not to
            // the full series. Passing the full array made every index point at
            // the wrong candle and the observer reported confident nonsense.
            const structLookback = (typeof pairConfig.structureLookback === "number"
              && pairConfig.structureLookback > 0) ? pairConfig.structureLookback : 50;
            const structWindow = candles.length > structLookback
              ? candles.slice(-structLookback) : candles;
            return observeStructureLag(
              structWindow,
              analysis.structure.bos || [],
              analysis.structure.choch || [],
              analysis.structure.sweeps || [],
            );
          } catch { return null; }
        })(),
      },
      // ── ZigZag-based Fibonacci Levels (retracements + extensions) ──
      fibLevels: analysis.fibLevels ? {
        swingHigh: analysis.fibLevels.swingHigh,
        swingLow: analysis.fibLevels.swingLow,
        direction: analysis.fibLevels.direction,
        retracements: analysis.fibLevels.retracements,
        extensions: analysis.fibLevels.extensions,
      } : null,
      // ── Chart Overlays: Full entity data with price levels for UI chart plotting ──
      // Provides raw price-level data so the frontend can render OBs, FVGs, Breakers,
      // Swing Points, Liquidity Pools, and Fib Levels as chart overlays.
      chartOverlays: {
        orderBlocks: (analysis.orderBlocks || []).slice(0, 30).map((ob: any) => ({
          high: ob.high, low: ob.low, datetime: ob.datetime || ob.time,
          state: ob.state, direction: ob.type, timeframe: "entry",
        })),
        fvgs: (analysis.fvgs || []).slice(0, 30).map((f: any) => ({
          high: f.high, low: f.low, datetime: f.datetime || f.time,
          state: f.state, direction: f.type, fillPercent: f.fillPercent ?? 0, timeframe: "entry",
        })),
        breakerBlocks: (analysis.breakerBlocks || []).slice(0, 20).map((bb: any) => ({
          high: bb.high, low: bb.low, datetime: bb.datetime || bb.time,
          state: bb.state, direction: bb.type, timeframe: "entry",
        })),
        swingPoints: (analysis.structure?.swingPoints || []).slice(0, 40).map((sp: any) => ({
          price: sp.price, datetime: sp.datetime || sp.time,
          type: sp.type, state: sp.state, timeframe: "entry",
        })),
        liquidityPools: (analysis.liquidityPools || []).slice(0, 20).map((lp: any) => ({
          price: lp.price ?? ((lp.high ?? 0) + (lp.low ?? 0)) / 2,
          high: lp.high, low: lp.low, datetime: lp.datetime || lp.time,
          strength: lp.strength ?? lp.touches ?? 0, state: lp.state,
          direction: lp.direction ?? lp.type, timeframe: "entry",
        })),
        fibLevels: analysis.fibLevels ? {
          swingHigh: analysis.fibLevels.swingHigh,
          swingLow: analysis.fibLevels.swingLow,
          direction: analysis.fibLevels.direction,
          retracements: analysis.fibLevels.retracements,
          extensions: analysis.fibLevels.extensions,
          timeframe: "entry",
        } : null,
        // HTF overlays: Daily, 4H, 1H POIs with price levels for multi-TF chart plotting
        htfPOIs: htfPOIs.map(p => ({ ...p })),
        // Daily entities (full data for D1 chart overlay)
        dailyEntities: dailyCandles.length >= 10 ? {
          orderBlocks: dOBs.slice(0, 15).map((ob: any) => ({
            high: ob.high, low: ob.low, datetime: ob.datetime || ob.time,
            state: ob.state, direction: ob.type,
          })),
          fvgs: dFVGs.slice(0, 15).map((f: any) => ({
            high: f.high, low: f.low, datetime: f.datetime || f.time,
            state: f.state, direction: f.type, fillPercent: f.fillPercent ?? 0,
          })),
          breakerBlocks: dBreakers.slice(0, 10).map((bb: any) => ({
            high: bb.high, low: bb.low, datetime: bb.datetime || bb.time,
            state: bb.state, direction: bb.type,
          })),
          fibLevels: htfFibLevelsD,
          premiumDiscount: htfPDD,
          liquidityPools: htfLiquidityPoolsD.slice(0, 10).map((lp: any) => ({
            price: lp.price ?? ((lp.high ?? 0) + (lp.low ?? 0)) / 2,
            high: lp.high, low: lp.low, datetime: lp.datetime || lp.time,
            strength: lp.strength ?? lp.touches ?? 0, state: lp.state,
            direction: lp.direction ?? lp.type,
          })),
        } : null,
      },
    };

    // ══ My Levels Live (Bot Config → "My Levels Live"; owner decisions 2026-12-24, _shared/myLevelsLive.ts) ═════════════
    // On a pair with the owner's swings the owner's marks TAKE OVER. planMyLevelsOrders: one Route 2 order at the nearest
    // owner line on the long-term side — plus, when the owner's short-term structure is AGAINST it, a short-term order on the
    // nearest line the short-term way whose target is that long-term line. Hunted on the touch, filled on the My Levels
    // style's reversal timeframe; stop beyond the line + room (≥ the pair's minimum stop), target re-anchored at the fill;
    // the position gets the My Levels style's management (trade_overrides). Risk gates enforce; the legacy strategy gates
    // only record. No other strategy runs on the pair.
    const mylPair = myLevelsLive ? ownerStates.get(pair) : undefined;
    if (mylPair) {
      cap.reached_stage = "gates";
      const mylSides = { longTerm: mylPair.lt.state.reason, shortTerm: mylPair.st ? `${mylPair.st.tf}: ${mylPair.st.state.reason}` : null,
        locks: [mylPair.lt.lock, mylPair.st?.lock].filter((l) => l?.locked).map((l) => l!.reason) };
      const mylOutcomes: { role: string; status: string; reason: string; plan?: unknown; superseded?: unknown }[] = [];
      try {
        const mylSpec = SPECS[pair] || SPECS["EUR/USD"];
        const mylNow = Date.now();
        const mylH1Atr = hourlyCandles.length >= 15 ? calculateATR(hourlyCandles, 14) : null;
        const mylMinStop = resolveStaticFloorPips(pairConfig, pair) * mylSpec.pipSize;
        const mylSettings = resolveMyLevelsSettings((config as any).__rawConfigJson ?? null);
        const { data: mylOpen, error: mylOpenErr } = await supabase.from("pending_orders").select("order_id,entry_price,direction,entry_zone_type,status")
          .eq("user_id", userId).eq("bot_id", BOT_ID).eq("symbol", pair).in("status", ["pending", "awaiting_confirmation"]);
        if (mylOpenErr) throw new Error(`orders: ${mylOpenErr.message}`);
        const mylMine = (mylOpen ?? []).filter((o: any) => isMyLevelsOrder(o));
        const mylCurrent = (role: "lt" | "st") => mylMine.find((o: any) => myLevelsRole(o) === role);
        const { plans, skipped } = planMyLevelsOrders({
          pair: mylPair, lastPrice: analysis.lastPrice, h1Atr: mylH1Atr, minStop: mylMinStop,
          currentLines: { lt: mylCurrent("lt") ? Number(mylCurrent("lt").entry_price) : null, st: mylCurrent("st") ? Number(mylCurrent("st").entry_price) : null },
        });
        for (const sk of skipped) mylOutcomes.push(sk);
        const placedNow: string[] = [];
        for (const plan of plans) {
          const out = (status: string, reason: string, extra: Record<string, unknown> = {}) => { mylOutcomes.push({ role: plan.role, status, reason, plan, ...extra }); };
          const roleName = plan.role === "st" ? `short-term ${mylPair.st?.tf}` : "long-term";
          const lineName = `${plan.timeframe === "1d" ? "daily" : "4H"} line ${plan.line}`;
          if (isPaused) { out("paused", "My Levels: account paused / entries locked"); continue; }
          if (mylSpec.type !== "crypto" && !fxOpenAt(mylNow)) { out("my_levels_no_order", "My Levels: FX closed"); continue; }
          const mineRole = mylMine.filter((o: any) => myLevelsRole(o) === plan.role);
          const same = mineRole.find((o: any) => o.direction === plan.direction && Math.abs(Number(o.entry_price) - plan.line) <= mylSpec.pipSize * 0.5);
          if (same) { out("my_levels_order_kept", `My Levels (${roleName}): order ${same.order_id} (${same.status}) already at your ${lineName}`); continue; }
          const hunting = mineRole.find((o: any) => o.status === "awaiting_confirmation");
          if (hunting) { out("my_levels_hunting", `My Levels (${roleName}): order ${hunting.order_id} touched its line ${hunting.entry_price} — waiting for the ${mylSettings.confirmTf} reversal`); continue; }
          const mylGates = (await runSafetyGates(
            supabase, userId, pair, plan.direction, analysis, pairConfig, account, openPosArr, dailyCandles.length >= 10 ? dailyCandles : null,
            rateMap, null, null, propFirmGateResult?.enabled || false,
          )).map((g: any) => {
            const k = gateKeyOf(g);
            if (!k || !V3_LOGGED_ONLY_GATE_IDS.has(k)) return g;
            return g.passed ? { ...g, loggedOnly: true, wouldBlock: false } : { ...g, passed: true, loggedOnly: true, wouldBlock: true, reason: `[My Levels: recorded only] ${g.reason}` };
          });
          const mylBlocking = mylGates.filter((g: any) => !g.passed);
          const mylCfg = (config as any).__configVersion as string | null;
          if (mylBlocking.length) { out("risk_blocked", `My Levels: ${mylBlocking.map((g: any) => g.reason).join("; ")}`); continue; }
          if (propFirmGateResult.enabled && !propFirmGateResult.allowed) { out("risk_blocked", `My Levels: risk profile — ${propFirmGateResult.reason}`); continue; }
          if (!(typeof mylCfg === "string" && /^[0-9a-f]{32}$/.test(mylCfg))) { out("attribution_invalid", "My Levels: canonical config hash unavailable"); continue; }
          const mylGeo = shadowRoute2Geometry({
            direction: plan.direction, limit: plan.line, lastPrice: analysis.lastPrice, h1Atr: mylH1Atr,
            marketSL: plan.stop, tpRatio: plan.ratio, stopAnchor: "limit",
            swingSL: plan.stop, impulseSL: null, impulseCapPips: null, minSlPips: 1e-6,
            pipSize: mylSpec.pipSize, symbol: pair, rateMap, commissionPerLot: avgCommissionPerLot,
            orderRRMin: simp.orderRRMin, rrGateMode: simp.rrGateMode, sizingMode: simp.sizingMode, balance,
            riskPercent: simp.riskPercent, maxLotsPerTrade: simp.maxLotsPerTrade,
            legacyLots: (entry: number, stop: number) => computePositionSize({
              balance, riskPercent: pairRiskPercent, entryPrice: entry, stopLoss: stop, symbol: pair,
              method: (pairConfig as any).positionSizingMethod || "percent_risk", fixedLotSize: (pairConfig as any).fixedLotSize,
              atrValue: atrForConsumers, atrVolatilityMultiplier: (pairConfig as any).atrVolatilityMultiplier, rateMap, commissionPerLot: avgCommissionPerLot,
            }).lots,
            halveLegacy: false,
          });
          const mylTol = mylSpec.pipSize * 0.01;
          if (!mylGeo.ok) {
            const far = mylGeo.status === "zone_setup_rejected_distance";
            out(far ? "my_levels_waiting" : mylGeo.status, far ? `My Levels (${roleName}): waiting — your ${lineName} is too far (${mylGeo.reason})` : `My Levels: ${mylGeo.reason}`);
            continue;
          }
          if (Math.abs(mylGeo.stop - plan.stop) > mylTol || Math.abs(mylGeo.target - plan.target) > mylTol) { out("geometry_mismatch", `My Levels: Route 2 stop/target ${mylGeo.stop}/${mylGeo.target} ≠ plan ${plan.stop}/${plan.target}`); continue; }
          const mylPlacedAt = new Date(mylNow).toISOString();
          const mylExpiresAt = new Date(mylNow + MYL_ORDER_TTL_MS).toISOString();
          const mylZoneType = myLevelsZoneType(plan.role, plan.timeframe);
          const mylTelem = buildRoute2OrderTelemetry({
            zoneId: route2ZoneId(pair, plan.timeframe, plan.direction, plan.zoneHigh, plan.zoneLow), zoneTimeframe: plan.timeframe, zoneCreatedAt: null,
            pendingCreatedAt: mylPlacedAt, entrySource: "zoneMid", pendingEntryPrice: plan.line, currentPriceAtCreation: analysis.lastPrice,
            h1Atr: mylH1Atr, distanceAtr: mylGeo.distanceAtr, initialStopLoss: mylGeo.stop, initialTakeProfit: mylGeo.target,
            configHash: mylCfg, wouldHaveBeenRoute1: false, zoneStory: null,
          });
          // The My Levels style's own management (all off by default) — also written onto the position at the fill (trade_overrides).
          const mylExitFlags = {
            trailingStopEnabled: mylSettings.trailing, trailingStopPips: pairConfig.trailingStopPips, trailingStopActivation: pairConfig.trailingStopActivation,
            trailingStopActivated: false, trailingStopLevel: null as number | null,
            breakEvenEnabled: mylSettings.breakEven, breakEvenPips: pairConfig.breakEvenPips, breakEvenOffsetPips: pairConfig.breakEvenOffsetPips, breakEvenActivated: false,
            partialTPEnabled: mylSettings.partialTP, partialTPPercent: pairConfig.partialTPPercent, partialTPLevel: pairConfig.partialTPLevel, partialTPActivated: false,
            maxHoldEnabled: mylSettings.maxHoldHours > 0, maxHoldHours: mylSettings.maxHoldHours, tpRatio: plan.ratio,
          };
          const sideReason = plan.role === "st" ? (mylPair.st?.state.reason ?? "") : mylPair.lt.state.reason;
          const mylCtx: MyLevelsOrderCtx = {
            line: plan.line, timeframe: plan.timeframe, room: plan.room, minStop: plan.minStop, levels: mylPair.levels,
            side: sideReason, lock: null, role: plan.role, confirmTf: mylSettings.confirmTf, fixedTarget: plan.fixedTarget, management: mylSettings,
          };
          const mylRoute2Stop = { ...(mylGeo.route2Stop as Record<string, unknown>), floorPips: null, source: "my_levels" };
          const mylRow: Record<string, unknown> = {
            user_id: userId, bot_id: BOT_ID, order_id: crypto.randomUUID().slice(0, 8), ...mylTelem,
            symbol: pair, direction: plan.direction, order_type: "limit", entry_price: plan.line,
            frozen_strategy_context: buildFrozenDecision({
              route: "pending-order", balanceAtEntry: balance, riskPercent: pairRiskPercent, sizeLots: mylGeo.size, entryPrice: plan.line,
              stopAtEntry: mylGeo.stop, pipSize: mylSpec.pipSize, slFloor: null, sizing: { mode: simp.sizingMode, plannedSizing: mylGeo.plannedSizing },
              tradingStyle: config.tradingStyle?.mode ?? null, leg: null,
            }),
            current_price: analysis.lastPrice, stop_loss: mylGeo.stop, take_profit: mylGeo.target, size: mylGeo.size,
            entry_zone_type: mylZoneType, entry_zone_low: plan.zoneLow, entry_zone_high: plan.zoneHigh,
            refined_zone_low: plan.zoneLow, refined_zone_high: plan.zoneHigh, status: "pending",
            expiry_minutes: Math.round(MYL_ORDER_TTL_MS / 60_000), expires_at: mylExpiresAt,
            signal_reason: JSON.stringify({ bot: BOT_ID, summary: `My Levels (${roleName}) — ${plan.direction === "short" ? "sell" : "buy"} your ${lineName} on the ${mylSettings.confirmTf} reversal (${sideReason}); target ${plan.targetWhy}`,
              myLevels: mylCtx, gates: mylGates, originalSL: mylGeo.stop, originalTP: mylGeo.target, exitFlags: mylExitFlags }),
            setup_type: "my_levels", setup_confidence: null,
            exit_flags: mylExitFlags, placed_at: mylPlacedAt,
            dry_run: dryRunActive, dry_run_context: dryRunActive ? { switches: simp, myLevels: mylCtx, orderRR: mylGeo.orderRR, route2Stop: mylRoute2Stop, plannedSizing: mylGeo.plannedSizing } : null,
            config_hash: mylCfg,
          };
          const pfDecision = propFirmGateResult.decision;
          const mylAttr = buildAttribution({
            signalId: crypto.randomUUID(), decisionId: cap.id as string, scanCycleId, userId, botId: BOT_ID,
            symbol: pair, direction: plan.direction, dryRun: dryRunActive, decisionAt: mylPlacedAt, configVersion: mylCfg,
            strategyVersion: String((mylTelem as any).strategy_version ?? "unknown"), switches: simp, legacyRiskPercent: pairConfig.riskPerTrade,
            management: { breakEvenEnabled: mylSettings.breakEven, trailingStopEnabled: mylSettings.trailing,
              partialTPEnabled: mylSettings.partialTP, maxHoldEnabled: mylSettings.maxHoldHours > 0, maxHoldHours: mylSettings.maxHoldHours },
            caps: resolvePositionCaps((pairConfig as any).__rawConfigJson, "placement", pairConfig), impulseSlCapMultiplier: pairConfig.impulseSlCapMultiplier,
            riskProfileVersion: propFirmGateResult.enabled ? (propFirmGateResult.profileVersion ?? null) : null,
            entrySource: "zoneMid", izGateMode: "hard", gamePlanEnabled: (config as any).gamePlanEnabled !== false,
            gamePlanContext: (pairConfig as any)._gamePlanContext ?? null, directionVerdict: null,
            impulse: { hasZone: true, selectedTF: plan.timeframe, impulse: null, bestZone: { type: mylZoneType, low: plan.zoneLow, high: plan.zoneHigh } },
            obFvgZone: null, unifiedDetected: null, unifiedComparison: null,
            factors: analysis.factors ?? null,
            gates: mylGates as any, ictFvgGate: null, orderRR: mylGeo.orderRR as any, loggedOnlyWouldBlock: mylGates.filter((g: any) => g.wouldBlock).map((g: any) => ({ gateId: gateKeyOf(g) ?? "unclassified", reason: String(g.reason) })),
            tpSmallGate: null,
            riskGate: propFirmGateResult.enabled ? {
              enabled: true, allowed: propFirmGateResult.allowed, reason: propFirmGateResult.reason,
              severity: pfDecision?.severity ?? null, trading_day: propFirmGateResult.tradingDay ?? null,
              day_start_balance: pfDecision?.dayStartBalance ?? null, equity: pfDecision?.equity ?? null,
              daily_loss_usd: pfDecision?.dailyLossUsd ?? null, thresholds: pfDecision?.thresholds ?? null,
            } : { enabled: false, allowed: true, reason: "no active risk profile" },
            zoneId: (mylTelem as any).zone_id ?? null, entryDepth: null,
            limitPrice: plan.line, stopPrice: mylGeo.stop, targetPrice: mylGeo.target, pipSize: mylSpec.pipSize,
            route2Stop: mylRoute2Stop as any, plannedSizing: mylGeo.plannedSizing as any, balance, expiresAt: mylExpiresAt,
          });
          // The owner's marks take over the pair: every other UNTOUCHED order on it goes (this role's older My Levels line,
          // legacy, Breaker, V3, Scalper15) — never the other My Levels role's order, nor one placed this scan.
          const mylSupersede = (mylOpen ?? []).filter((o: any) => o.status === "pending" && !placedNow.includes(o.order_id) && !(isMyLevelsOrder(o) && myLevelsRole(o) !== plan.role))
            .map((o: any) => ({ order_id: o.order_id, cancel_reason: isMyLevelsOrder(o) ? `My Levels: moved to your ${lineName}` : "My Levels: your marks took over this pair" }));
          const mylPlacement = await placeRoute2Order(supabase, { attribution: mylAttr, order: mylRow, supersede: mylSupersede });
          if (mylPlacement.outcome === "placed") {
            placedNow.push(String(mylRow.order_id));
            const msgReason = `My Levels (${roleName}): ${plan.direction.toUpperCase()} at your ${lineName} on the ${mylSettings.confirmTf} reversal · SL ${mylGeo.stop} · TP ${mylGeo.target} (${plan.targetWhy}) · ${mylGeo.size} lots`;
            out("my_levels_order_placed", msgReason, { superseded: mylPlacement.superseded });
            console.log(`[my-levels] ${pair} ${msgReason}`);
            if (!dryRunActive && telegramChatIds.length > 0 && shouldNotify("zone_setup_active")) {
              const msg = `📏 <b>My Levels order ACTIVE${plan.role === "st" ? " — short-term" : ""}</b>\n\n<b>Symbol:</b> ${pair}\n<b>Direction:</b> ${plan.direction.toUpperCase()}\n<b>Your line:</b> ${lineName}\n<b>Entry:</b> on the ${mylSettings.confirmTf} reversal after the touch\n<b>SL:</b> ${mylGeo.stop} (re-set from the fill price)\n<b>TP:</b> ${mylGeo.target} — ${plan.targetWhy}\n<b>Why:</b> ${sideReason}`;
              await Promise.all(telegramChatIds.map(async (chatId: string) => {
                try {
                  await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/telegram-notify`, {
                    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}` },
                    body: JSON.stringify({ chat_id: chatId, message: msg }),
                  });
                } catch (e: any) { console.warn(`Telegram notify failed [${chatId}]:`, e?.message); }
              }));
            }
          } else {
            out(`my_levels_${mylPlacement.outcome}`, `My Levels: order not placed — ${mylPlacement.code}: ${mylPlacement.error ?? ""}`);
            console.warn(`[my-levels] ${pair} order not placed — ${mylPlacement.code}: ${mylPlacement.error ?? ""}`);
          }
        }
      } catch (e: any) {
        mylOutcomes.push({ role: "-", status: "my_levels_error", reason: `My Levels: ${e?.message ?? e}` });
        console.warn(`[my-levels] ${pair} ${e?.message ?? e}`);
      }
      // One decision row per pair: a placement wins the headline; otherwise the first reason.
      const headline = mylOutcomes.find((o) => o.status === "my_levels_order_placed") ?? mylOutcomes[0] ?? { status: "my_levels_no_order", reason: "My Levels: nothing to do" };
      detail.status = headline.status;
      if (headline.status === "my_levels_order_placed") detail.reason = mylOutcomes.filter((o) => o.status === "my_levels_order_placed").map((o) => o.reason).join(" | ");
      else detail.skipReason = mylOutcomes.map((o) => o.reason).join(" | ");
      (detail as any).myLevels = { ...mylSides, outcomes: mylOutcomes };
      scanDetails.push(detail);
      continue;
    }

    // ══ Breaker Live (Bot Config → "Breaker Live"; owner decision 2026-12-09, _shared/breaker/breakerLive.ts) ═══════════
    // A Unified zone a 30-minute candle closed through flips to the other side; the breaker runner records the flip with an
    // entry E, stop S and 1.5R target T. ON places that as a real Route 2 limit order — risk gates enforce, the legacy strategy
    // gates only record, Route 2's geometry / sizing / dry run / broker mirroring apply — and the hunt fills it on the touch
    // (plain limit order: no 5m confirmation). Additive: it never replaces the pair's normal decision, and nothing else
    // supersedes it. Untouched orders are cancelled when the runner's record says the flip failed, expired or played out.
    if (brkLive && BREAKER_LIVE_PAIRS.includes(pair)) {
      const brkNote = (outcome: string, why: string, extra: Record<string, unknown> = {}) => { (detail as any).breaker = { outcome, reason: why, ...extra }; };
      try {
        const brkSpec = SPECS[pair] || SPECS["EUR/USD"];
        const brkNow = Date.now();
        const { data: brkRows, error: brkErr } = await supabase.from("breaker_shadow_events").select("zone_id,arm,type,t,payload")
          .eq("user_id", userId).eq("pair", pair).gte("t", new Date(brkNow - BREAKER_ORDER_TTL_MS - 7 * 86_400_000).toISOString()).order("t").limit(2000);
        if (brkErr) throw new Error(`breaker events: ${brkErr.message}`);
        const brkPlan = planBreakerOrders(brkRows ?? [], brkNow);
        // Every breaker order on the pair placed inside the watch window, in ANY status: a flip whose order already filled or
        // was cancelled must not be placed again while the runner (which trails the market) has not yet recorded the touch.
        const { data: brkRecentOrders, error: brkOrdErr } = await supabase.from("pending_orders").select("order_id,entry_price,direction,entry_zone_type,status,placed_at")
          .eq("user_id", userId).eq("bot_id", BOT_ID).eq("symbol", pair).gte("placed_at", new Date(brkNow - BREAKER_ORDER_TTL_MS - 3_600_000).toISOString());
        if (brkOrdErr) throw new Error(`breaker orders: ${brkOrdErr.message}`);
        const brkAll = (brkRecentOrders ?? []).filter((o: any) => isBreakerOrder(o));
        const brkOrders = brkAll.filter((o: any) => o.status === "pending" || o.status === "awaiting_confirmation");
        const brkEverPlaced = (fl: { flipAt: number } & Parameters<typeof orderForFlip>[1]) =>
          orderForFlip(brkAll.filter((o: any) => Date.parse(o.placed_at) >= fl.flipAt), fl, brkSpec.pipSize);
        // Untouched orders on flips that are over. A touched order is left to the hunt (it fills on the next poll).
        const brkCancelled: string[] = [];
        for (const o of brkOrders) {
          if (o.status !== "pending") continue;
          const flip = brkPlan.live.find((f) => orderForFlip([o], f, brkSpec.pipSize));
          if (flip) continue;
          const deadZone = [...brkPlan.dead.keys()].find((z) => { const r = (brkRows ?? []).find((x: any) => x.zone_id === z && x.type === "flipped"); return r && o.direction === r.payload?.flipDir && Math.abs(Number(o.entry_price) - Number(r.payload?.E)) <= brkSpec.pipSize * 0.5; });
          const why = deadZone ? (BREAKER_DEAD_REASON[brkPlan.dead.get(deadZone)!] ?? brkPlan.dead.get(deadZone)!) : "its flip is no longer live";
          await supabase.from("pending_orders").update({ status: "cancelled", cancel_reason: `Breaker: ${why}`, resolved_at: new Date().toISOString() })
            .eq("order_id", o.order_id).eq("user_id", userId).eq("status", "pending");
          brkCancelled.push(o.order_id);
        }
        const f = brkPlan.place;
        if (!f) brkNote("no_new_flip", brkPlan.live.length ? "Breaker: the live flip already has its order or its limit arm started" : "Breaker: no live flip on this pair", { cancelled: brkCancelled });
        else if (brkEverPlaced(f)) { const o = brkEverPlaced(f); brkNote("order_kept", `Breaker: order ${o.order_id} (${o.status}) already placed for the ${f.dir} flip at ${f.E}`, { cancelled: brkCancelled }); }
        else if (isPaused) brkNote("paused", "Breaker: account paused / entries locked");
        else if (brkSpec.type !== "crypto" && !fxOpenAt(brkNow)) brkNote("no_order", "Breaker: FX closed");
        else {
          const brkGates = (await runSafetyGates(
            supabase, userId, pair, f.dir, analysis, pairConfig, account, openPosArr, dailyCandles.length >= 10 ? dailyCandles : null,
            rateMap, null, null, propFirmGateResult?.enabled || false,
          )).map((g: any) => {
            const k = gateKeyOf(g);
            if (!k || !V3_LOGGED_ONLY_GATE_IDS.has(k)) return g;
            return g.passed ? { ...g, loggedOnly: true, wouldBlock: false } : { ...g, passed: true, loggedOnly: true, wouldBlock: true, reason: `[Breaker: recorded only] ${g.reason}` };
          });
          const brkBlocking = brkGates.filter((g: any) => !g.passed);
          const brkRatio = Math.abs(f.T - f.E) / Math.abs(f.E - f.S);
          const brkH1Atr = hourlyCandles.length >= 15 ? calculateATR(hourlyCandles, 14) : null;
          const brkCfg = (config as any).__configVersion as string | null;
          if (brkBlocking.length) brkNote("risk_blocked", `Breaker: ${brkBlocking.map((g: any) => g.reason).join("; ")}`, { flip: f });
          else if (propFirmGateResult.enabled && !propFirmGateResult.allowed) brkNote("risk_blocked", `Breaker: risk profile — ${propFirmGateResult.reason}`, { flip: f });
          else if (!(typeof brkCfg === "string" && /^[0-9a-f]{32}$/.test(brkCfg))) brkNote("attribution_invalid", "Breaker: canonical config hash unavailable", { flip: f });
          else {
            const brkGeo = shadowRoute2Geometry({
              direction: f.dir, limit: f.E, lastPrice: analysis.lastPrice, h1Atr: brkH1Atr,
              marketSL: f.S, tpRatio: brkRatio, stopAnchor: "limit",
              swingSL: f.S, impulseSL: null, impulseCapPips: null, minSlPips: 1e-6,
              pipSize: brkSpec.pipSize, symbol: pair, rateMap, commissionPerLot: avgCommissionPerLot,
              orderRRMin: simp.orderRRMin, rrGateMode: simp.rrGateMode, sizingMode: simp.sizingMode, balance,
              riskPercent: simp.riskPercent, maxLotsPerTrade: simp.maxLotsPerTrade,
              legacyLots: (entry: number, stop: number) => computePositionSize({
                balance, riskPercent: pairRiskPercent, entryPrice: entry, stopLoss: stop, symbol: pair,
                method: (pairConfig as any).positionSizingMethod || "percent_risk", fixedLotSize: (pairConfig as any).fixedLotSize,
                atrValue: atrForConsumers, atrVolatilityMultiplier: (pairConfig as any).atrVolatilityMultiplier, rateMap, commissionPerLot: avgCommissionPerLot,
              }).lots,
              halveLegacy: false,
            });
            const brkTol = brkSpec.pipSize * 0.01;
            if (!brkGeo.ok) brkNote(brkGeo.status, `Breaker: ${brkGeo.reason}`, { flip: f });
            else if (Math.abs(brkGeo.stop - f.S) > brkTol || Math.abs(brkGeo.target - f.T) > brkTol) brkNote("geometry_mismatch", `Breaker: Route 2 stop/target ${brkGeo.stop}/${brkGeo.target} ≠ flip ${f.S}/${f.T}`, { flip: f });
            else {
              const brkPlacedAt = new Date(brkNow).toISOString();
              const brkExpiresAt = new Date(f.flipAt + BREAKER_ORDER_TTL_MS).toISOString();
              const brkZl = f.zl ?? Math.min(f.E, f.S), brkZh = f.zh ?? Math.max(f.E, f.S);
              const brkTelem = buildRoute2OrderTelemetry({
                zoneId: route2ZoneId(pair, `${f.tfMin}m`, f.dir, brkZh, brkZl), zoneTimeframe: `${f.tfMin}m`, zoneCreatedAt: null,
                pendingCreatedAt: brkPlacedAt, entrySource: "zoneMid", pendingEntryPrice: f.E, currentPriceAtCreation: analysis.lastPrice,
                h1Atr: brkH1Atr, distanceAtr: brkGeo.distanceAtr, initialStopLoss: brkGeo.stop, initialTakeProfit: brkGeo.target,
                configHash: brkCfg, wouldHaveBeenRoute1: false, zoneStory: null,
              });
              const brkExitFlags = {
                trailingStopEnabled: pairConfig.trailingStopEnabled, trailingStopPips: pairConfig.trailingStopPips, trailingStopActivation: pairConfig.trailingStopActivation,
                trailingStopActivated: false, trailingStopLevel: null as number | null,
                breakEvenEnabled: pairConfig.breakEvenEnabled, breakEvenPips: pairConfig.breakEvenPips, breakEvenOffsetPips: pairConfig.breakEvenOffsetPips, breakEvenActivated: false,
                partialTPEnabled: pairConfig.partialTPEnabled, partialTPPercent: pairConfig.partialTPPercent, partialTPLevel: pairConfig.partialTPLevel, partialTPActivated: false,
                maxHoldEnabled: pairConfig.maxHoldEnabled, maxHoldHours: pairConfig.maxHoldHours, tpRatio: brkRatio,
              };
              const brkCtx = { zoneId: f.zoneId, flipAt: new Date(f.flipAt).toISOString(), tfMin: f.tfMin, zone: { type: f.zoneType, low: f.zl, high: f.zh },
                plan: { limit: f.E, sl: f.S, tp: f.T, plannedR: brkRatio }, entry: "plain limit order (no confirmation)" };
              const brkRoute2Stop = { ...(brkGeo.route2Stop as Record<string, unknown>), floorPips: null, source: "breaker" };
              const brkRow: Record<string, unknown> = {
                user_id: userId, bot_id: BOT_ID, order_id: crypto.randomUUID().slice(0, 8), ...brkTelem,
                symbol: pair, direction: f.dir, order_type: "limit", entry_price: f.E,
                frozen_strategy_context: buildFrozenDecision({
                  route: "pending-order", balanceAtEntry: balance, riskPercent: pairRiskPercent, sizeLots: brkGeo.size, entryPrice: f.E,
                  stopAtEntry: brkGeo.stop, pipSize: brkSpec.pipSize, slFloor: null, sizing: { mode: simp.sizingMode, plannedSizing: brkGeo.plannedSizing },
                  tradingStyle: config.tradingStyle?.mode ?? null, leg: null,
                }),
                current_price: analysis.lastPrice, stop_loss: brkGeo.stop, take_profit: brkGeo.target, size: brkGeo.size,
                entry_zone_type: `${BRK_ZONE_PREFIX}-${f.zoneType || "ZONE"}`, entry_zone_low: brkZl, entry_zone_high: brkZh,
                refined_zone_low: brkZl, refined_zone_high: brkZh, status: "pending",
                expiry_minutes: Math.max(1, Math.round((f.flipAt + BREAKER_ORDER_TTL_MS - brkNow) / 60_000)), expires_at: brkExpiresAt,
                signal_reason: JSON.stringify({ bot: BOT_ID, summary: `Breaker — ${f.dir === "long" ? "broken sell zone, now a buy zone" : "broken buy zone, now a sell zone"} (${f.tfMin}-minute close through it), plain limit, ${brkRatio.toFixed(2)}R`,
                  breaker: brkCtx, gates: brkGates, originalSL: brkGeo.stop, originalTP: brkGeo.target, exitFlags: brkExitFlags }),
                setup_type: "breaker", setup_confidence: null,
                exit_flags: brkExitFlags, placed_at: brkPlacedAt,
                dry_run: dryRunActive, dry_run_context: dryRunActive ? { switches: simp, breaker: brkCtx, orderRR: brkGeo.orderRR, route2Stop: brkRoute2Stop, plannedSizing: brkGeo.plannedSizing } : null,
                config_hash: brkCfg,
              };
              const pfDecision = propFirmGateResult.decision;
              const brkAttr = buildAttribution({
                signalId: crypto.randomUUID(), decisionId: cap.id as string, scanCycleId, userId, botId: BOT_ID,
                symbol: pair, direction: f.dir, dryRun: dryRunActive, decisionAt: brkPlacedAt, configVersion: brkCfg,
                strategyVersion: String((brkTelem as any).strategy_version ?? "unknown"), switches: simp, legacyRiskPercent: pairConfig.riskPerTrade,
                management: { breakEvenEnabled: pairConfig.breakEvenEnabled, trailingStopEnabled: pairConfig.trailingStopEnabled,
                  partialTPEnabled: pairConfig.partialTPEnabled, maxHoldEnabled: pairConfig.maxHoldEnabled, maxHoldHours: pairConfig.maxHoldHours },
                caps: resolvePositionCaps((pairConfig as any).__rawConfigJson, "placement", pairConfig), impulseSlCapMultiplier: pairConfig.impulseSlCapMultiplier,
                riskProfileVersion: propFirmGateResult.enabled ? (propFirmGateResult.profileVersion ?? null) : null,
                entrySource: "zoneMid", izGateMode: "hard", gamePlanEnabled: (config as any).gamePlanEnabled !== false,
                gamePlanContext: (pairConfig as any)._gamePlanContext ?? null, directionVerdict: null,
                impulse: { hasZone: true, selectedTF: `${f.tfMin}m`, impulse: null, bestZone: { type: `${BRK_ZONE_PREFIX}-${f.zoneType || "ZONE"}`, low: brkZl, high: brkZh } },
                obFvgZone: null, unifiedDetected: null, unifiedComparison: null,
                factors: analysis.factors ?? null,
                gates: brkGates as any, ictFvgGate: null, orderRR: brkGeo.orderRR as any, loggedOnlyWouldBlock: brkGates.filter((g: any) => g.wouldBlock).map((g: any) => ({ gateId: gateKeyOf(g) ?? "unclassified", reason: String(g.reason) })),
                tpSmallGate: null,
                riskGate: propFirmGateResult.enabled ? {
                  enabled: true, allowed: propFirmGateResult.allowed, reason: propFirmGateResult.reason,
                  severity: pfDecision?.severity ?? null, trading_day: propFirmGateResult.tradingDay ?? null,
                  day_start_balance: pfDecision?.dayStartBalance ?? null, equity: pfDecision?.equity ?? null,
                  daily_loss_usd: pfDecision?.dailyLossUsd ?? null, thresholds: pfDecision?.thresholds ?? null,
                } : { enabled: false, allowed: true, reason: "no active risk profile" },
                zoneId: (brkTelem as any).zone_id ?? null, entryDepth: null,
                limitPrice: f.E, stopPrice: brkGeo.stop, targetPrice: brkGeo.target, pipSize: brkSpec.pipSize,
                route2Stop: brkRoute2Stop as any, plannedSizing: brkGeo.plannedSizing as any, balance, expiresAt: brkExpiresAt,
              });
              // A newer flip replaces an older UNTOUCHED breaker order on the pair; touched ones are left to fill.
              const brkSupersede = brkOrders.filter((o: any) => o.status === "pending" && !brkCancelled.includes(o.order_id))
                .map((o: any) => ({ order_id: o.order_id, cancel_reason: "Breaker: superseded by a newer flip" }));
              const brkPlacement = await placeRoute2Order(supabase, { attribution: brkAttr, order: brkRow, supersede: brkSupersede });
              if (brkPlacement.outcome === "placed") {
                brkNote("order_placed", `Breaker: ${f.dir.toUpperCase()} limit ${f.E} · SL ${brkGeo.stop} · TP ${brkGeo.target} (${brkRatio.toFixed(2)}R) · ${brkGeo.size} lots`, { flip: f, superseded: brkPlacement.superseded });
                console.log(`[breaker] ${pair} ${(detail as any).breaker.reason}`);
                if (!dryRunActive && telegramChatIds.length > 0 && shouldNotify("zone_setup_active")) {
                  const msg = `⚡ <b>Breaker Setup ACTIVE</b>\n\n<b>Symbol:</b> ${pair}\n<b>Direction:</b> ${f.dir.toUpperCase()}\n<b>Limit:</b> ${f.E}\n<b>SL:</b> ${brkGeo.stop}\n<b>TP:</b> ${brkGeo.target} (${brkRatio.toFixed(2)}R)`;
                  await Promise.all(telegramChatIds.map(async (chatId: string) => {
                    try {
                      await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/telegram-notify`, {
                        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}` },
                        body: JSON.stringify({ chat_id: chatId, message: msg }),
                      });
                    } catch (e: any) { console.warn(`Telegram notify failed [${chatId}]:`, e?.message); }
                  }));
                }
              } else {
                brkNote(brkPlacement.outcome, `Breaker: order not placed — ${brkPlacement.code}: ${brkPlacement.error ?? ""}`, { flip: f });
                console.warn(`[breaker] ${pair} ${(detail as any).breaker.reason}`);
              }
            }
          }
        }
      } catch (e: any) {
        brkNote("error", `Breaker: ${e?.message ?? e}`);
        console.warn(`[breaker] ${pair} ${e?.message ?? e}`);
      }
    }

    // ══ Impulse-on-V3 ON (step 4b; owner decisions D1 = a, S1, S2, S3) ════════════════════════════════════════════════
    // On a V3 pair under ON, the order is the SHADOW'S OWN decision (onMode.planFromDecision), placed through the real
    // Route 2 path: risk gates enforce, the legacy strategy gates only record, the stop/target/size come from the scanner's own
    // Route 2 rules (shadowRoute2Geometry) and must reproduce the shadow's planned stop. No legacy strategy step runs for the pair.
    if (v3On.on && v3OwnsPair) {
      const v3Arm = v3On.arm;
      cap.reached_stage = "gates";
      const v3Skip = (status: string, why: string) => {
        detail.status = status; detail.skipReason = why; (detail as any).v3On = { arm: v3Arm, decisionAt: v3Decision?.t ?? null, reason: why };
        scanDetails.push(detail);
      };
      const plan = planFromDecision(v3Decision, v3On.params[pair], Date.now());
      if (!plan.ok) { v3Skip("v3_no_order", `V3 ON (${v3Arm}): ${plan.reason}`); continue; }
      if (isPaused) { v3Skip("paused", `V3 ON (${v3Arm}): account paused / entries locked`); continue; }
      if (!fxOpenAt(Date.now())) { v3Skip("v3_no_order", `V3 ON (${v3Arm}): FX closed`); continue; }
      const v3Spec = SPECS[pair] || SPECS["EUR/USD"];
      const { data: v3Live } = await supabase.from("pending_orders").select("order_id,entry_price,direction,entry_zone_type,status")
        .eq("user_id", userId).eq("bot_id", BOT_ID).eq("symbol", pair).in("status", ["pending", "awaiting_confirmation"]);
      const sameLevel = (v3Live ?? []).find((o: any) => isV3Order(o) && o.direction === plan.dir && Math.abs(Number(o.entry_price) - plan.entry) <= v3Spec.pipSize);
      if (sameLevel) { v3Skip("v3_order_kept", `V3 ON (${v3Arm}): order ${sameLevel.order_id} already live at this level`); continue; }
      // Risk gates enforce; the legacy strategy gates run but only record (GATE_CLASS / V3_LOGGED_ONLY_GATE_IDS)
      const v3Gates = (await runSafetyGates(
        supabase, userId, pair, plan.dir, analysis, pairConfig, account, openPosArr, dailyCandles.length >= 10 ? dailyCandles : null,
        rateMap, null, null, propFirmGateResult?.enabled || false,
      )).map((g: any) => {
        const k = gateKeyOf(g);
        if (!k || !V3_LOGGED_ONLY_GATE_IDS.has(k)) return g;
        return g.passed ? { ...g, loggedOnly: true, wouldBlock: false } : { ...g, passed: true, loggedOnly: true, wouldBlock: true, reason: `[V3: recorded only] ${g.reason}` };
      });
      detail.gates = v3Gates;
      const v3Blocking = v3Gates.filter((g: any) => !g.passed);
      if (v3Blocking.length) { v3Skip("v3_risk_blocked", `V3 ON (${v3Arm}): ${v3Blocking.map((g: any) => g.reason).join("; ")}`); continue; }
      if (propFirmGateResult.enabled && !propFirmGateResult.allowed) { v3Skip("v3_risk_blocked", `V3 ON (${v3Arm}): risk profile — ${propFirmGateResult.reason}`); continue; }
      const v3Params = v3On.params[pair] as { tpRatio: number };
      const v3H1Atr = hourlyCandles.length >= 15 ? calculateATR(hourlyCandles, 14) : null;
      const v3Geo = shadowRoute2Geometry({
        direction: plan.dir, limit: plan.entry, lastPrice: analysis.lastPrice, h1Atr: v3H1Atr,
        marketSL: plan.planSL, tpRatio: v3Params.tpRatio, stopAnchor: "limit",
        swingSL: null, impulseSL: plan.impulseSL, impulseCapPips: plan.impulseCapPips, minSlPips: plan.minSlPips,
        pipSize: v3Spec.pipSize, symbol: pair, rateMap, commissionPerLot: avgCommissionPerLot,
        orderRRMin: simp.orderRRMin, rrGateMode: simp.rrGateMode, sizingMode: simp.sizingMode, balance,
        riskPercent: simp.riskPercent, maxLotsPerTrade: simp.maxLotsPerTrade,
        legacyLots: (entry: number, stop: number) => computePositionSize({
          balance, riskPercent: pairRiskPercent, entryPrice: entry, stopLoss: stop, symbol: pair,
          method: (pairConfig as any).positionSizingMethod || "percent_risk", fixedLotSize: (pairConfig as any).fixedLotSize,
          atrValue: atrForConsumers, atrVolatilityMultiplier: (pairConfig as any).atrVolatilityMultiplier, rateMap, commissionPerLot: avgCommissionPerLot,
        }).lots,
        halveLegacy: false,
      });
      if (!v3Geo.ok) { v3Skip(v3Geo.status, `V3 ON (${v3Arm}): ${v3Geo.reason}`); continue; }
      if (Math.abs(v3Geo.stop - plan.planSL) > v3Spec.pipSize * 0.01 || Math.abs(v3Geo.target - plan.planTP) > v3Spec.pipSize * 0.01) {
        v3Skip("v3_geometry_mismatch", `V3 ON (${v3Arm}): live stop/target ${v3Geo.stop}/${v3Geo.target} ≠ shadow plan ${plan.planSL}/${plan.planTP}`); continue;
      }
      const v3PlacedAt = new Date().toISOString(), v3ExpiresAt = route2ExpiresAt(v3PlacedAt);
      const v3EntrySource: Route2EntrySource = plan.zone.refinedEntry != null ? "refinedEntry" : "zoneMid";
      const v3Impulse = legAsImpulse(plan.dir, plan.leg.origin, plan.leg.extreme);
      const v3Cfg = (config as any).__configVersion as string | null;
      if (!(typeof v3Cfg === "string" && /^[0-9a-f]{32}$/.test(v3Cfg))) { v3Skip("attribution_invalid", `V3 ON (${v3Arm}): canonical config hash unavailable`); continue; }
      const v3Telem = buildRoute2OrderTelemetry({
        zoneId: route2ZoneId(pair, "1h", plan.dir, Number(plan.zone.high), Number(plan.zone.low)), zoneTimeframe: "1h", zoneCreatedAt: null,
        pendingCreatedAt: v3PlacedAt, entrySource: v3EntrySource, pendingEntryPrice: plan.entry, currentPriceAtCreation: analysis.lastPrice,
        h1Atr: v3H1Atr, distanceAtr: v3Geo.distanceAtr, initialStopLoss: v3Geo.stop, initialTakeProfit: v3Geo.target,
        configHash: v3Cfg, wouldHaveBeenRoute1: false, zoneStory: null,
      });
      const v3ExitFlags = {
        trailingStopEnabled: pairConfig.trailingStopEnabled, trailingStopPips: pairConfig.trailingStopPips, trailingStopActivation: pairConfig.trailingStopActivation,
        trailingStopActivated: false, trailingStopLevel: null as number | null,
        breakEvenEnabled: pairConfig.breakEvenEnabled, breakEvenPips: pairConfig.breakEvenPips, breakEvenOffsetPips: pairConfig.breakEvenOffsetPips, breakEvenActivated: false,
        partialTPEnabled: pairConfig.partialTPEnabled, partialTPPercent: pairConfig.partialTPPercent, partialTPLevel: pairConfig.partialTPLevel, partialTPActivated: false,
        maxHoldEnabled: pairConfig.maxHoldEnabled, maxHoldHours: pairConfig.maxHoldHours, tpRatio: v3Params.tpRatio,
      };
      const v3Ctx = { arm: v3Arm, cohortId: v3On.cohortId, decisionAt: plan.decisionAt, leg: plan.leg, zone: plan.zone, plan: { entry: plan.entry, sl: plan.planSL, tp: plan.planTP } };
      const v3Row: Record<string, unknown> = {
        user_id: userId, bot_id: BOT_ID, order_id: crypto.randomUUID().slice(0, 8), ...v3Telem,
        symbol: pair, direction: plan.dir, order_type: "limit", entry_price: plan.entry,
        frozen_strategy_context: buildFrozenDecision({
          route: "pending-order", balanceAtEntry: balance, riskPercent: pairRiskPercent, sizeLots: v3Geo.size, entryPrice: plan.entry,
          stopAtEntry: v3Geo.stop, pipSize: v3Spec.pipSize, slFloor: null, sizing: { mode: simp.sizingMode, plannedSizing: v3Geo.plannedSizing },
          tradingStyle: config.tradingStyle?.mode ?? null, leg: null,
        }),
        current_price: analysis.lastPrice, stop_loss: v3Geo.stop, take_profit: v3Geo.target, size: v3Geo.size,
        entry_zone_type: v3ZoneType(v3Arm, plan.zone.type), entry_zone_low: plan.zone.low, entry_zone_high: plan.zone.high,
        refined_zone_low: null, refined_zone_high: null, status: "pending", expiry_minutes: ROUTE2_TTL_MINUTES, expires_at: v3ExpiresAt,
        signal_reason: JSON.stringify({ bot: BOT_ID, summary: `V3 ON (${v3Arm}) — shadow decision ${plan.decisionAt}`, v3: v3Ctx,
          impulseZone: { impulse: v3Impulse, bestZone: { type: plan.zone.type, low: plan.zone.low, high: plan.zone.high, refinedEntry: plan.zone.refinedEntry } },
          gates: v3Gates, originalSL: v3Geo.stop, originalTP: v3Geo.target, exitFlags: v3ExitFlags }),
        setup_type: `v3_${v3Arm}`, setup_confidence: null,
        exit_flags: v3ExitFlags, placed_at: v3PlacedAt,
        dry_run: dryRunActive, dry_run_context: dryRunActive ? { switches: simp, v3: v3Ctx, orderRR: v3Geo.orderRR, route2Stop: v3Geo.route2Stop, plannedSizing: v3Geo.plannedSizing } : null,
        config_hash: v3Cfg,
      };
      let v3Attr: Record<string, unknown> | null = null;
      try {
        const pfDecision = propFirmGateResult.decision;
        v3Attr = buildAttribution({
          signalId: crypto.randomUUID(), decisionId: cap.id as string, scanCycleId, userId, botId: BOT_ID,
          symbol: pair, direction: plan.dir, dryRun: dryRunActive, decisionAt: v3PlacedAt, configVersion: v3Cfg,
          strategyVersion: String((v3Telem as any).strategy_version ?? "unknown"), switches: simp, legacyRiskPercent: pairConfig.riskPerTrade,
          management: { breakEvenEnabled: pairConfig.breakEvenEnabled, trailingStopEnabled: pairConfig.trailingStopEnabled,
            partialTPEnabled: pairConfig.partialTPEnabled, maxHoldEnabled: pairConfig.maxHoldEnabled, maxHoldHours: pairConfig.maxHoldHours },
          caps: resolvePositionCaps((pairConfig as any).__rawConfigJson, "placement", pairConfig), impulseSlCapMultiplier: pairConfig.impulseSlCapMultiplier,
          riskProfileVersion: propFirmGateResult.enabled ? (propFirmGateResult.profileVersion ?? null) : null,
          entrySource: v3EntrySource, izGateMode: "hard", gamePlanEnabled: (config as any).gamePlanEnabled !== false,
          gamePlanContext: (pairConfig as any)._gamePlanContext ?? null, directionVerdict: null,
          impulse: { hasZone: true, selectedTF: "1h", impulse: v3Impulse, bestZone: plan.zone },
          obFvgZone: null, unifiedDetected: null, unifiedComparison: null,
          factors: analysis.factors ?? null,
          gates: v3Gates as any, ictFvgGate: null, orderRR: v3Geo.orderRR as any, loggedOnlyWouldBlock: v3Gates.filter((g: any) => g.wouldBlock).map((g: any) => ({ gateId: gateKeyOf(g) ?? "unclassified", reason: String(g.reason) })),
          tpSmallGate: null,
          riskGate: propFirmGateResult.enabled ? {
            enabled: true, allowed: propFirmGateResult.allowed, reason: propFirmGateResult.reason,
            severity: pfDecision?.severity ?? null, trading_day: propFirmGateResult.tradingDay ?? null,
            day_start_balance: pfDecision?.dayStartBalance ?? null, equity: pfDecision?.equity ?? null,
            daily_loss_usd: pfDecision?.dailyLossUsd ?? null, thresholds: pfDecision?.thresholds ?? null,
          } : { enabled: false, allowed: true, reason: "no active risk profile" },
          zoneId: (v3Telem as any).zone_id ?? null, entryDepth: null,
          limitPrice: plan.entry, stopPrice: v3Geo.stop, targetPrice: v3Geo.target, pipSize: v3Spec.pipSize,
          route2Stop: v3Geo.route2Stop as any, plannedSizing: v3Geo.plannedSizing as any, balance, expiresAt: v3ExpiresAt,
        });
      } catch (e: any) {
        v3Skip("attribution_invalid", `V3 ON (${v3Arm}): attribution build failed — ${e?.message ?? e}`); continue;
      }
      // ON owns the V3 pair: a new V3 order replaces every live order on it (the shadow's supersede rule)
      const v3Supersede = (v3Live ?? []).filter((o: any) => !isBreakerOrder(o) && !isMyLevelsOrder(o)).map((o: any) => ({ order_id: o.order_id, cancel_reason: `V3 ON (${v3Arm}): superseded by the ${plan.decisionAt} V3 decision` }));
      const v3Placement = await placeRoute2Order(supabase, { attribution: v3Attr!, order: v3Row, supersede: v3Supersede });
      (detail as any).v3On = { arm: v3Arm, decisionAt: plan.decisionAt, outcome: v3Placement.outcome, superseded: v3Placement.superseded, orderRR: v3Geo.orderRR };
      if (v3Placement.outcome === "placed") {
        detail.status = "v3_order_placed";
        detail.reason = `V3 ON (${v3Arm}): ${plan.dir.toUpperCase()} LIMIT ${plan.entry} · SL ${v3Geo.stop} · TP ${v3Geo.target} · ${v3Geo.size} lots`;
        console.log(`[v3-on] ${pair} ${detail.reason}${v3Placement.superseded.length ? ` (superseded ${v3Placement.superseded.length})` : ""}`);
        if (!dryRunActive && telegramChatIds.length > 0 && shouldNotify("zone_setup_active")) {
          const msg = `🧭 <b>V3 Zone Setup ACTIVE (${v3Arm === "A" ? "big leg" : "scalp leg"})</b>\n\n<b>Symbol:</b> ${pair}\n<b>Direction:</b> ${plan.dir.toUpperCase()}\n<b>Limit:</b> ${plan.entry}\n<b>SL:</b> ${v3Geo.stop}\n<b>TP:</b> ${v3Geo.target}`;
          await Promise.all(telegramChatIds.map(async (chatId: string) => {
            try {
              await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/telegram-notify`, {
                method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}` },
                body: JSON.stringify({ chat_id: chatId, message: msg }),
              });
            } catch (e: any) { console.warn(`Telegram notify failed [${chatId}]:`, e?.message); }
          }));
        }
      } else {
        detail.status = `v3_${v3Placement.outcome}`;
        detail.skipReason = `V3 ON (${v3Arm}): order not placed — ${v3Placement.code}: ${v3Placement.error ?? ""}`;
        console.warn(`[v3-on] ${pair} ${detail.skipReason}`);
      }
      scanDetails.push(detail);
      continue;
    }

    // ══ Scalper15 (Bot Config → "15m Impulse Scalper"; owner spec 2026-11-05, _shared/scalper15.ts) ═══════════════════════
    // The 1H direction and the 15m Impulse zone decide the trade. It goes through the real Route 2 path exactly as V3 ON does:
    // risk/account gates enforce, the legacy strategy gates run but only record, and sizing, dry run, the hunt (touch → 5m
    // confirmation → fill) and broker mirroring are Route 2's own. Stop beyond the zone, target the 1H leg extreme. V3 ON
    // keeps the pairs it owns. No legacy strategy step runs for the pair while this is on.
    if (s15On && !v3OwnsPair) {
      cap.reached_stage = "gates";
      const s15Skip = (status: string, why: string, extra: Record<string, unknown> = {}) => {
        detail.status = status; detail.skipReason = why; (detail as any).scalper15 = { ...((detail as any).scalper15 ?? {}), reason: why, ...extra };
        scanDetails.push(detail);
      };
      if (isPaused) { s15Skip("paused", "Scalper15: account paused / entries locked"); continue; }
      const s15Spec = SPECS[pair] || SPECS["EUR/USD"];
      if (s15Spec.type !== "crypto" && !fxOpenAt(Date.now())) { s15Skip("scalper15_no_order", "Scalper15: FX closed"); continue; }
      const s15Now = Date.now();
      const [s15m5Raw, s15m15Raw] = await Promise.all([cachedFetch(pair, "5m", "5d"), cachedFetch(pair, "15m", "5d")]);
      const s15Plan = planScalper15({
        h1: closedBars(hourlyCandles, "1h", s15Now), m15: closedBars(s15m15Raw, "15m", s15Now), m5: closedBars(s15m5Raw, "5m", s15Now),
        lastPrice: analysis.lastPrice, pipSize: s15Spec.pipSize, settings: s15,
      });
      (detail as any).scalper15 = { bias: s15Plan.bias.bias, legHigh: s15Plan.bias.legHigh, legLow: s15Plan.bias.legLow,
        ...(s15Plan.ok ? { zone: s15Plan.zone, limit: s15Plan.limit, stop: s15Plan.stop, target: s15Plan.target, plannedR: s15Plan.plannedR } : {}) };
      if (!s15Plan.ok) { s15Skip("scalper15_no_order", `Scalper15: ${s15Plan.reason}`); continue; }

      const { data: s15Live } = await supabase.from("pending_orders").select("order_id,entry_price,direction,entry_zone_type,entry_zone_low,entry_zone_high,status")
        .eq("user_id", userId).eq("bot_id", BOT_ID).eq("symbol", pair).in("status", ["pending", "awaiting_confirmation"]);
      // A touched Scalper15 zone is being hunted: leave it alone until it fills, resets or dies (the backtest's rule).
      const s15Hunting = (s15Live ?? []).find((o: any) => isScalper15Order(o) && o.status === "awaiting_confirmation");
      if (s15Hunting) { s15Skip("scalper15_order_kept", `Scalper15: order ${s15Hunting.order_id} is awaiting confirmation`); continue; }
      const s15Same = (s15Live ?? []).find((o: any) => isScalper15Order(o) && o.direction === s15Plan.direction
        && Math.abs(Number(o.entry_zone_low) - s15Plan.zone.low) <= s15Spec.pipSize * 0.5 && Math.abs(Number(o.entry_zone_high) - s15Plan.zone.high) <= s15Spec.pipSize * 0.5);
      if (s15Same) { s15Skip("scalper15_order_kept", `Scalper15: order ${s15Same.order_id} already live on this zone`); continue; }

      const s15Gates = (await runSafetyGates(
        supabase, userId, pair, s15Plan.direction, analysis, pairConfig, account, openPosArr, dailyCandles.length >= 10 ? dailyCandles : null,
        rateMap, null, null, propFirmGateResult?.enabled || false,
      )).map((g: any) => {
        const k = gateKeyOf(g);
        if (!k || !V3_LOGGED_ONLY_GATE_IDS.has(k)) return g;
        return g.passed ? { ...g, loggedOnly: true, wouldBlock: false } : { ...g, passed: true, loggedOnly: true, wouldBlock: true, reason: `[Scalper15: recorded only] ${g.reason}` };
      });
      detail.gates = s15Gates;
      const s15Blocking = s15Gates.filter((g: any) => !g.passed);
      if (s15Blocking.length) { s15Skip("scalper15_risk_blocked", `Scalper15: ${s15Blocking.map((g: any) => g.reason).join("; ")}`); continue; }
      if (propFirmGateResult.enabled && !propFirmGateResult.allowed) { s15Skip("scalper15_risk_blocked", `Scalper15: risk profile — ${propFirmGateResult.reason}`); continue; }

      // Route 2's own geometry, sizing and R:R gate, fed the Scalper15 stop as the only stop candidate (no floor here: the
      // optional floor is already in s15Plan.stop) and the ratio that lands the target on the 1H leg extreme.
      const s15H1Atr = hourlyCandles.length >= 15 ? calculateATR(hourlyCandles, 14) : null;
      const s15Geo = shadowRoute2Geometry({
        direction: s15Plan.direction, limit: s15Plan.limit, lastPrice: analysis.lastPrice, h1Atr: s15H1Atr,
        marketSL: s15Plan.stop, tpRatio: s15Plan.plannedR, stopAnchor: "limit",
        swingSL: s15Plan.stop, impulseSL: null, impulseCapPips: null, minSlPips: 1e-6,
        pipSize: s15Spec.pipSize, symbol: pair, rateMap, commissionPerLot: avgCommissionPerLot,
        orderRRMin: simp.orderRRMin, rrGateMode: simp.rrGateMode, sizingMode: simp.sizingMode, balance,
        riskPercent: simp.riskPercent, maxLotsPerTrade: simp.maxLotsPerTrade,
        legacyLots: (entry: number, stop: number) => computePositionSize({
          balance, riskPercent: pairRiskPercent, entryPrice: entry, stopLoss: stop, symbol: pair,
          method: (pairConfig as any).positionSizingMethod || "percent_risk", fixedLotSize: (pairConfig as any).fixedLotSize,
          atrValue: atrForConsumers, atrVolatilityMultiplier: (pairConfig as any).atrVolatilityMultiplier, rateMap, commissionPerLot: avgCommissionPerLot,
        }).lots,
        halveLegacy: false,
      });
      if (!s15Geo.ok) { s15Skip(s15Geo.status, `Scalper15: ${s15Geo.reason}`); continue; }
      const s15Tol = s15Spec.pipSize * 0.01;
      if (Math.abs(s15Geo.stop - s15Plan.stop) > s15Tol || Math.abs(s15Geo.target - s15Plan.target) > s15Tol) {
        s15Skip("scalper15_geometry_mismatch", `Scalper15: Route 2 stop/target ${s15Geo.stop}/${s15Geo.target} ≠ plan ${s15Plan.stop}/${s15Plan.target}`); continue;
      }

      const s15PlacedAt = new Date().toISOString(), s15ExpiresAt = route2ExpiresAt(s15PlacedAt);
      const s15Cfg = (config as any).__configVersion as string | null;
      if (!(typeof s15Cfg === "string" && /^[0-9a-f]{32}$/.test(s15Cfg))) { s15Skip("attribution_invalid", "Scalper15: canonical config hash unavailable"); continue; }
      const s15Telem = buildRoute2OrderTelemetry({
        zoneId: route2ZoneId(pair, "15m", s15Plan.direction, s15Plan.zone.high, s15Plan.zone.low), zoneTimeframe: "15m", zoneCreatedAt: null,
        pendingCreatedAt: s15PlacedAt, entrySource: "zoneMid", pendingEntryPrice: s15Plan.limit, currentPriceAtCreation: analysis.lastPrice,
        h1Atr: s15H1Atr, distanceAtr: s15Geo.distanceAtr, initialStopLoss: s15Geo.stop, initialTakeProfit: s15Geo.target,
        configHash: s15Cfg, wouldHaveBeenRoute1: false, zoneStory: null,
      });
      const s15ExitFlags = {
        trailingStopEnabled: pairConfig.trailingStopEnabled, trailingStopPips: pairConfig.trailingStopPips, trailingStopActivation: pairConfig.trailingStopActivation,
        trailingStopActivated: false, trailingStopLevel: null as number | null,
        breakEvenEnabled: pairConfig.breakEvenEnabled, breakEvenPips: pairConfig.breakEvenPips, breakEvenOffsetPips: pairConfig.breakEvenOffsetPips, breakEvenActivated: false,
        partialTPEnabled: pairConfig.partialTPEnabled, partialTPPercent: pairConfig.partialTPPercent, partialTPLevel: pairConfig.partialTPLevel, partialTPActivated: false,
        maxHoldEnabled: pairConfig.maxHoldEnabled, maxHoldHours: pairConfig.maxHoldHours, tpRatio: s15Plan.plannedR,
      };
      const s15Ctx = { settings: s15, bias: s15Plan.bias, zone: s15Plan.zone, impulse: s15Plan.impulse,
        plan: { limit: s15Plan.limit, sl: s15Plan.stop, tp: s15Plan.target, plannedR: s15Plan.plannedR } };
      // route2Stop.floorPips is null on purpose: Step 17-A's dry-run fill re-anchor would reset the target to the
      // style's fixed ratio, which is not this strategy's target. With no floor it records floor_unknown and keeps the order's.
      const s15Route2Stop = { ...(s15Geo.route2Stop as Record<string, unknown>), floorPips: null, source: "scalper15" };
      const s15Row: Record<string, unknown> = {
        user_id: userId, bot_id: BOT_ID, order_id: crypto.randomUUID().slice(0, 8), ...s15Telem,
        symbol: pair, direction: s15Plan.direction, order_type: "limit", entry_price: s15Plan.limit,
        frozen_strategy_context: buildFrozenDecision({
          route: "pending-order", balanceAtEntry: balance, riskPercent: pairRiskPercent, sizeLots: s15Geo.size, entryPrice: s15Plan.limit,
          stopAtEntry: s15Geo.stop, pipSize: s15Spec.pipSize, slFloor: null, sizing: { mode: simp.sizingMode, plannedSizing: s15Geo.plannedSizing },
          tradingStyle: config.tradingStyle?.mode ?? null, leg: null,
        }),
        current_price: analysis.lastPrice, stop_loss: s15Geo.stop, take_profit: s15Geo.target, size: s15Geo.size,
        entry_zone_type: `${S15_ZONE_PREFIX}-${s15Plan.zone.type}`, entry_zone_low: s15Plan.zone.low, entry_zone_high: s15Plan.zone.high,
        // The 15m zone IS the precise zone. Without a refined zone the hunt accepts only Tier 1 (close-based CHoCH) — a rule
        // for broad HTF zones — and would throw away the rejection-wick / engulfing / wick-CHoCH confirmations this
        // strategy is specified (and backtested) to take.
        refined_zone_low: s15Plan.zone.low, refined_zone_high: s15Plan.zone.high, status: "pending", expiry_minutes: ROUTE2_TTL_MINUTES, expires_at: s15ExpiresAt,
        signal_reason: JSON.stringify({ bot: BOT_ID, summary: `Scalper15 — 15m ${s15Plan.zone.type} in the 1H ${s15Plan.direction} direction, target ${s15Plan.plannedR.toFixed(2)}R`,
          scalper15: s15Ctx,
          impulseZone: { impulse: { high: s15Plan.impulse.high, low: s15Plan.impulse.low }, bestZone: { type: s15Plan.zone.type, low: s15Plan.zone.low, high: s15Plan.zone.high, refinedEntry: null } },
          gates: s15Gates, originalSL: s15Geo.stop, originalTP: s15Geo.target, exitFlags: s15ExitFlags }),
        setup_type: "scalper15", setup_confidence: null,
        exit_flags: s15ExitFlags, placed_at: s15PlacedAt,
        dry_run: dryRunActive, dry_run_context: dryRunActive ? { switches: simp, scalper15: s15Ctx, orderRR: s15Geo.orderRR, route2Stop: s15Route2Stop, plannedSizing: s15Geo.plannedSizing } : null,
        config_hash: s15Cfg,
      };
      let s15Attr: Record<string, unknown> | null = null;
      try {
        const pfDecision = propFirmGateResult.decision;
        s15Attr = buildAttribution({
          signalId: crypto.randomUUID(), decisionId: cap.id as string, scanCycleId, userId, botId: BOT_ID,
          symbol: pair, direction: s15Plan.direction, dryRun: dryRunActive, decisionAt: s15PlacedAt, configVersion: s15Cfg,
          strategyVersion: String((s15Telem as any).strategy_version ?? "unknown"), switches: simp, legacyRiskPercent: pairConfig.riskPerTrade,
          management: { breakEvenEnabled: pairConfig.breakEvenEnabled, trailingStopEnabled: pairConfig.trailingStopEnabled,
            partialTPEnabled: pairConfig.partialTPEnabled, maxHoldEnabled: pairConfig.maxHoldEnabled, maxHoldHours: pairConfig.maxHoldHours },
          caps: resolvePositionCaps((pairConfig as any).__rawConfigJson, "placement", pairConfig), impulseSlCapMultiplier: pairConfig.impulseSlCapMultiplier,
          riskProfileVersion: propFirmGateResult.enabled ? (propFirmGateResult.profileVersion ?? null) : null,
          entrySource: "zoneMid", izGateMode: "hard", gamePlanEnabled: (config as any).gamePlanEnabled !== false,
          gamePlanContext: (pairConfig as any)._gamePlanContext ?? null, directionVerdict: null,
          impulse: { hasZone: true, selectedTF: "15m", impulse: s15Plan.impulse, bestZone: s15Plan.zone },
          obFvgZone: null, unifiedDetected: null, unifiedComparison: null,
          factors: analysis.factors ?? null,
          gates: s15Gates as any, ictFvgGate: null, orderRR: s15Geo.orderRR as any, loggedOnlyWouldBlock: s15Gates.filter((g: any) => g.wouldBlock).map((g: any) => ({ gateId: gateKeyOf(g) ?? "unclassified", reason: String(g.reason) })),
          tpSmallGate: null,
          riskGate: propFirmGateResult.enabled ? {
            enabled: true, allowed: propFirmGateResult.allowed, reason: propFirmGateResult.reason,
            severity: pfDecision?.severity ?? null, trading_day: propFirmGateResult.tradingDay ?? null,
            day_start_balance: pfDecision?.dayStartBalance ?? null, equity: pfDecision?.equity ?? null,
            daily_loss_usd: pfDecision?.dailyLossUsd ?? null, thresholds: pfDecision?.thresholds ?? null,
          } : { enabled: false, allowed: true, reason: "no active risk profile" },
          zoneId: (s15Telem as any).zone_id ?? null, entryDepth: null,
          limitPrice: s15Plan.limit, stopPrice: s15Geo.stop, targetPrice: s15Geo.target, pipSize: s15Spec.pipSize,
          route2Stop: s15Route2Stop as any, plannedSizing: s15Geo.plannedSizing as any, balance, expiresAt: s15ExpiresAt,
        });
      } catch (e: any) {
        s15Skip("attribution_invalid", `Scalper15: attribution build failed — ${e?.message ?? e}`); continue;
      }
      // Scalper15 owns the pair: a new order replaces every live order on it (untouched Scalper15 orders on an old zone,
      // and any Impulse order left from before the switch).
      const s15Supersede = (s15Live ?? []).filter((o: any) => !isBreakerOrder(o) && !isMyLevelsOrder(o)).map((o: any) => ({ order_id: o.order_id, cancel_reason: "Scalper15: superseded by a new 15m zone" }));
      const s15Placement = await placeRoute2Order(supabase, { attribution: s15Attr!, order: s15Row, supersede: s15Supersede });
      (detail as any).scalper15 = { ...((detail as any).scalper15 ?? {}), outcome: s15Placement.outcome, superseded: s15Placement.superseded, orderRR: s15Geo.orderRR };
      if (s15Placement.outcome === "placed") {
        detail.status = "scalper15_order_placed";
        detail.reason = `Scalper15: ${s15Plan.direction.toUpperCase()} 15m ${s15Plan.zone.type} ${s15Plan.zone.low}–${s15Plan.zone.high} · SL ${s15Geo.stop} · TP ${s15Geo.target} (${s15Plan.plannedR.toFixed(2)}R) · ${s15Geo.size} lots`;
        console.log(`[scalper15] ${pair} ${detail.reason}${s15Placement.superseded.length ? ` (superseded ${s15Placement.superseded.length})` : ""}`);
        if (!dryRunActive && telegramChatIds.length > 0 && shouldNotify("zone_setup_active")) {
          const msg = `⚡ <b>Scalper15 Zone Setup ACTIVE</b>\n\n<b>Symbol:</b> ${pair}\n<b>Direction:</b> ${s15Plan.direction.toUpperCase()}\n<b>Zone:</b> ${s15Plan.zone.low} – ${s15Plan.zone.high}\n<b>SL:</b> ${s15Geo.stop}\n<b>TP:</b> ${s15Geo.target} (${s15Plan.plannedR.toFixed(2)}R)`;
          await Promise.all(telegramChatIds.map(async (chatId: string) => {
            try {
              await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/telegram-notify`, {
                method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}` },
                body: JSON.stringify({ chat_id: chatId, message: msg }),
              });
            } catch (e: any) { console.warn(`Telegram notify failed [${chatId}]:`, e?.message); }
          }));
        }
      } else {
        detail.status = `scalper15_${s15Placement.outcome}`;
        detail.skipReason = `Scalper15: order not placed — ${s15Placement.code}: ${s15Placement.error ?? ""}`;
        console.warn(`[scalper15] ${pair} ${detail.skipReason}`);
      }
      scanDetails.push(detail);
      continue;
    }

    // ── V2 structural order blocks (SHADOW MODE) ──────────────────────────
    // Structure-first detection: the base that produced a validated impulse,
    // with BODY boundaries and the wick extreme kept separately as a sweep
    // marker. Runs on Daily and 4H, both directions, independent of the
    // direction the scanner settled on — a supply block above price is as real
    // as a demand block below it, and inheriting the direction gate here would
    // blind the engine to half the chart.
    //
    // Nothing consumes this. Displaying it is allowed; acting on it is not,
    // until its zones have been checked against the reference charts. Wrapped
    // so a detector fault can never cost a scan.
    try {
      const v2Blocks = runStructuralOrderBlocks(pair, [
        ...(dailyCandles && dailyCandles.length >= 20
          ? [{ timeframe: "D" as const, candles: dailyCandles }] : []),
        ...(h4Full && h4Full.length >= 20
          ? [{ timeframe: "4H" as const, candles: h4Full }] : []),
      ]);
      (detail as any).structuralOrderBlocksV2 = sobToScanDetail(v2Blocks);
      if (v2Blocks.length > 0) {
        // first_seen_at is deliberately absent from the row, so an upsert
        // refreshes the lifecycle columns while preserving when the block was
        // first observed.
        const { error: sobErr } = await supabase
          .from("structural_order_blocks_v2")
          .upsert(v2Blocks.map(b => sobToRow(b, userId, BOT_ID)), { onConflict: "id" });
        if (sobErr) console.warn(`[sob-v2] ${pair} upsert failed: ${sobErr.message}`);
      }
    } catch (e: any) {
      console.warn(`[sob-v2] ${pair} detection failed: ${e?.message}`);
    }


    // Build HTF confluence data from already-computed 4H analysis (used by impulse zone engine).
    // Assembly lives in _shared/smcZoneDecision so the historical backtester
    // builds it identically instead of re-deriving it from guessed parameters.
    const htfConfluenceData: HTFConfluenceData | null = buildHtfConfluence({
      direction: analysis.direction as "long" | "short" | null,
      h4OBs, h4FVGs, h4Breakers, htfFibLevels4H, htfFibLevelsD, htfPD4H,
    });

    // ── Consolidated Zone Engine ────────────────────────────────────────────
    // The decision itself now lives in _shared/smcZoneDecision so bot-scanner
    // and the historical backtester run ONE implementation. This block keeps
    // only what a caller owns: assembling inputs from what was fetched, and
    // writing the results onto `detail`.
    const zoneSeries = {
      candles, m15Candles, hourlyCandles, h4Candles, dailyCandles,
      weeklyCandles: weeklyCandles ?? null,
    };
    if (analysis.direction && hasMinZoneCandles(resolvedStyle as ZoneStyle, zoneSeries)) {
      try {
        // Two-layer stop floor. Display only — feeds EntryStory.executable,
        // never a gate.
        const zoneSpec = SPECS[pair] || SPECS["EUR/USD"];
        const zoneStaticMinSlPips = resolveStaticFloorPips(pairConfig, pair);
        const zoneAtrVal = atrForConsumers;
        const zoneAtrFloorPips = zoneAtrVal > 0
          ? (zoneAtrVal * ATR_SL_FLOOR_MULTIPLIER) / zoneSpec.pipSize : 0;
        const effectiveMinSlPipsForZone = Math.max(zoneStaticMinSlPips, zoneAtrFloorPips);
        // Hoisted so the snapshot records the same number the engine was given.
        const zoneMaxSlPips = zoneStaticMinSlPips * (pairConfig.impulseSlCapMultiplier ?? 4);
        // Combine liquidity pools from the relevant timeframes. Order matters.
        const combinedLiqPools = [
          ...htfLiquidityPoolsD,
          ...htfLiquidityPools4H,
          ...htfLiquidityPools1H,
        ];

        const zoneDecision = decideZone({
          symbol: pair,
          style: resolvedStyle as ZoneStyle,
          series: zoneSeries,
          direction: analysis.direction as "long" | "short",
          lastPrice: analysis.lastPrice,
          htfConfluence: htfConfluenceData,
          liquidityPools: combinedLiqPools,
          minSlPips: effectiveMinSlPipsForZone,
          maxSlPips: zoneMaxSlPips,
          tpRatio: config.tpRatio,
          entryDepth: (pairConfig as any).zoneEntryDepth,
          pipSize: zoneSpec.pipSize,
          strictATRMult: pairConfig.marketFillStrictATRMult,
          fibMaxRetracement: pairConfig.fibMaxRetracement,
          originOBRetest: pairConfig.originOBRetest,
          impulseZoneEnabled: pairConfig.impulseZoneEnabled !== false,
        });

        const unifiedResult = zoneDecision.unified!;
        const zoneTFLabels = zoneDecision.slots!.labels;
        const zoneSlotTFs = zoneDecision.slots!.intervals;
        const zoneH1Candles = zoneDecision.slots!.h1;
        const zoneH4Candles = zoneDecision.slots!.h4;
        const zoneEntryCandles = zoneDecision.slots!.entry;
        const zoneDailyCandles = zoneDecision.slots!.daily;
        const zoneConfirmCandles = zoneDecision.slots!.confirm;
        const zoneLtfConfirmCandles = zoneDecision.slots!.ltfConfirm;
        const unifiedDir = analysis.direction === "long" ? "bullish" : "bearish";

        (detail as any).unifiedZone = zoneDecision.unifiedZone;
        (detail as any).impulseZone = zoneDecision.impulseZone;
        const multiTF = unifiedResult.multiTFResult;

        console.log(`[scan ${scanCycleId}] ${pair} Zone Story [${unifiedResult.state}|${multiTF.selectedTF || "none"}]: score ${unifiedResult.unifiedScore}/14, zone ${multiTF.bestZone?.zone.totalScore.toFixed(1) ?? "—"}/9 — ${unifiedResult.reason.slice(0, 120)}`);

        // ── OBSERVABILITY: persist the exact arrays that were just scored ────
        //
        // AFTER the engine has run, so nothing here can reach a decision. No
        // gate, score, entry, stop or target reads these tables, and a failure
        // is a logging problem — the scan continues either way. Deliberately
        // fire-and-forget with its own try/catch: a snapshot must never be able
        // to fail a trading cycle.
        //
        // Without this, no SMC engine can be determinism-tested. Stage 2
        // measured the ceiling without it at 92.1%.
        try {
          const snap = buildSnapshot({
            scanCycleId, userId, botId: BOT_ID, symbol: pair,
            style: resolvedStyle, nowMs: Date.now(),
            fetchedAt: new Date().toISOString(),
            inputs: [
              { slot: "top", timeframe: zoneSlotTFs.top, candles: zoneDailyCandles ?? [] },
              { slot: "mid", timeframe: zoneSlotTFs.mid, candles: zoneH4Candles },
              { slot: "low", timeframe: zoneSlotTFs.low, candles: zoneH1Candles },
              { slot: "entry", timeframe: zoneSlotTFs.entry, candles: zoneEntryCandles },
              { slot: "confirm", timeframe: zoneSlotTFs.confirm, candles: zoneConfirmCandles },
              { slot: "ltf_confirm", timeframe: zoneSlotTFs.ltf_confirm, candles: zoneLtfConfirmCandles },
              // The HTF-confluence and liquidity derivation sources. Not passed
              // to the engine directly, but h4OBs / h4FVGs / breakers / fib /
              // premium-discount / pools are pure functions of these three, so
              // storing the arrays lets a replay re-derive instead of paying to
              // keep a second copy of every detected structure.
              { slot: "context", timeframe: "4h", candles: h4Candles ?? [] },
              { slot: "context", timeframe: "1d", candles: dailyCandles ?? [] },
              { slot: "context", timeframe: "1h", candles: hourlyCandles ?? [] },
              // Weekly. runICTHTFAnalysis reads it, so without this the ICT
              // stage cannot be replayed at all — the gap that blocked it in
              // Stage 2H-B. Cheap: ~300 bars per symbol, written once.
              { slot: "context", timeframe: "1w", candles: weeklyCandles ?? [] },
            ] as SnapshotInput[],
          });
          if (snap.bars.length) {
            // One row per distinct observed VALUE. An identical re-observation
            // collapses; a provider revision of an already-closed bar adds a
            // row rather than overwriting what an earlier scan actually saw.
            const b = await supabase.from("smc_scan_bars")
              .upsert(snap.bars, { onConflict: "symbol,timeframe,bar_time,bar_hash", ignoreDuplicates: true });
            if (b.error) throw new Error(`bars: ${b.error.message}`);
          }
          if (snap.manifest.length) {
            const m = await supabase.from("smc_scan_manifest")
              .upsert(snap.manifest, { onConflict: "scan_cycle_id,symbol,slot,timeframe" });
            if (m.error) throw new Error(`manifest: ${m.error.message}`);
          }
          // The non-candle arguments. Stage 2E: a replay that rebuilds the
          // candles perfectly but omits htfConfluenceData agreed with
          // production on 37.3% of AUD/USD scans instead of 84.9%.
          const c = await supabase.from("smc_scan_context").upsert(buildContext({
            scanCycleId, userId, botId: BOT_ID, symbol: pair, style: resolvedStyle,
            direction: unifiedDir,
            lastPrice: analysis.lastPrice,
            tfLabels: { display: zoneTFLabels, slots: zoneSlotTFs },
            engineArgs: {
              strictATRMult: pairConfig.marketFillStrictATRMult,
              pipSize: zoneSpec.pipSize,
              fibMaxRetracement: pairConfig.fibMaxRetracement,
              originOBRetest: pairConfig.originOBRetest,
              minSlPips: effectiveMinSlPipsForZone,
              maxSlPips: zoneMaxSlPips,
              tpRatio: config.tpRatio,
              entryDepth: (pairConfig as any).zoneEntryDepth,
            },
            htfConfluence: htfConfluenceData,
            liquidityPools: combinedLiqPools,
          }), { onConflict: "scan_cycle_id,symbol" });
          if (c.error) throw new Error(`context: ${c.error.message}`);
          snapshotsWritten++;
        } catch (snapErr: any) {
          snapshotFailures++;
          console.warn(`[scan ${scanCycleId}] ${pair} snapshot write failed (non-fatal): ${snapErr?.message}`);
        }
      } catch (zoneErr: any) {
        console.warn(`[scan ${scanCycleId}] ${pair} Zone Engine error (non-fatal): ${zoneErr?.message}`);
        (detail as any).unifiedZone = { hasZone: false, state: "error", reason: `Error: ${zoneErr?.message}` };
        (detail as any).impulseZone = { hasZone: false, selectedTF: null, reason: `Error: ${zoneErr?.message}`, impulse: null, bestZone: null, allZonesCount: 0, h1HasZone: false, h4HasZone: false };
      }
    } else {
      const dirReason = !analysis.direction && simpleDirectionResult?.reason
        ? `No direction: ${simpleDirectionResult.reason}`
        : analysis.direction ? "Insufficient 1H candles" : "No direction determined";

      // Grade what the direction engine refused. The confluence recorder cannot
      // see these — it returns early on a null direction — so without this the
      // gate's own victims are the one population never measured. Insert only;
      // it changes no trade. Guards inside handle the "Insufficient 1H candles"
      // case, where analysis.direction is set and this is not a block at all.
      await recordDirectionBlock(supabase, userId, pair, analysis, simpleDirectionResult);

      (detail as any).unifiedZone = { hasZone: false, state: "no_impulse", reason: dirReason };
      (detail as any).impulseZone = { hasZone: false, selectedTF: null, reason: dirReason, impulse: null, bestZone: null, allZonesCount: 0, h1HasZone: false, h4HasZone: false,
        directionDetail: simpleDirectionResult ? {
          bias: simpleDirectionResult.bias,
          biasSource: simpleDirectionResult.biasSource,
          h4Retrace: simpleDirectionResult.h4Retrace,
          h4ChochAgainst: simpleDirectionResult.h4ChochAgainst,
          h1Confirmed: simpleDirectionResult.h1Confirmed,
          // True when the trend gate refused a setup the retracement check
          // called a healthy pullback — i.e. possibly the core setup rather
          // than a reversal. Counted, not acted on.
          blockedRetracement: (simpleDirectionResult as any).blockedRetracement ?? false,
        } : null,
      };
    }

    // ── Cascade Zone Engine (swing_trader only) ──
    // For swing_trader, the cascade engine (Daily→ 4H→1H) provides superior zone detection
    // compared to the unified zone engine. Backtest validated: 75% WR, PF 8.88, Sharpe 12.78.
    // When cascade reaches "triggered" state, it overrides the unified zone gate.
    let cascadeResult: CascadeResult | null = null;
    if (resolvedStyle === "swing_trader" && analysis.direction && dailyCandles.length >= 30 && h4Candles.length >= 20) {
      try {
        const cascadeDir = analysis.direction === "long" ? "bullish" : "bearish";
        // Inputs. The four candle arrays are already snapshotted by the zone
        // capture, so only their gating lengths are recorded here; htfData is
        // stored verbatim on smc_scan_context, so a digest is enough to prove a
        // replay rebuilt the same bundle rather than a second copy of it.
        cap.cascade_input = {
          direction: cascadeDir,
          lastPrice: analysis.lastPrice,
          seriesLengths: {
            daily: dailyCandles.length, h4: h4Candles.length,
            hourly: hourlyCandles.length, entry: candles.length,
          },
          gating: { style: resolvedStyle, dailyMin30: dailyCandles.length >= 30, h4Min20: h4Candles.length >= 20 },
          htfDataPresent: !!htfConfluenceData,
          htfDataHash: hashPart(htfConfluenceData ?? null),
          zoneEngineOpts: {
            strictATRMult: pairConfig.marketFillStrictATRMult,
            pipSize: (SPECS[pair] || SPECS["EUR/USD"]).pipSize,
            fibMaxRetracement: pairConfig.fibMaxRetracement,
            originOBRetest: pairConfig.originOBRetest,
          },
        };
        cascadeResult = findCascadeZone(
          dailyCandles,
          h4Candles,
          hourlyCandles,
          candles, // 1H entry candles
          cascadeDir as "bullish" | "bearish",
          analysis.lastPrice,
          {
            htfData: htfConfluenceData ?? undefined,
            zoneEngineOpts: {
              strictATRMult: pairConfig.marketFillStrictATRMult,
              pipSize: (SPECS[pair] || SPECS["EUR/USD"]).pipSize,
              fibMaxRetracement: pairConfig.fibMaxRetracement,
              originOBRetest: pairConfig.originOBRetest,
            },
          },
        );
        (detail as any).cascadeZone = {
          state: cascadeResult.state,
          reason: cascadeResult.reason,
          hasDailyZone: !!cascadeResult.dailyZone,
          hasConfirmation: !!cascadeResult.confirmation,
          hasEntryZone: !!cascadeResult.entryZone,
          priceAtEntry: cascadeResult.priceAtEntry,
          distancePips: cascadeResult.distancePips,
          entry: cascadeResult.entry,
          sl: cascadeResult.sl,
        };
        // Mirrors what detail records, plus the zone objects themselves —
        // detail keeps only has* booleans, and "a daily zone existed" is not
        // enough to replay a decision that used its bounds.
        cap.cascade_output = {
          state: cascadeResult.state,
          reason: cascadeResult.reason,
          dailyZone: cascadeResult.dailyZone ?? null,
          confirmation: cascadeResult.confirmation ?? null,
          entryZone: cascadeResult.entryZone ?? null,
          priceAtEntry: cascadeResult.priceAtEntry,
          distancePips: cascadeResult.distancePips,
          entry: cascadeResult.entry,
          sl: cascadeResult.sl,
        };
        console.log(`[scan ${scanCycleId}] ${pair} Cascade Zone [${cascadeResult.state}]: ${cascadeResult.reason.slice(0, 120)}`);
      } catch (cascadeErr: any) {
        console.warn(`[scan ${scanCycleId}] ${pair} Cascade Zone error (non-fatal): ${cascadeErr?.message}`);
        (detail as any).cascadeZone = { state: "error", reason: cascadeErr?.message };
        // An engine error is a real outcome and must be replayable too.
        cap.cascade_output = { state: "error", reason: cascadeErr?.message ?? null };
      }
    }


    // ── Attach Simple Direction data to detail for dashboard ──
    if (simpleDirectionResult) {
      (detail as any).simpleDirection = {
        direction: simpleDirectionResult.direction,
        bias: simpleDirectionResult.bias,
        biasSource: simpleDirectionResult.biasSource,
        h4Retrace: simpleDirectionResult.h4Retrace,
        h4ChochAgainst: simpleDirectionResult.h4ChochAgainst,
        h1Confirmed: simpleDirectionResult.h1Confirmed,
        reason: simpleDirectionResult.reason,
      };
    }

    // ── ICT HTF Framework: Weekly Bias + Daily Impulse + Containment (log-only in "off" mode) ──
    let ictHTFResult: ICTHTFResult | null = null;
    const shouldRunICTHTF = resolvedStyle === "swing_trader" || ictHTFActive;
    if (shouldRunICTHTF && analysis.direction) {
      try {
        // Build LTF zone from impulse zone engine result (if available)
        const izData = (detail as any).impulseZone;
        const ltfZone: { high: number; low: number } | null = izData?.bestZone
          ? { high: izData.bestZone.high, low: izData.bestZone.low }
          : null;

        ictHTFResult = runICTHTFAnalysis(
          weeklyCandles,
          dailyCandles,
          analysis.lastPrice,
          analysis.direction as "long" | "short",
          ltfZone,
          {
            ictHTFEnabled: pairConfig.ictHTFEnabled,
            ictHTFGateMode: pairConfig.ictHTFGateMode,
            ictHTFMinContainment: pairConfig.ictHTFMinContainment,
            ictWeeklyBiasRequired: pairConfig.ictWeeklyBiasRequired,
            ictDailyContainmentRequired: pairConfig.ictDailyContainmentRequired,
          },
        );

        // Attach to scan detail for dashboard visibility
        (detail as any).ictHTF = {
          gateMode: pairConfig.ictHTFGateMode,
          passed: ictHTFResult.passed,
          weeklyBias: ictHTFResult.weeklyBias ? {
            bias: ictHTFResult.weeklyBias.bias,
            confidence: ictHTFResult.weeklyBias.confidence,
            primaryDOL: ictHTFResult.weeklyBias.primaryDOL?.label ?? null,
          } : null,
          dailyOB: ictHTFResult.dailyOB ? {
            high: ictHTFResult.dailyOB.high,
            low: ictHTFResult.dailyOB.low,
            direction: ictHTFResult.dailyOB.direction,
            isValid: ictHTFResult.dailyOB.isValid,
            priceInZone: ictHTFResult.dailyOB.priceInZone,
          } : null,
          containment: ictHTFResult.containment ? {
            overlapPercent: ictHTFResult.containment.overlapPercent,
            isContained: ictHTFResult.containment.isContained,
          } : null,
          weeklyAligned: ictHTFResult.weeklyAligned,
          zoneContained: ictHTFResult.zoneContained,
          reason: ictHTFResult.reason,
          details: ictHTFResult.details,
        };

        // Log ICT HTF result
        const modeTag = pairConfig.ictHTFGateMode.toUpperCase();
        console.log(`[scan ${scanCycleId}] ${pair} ICT HTF [${modeTag}]: ${ictHTFResult.reason}`);
        if (ictHTFResult.details.length > 0) {
          console.log(`[scan ${scanCycleId}] ${pair} ICT HTF details: ${ictHTFResult.details.join(" | ")}`);
        }
      } catch (ictErr: any) {
        console.warn(`[scan ${scanCycleId}] ${pair} ICT HTF error (non-fatal): ${ictErr?.message}`);
        (detail as any).ictHTF = { gateMode: pairConfig.ictHTFGateMode, passed: true, error: ictErr?.message };
      }
    }

    // ── ICT Displacement MSS Validation (log-only in "off" mode) ──
    let ictMSSResult: MSSValidationResult | null = null;
    if (pairConfig.ictDisplacementMSSEnabled) {
      try {
        const mssConfig: DisplacementMSSConfig = {
          ...DEFAULT_DISPLACEMENT_MSS_CONFIG,
          minBodyRatio: pairConfig.ictDisplacementMSSMinBodyRatio,
          minRangeATRMult: pairConfig.ictDisplacementMSSMinRangeATR,
          lookbackCandles: pairConfig.ictDisplacementMSSLookback,
        };
        const mssDirection = analysis.direction === "long" ? "bullish" : "bearish";
        ictMSSResult = validateRecentMSS(candles, [], mssDirection, mssConfig);
        const modeTag = pairConfig.ictDisplacementMSSGateMode.toUpperCase();
        const statusTag = ictMSSResult.isValid ? "VALID" : "INVALID";
        console.log(`[scan ${scanCycleId}] ${pair} ICT MSS [${modeTag}]: ${statusTag} — ${ictMSSResult.reason}`);
        (detail as any).ictMSS = {
          gateMode: pairConfig.ictDisplacementMSSGateMode,
          valid: ictMSSResult.isValid,
          reason: ictMSSResult.reason,
          displacementStrength: ictMSSResult.displacementStrength,
        };
      } catch (e: any) {
        console.warn(`[scan ${scanCycleId}] ${pair} ICT MSS error (non-fatal): ${e?.message}`);
        (detail as any).ictMSS = { gateMode: pairConfig.ictDisplacementMSSGateMode, valid: true, error: e?.message };
      }
    }

    // ── ICT Judas Swing Detection (log-only in "off" mode) ──
    let ictJudasResult: JudasSwingResult | null = null;
    if (pairConfig.ictJudasSwingEnabled) {
      try {
        const judasConfig: JudasSwingConfig = {
          ...DEFAULT_JUDAS_SWING_CONFIG,
          sweepLookback: pairConfig.ictJudasSwingLookback,
          minSweepDepthATR: pairConfig.ictJudasSwingMinDepthATR,
          requireCloseBack: pairConfig.ictJudasSwingRequireCloseBack,
        };
        const judasDirection = analysis.direction === "long" ? "bullish" : "bearish";
        const judasMSSIndex = candles.length - 1;
        cap.ict_input = { ...(cap.ict_input as Record<string, unknown> ?? {}),
          judas: { mssIndex: judasMSSIndex, direction: judasDirection, config: judasConfig } };
        ictJudasResult = detectICTJudasSwing(candles, judasMSSIndex, judasDirection, judasConfig);
        const modeTag = pairConfig.ictJudasSwingGateMode.toUpperCase();
        const statusTag = ictJudasResult.found ? "DETECTED" : "NOT_FOUND";
        console.log(`[scan ${scanCycleId}] ${pair} ICT Judas [${modeTag}]: ${statusTag} — ${ictJudasResult.reason}`);
        (detail as any).ictJudas = {
          gateMode: pairConfig.ictJudasSwingGateMode,
          detected: ictJudasResult.found,
          reason: ictJudasResult.reason,
          sweepLevel: ictJudasResult.sweep?.sweptLevel ?? null,
          sweepDepthATR: ictJudasResult.sweep?.wickDepthATR ?? null,
        };
      } catch (e: any) {
        console.warn(`[scan ${scanCycleId}] ${pair} ICT Judas error (non-fatal): ${e?.message}`);
        (detail as any).ictJudas = { gateMode: pairConfig.ictJudasSwingGateMode, detected: false, error: e?.message };
      }
    }

    // ── ICT FVG Invalidation (log-only in "off" mode) ──
    let ictFVGResult: BatchFVGValidationResult | null = null;
    if (pairConfig.ictFVGInvalidationEnabled && analysis.fvgs && analysis.fvgs.length > 0) {
      try {
        const fvgConfig: FVGInvalidationConfig = {
          ...DEFAULT_FVG_INVALIDATION_CONFIG,
          bodyCloseOnly: pairConfig.ictFVGBodyCloseOnly,
          ruleOfTwo: pairConfig.ictFVGRuleOfTwo,
        };
        const fvgInputs = (analysis.fvgs || []).map((fvg: any) => ({
          index: fvg.index,
          high: fvg.high,
          low: fvg.low,
          type: fvg.type,
          midpoint: (fvg.high + fvg.low) / 2,
        }));
        const fvgDirection = analysis.direction === "long" ? "bullish" : "bearish";
        ictFVGResult = validateFVGBatch(fvgInputs, candles, fvgDirection, fvgConfig);
        const modeTag = pairConfig.ictFVGInvalidationGateMode.toUpperCase();
        const validCount = ictFVGResult.results.filter((r: any) => r.status === "fresh" || r.status === "first_touch").length;
        const invalidatedCount = ictFVGResult.results.filter((r: any) => r.status === "invalidated").length;
        const exhaustedCount = ictFVGResult.results.filter((r: any) => r.status === "exhausted").length;
        const totalCount = ictFVGResult.results.length;
        console.log(`[scan ${scanCycleId}] ${pair} ICT FVG [${modeTag}]: ${validCount}/${totalCount} valid, ${invalidatedCount} invalidated, ${exhaustedCount} exhausted`);
        (detail as any).ictFVG = {
          gateMode: pairConfig.ictFVGInvalidationGateMode,
          validCount,
          invalidatedCount,
          exhaustedCount,
          totalCount,
        };
      } catch (e: any) {
        console.warn(`[scan ${scanCycleId}] ${pair} ICT FVG error (non-fatal): ${e?.message}`);
        (detail as any).ictFVG = { gateMode: pairConfig.ictFVGInvalidationGateMode, error: e?.message };
      }
    }

    // ── ICT Kill Zone Time Filter (log-only in "off" mode) ──
    let ictKZResult: ICTKillZoneResult | null = null;
    if (pairConfig.ictKillZoneEnabled) {
      try {
        const kzConfig: ICTKillZoneConfig = {
          ...DEFAULT_ICT_KILLZONE_CONFIG,
          enableSilverBullet: pairConfig.ictKillZoneSilverBullet,
          enablePMSession: pairConfig.ictKillZonePMSession,
        };
        // `new Date()` makes this the one stage a bar-only replay can never
        // reproduce. Recording the instant is what makes it replayable at all.
        const kzNow = new Date();
        cap.reached_stage = "ict";
        cap.ict_input = {
          killZone: { at: kzNow.toISOString(), config: kzConfig },
          ...(cap.ict_input as Record<string, unknown> ?? {}),
        };
        ictKZResult = evaluateICTKillZone(kzNow, kzConfig);
        const modeTag = pairConfig.ictKillZoneGateMode.toUpperCase();
        const statusTag = ictKZResult.isKillZone ? `IN (${ictKZResult.currentWindow})` : `OUT (${ictKZResult.reason})`;
        console.log(`[scan ${scanCycleId}] ${pair} ICT KZ [${modeTag}]: ${statusTag}`);
        (detail as any).ictKillZone = {
          gateMode: pairConfig.ictKillZoneGateMode,
          inKillZone: ictKZResult.isKillZone,
          activeZone: ictKZResult.currentWindow,
          isPrime: ictKZResult.isPrime,
          reason: ictKZResult.reason,
        };
      } catch (e: any) {
        console.warn(`[scan ${scanCycleId}] ${pair} ICT KZ error (non-fatal): ${e?.message}`);
        (detail as any).ictKillZone = { gateMode: pairConfig.ictKillZoneGateMode, inKillZone: true, error: e?.message };
      }
    }

    // ── ICT Risk Assessment (log-only in "off" mode) ──
    let ictRiskResult: ICTRiskAssessment | null = null;
    if (pairConfig.ictRiskEnabled) {
      try {
        const riskConfig: ICTRiskConfig = {
          ...DEFAULT_ICT_RISK_CONFIG,
          baseRiskPercent: pairConfig.ictRiskBasePercent,
          drawdownHalving: pairConfig.ictRiskDrawdownHalving,
          maxConsecutiveLossesBeforeStop: pairConfig.ictRiskMaxConsecLosses,
          dailyLossLimit: pairConfig.ictRiskDailyLimit,
          weeklyLossLimit: pairConfig.ictRiskWeeklyLimit,
          maxTradesPerDay: pairConfig.ictRiskMaxTradesPerDay,
        };
        // Fetch recent trade history for risk assessment
        const { data: recentTrades } = await supabase
          .from("trade_history")
          .select("pnl_percent, closed_at")
          .eq("bot_config_id", (config as any).id)
          .order("closed_at", { ascending: false })
          .limit(20);
        // Compute risk state from recent trade history
        const now = new Date();
        const todayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
        const weekStart = new Date(todayStart);
        weekStart.setUTCDate(todayStart.getUTCDate() - todayStart.getUTCDay());
        let consecutiveLosses = 0;
        for (const t of (recentTrades || [])) {
          const pnl = t.pnl_percent || 0;
          if (pnl < 0) consecutiveLosses++;
          else break;
        }
        const tradesToday = (recentTrades || []).filter((t: any) => t.closed_at && new Date(t.closed_at) >= todayStart).length;
        const dailyPnLPercent = (recentTrades || [])
          .filter((t: any) => t.closed_at && new Date(t.closed_at) >= todayStart)
          .reduce((sum: number, t: any) => sum + (t.pnl_percent || 0), 0);
        const weeklyPnLPercent = (recentTrades || [])
          .filter((t: any) => t.closed_at && new Date(t.closed_at) >= weekStart)
          .reduce((sum: number, t: any) => sum + (t.pnl_percent || 0), 0);
        // Counters come from trade history, not from bars — unrecoverable later.
        cap.risk_input = { consecutiveLosses, tradesToday, dailyPnLPercent, weeklyPnLPercent, config: riskConfig };
        ictRiskResult = assessRisk({ consecutiveLosses, tradesToday, dailyPnLPercent, weeklyPnLPercent, config: riskConfig });
        const modeTag = "OFF"; // Risk is always informational for now
        const reasonText = ictRiskResult.reasons.join("; ") || "ok";
        console.log(`[scan ${scanCycleId}] ${pair} ICT Risk [${modeTag}]: canTrade=${ictRiskResult.canTrade}, riskPct=${(ictRiskResult.effectiveRiskPercent * 100).toFixed(2)}%, reason=${reasonText}`);
        (detail as any).ictRisk = {
          canTrade: ictRiskResult.canTrade,
          adjustedRiskPercent: ictRiskResult.effectiveRiskPercent,
          reason: reasonText,
          consecutiveLosses: ictRiskResult.drawdownState.consecutiveLosses,
          dailyLossPercent: ictRiskResult.dailyState.dailyPnLPercent,
          weeklyLossPercent: ictRiskResult.weeklyState.weeklyPnLPercent,
        };
      } catch (e: any) {
        console.warn(`[scan ${scanCycleId}] ${pair} ICT Risk error (non-fatal): ${e?.message}`);
        (detail as any).ictRisk = { canTrade: true, error: e?.message };
      }
    }

    // ── DIRECTION VERDICT (single source of truth for direction) ──
    // Consolidates confirmedTrend, simpleDirection, regime, weeklyBias, and gamePlan
    // into one verdict. ACTIVE: replaces Gate 1 (HTF Bias), Gate 20 (Regime), and ICT HTF score adj.
    let directionVerdict: DirectionVerdictResult | null = null;
    try {
      const gpCtx = (pairConfig as any)._gamePlanContext;
      // confirmedTrend runs on the style's BIAS timeframe, not always Daily.
      //
      // It carries the largest weight in the verdict (0.40 in directionVerdict's
      // WEIGHTS) while simpleDirection — the only genuinely style-aware source —
      // carries 0.25. On a scalper that meant a 5-minute trade was judged 40% by
      // a Daily trend, and STYLE_TF_LABELS.scalper already says bias should be
      // 1H. A Daily trend will routinely disagree with a valid 5m setup; that is
      // what different timeframes do, not a malfunction. Measured 2026-09-02:
      // 300 of 1,340 evaluations (22%) had the verdict opposing the entry, and
      // the gate log shows the shape — "agreement: 33%", one source of three.
      //
      // day_trader is unchanged: its bias timeframe IS Daily.
      // swing_trader is unchanged deliberately — its bias timeframe is Weekly,
      // but weeklyBias already feeds the verdict as a separate source, and
      // pointing confirmedTrend at Weekly too would count the same timeframe
      // twice across 0.52 of the weight.
      // Falls back to Daily when the bias timeframe is short. Daily is served
      // from kv_cache and is close to always present; 1h is fetched live every
      // cycle and is not. Without the fallback a single failed 1h fetch would
      // drop confirmedTrend to null and silently remove 0.40 of the verdict's
      // weight, which is a worse failure than judging on a slower timeframe.
      const preferHourly = resolvedStyle === "scalper" && hourlyCandles.length >= 20;
      const biasCandles = preferHourly ? hourlyCandles : dailyCandles;
      const biasTFLabel = preferHourly ? "1h" : "1d";
      const ctResult = biasCandles.length >= 20 && (pairConfig as any).useConfirmedTrend !== false
        ? computeConfirmedTrend(biasCandles, pairConfig.confirmedTrendFibFactor ?? 0.25, pairConfig.confirmedTrendSwingLookback ?? 5)
        : null;
      if (ctResult) {
        const fellBack = resolvedStyle === "scalper" && !preferHourly;
        console.log(`[scan ${scanCycleId}] ${pair} confirmedTrend on ${biasTFLabel} (${resolvedStyle}${fellBack ? ", fell back — only " + hourlyCandles.length + " 1h candles" : ""}): ${ctResult.trend}`);
      }
      directionVerdict = computeDirectionVerdict({
        confirmedTrend: ctResult,
        simpleDirection: simpleDirectionResult ? {
          direction: simpleDirectionResult.direction,
          bias: simpleDirectionResult.bias,
          biasSource: simpleDirectionResult.biasSource,
          h4Retrace: simpleDirectionResult.h4Retrace,
          h4ChochAgainst: simpleDirectionResult.h4ChochAgainst,
          h1Confirmed: simpleDirectionResult.h1Confirmed,
          reason: simpleDirectionResult.reason,
        } : null,
        regime: analysis.regimeInfo ? {
          regime: analysis.regimeInfo.regime,
          confidence: analysis.regimeInfo.confidence,
          directionalBias: analysis.regimeInfo.bias,
        } : null,
        weeklyBias: ictHTFResult?.weeklyBias ? {
          bias: ictHTFResult.weeklyBias.bias,
          confidence: ictHTFResult.weeklyBias.confidence,
        } : null,
        gamePlanBias: gpCtx ? {
          bias: gpCtx.bias,
          confidence: gpCtx.biasConfidence ?? 50,
        } : null,
      });
      (detail as any).directionVerdict = {
        verdict: directionVerdict.verdict,
        confidence: directionVerdict.confidence,
        agreement: directionVerdict.agreement,
        shouldBlock: directionVerdict.shouldBlock,
        summary: directionVerdict.summary,
      };
      console.log(`[scan ${scanCycleId}] ${pair} DirectionVerdict: ${directionVerdict.summary}`);
    } catch (dvErr: any) {
      console.warn(`[scan ${scanCycleId}] ${pair} DirectionVerdict error (non-fatal): ${dvErr?.message}`);
      (detail as any).directionVerdict = { error: dvErr?.message };
    }
    // ── UNIFIED ZONE GATE (primary signal source) ──
    // The unified engine composes impulse zone + liquidity + confirmation into one story.
    // When its state is 'triggered' or 'confirmed' AND entryReady=true, it becomes the
    // primary signal source. Otherwise, fall through to impulse zone gate.
    let unifiedGatePassed = false;
    const unifiedZoneData = (detail as any).unifiedZone;

    // Swing trader: cascade zone engine takes priority over unified zone engine.
    // The cascade engine (Daily→4H→1H) is more selective and produces higher-quality entries.
    // Backtest validated: 8 trades, 75% WR, PF 8.88, +28.3% over 9 months.
    if (resolvedStyle === "swing_trader" && cascadeResult?.state === "triggered" && cascadeResult.priceAtEntry) {
      unifiedGatePassed = true;
      (detail as any).signalSource = "cascade";
      console.log(`[scan ${scanCycleId}] \u2705 ${pair}: CASCADE GATE PASSED [triggered] \u2014 Daily\u21924H\u21921H cascade complete, entry=${cascadeResult.entry?.toFixed(5)}, SL=${cascadeResult.sl?.toFixed(5)}`);
    } else if (isUnifiedConfirmed(unifiedZoneData) && !simp.unifiedModifiersEnabled) {
      // Step 8: Unified detected but NOT allowed to modify entry/SL/size or bypass
      // the Impulse gate. Detection, attribution and the Unified-vs-Impulse
      // comparison are recorded; the trade proceeds as standalone Impulse.
      (detail as any).signalSource = "standalone";
      (detail as any).unifiedDetected = { state: unifiedZoneData.state, score: unifiedZoneData.unifiedScore ?? null, confirmation: unifiedZoneData.confirmation?.type ?? null, modifiersApplied: false };
      console.log(`[scan ${scanCycleId}] ℹ️ ${pair}: Unified ${unifiedZoneData.state} detected — modifiers OFF (logged only)`);
    } else if (isUnifiedConfirmed(unifiedZoneData)) {
      unifiedGatePassed = true;
      (detail as any).signalSource = "unified";
      (detail as any).unifiedDetected = { state: unifiedZoneData.state, score: unifiedZoneData.unifiedScore ?? null, confirmation: unifiedZoneData.confirmation?.type ?? null, modifiersApplied: true };
      console.log(`[scan ${scanCycleId}] \u2705 ${pair}: UNIFIED GATE PASSED [${unifiedZoneData.state}] \u2014 score ${unifiedZoneData.unifiedScore}/14, confirmation: ${unifiedZoneData.confirmation.type}`);
    } else {
      (detail as any).signalSource = "standalone";
    }

    // ── Impulse Zone Gate (configurable: hard / off) ──
    // "hard" mode: no valid zone OR price not at zone → skip pair entirely (sniper approach)
    // "off" mode: impulse zone is purely informational. ("soft" adjusted the confluence
    // score; the score is gone, so a stored "soft" now behaves exactly like "off".)
    const izGateMode = pairConfig.impulseZoneGateMode ?? "hard";
    const izData = (detail as any).impulseZone;
    if ((detail as any).unifiedDetected) {
      // Unified's entry/SL/TP/risk vs the Impulse values for the same setup.
      (detail as any).unifiedComparison = unifiedVsImpulse({
        direction: analysis.direction ?? null,
        tpRatio: config.tpRatio,
        pipSize: (SPECS[pair] || SPECS["EUR/USD"]).pipSize,
        unified: unifiedZoneData?.entry ? { entryPrice: unifiedZoneData.entry.entryPrice, slPrice: unifiedZoneData.entry.slPrice, state: unifiedZoneData.state, score: unifiedZoneData.unifiedScore } : null,
        impulse: izData?.bestZone ? {
          refinedEntry: izData.bestZone.refinedEntry ?? null, high: izData.bestZone.high ?? null, low: izData.bestZone.low ?? null,
          originSL: analysis.direction === "long" ? izData.impulse?.low ?? null : izData.impulse?.high ?? null,
        } : null,
      });
    }
    if (unifiedGatePassed) {
      // Unified story is complete — use its entry/SL instead of impulse zone
      console.log(`[scan ${scanCycleId}] \u2705 ${pair}: Unified gate passed \u2014 bypassing impulse zone gate.`);
    } else if (requireUnifiedSkips({ requireUnifiedZone: !!pairConfig.requireUnifiedZone, unifiedGatePassed, unifiedConfirmed: isUnifiedConfirmed(unifiedZoneData) })) {
      // requireUnifiedZone is ON — skip pair entirely if unified zone engine did not confirm.
      // A confirmed setup with modifiers OFF is NOT skipped: it continues below as standalone Impulse.
      detail.status = "skipped_require_unified";
      detail.skipReason = "Require Unified Zone: unified zone engine did not reach triggered/confirmed state \u2014 no standalone fallback allowed";
      console.log(`[scan ${scanCycleId}] \u26d4 ${pair}: REQUIRE UNIFIED ZONE \u2014 unified gate not passed, standalone fallback disabled. Skipping.`);
      scanDetails.push(detail);
      continue;
    } else if (pairConfig.impulseZoneEnabled !== false && izGateMode === "hard") {
      // HARD GATE: impulse zone is the primary entry framework
      if (!izData || !izData.hasZone) {
        // No valid impulse zone found — skip this pair entirely
        detail.status = "skipped_no_impulse_zone";
        detail.skipReason = "Impulse Zone Gate (hard): no valid entry zone found — no trade";
        console.log(`[scan ${scanCycleId}] ⛔ ${pair}: IMPULSE ZONE HARD GATE — no zone found. Skipping.`);
        scanDetails.push(detail);
        continue;
      }
      if (!izData.bestZone?.priceAtZone) {
        // Zone exists but price is NOT at the zone yet — skip this cycle
        detail.status = "watching_zone";
        detail.skipReason = `Impulse Zone Gate (hard): price not at zone yet (distance: ${izData.bestZone?.distanceToZone?.toFixed(5) ?? "?"}).`;
        console.log(`[scan ${scanCycleId}] ⏳ ${pair}: IMPULSE ZONE HARD GATE — zone exists, price not there yet. Distance: ${izData.bestZone?.distanceToZone?.toFixed(5)}.`);
        scanDetails.push(detail);
        continue;
      }
      // Price IS at zone — proceed
      console.log(`[scan ${scanCycleId}] ✅ ${pair}: Impulse Zone CONFIRMED — price at zone. Proceeding with entry evaluation.`);

      // ── Zone Score Gate: reject weak zones below minimum quality threshold ──
      const minZoneScore = pairConfig.minZoneScore ?? 4;
      if (izData.bestZone.totalScore < minZoneScore) {
        detail.status = "skipped_weak_zone";
        detail.skipReason = `Zone Score Gate: zone score ${izData.bestZone.totalScore.toFixed(1)}/9 < minimum ${minZoneScore} — low-conviction zone rejected`;
        console.log(`[scan ${scanCycleId}] ⛔ ${pair}: ZONE SCORE GATE — score ${izData.bestZone.totalScore.toFixed(1)}/9 < ${minZoneScore}. Skipping.`);
        await recordRejectedSetup(supabase, userId, pair, analysis, {
          rejectionType: "gate_blocked",
          failedGates: [`zone_score_gate:${izData.bestZone.totalScore.toFixed(1)}/${minZoneScore}`],
          zoneLow: izData.bestZone.low,
          zoneHigh: izData.bestZone.high,
          zoneScore: izData.bestZone.totalScore,
          zoneType: izData.bestZone.zone?.poi?.type ?? null,
        });
        scanDetails.push(detail);
        continue;
      }
    }
    // ── BOS Close Strength Gate (owner rule; Bot Config "Min BOS Close Strength", 0 = off) ──
    // The Zone Story's "Closes: BOS n%", from the unified impulse, else the Impulse engine's leg.
    // A leg that did not report it is not blocked. Not a proven edge — see bosCloseGate.ts.
    {
      const minBosClose = resolveMinBosClose((pairConfig as any).minBosCloseStrength);
      if (minBosClose > 0) {
        const bosClose = (unifiedZoneData as any)?.impulse?.candleQuality?.bosCloseStrength
          ?? izData?.impulse?.candleQuality?.bosCloseStrength ?? null;
        const v = bosCloseGate(bosClose, minBosClose);
        (detail as any).bosCloseGate = { min: minBosClose, bosClose, pass: v.pass, reason: v.reason };
        if (!v.pass) {
          detail.status = "skipped_weak_break";
          detail.skipReason = `BOS Close Gate: ${v.reason}`;
          console.log(`[scan ${scanCycleId}] ⛔ ${pair}: BOS CLOSE GATE — ${v.reason}. Skipping.`);
          await recordRejectedSetup(supabase, userId, pair, analysis, {
            rejectionType: "gate_blocked",
            failedGates: [`bos_close_gate:${Math.round((bosClose as number) * 100)}/${Math.round(minBosClose * 100)}`],
            zoneLow: izData?.bestZone?.low ?? null,
            zoneHigh: izData?.bestZone?.high ?? null,
            zoneScore: izData?.bestZone?.totalScore ?? null,
            zoneType: izData?.bestZone?.zone?.poi?.type ?? null,
          });
          scanDetails.push(detail);
          continue;
        }
      }
    }
    // ── Thesis Conviction Tracker (shadow mode: log only, no trade impact) ──
    const opposingFactorCount = analysis.opposingFactorCount ?? 0;
    let convictionResult: ConvictionResult | null = null;
    if ((config as any).thesisConvictionEnabled && analysis.direction) {
      try {
        const convKey = buildConvictionKey(userId, BOT_ID, pair, analysis.direction);
        const prevState = convictionStates.get(convKey) || null;
        const gpCtx = (pairConfig as any)._gamePlanContext;
        const convInput: ConvictionInput = {
          symbol: pair,
          direction: analysis.direction,
          directionVerdict: directionVerdict || null,
          regime4H: analysis.regime4HInfo ? {
            regime: analysis.regime4HInfo.regime,
            bias: analysis.regime4HInfo.bias,
            confidence: analysis.regime4HInfo.confidence,
          } : null,
          fotsiAlignment: analysis.fotsiAlignment ? {
            label: analysis.fotsiAlignment.label,
            score: analysis.fotsiAlignment.score,
          } : null,
          opposingFactorCount: opposingFactorCount,
          gamePlanBias: gpCtx ? {
            bias: gpCtx.bias,
            confidence: gpCtx.biasConfidence ?? 50,
          } : null,
        };
        const convictionUpdate = updateConviction(prevState, convInput, {
          ...DEFAULT_CONVICTION_CONFIG,
          decayPerOpposingSource: (config as any).thesisConvictionDecayPerCycle ?? DEFAULT_CONVICTION_CONFIG.decayPerOpposingSource,
          recoveryPerAlignedSource: (config as any).thesisConvictionRecoveryPerCycle ?? DEFAULT_CONVICTION_CONFIG.recoveryPerAlignedSource,
          revokeThreshold: (config as any).thesisConvictionRevokeThreshold ?? DEFAULT_CONVICTION_CONFIG.revokeThreshold,
        });
        convictionResult = convictionUpdate.result;
        // Update in-memory state for persistence at end of cycle
        convictionStates.set(convKey, convictionUpdate.state);
        // Shadow mode: log the conviction score and what it WOULD have done
        const creditDecision = convictionResult.impulseCreditDecision;
        if (convictionResult.conviction < 80 || creditDecision !== "granted") {
          console.log(`[conviction${(config as any).thesisConvictionMode === "shadow" ? ":shadow" : ""}] ${pair} ${analysis.direction}: conviction=${convictionResult.conviction.toFixed(0)}%, cycles=${convictionResult.cycleCount}, credit=${creditDecision}, summary=${convictionResult.summary}`);
        }
        // Attach to scan detail for logging/debugging
        (detail as any).thesisConviction = {
          conviction: convictionResult.conviction,
          cycleCount: convictionResult.cycleCount,
          creditDecision,
          summary: convictionResult.summary,
          thesisDegrading: convictionResult.thesisDegrading,
          mode: (config as any).thesisConvictionMode,
        };
      } catch (tcErr: any) {
        console.warn(`[conviction] ${pair} error (non-fatal): ${tcErr?.message}`);
      }
    }
    // ── Bidirectional Conflict Counter Gate ──
    // When too many factors actively oppose the trade, block it entirely.
    const opposingCount = opposingFactorCount;
    const conflictHardBlock = opposingCount >= conflictBlockAt;

    // Apply the conflict hard-block decision computed above
    if (conflictHardBlock) {
      // N+ opposing factors = hard block — too much disagreement to trade
      detail.status = "rejected";
      detail.rejectionReasons = [`Conflict counter BLOCKED: ${opposingCount} factors oppose ${analysis.direction} — too many conflicting signals (block at ${conflictBlockAt}+)`];
      detail.reason = `Conflict block: ${opposingCount} opposing factors`;
      rejectedCount++;
      scanDetails.push(detail);
      continue;
    }

    // ICT HTF hard gate: block trade if weekly bias or containment requirement fails (only in "hard" mode)
    if (ictHTFResult && !ictHTFResult.passed) {
      detail.status = "rejected";
      detail.rejectionReasons = [`ICT HTF BLOCKED: ${ictHTFResult.reason}`];
      detail.reason = ictHTFResult.reason;
      rejectedCount++;
      scanDetails.push(detail);
      continue;
    }
    // ICT Displacement MSS hard gate: block trade if MSS lacks displacement
    if (pairConfig.ictDisplacementMSSGateMode === "hard" && ictMSSResult && !ictMSSResult.isValid) {
      detail.status = "rejected";
      detail.rejectionReasons = [`ICT MSS BLOCKED: ${ictMSSResult.reason}`];
      detail.reason = ictMSSResult.reason;
      rejectedCount++;
      scanDetails.push(detail);
      continue;
    }
    // ICT Judas Swing hard gate: block trade if no liquidity sweep detected before MSS
    if (pairConfig.ictJudasSwingGateMode === "hard" && ictJudasResult && !ictJudasResult.found) {
      detail.status = "rejected";
      detail.rejectionReasons = [`ICT JUDAS BLOCKED: ${ictJudasResult.reason}`];
      detail.reason = ictJudasResult.reason;
      rejectedCount++;
      scanDetails.push(detail);
      continue;
    }
    // ICT FVG Invalidation hard gate: block trade if ALL FVGs are invalidated
    const fvgInvalidated = ictFVGResult ? ictFVGResult.results.filter((r: any) => r.status === "invalidated").length : 0;
    const fvgExhausted = ictFVGResult ? ictFVGResult.results.filter((r: any) => r.status === "exhausted").length : 0;
    const fvgTotal = ictFVGResult ? ictFVGResult.results.length : 0;
    const ictFvgWouldBlock = !!ictFVGResult && fvgTotal > 0 && fvgInvalidated + fvgExhausted === fvgTotal;
    (detail as any).ictFVGGate = { mode: pairConfig.ictFVGInvalidationGateMode, wouldBlock: ictFvgWouldBlock, total: fvgTotal, invalidated: fvgInvalidated, exhausted: fvgExhausted };
    if (pairConfig.ictFVGInvalidationGateMode === "hard" && ictFvgWouldBlock) {
      detail.status = "rejected";
      detail.rejectionReasons = [`ICT FVG BLOCKED: All ${fvgTotal} FVGs invalidated/exhausted`];
      detail.reason = `All FVGs invalidated (${fvgInvalidated} closed, ${fvgExhausted} exhausted)`;
      rejectedCount++;
      scanDetails.push(detail);
      continue;
    }
    // ICT Kill Zone hard gate: block trade if outside all kill zones
    if (pairConfig.ictKillZoneGateMode === "hard" && ictKZResult && !ictKZResult.isKillZone) {
      detail.status = "rejected";
      detail.rejectionReasons = [`ICT KZ BLOCKED: ${ictKZResult.reason}`];
      detail.reason = ictKZResult.reason;
      rejectedCount++;
      scanDetails.push(detail);
      continue;
    }
    // ICT Risk hard gate: block trade if risk limits exceeded
    if (pairConfig.ictRiskEnabled && ictRiskResult && !ictRiskResult.canTrade) {
      detail.status = "rejected";
      detail.rejectionReasons = [`ICT RISK BLOCKED: ${ictRiskResult.reasons.join("; ")}`];
      detail.reason = ictRiskResult.reasons.join("; ");
      rejectedCount++;
      scanDetails.push(detail);
      continue;
    }

    // A direction and an unpaused account carry the setup into the safety gates.
    // (There is no confluence-score gate: the score was removed.)
    if (analysis.direction && !isPaused) {
      signalsFound++;

      // Run safety gates
      // Conviction-TF candles: one timeframe above entry for structural conviction gate.
      // scalper (entry 5m) → conviction 15m (entry candles are 5m, but we use hourly as closest available above)
      // day_trader (entry 15m) → conviction 1H (hourlyCandles)
      // swing_trader (entry 1H) → conviction 4H (h4Candles)
      const convictionCandles = resolvedStyle === "swing_trader"
        ? (h4Candles.length >= 20 ? h4Candles : null)
        : (hourlyCandles.length >= 20 ? hourlyCandles : null);
      // ── Leg-relative premium/discount, recorded alongside the gate's own ──
      //
      // The P/D gate reads calculatePremiumDiscount, which is max of the last 5
      // swing highs and min of the last 5 swing lows (smcAnalysis ~2213). Those
      // two points need not be adjacent, need not belong to the same move, and
      // have no order in time — it is a bounding box around recent pivots, not
      // a dealing range. A bullish impulse and a bearish one covering the same
      // prices give an identical box.
      //
      // The impulse zone engine already measures against the actual leg
      // (impulseZoneEngine ~441, direction-aware), and the two can disagree —
      // notably in a trend, where the box keeps stale highs and reads
      // "discount" for the whole move, refusing every continuation short.
      //
      // Measured 2026-09-10 across 36 Era C trades where both were
      // recoverable: they AGREE on 31 (86%). Of the 5 disagreements the leg
      // looked better — it would have blocked 2 trades that lost $762 and
      // allowed 3 that were flat at -$48 — but n=5 decides nothing, and the
      // box gate's strongest evidence is on REJECTED setups (0 wins in 26
      // sole-gate refusals) where the leg could not be reconstructed at all.
      //
      // So nothing changes behaviour here. This records the leg figure on
      // scans, trades and rejected setups so the comparison accumulates on
      // both sides and can eventually be decided rather than argued.
      const _izImp = (detail as any).impulseZone?.impulse;
      (analysis as any).legPd = (_izImp
        && typeof _izImp.high === "number" && typeof _izImp.low === "number"
        && _izImp.high !== _izImp.low && typeof analysis.lastPrice === "number")
        ? {
          percent: Math.round(((analysis.lastPrice - _izImp.low) / (_izImp.high - _izImp.low)) * 1000) / 10,
          high: _izImp.high,
          low: _izImp.low,
          direction: _izImp.direction ?? null,
        }
        : null;

      // runSafetyGates reads paper_trade_history mid-decision, so its inputs
      // are not a pure function of anything snapshotted. Recorded here because
      // no replay could otherwise reconstruct them.
      cap.reached_stage = "gates";
      cap.gates_input = {
        direction: analysis.direction,
        account: account ? {
          balance: account.balance, peak_balance: account.peak_balance,
          daily_pnl_base: account.daily_pnl_base, daily_pnl_base_date: account.daily_pnl_base_date,
          execution_mode: account.execution_mode, scan_count: account.scan_count,
        } : null,
        openPositions: slimPositions(openPosArr),
        dailyPassed: dailyCandles.length >= 10,
        rateMap,
        convictionCandleCount: convictionCandles?.length ?? null,
        directionVerdict,
        propFirmActive: propFirmGateResult?.enabled || false,
      };
      const gates = await runSafetyGates(
        supabase, userId, pair, analysis.direction,
        analysis, pairConfig, account, openPosArr, dailyCandles.length >= 10 ? dailyCandles : null,
        rateMap, convictionCandles, directionVerdict,
        propFirmGateResult?.enabled || false,
      );
      cap.gates_output = {
        gates: (gates ?? []).map((g: any) => ({ passed: g.passed, reason: g.reason })),
        blocking: (gates ?? []).filter((g: any) => !g.passed).map((g: any) => g.reason),
        allPassed: (gates ?? []).every((g: any) => g.passed),
      };
      // ── Game Plan Filter Gate ──
      // Was a binary veto, converted to info-only by the Phase 7 migration on
      // the grounds that GP Bias Confidence scoring would carry the load. It has
      // been a no-op ever since, including through the 2026-09-01 revert.
      //
      // Modes: "off" (no gate at all), "soft" (info-only, recorded as an advisory
      // pass — the default), or
      // "hard" (blocks a signal that opposes a sufficiently confident bias).
      //
      // Measured 2026-09-03. Of the 14 trades closed that day, the 7 where GP
      // opposed the direction netted -1,698 with ZERO reaching take profit; the
      // 7 where it did not netted +1,125. In R across Era B (17 trades) the
      // opposed group ran -0.559R per trade against +0.775R for the rest. The
      // scoring penalty that replaced this gate is -0.19 at 55% confidence,
      // against a 40% score threshold — far too small to act on any of that.
      //
      // The confidence floor matters as much as the gate. filterTradeByGamePlan
      // rejects ANY misalignment regardless of confidence, and simulated over
      // Era B that is worse than thresholding, because it discards the low-
      // confidence disagreements which were fine:
      //
      //   no gate            kept 17   +2.50R
      //   any confidence     kept  6   +5.14R   (loses a +2.00R win at 45%)
      //   conf >= 50         kept  9   +6.98R
      //   conf >= 60         kept 15   +4.50R
      //
      // 50 is not a fitted number — it is the threshold gamePlanBiasAdjustment
      // already uses before it applies any penalty at all.
      //
      // Only "misaligned" is gated. filterTradeByGamePlan also returns
      // allowed:false for instruments the plan marked un-tradeable, and there is
      // no outcome data on those, so they stay advisory.
      const gpFilter = filterTradeByGamePlan(activeGamePlan, pair, analysis.direction);
      if (activeGamePlan) {
        const gpGateMode = (pairConfig as any).gamePlanGateMode ?? "soft";
        const gpMinConf = typeof (pairConfig as any).gamePlanGateMinConfidence === "number"
          ? (pairConfig as any).gamePlanGateMinConfidence
          : 50;
        const biasConf = gpFilter.biasConfidence ?? 0;
        const blockable = gpFilter.reasonCode === "misaligned" && biasConf >= gpMinConf;
        if (gpGateMode === "off") {
          // no gate recorded at all
        } else if (!gpFilter.allowed && gpGateMode === "hard" && blockable) {
          gates.push({ gateKey: "game_plan", passed: false, reason: `GP filter (hard): ${gpFilter.reason} — bias confidence ${biasConf}% >= ${gpMinConf}%` });
          console.log(`[scan ${scanCycleId}] ⛔ ${pair}: GP GATE — ${analysis.direction} opposes ${gpFilter.gamePlanBias} bias at ${biasConf}% conf. Blocked.`);
        } else if (!gpFilter.allowed) {
          const why = gpFilter.reasonCode === "not_tradeable"
            ? "instrument marked skip — advisory only"
            : biasConf < gpMinConf
            ? `bias confidence ${biasConf}% < ${gpMinConf}% — below gate threshold`
            : "advisory (soft mode)";
          gates.push({ gateKey: "game_plan", passed: true, reason: `GP filter (${gpGateMode}): ${gpFilter.reason} — ${why}` });
          console.log(`[scan ${scanCycleId}] ℹ️ ${pair}: GP bias opposes direction (${biasConf}% conf) — ${why}`);
        } else {
          gates.push({ gateKey: "game_plan", passed: true, reason: gpFilter.reason });
        }
      }
      // ── News Impact Alignment Gate ──
      // If we have analyzed news impacts, check if the trade direction aligns with news bias.
      // This is an ADVISORY gate — only blocks when news strongly conflicts (strength >= 40).
      const newsImpacts = (activeGamePlan as any)?.newsImpacts;
      if (newsImpacts && newsImpacts.length > 0 && (config as any).newsFilterEnabled !== false) {
        try {
          cap.session_news_input = { ...(cap.session_news_input as Record<string, unknown> ?? {}),
            newsImpacts, direction: analysis.direction };
          const newsAlignment = checkNewsAlignment(pair, analysis.direction as "long" | "short", newsImpacts);
          if (newsAlignment.conflicting) {
            // Strong news conflict — block the trade
            gates.push({ gateId: "news_alignment", passed: false, reason: `News conflict: ${newsAlignment.advisory}` });
            console.log(`[scan ${scanCycleId}] ❌ ${pair}: News strongly opposes ${analysis.direction} (${newsAlignment.pairBias} bias, ${newsAlignment.strength}% strength)`);
          } else if (!newsAlignment.aligned && newsAlignment.strength >= 25) {
            // Moderate conflict — log warning but allow
            gates.push({ gateId: "news_alignment", passed: true, reason: `News caution: ${newsAlignment.advisory}` });
            console.log(`[scan ${scanCycleId}] ⚠️ ${pair}: News mildly opposes ${analysis.direction} (${newsAlignment.strength}% strength) — allowing`);
          } else if (newsAlignment.aligned && newsAlignment.strength >= 30) {
            // News supports the trade — log confirmation
            gates.push({ gateId: "news_alignment", passed: true, reason: `News confirms: ${newsAlignment.advisory}` });
            console.log(`[scan ${scanCycleId}] ✅ ${pair}: News supports ${analysis.direction} (${newsAlignment.pairBias} bias, ${newsAlignment.strength}% strength)`);
          }
        } catch (naErr: any) {
          console.warn(`[scan ${scanCycleId}] News alignment check error (non-fatal): ${naErr?.message}`);
        }
      }
      // Step 8: gates switched to "log" still ran; their blocks become logged passes.
      {
        const t = applyLoggedOnlyGates(gates as any, simp);
        gates.splice(0, gates.length, ...(t.gates as any));
        (detail as any).loggedOnlyGates = t.wouldHaveBlocked;
        cap.gates_output = { ...(cap.gates_output as Record<string, unknown> ?? {}),
          switches: simp, loggedOnlyWouldBlock: t.wouldHaveBlocked,
          allPassedAfterSwitches: gates.every((g: any) => g.passed) };
      }
      const allPassed = gates.every(g => g.passed);
      detail.gates = gates;
      detail.gamePlan = gpFilter; // attach game plan filter result to scan detail

      if (allPassed && analysis.stopLoss && analysis.takeProfit) {
        // Adjust SL buffer for JPY pairs
        const spec = SPECS[pair] || SPECS["EUR/USD"];
        let sl = analysis.stopLoss;
        let tp = analysis.takeProfit;

        // Recalculate SL with correct pip size
        if (analysis.direction === "long") {
          const swingLows = analysis.structure.swingPoints.filter((s: SwingPoint) => s.type === "low" && s.price < analysis.lastPrice).slice(-3);
          if (swingLows.length > 0) {
            sl = Math.max(...swingLows.map((s: SwingPoint) => s.price)) - adjustedSlBuffer * spec.pipSize;
            const risk = analysis.lastPrice - sl;
            tp = analysis.lastPrice + risk * config.tpRatio;
          }
        } else {
          const swingHighs = analysis.structure.swingPoints.filter((s: SwingPoint) => s.type === "high" && s.price > analysis.lastPrice).slice(-3);
          if (swingHighs.length > 0) {
            sl = Math.min(...swingHighs.map((s: SwingPoint) => s.price)) + adjustedSlBuffer * spec.pipSize;
            const risk = sl - analysis.lastPrice;
            tp = analysis.lastPrice - risk * config.tpRatio;
          }
        }

        // ── Enforce minimum SL distance (two-layer floor) ──
        // Layer 1: Per-instrument static floor, overridable per pair so tuning
        // it does not need a deploy. MIN_SL_PIPS is a code constant, which is
        // how gold sat at 50 pips (0.011% of price) until 2026-09-03.
        const staticMinSlPips = resolveStaticFloorPips(pairConfig, pair);
        // Layer 2: Dynamic ATR-based floor (adapts to current volatility)
        const atrVal = atrForConsumers;
        const atrFloorPips = atrVal > 0 ? (atrVal * ATR_SL_FLOOR_MULTIPLIER) / spec.pipSize : 0;
        // Use whichever floor is larger
        const effectiveMinSlPips = Math.max(staticMinSlPips, atrFloorPips);
        const minSlDistance = effectiveMinSlPips * spec.pipSize;
        const actualSlDistance = Math.abs(analysis.lastPrice - sl);
        // Provenance for the floor decision. GBP/USD 2026-09-07 opened with a
        // 12.3-pip stop against a 25-pip MIN_SL_PIPS and lost 493. Static
        // reading eliminated every mechanism: management never acted (its
        // exitFlags recorded trailing/BE disabled and unactivated), pipSize is
        // 0.0001, MIN_SL_PIPS is not shadowed, all six `sl` reassignments
        // either widen or are floor-guarded, and analysis.lastPrice is never
        // mutated. Record the inputs so the next occurrence answers it instead
        // of being re-derived from the outcome.
        const slFloorTrace = {
          slBeforeFloor: sl,
          lastPrice: analysis.lastPrice,
          pipSize: spec.pipSize,
          staticMinSlPips,
          atrFloorPips,
          effectiveMinSlPips,
          actualSlPips: actualSlDistance / spec.pipSize,
          widened: actualSlDistance < minSlDistance,
        };
        if (actualSlDistance < minSlDistance) {
          const floorSource = atrFloorPips > staticMinSlPips ? `ATR(${atrFloorPips.toFixed(1)}p)` : `static(${staticMinSlPips}p)`;
          console.log(`[${pair}] SL too tight: ${(actualSlDistance / spec.pipSize).toFixed(1)} pips < min ${effectiveMinSlPips.toFixed(1)} pips [${floorSource}]. Widening SL.`);
          if (analysis.direction === "long") {
            sl = analysis.lastPrice - minSlDistance;
          } else {
            sl = analysis.lastPrice + minSlDistance;
          }
          // Recalculate TP based on widened SL
          const newRisk = Math.abs(analysis.lastPrice - sl);
          tp = analysis.direction === "long"
            ? analysis.lastPrice + newRisk * config.tpRatio
            : analysis.lastPrice - newRisk * config.tpRatio;
        }
        // ── Impulse Zone SL Override (hard gate mode) ──
        // When impulse zone gate is active and zone is confirmed, override SL to impulse origin.
        // This gives structural protection: SL is below where the impulse started (for longs)
        // or above where it started (for shorts). The impulse origin is the invalidation level.
        // Step 10: the Impulse-origin stop candidate and its cap, kept so the
        // Route 2 order can re-run the same rules from its own limit entry.
        let impulseStopCandidate: { sl: number; capPips: number } | null = null;
        if (izGateMode === "hard" && izData?.hasZone && izData.bestZone?.priceAtZone) {
          const impulseData = izData.impulse;
          if (impulseData) {
            // ── Buffer, and the cap, both relative to the LEG ──
            //
            // The buffer was `slBufferPips x assetProfile.slBufferMultiplier`
            // (forex 1.0, commodity 2.0, crypto 2.0). With swing forcing
            // slBufferPips = 5 that is a $0.10 stop-hunt allowance on gold —
            // 0.0023% of price against 0.046% on EUR/USD, twenty times apart.
            // The same unit bug that left gold's stop floor at 50 pips ($0.50)
            // for months. A stop-hunt allowance is a property of the move, not
            // of a pip count, so take it from the leg.
            //
            // legBufferPct defaults to 2%, which produces roughly 10-15 pips on
            // an ordinary FX leg and scales correctly everywhere else. The pip
            // buffer remains the floor, so nothing gets a smaller allowance
            // than it had.
            const impulseRange = Math.abs(impulseData.high - impulseData.low);
            const legBufferPct = typeof (pairConfig as any).legStopBufferPct === "number"
              ? Math.max(0, Math.min(0.2, (pairConfig as any).legStopBufferPct))
              : 0.02;
            const pipBuffer = adjustedSlBuffer * spec.pipSize;
            const slBuffer = Math.max(pipBuffer, impulseRange * legBufferPct);
            const impulseSL = analysis.direction === "long"
              ? impulseData.low - slBuffer
              : impulseData.high + slBuffer;
            const impulseSlDistance = Math.abs(analysis.lastPrice - impulseSL);
            // The cap was staticFloor x impulseSlCapMultiplier — an absolute pip
            // count unrelated to the move being traded. On swing (6x) that is
            // 120 pips on EUR/USD and $42 on gold, while a Daily impulse leg is
            // routinely wider. The origin stop was therefore rejected as
            // "absurdly wide" on most Daily structure and the setup silently
            // fell back to a swing stop — not the rule at all.
            //
            // A stop at the origin of a valid leg is by definition the right
            // width. Cap it against the LEG so genuine absurdity is still
            // caught (a leg mis-measured across two moves) without rejecting
            // normal structure. The floor-based cap is kept as a lower bound so
            // small legs on wide-floor instruments are not squeezed.
            const legCapMultiple = typeof (pairConfig as any).legStopCapMultiple === "number"
              ? Math.max(1.0, Math.min(3.0, (pairConfig as any).legStopCapMultiple))
              : 1.2;
            const floorCapPips = staticMinSlPips * (pairConfig.impulseSlCapMultiplier ?? 4);
            const legCapPips = (impulseRange * legCapMultiple) / spec.pipSize;
            const maxImpulseSlPips = Math.max(floorCapPips, legCapPips);
            const impulseSlPips = impulseSlDistance / spec.pipSize;
            impulseStopCandidate = { sl: impulseSL, capPips: maxImpulseSlPips };
            // Compare against the stop AFTER the floor, not actualSlDistance (captured
            // before the floor widened it). USD/CAD 2026-11-13 21:25: structure stop
            // 6.7p, floor widened it to 18p, then a 8.6p impulse stop "beat" the stale
            // 6.7p and replaced the 18p floor — the position opened below its own
            // minimum (slAtEntry.belowFloor = true).
            const currentSlDistance = Math.abs(analysis.lastPrice - sl);
            if (impulseSlDistance > currentSlDistance && impulseSlPips <= maxImpulseSlPips) {
              console.log(`[${pair}] Impulse Zone SL override: ${(Math.abs(analysis.lastPrice - sl) / spec.pipSize).toFixed(1)}p → ${impulseSlPips.toFixed(1)}p (impulse origin at ${impulseSL.toFixed(5)})`);
              sl = impulseSL;
              // Recalculate TP based on impulse SL for proper R:R
              const impulseRisk = Math.abs(analysis.lastPrice - sl);
              tp = analysis.direction === "long"
                ? analysis.lastPrice + impulseRisk * config.tpRatio
                : analysis.lastPrice - impulseRisk * config.tpRatio;
              detail.impulseZoneSLOverride = {
                originalSL: actualSlDistance / spec.pipSize,
                impulseSL: impulseSlPips,
                impulseOrigin: analysis.direction === "long" ? impulseData.low : impulseData.high,
                // Which term decided the buffer and the cap. Without this a
                // stop that looks wrong is indistinguishable from a leg that
                // was measured wrong.
                legRangePips: impulseRange / spec.pipSize,
                bufferPips: slBuffer / spec.pipSize,
                bufferSource: (impulseRange * legBufferPct) > pipBuffer ? "leg" : "pips",
                capPips: maxImpulseSlPips,
                capSource: legCapPips > floorCapPips ? "leg" : "floor",
              };
            } else if (impulseSlPips > maxImpulseSlPips) {
              console.log(`[${pair}] Impulse Zone SL too wide (${impulseSlPips.toFixed(1)}p > max ${maxImpulseSlPips}p). Keeping structure SL.`);
            } else if (impulseSlDistance <= currentSlDistance) {
              console.log(`[${pair}] ℹ️ Impulse Zone SL tighter than current (${impulseSlPips.toFixed(1)}p < ${(currentSlDistance / spec.pipSize).toFixed(1)}p). Keeping wider SL for safety.`);
            }
          }
        }

        // ── Unified Zone SL Override ──
        // When unified gate passed, use the unified engine's SL (based on impulse origin
        // from the best timeframe in the story).
        if (unifiedGatePassed && unifiedZoneData?.entry?.slPrice) {
          const unifiedSL = unifiedZoneData.entry.slPrice;
          const unifiedSlDistance = Math.abs(analysis.lastPrice - unifiedSL);
          const unifiedSlPips = unifiedSlDistance / spec.pipSize;
          const maxUnifiedSlPips = staticMinSlPips * (pairConfig.impulseSlCapMultiplier ?? 4);
          if (unifiedSlPips >= effectiveMinSlPips && unifiedSlPips <= maxUnifiedSlPips) {
            console.log(`[${pair}] Unified Zone SL override: ${(Math.abs(analysis.lastPrice - sl) / spec.pipSize).toFixed(1)}p \u2192 ${unifiedSlPips.toFixed(1)}p (unified story [${unifiedZoneData.selectedTF}])`);
            sl = unifiedSL;
            // Recalculate TP based on unified SL for proper R:R
            const unifiedRisk = Math.abs(analysis.lastPrice - sl);
            tp = analysis.direction === "long"
              ? analysis.lastPrice + unifiedRisk * config.tpRatio
              : analysis.lastPrice - unifiedRisk * config.tpRatio;
            (detail as any).unifiedZoneSLOverride = {
              originalSLPips: actualSlDistance / spec.pipSize,
              unifiedSLPips: unifiedSlPips,
              source: `unified_${unifiedZoneData.selectedTF}_story`,
            };
          } else if (unifiedSlPips > maxUnifiedSlPips) {
            console.log(`[${pair}] Unified Zone SL too wide (${unifiedSlPips.toFixed(1)}p > max ${maxUnifiedSlPips}p). Keeping current SL.`);
          }
        }

        // ── Cascade Zone SL Override (swing_trader) ──
        // When cascade gate passed for swing, use the cascade engine's SL (below Daily zone origin).
        // This takes final priority for swing_trader as it's the most structurally sound SL.
        if (resolvedStyle === "swing_trader" && cascadeResult?.state === "triggered" && cascadeResult.sl) {
          const cascadeSL = cascadeResult.sl;
          const cascadeSlDistance = Math.abs(analysis.lastPrice - cascadeSL);
          const cascadeSlPips = cascadeSlDistance / spec.pipSize;
          const maxCascadeSlPips = staticMinSlPips * (pairConfig.impulseSlCapMultiplier ?? 6);
          if (cascadeSlPips >= effectiveMinSlPips && cascadeSlPips <= maxCascadeSlPips) {
            console.log(`[${pair}] Cascade Zone SL override: ${(Math.abs(analysis.lastPrice - sl) / spec.pipSize).toFixed(1)}p \u2192 ${cascadeSlPips.toFixed(1)}p (cascade Daily\u21924H\u21921H)`);
            sl = cascadeSL;
            // Recalculate TP based on cascade SL for proper R:R
            const cascadeRisk = Math.abs(analysis.lastPrice - sl);
            tp = analysis.direction === "long"
              ? analysis.lastPrice + cascadeRisk * config.tpRatio
              : analysis.lastPrice - cascadeRisk * config.tpRatio;
            (detail as any).cascadeZoneSLOverride = {
              originalSLPips: actualSlDistance / spec.pipSize,
              cascadeSLPips: cascadeSlPips,
              source: "cascade_daily_h4_h1",
            };
          } else if (cascadeSlPips > maxCascadeSlPips) {
            console.log(`[${pair}] Cascade Zone SL too wide (${cascadeSlPips.toFixed(1)}p > max ${maxCascadeSlPips}p). Keeping current SL.`);
          }
        }

        // ── Zone-Anchored Stop (flag: zoneAnchoredStop, default OFF) ──
        // Runs last so it takes precedence over every other override.
        //
        // A zone is an AREA. Price can react at the near edge, the middle, or
        // only after tagging the far edge — that is what makes it a zone rather
        // than a line. A stop placed INSIDE it therefore bets on WHERE within
        // the zone price reacts, not on WHETHER the zone holds. Those are
        // different trades and only the second one is the thesis.
        //
        // Every stop the system currently produces sits inside the zone:
        //   structural swing   150 pts   (BTC 2026-09-04)
        //   LTF refinedSL       36.7 pts
        //   zone half-width    677 pts   — rejected as over-cap, so unused
        //
        // That BTC trade entered at 79637.76 inside a 79000-80354.65 zone with
        // a 150-point stop at 79487.76. Price bottomed exactly there, never
        // reached 79000, and it closed -$532.50. The zone was never invalidated;
        // the trade lost anyway because the stop was 11% of the zone's width.
        //
        // The only level whose breach means the zone failed is the far edge.
        //
        // When the anchored stop exceeds the override cap the setup is SKIPPED
        // rather than traded on a stop that does not express the idea. That is
        // deliberate: if a structurally valid stop cannot fit the risk
        // framework, the zone is too wide for this instrument and taking it with
        // a floor-width stop is what lost money.
        //
        // The arithmetic runs whether or not the flag is on. With the flag off
        // nothing is changed — the numbers are only written to scan detail, so
        // the skip rate is knowable BEFORE the flag is flipped rather than
        // discovered as trades quietly stopping. See the shadow block below.
        const zoneAnchoredStopOn = (pairConfig as any).zoneAnchoredStop === true;
        const anchorZone = izData?.bestZone;
        if (anchorZone && anchorZone.priceAtZone
            && typeof anchorZone.low === "number" && typeof anchorZone.high === "number") {
          const anchoredSL = analysis.direction === "long"
            ? anchorZone.low - adjustedSlBuffer * spec.pipSize
            : anchorZone.high + adjustedSlBuffer * spec.pipSize;
          const anchoredPips = Math.abs(analysis.lastPrice - anchoredSL) / spec.pipSize;
          const maxAnchoredPips = staticMinSlPips * (pairConfig.impulseSlCapMultiplier ?? 4);

          // ── Shadow measurement (always recorded, flag or no flag) ──
          // `stopInsideZone` is the prevalence of the actual defect: a stop that
          // sits between the zone edges, so ordinary movement within the zone
          // takes it out without the zone ever failing.
          const currentSlPips = Math.abs(analysis.lastPrice - sl) / spec.pipSize;
          const stopInsideZone = sl > anchorZone.low && sl < anchorZone.high;
          (detail as any).zoneAnchoredStop = {
            enabled: zoneAnchoredStopOn,
            applied: false,
            wouldSkip: anchoredPips > maxAnchoredPips,
            anchoredPips,
            maxAnchoredPips,
            currentSlPips,
            stopInsideZone,
            zoneWidthPips: (anchorZone.high - anchorZone.low) / spec.pipSize,
            zoneLow: anchorZone.low,
            zoneHigh: anchorZone.high,
          };

          if (!zoneAnchoredStopOn) {
            // Measured, not applied. `sl` and `tp` are left exactly as the
            // earlier overrides set them, so this branch cannot move a trade.
            if (stopInsideZone) {
              console.log(`[${pair}] [shadow] stop ${currentSlPips.toFixed(1)}p sits INSIDE zone [${anchorZone.low}-${anchorZone.high}]; anchored would be ${anchoredPips.toFixed(1)}p vs cap ${maxAnchoredPips.toFixed(1)}p${anchoredPips > maxAnchoredPips ? " → would SKIP" : ""}`);
            }
          } else if (anchoredPips > maxAnchoredPips) {
            detail.status = "skipped_zone_too_wide";
            detail.skipReason = `Zone-anchored stop ${anchoredPips.toFixed(1)}p exceeds cap ${maxAnchoredPips.toFixed(1)}p — zone [${anchorZone.low}-${anchorZone.high}] too wide for this instrument's risk framework`;
            (detail as any).zoneAnchoredStop.reason = "exceeds_cap";
            console.log(`[scan ${scanCycleId}] ⛔ ${pair}: ZONE TOO WIDE — anchored stop ${anchoredPips.toFixed(1)}p > cap ${maxAnchoredPips.toFixed(1)}p. Skipping.`);
            scanDetails.push(detail);
            continue;
          } else {
            // Below the floor is possible on a very tight zone; widen, keeping
            // the anchored side, so the stop still sits beyond the zone edge.
            const widened = anchoredPips < effectiveMinSlPips;
            const finalAnchoredSL = widened
              ? (analysis.direction === "long"
                ? analysis.lastPrice - effectiveMinSlPips * spec.pipSize
                : analysis.lastPrice + effectiveMinSlPips * spec.pipSize)
              : anchoredSL;

            console.log(`[${pair}] Zone-anchored SL: ${currentSlPips.toFixed(1)}p → ${(Math.abs(analysis.lastPrice - finalAnchoredSL) / spec.pipSize).toFixed(1)}p (beyond zone ${analysis.direction === "long" ? "low" : "high"}${widened ? ", widened to floor" : ""})`);
            sl = finalAnchoredSL;
            const anchoredRisk = Math.abs(analysis.lastPrice - sl);
            tp = analysis.direction === "long"
              ? analysis.lastPrice + anchoredRisk * config.tpRatio
              : analysis.lastPrice - anchoredRisk * config.tpRatio;
            (detail as any).zoneAnchoredStop.applied = true;
            (detail as any).zoneAnchoredStop.widenedToFloor = widened;
            (detail as any).zoneAnchoredStop.slPips = anchoredRisk / spec.pipSize;
          }
        }

        (detail as any).slFloor = slFloorTrace;
        (detail as any).legPd = (analysis as any).legPd ?? null;

        // ── Regime-Adaptive TP Adjustment ──
        // When enabled, adjusts TP based on market regime (trending → extend, ranging → tighten).
        // Runs AFTER all SL/TP calculations but BEFORE the MIN_TP_PIPS gate.
        if (config.regimeAdaptiveTPEnabled && analysis.regimeInfo) {
          try {
            const tpAdjust = adjustTPForRegime({
              currentTP: tp,
              entryPrice: analysis.lastPrice,
              stopLoss: sl,
              direction: analysis.direction as "long" | "short",
              regimeInfo: analysis.regimeInfo,
              atrValue: atrForConsumers,
              trendingRRMultiplier: config.trendingRRMultiplier ?? 1.5,
              rangingRRMultiplier: config.rangingRRMultiplier ?? 0.75,
            });
            if (tpAdjust.adjustedTP !== tp) {
              console.log(`[${pair}] Regime-adaptive TP: ${tpAdjust.reason}`);
              tp = tpAdjust.adjustedTP;
              detail.regimeTPAdjust = {
                originalTP: tpAdjust.originalTP,
                adjustedTP: tpAdjust.adjustedTP,
                originalRR: tpAdjust.originalRR,
                adjustedRR: tpAdjust.adjustedRR,
                regime: tpAdjust.regime,
                reason: tpAdjust.reason,
              };
            }
          } catch (e) {
            console.warn(`[${pair}] Regime TP adjust error:`, e);
          }
        }

        // ── Minimum TP distance gate ──
        // Reject trades where TP target is too small to be meaningful after spread.
        // A 3-pip TP on EUR/USD with 1.5 pip spread means 50% of profit is spread cost.
        const MIN_TP_PIPS: Record<string, number> = {
          "GBP/JPY": 30, "EUR/JPY": 25, "USD/JPY": 20,
          "GBP/USD": 20, "EUR/USD": 15, "AUD/USD": 15, "NZD/USD": 15,
          "USD/CAD": 15, "USD/CHF": 15, "EUR/GBP": 12,
          "XAU/USD": 40, "BTC/USD": 100,
        };
        const minTpPips = MIN_TP_PIPS[pair] ?? 12;
        const actualTpPips = Math.abs(tp - analysis.lastPrice) / spec.pipSize;
        // Step 17-B: log-only in the locked dry run (measured, tagged, not blocked);
        // a hard block exactly as before everywhere else.
        const tpGate = evaluateTpSmallGate({ symbol: pair, tpPips: actualTpPips, minTpPips, dryRunActive });
        if (tpGate.block) {
          console.log(`[${pair}] TP too small: ${actualTpPips.toFixed(1)} pips < min ${minTpPips} pips. Trade not worth the spread cost. SKIPPING.`);
          detail.status = "skipped_tp_too_small";
          detail.skipReason = `TP ${actualTpPips.toFixed(1)}p < min ${minTpPips}p`;
          scanDetails.push(detail);
          continue;
        }
        if (tpGate.record) {
          console.log(`[${pair}] TP too small (${tpGate.record.reason}) — dry run: LOGGED, not blocked; continuing through the Route 2 gates`);
          (detail as any).tpTooSmall = tpGate.record;
          (detail as any).loggedOnlyGates = [...((detail as any).loggedOnlyGates ?? []), { gateId: tpGate.record.gateId, reason: tpGate.record.reason }];
        }

        // ── Portfolio Correlation Advisory (post-gate soft check) ──
        // Runs AFTER all 21 gates pass. Does NOT block trades — logs exposure and optionally reduces size.
        let correlationSizeMultiplier = 1.0;
        try {
          cap.reached_stage = "portfolio";
          cap.portfolio_input = {
            candidate: { symbol: pair, direction: analysis.direction, size: 0.01 },
            openPositions: slimPositions(openPosArr.filter((p: any) => p.position_status === "open")),
            options: { staticOnly: true },
            // The caps placement enforced for this pair (step 12 owner). The old
            // per-symbol field read a config key that never exists, so it was always null.
            ...(() => {
              const c = resolvePositionCaps((pairConfig as any).__rawConfigJson, "decision_record", pairConfig);
              return { maxOpenPositions: c.maxOpenPositions, maxPositionsPerSymbol: c.maxPerSymbol, capsMode: c.mode };
            })(),
            maxCorrelatedPositions: (config as any).maxCorrelatedPositions ?? null,
            maxCorrelation: (config as any).maxCorrelation ?? null,
            maxPortfolioHeat: (config as any).portfolioHeat ?? null, // flat key is portfolioHeat (was always null)
            allowSameDirectionStacking: (config as any).allowSameDirectionStacking ?? null,
            openCount: openPosArr.length,
          };
          const portfolioCheck = checkPortfolioConflict(
            { symbol: pair, direction: analysis.direction as "long" | "short", size: 0.01 }, // size doesn't matter for correlation check
            openPosArr.filter((p: any) => p.position_status === "open").map((p: any) => ({
              symbol: p.symbol, direction: p.direction as "long" | "short",
              size: parseFloat(p.size), entryPrice: parseFloat(p.entry_price),
            })),
            { staticOnly: true }, // Use static correlations (fast, no candle fetch needed)
          );
          cap.portfolio_output = {
            concentrationScore: portfolioCheck.concentrationScore,
            conflicts: portfolioCheck.conflicts.map((c: any) => ({ type: c.type, pairs: c.conflictsWith, detail: c.detail })),
            currencyExposure: portfolioCheck.currencyExposure,
          };
          if (portfolioCheck.concentrationScore > 0.5) {
            // High concentration: reduce size proportionally (50% concentration = no reduction, 100% = 50% reduction)
            correlationSizeMultiplier = Math.max(0.5, 1.0 - (portfolioCheck.concentrationScore - 0.5));
            console.log(`[${pair}] ⚠️ Portfolio correlation advisory: concentration=${(portfolioCheck.concentrationScore * 100).toFixed(0)}%, size multiplier=${correlationSizeMultiplier.toFixed(2)}. Conflicts: ${portfolioCheck.conflicts.map(c => c.detail).join("; ") || "none"}`);
            detail.correlationAdvisory = {
              concentrationScore: portfolioCheck.concentrationScore,
              sizeMultiplier: correlationSizeMultiplier,
              conflicts: portfolioCheck.conflicts.map(c => ({ type: c.type, pairs: c.conflictsWith, detail: c.detail })),
              currencyExposure: portfolioCheck.currencyExposure,
            };
          }
        } catch (corrErr: any) {
          console.warn(`[${pair}] Portfolio correlation check error (non-blocking): ${corrErr?.message}`);
        }

        // ── Unified Position Sizing (volatility scaling + prop firm compliance) ──
        // Portfolio heat and correlation checks are handled by Gates 6 & 22 above.
        const volCtx: VolatilityContext | undefined = analysis.regimeInfo ? {
          regime: analysis.regimeInfo.atrTrend === "expanding" ? "high" :
                  analysis.regimeInfo.regime === "choppy_range" ? "high" :
                  analysis.regimeInfo.atrTrend === "contracting" ? "low" : "normal",
          atrPercentile: undefined,
        } : undefined;
        const propFirmCtx: PropFirmContext | undefined = (propFirmGateResult?.enabled) ? {
          enabled: true,
          sizeMultiplier: propFirmSizeMultiplier,
          dailyLossRemaining: undefined, // Already enforced by prop firm gate
          maxDrawdownRemaining: undefined,
        } : undefined;
        const sizingResult = computePositionSize(
          {
            balance,
            riskPercent: pairRiskPercent,
            entryPrice: analysis.lastPrice,
            stopLoss: sl,
            symbol: pair,
            method: (pairConfig as any).positionSizingMethod || "percent_risk",
            fixedLotSize: (pairConfig as any).fixedLotSize,
            atrValue: atrForConsumers,
            atrVolatilityMultiplier: (pairConfig as any).atrVolatilityMultiplier,
            rateMap,
            commissionPerLot: avgCommissionPerLot,
          },
          undefined, // No portfolio context — Gates 6 & 22 handle this
          volCtx,
          propFirmCtx,
        );
        let size = sizingResult.lots;
        if (correlationSizeMultiplier < 1.0) {
          size = Math.round(size * correlationSizeMultiplier * 100) / 100;
          if (size < 0.01) size = 0.01; // Floor at minimum lot
          console.log(`[${pair}] Correlation advisory reduced size: ${sizingResult.lots} → ${size} (×${correlationSizeMultiplier.toFixed(2)})`);
        }
        if (sizingResult.adjustments.length > 0) {
          console.log(`[${pair}] Unified sizing: base=${sizingResult.baseLots} → final=${size} [${sizingResult.adjustments.map(a => `${a.type}:${a.multiplier.toFixed(2)}`).join(", ")}]`);
        }
        // ── Signal Source Size Multiplier ──
        // Unified signal = full conviction (1.0x). Standalone fallback = half size (0.5x).
        // This reflects the higher confidence when the full story (impulse + liquidity +
        // confirmation) aligns vs just the impulse zone engine alone.
        if ((detail as any).signalSource !== "unified") {
          const standaloneMultiplier = 0.5;
          const prevSize = size;
          size = Math.round(size * standaloneMultiplier * 100) / 100;
          if (size < 0.01) size = 0.01; // Floor at minimum lot
          console.log(`[${pair}] Signal source: standalone \u2014 size reduced ${prevSize} \u2192 ${size} (\u00d7${standaloneMultiplier})`);
        } else {
          console.log(`[${pair}] Signal source: unified \u2014 full size ${size} (\u00d71.0)`);
        }

        // ── Sizing provenance ──
        //
        // computePositionSize starts from riskPercent and then FOUR multipliers
        // only ever cut it: volatility scaling, prop firm, the correlation
        // advisory (to 0.5x), and signalSource !== "unified" (0.5x). So the
        // dollars actually risked can be far below the configured percent, and
        // nothing recorded which cut applied.
        //
        // Measured 2026-09-10 over Era C, splitting trades by whether price was
        // inside the OB/FVG:
        //
        //   price inside the POI   20 trades  +0.62R avg  +12.40R  $274.57 per R
        //   near the zone only     40 trades  -0.18R avg   -7.04R  $402.51 per R
        //
        // The bucket with the better edge carries 32% LESS money per unit of
        // risk — the system under-bets its best setups, worth about $1,588 on
        // that sample alone. Which multiplier does it was unanswerable because
        // none of this survived the scan.
        const sizingProvenance = {
          signalSource: (detail as any).signalSource ?? null,
          riskPercent: pairRiskPercent,
          method: (pairConfig as any).positionSizingMethod || "percent_risk",
          baseLots: sizingResult.baseLots,
          finalLots: size,
          adjustments: sizingResult.adjustments ?? [],
          correlationMultiplier: correlationSizeMultiplier,
          // Recorded explicitly because it is applied outside computePositionSize
          // and is the largest single cut at 0.5x.
          signalSourceMultiplier: (detail as any).signalSource !== "unified" ? 0.5 : 1.0,
        };

        const positionId = crypto.randomUUID().slice(0, 8);
        const orderId = crypto.randomUUID().slice(0, 8);
        const nowStr = new Date().toISOString();

        // Close-on-Reverse was previously fired here — MOVED to just before the market-order
        // insert (paper_positions.insert) below. Firing at this point was a bug: it closed
        // opposite live positions even when this new signal was ultimately queued as a
        // pending limit order that had not (and might never) fill. See CAD/JPY 2026-07-07.

        // Build exit flags metadata to store on the position
        // Intent fields (*Enabled) = user wants this feature
        // Activation fields (*Activated) = feature has actually triggered (starts false)
        const exitFlags = {
          // Trailing stop
          trailingStopEnabled: pairConfig.trailingStopEnabled,
          trailingStopPips: pairConfig.trailingStopPips,
          trailingStopActivation: pairConfig.trailingStopActivation,
          trailingStopActivated: false,
          trailingStopLevel: null as number | null,
          // Break-even
          breakEvenEnabled: pairConfig.breakEvenEnabled,
          breakEvenPips: pairConfig.breakEvenPips,
          breakEvenOffsetPips: pairConfig.breakEvenOffsetPips,
          breakEvenActivated: false,
          // Partial TP
          partialTPEnabled: pairConfig.partialTPEnabled,
          partialTPPercent: pairConfig.partialTPPercent,
          partialTPLevel: pairConfig.partialTPLevel,
          partialTPActivated: false,
          // Time + ratio
          maxHoldEnabled: pairConfig.maxHoldEnabled,
          maxHoldHours: pairConfig.maxHoldHours,
          tpRatio: pairConfig.tpRatio,
        };

        // ── Limit Order: Place pending order instead of market order if enabled and zone found ──
        // Consolidation: Skip legacy OB/FVG scan when a zone engine will override the entry.
        // Priority: unified > impulse > legacy. Only compute legacy if no zone engine fired.
        const zoneEngineWillOverride = (unifiedGatePassed && unifiedZoneData?.entry?.entryPrice)
          || (izGateMode === "hard" && izData?.bestZone);
        let limitEntry = zoneEngineWillOverride ? null : computeLimitEntryPrice(analysis, pair, analysis.direction);
        // Which branch below actually set the price. Recorded, not decided on:
        // the precedence order itself is frozen.
        let limitEntrySource: Route2EntrySource = limitEntry ? "legacy" : "legacy";
        // ── Impulse Zone Entry Override ──
        // When hard gate is active and zone has a refined entry, use the zone's entry level
        // instead of the nearest OB/FVG factor. This ensures the limit order targets
        // the impulse zone's optimal entry (OTE level with S/R + LTF confirmation).
        if (izGateMode === "hard" && izData?.bestZone?.refinedEntry) {
          const zoneEntry = izData.bestZone.refinedEntry;
          const zoneLow = izData.bestZone.low;
          const zoneHigh = izData.bestZone.high;
          const zoneType = izData.bestZone.type?.toUpperCase() || "ZONE";
          limitEntry = { price: zoneEntry, zoneType: `IZ-${zoneType}`, zoneLow, zoneHigh };
          limitEntrySource = "refinedEntry";
          console.log(`[${pair}] Impulse Zone entry override: limit at ${zoneEntry.toFixed(5)} (${zoneType} zone)`);
        } else if (izGateMode === "hard" && izData?.bestZone && !limitEntry) {
          // Fallback: use zone midpoint if no refined entry available
          const zoneMid = (izData.bestZone.high + izData.bestZone.low) / 2;
          const zoneLow = izData.bestZone.low;
          const zoneHigh = izData.bestZone.high;
          const zoneType = izData.bestZone.type?.toUpperCase() || "ZONE";
          limitEntry = { price: zoneMid, zoneType: `IZ-${zoneType}`, zoneLow, zoneHigh };
          limitEntrySource = "zoneMid";
          console.log(`[${pair}] Impulse Zone entry (midpoint): limit at ${zoneMid.toFixed(5)} (${zoneType} zone)`);
        }
        // ── Unified Zone Entry Override ──
        // When unified gate passed, the unified engine provides a precise entry from the
        // best timeframe story (Daily\u21924H\u21921H). This takes priority over impulse zone entry.
        if (unifiedGatePassed && unifiedZoneData?.entry?.entryPrice) {
          const unifiedEntry = unifiedZoneData.entry.entryPrice;
          const zonePOI = unifiedZoneData.zone;
          const zoneLow = zonePOI?.low ?? unifiedEntry;
          const zoneHigh = zonePOI?.high ?? unifiedEntry;
          const zoneType = `UNIFIED-${(unifiedZoneData.selectedTF || "1H").toUpperCase()}`;
          limitEntry = { price: unifiedEntry, zoneType, zoneLow, zoneHigh };
          limitEntrySource = "unified";
          console.log(`[${pair}] Unified Zone entry override: limit at ${unifiedEntry.toFixed(5)} (${unifiedZoneData.selectedTF} story, score ${unifiedZoneData.unifiedScore}/14)`);
        }

        // ── Market Fill at Zone (Option C) ──────────────────────────────────
        // When izGateMode="hard" AND price IS at the zone (STRICT) AND marketFillAtZone
        // is enabled, skip the pending order path and fill at market price immediately.
        // Rationale: The hard gate validated (1) a valid impulse zone exists,
        // (2) price has arrived at the zone, (3) all 22 safety gates passed, (4) score
        // threshold met. The zone touch IS the confirmation — no CHoCH wait needed.
        // Pending orders (with CHoCH confirmation) are reserved for the "watching_zone"
        // path where price hasn't reached the zone yet.
        //
        // THREE layers of protection:
        //   Layer 1: priceAtZoneStrict (engine) — 0.3×ATR + correct side
        //   Layer 2: sideOk (engine) — directional awareness
        //   Layer 3: priceOnCorrectSide (below) — 2× zone width buffer fallback
        //
        // The strict flag from the engine is the PRIMARY gate. The old loose
        // priceAtZone (1.5×ATR) is kept for watchlist/awareness only.
        const strictZone = izData?.bestZone?.priceAtZoneStrict === true;
        const sideOk = izData?.bestZone?.sideOk === true;
        const priceIsAtValidatedZone = izGateMode === "hard" && strictZone && sideOk;
        // ── Directional Guard (Layer 3 — fallback safety net) ─────────────
        // Even if the engine's strict check passes, apply a hard buffer guard:
        //   LONG (demand zone): price must be ≤ zoneHigh + 2× zone width
        //   SHORT (supply zone): price must be ≥ zoneLow - 2× zone width
        // This catches edge cases where ATR is abnormally low.
        let priceOnCorrectSide = true;
        if (priceIsAtValidatedZone && izData?.bestZone) {
          const zoneHigh = izData.bestZone.high;
          const zoneLow = izData.bestZone.low;
          const zoneWidth = zoneHigh - zoneLow;
          const buffer = zoneWidth * 2;
          const currentPrice = analysis.lastPrice;
          if (analysis.direction === "long") {
            priceOnCorrectSide = currentPrice <= zoneHigh + buffer;
          } else {
            priceOnCorrectSide = currentPrice >= zoneLow - buffer;
          }
          if (!priceOnCorrectSide) {
            console.log(`[scan ${scanCycleId}] ⚠️ ${pair}: MARKET FILL BLOCKED (Layer 3) — price ${currentPrice.toFixed(5)} is beyond buffer of zone [${zoneLow.toFixed(5)}-${zoneHigh.toFixed(5)}] for ${analysis.direction}.`);
          }
        }
        // Log when loose flag is true but strict is false (would have been a bad fill before this fix)
        if (izGateMode === "hard" && izData?.bestZone?.priceAtZone && !strictZone) {
          console.log(`[scan ${scanCycleId}] ℹ️ ${pair}: priceAtZone(loose)=true but priceAtZoneStrict=false — routing to pending/CHoCH path. Distance: ${izData.bestZone.distancePips?.toFixed(1) ?? "?"}p, sideOk=${sideOk}`);
        }
        const useMarketFillAtZone = priceIsAtValidatedZone && config.marketFillAtZone && priceOnCorrectSide;

        // Auto-enable limit orders ONLY when price is NOT at zone (watching path)
        // or when marketFillAtZone is explicitly disabled.
        const effectiveLimitEnabled = !useMarketFillAtZone && (config.limitOrderEnabled || (izGateMode === "hard" && !!limitEntry));
        // Step 14: Route 2 only. A setup without a limit entry (or a Market
        // Fill at Zone) would become a market position — refused.
        if (!simp.marketEntriesEnabled && !(effectiveLimitEnabled && limitEntry)) {
          detail.status = "market_entry_disabled";
          detail.skipReason = "Market entries disabled (simplification.marketEntriesEnabled=false) — Route 2 only";
          scanDetails.push(detail);
          continue;
        }
        if (dryRunActive && !(effectiveLimitEnabled && limitEntry)) {
          // Dry run measures Route 2 only. A market entry would be a real
          // position — refused here (and by the database while locked).
          detail.status = "dry_run_market_skipped";
          detail.skipReason = "Dry run (entries locked): market entry path not simulated";
          scanDetails.push(detail);
          continue;
        }
        // ── Thesis pre-check: never enter what the cancel check would kill on arrival ──
        // The manage loop cancels a pending order whenever validatePendingOrderThesis
        // says invalid. Asking it here first, on the same inputs (_shared/thesisInputs.ts),
        // ends the place-then-cancel loop: in Oct 2026 direction_flip cancelled 65 orders
        // from just 22 setups, 61 of them within 2 minutes of placement. Covers market
        // fills too, so every entry path shares one direction decision. Fail-open, like
        // the validator. V3-owned orders never reach this point (placed earlier).
        if ((config as any).thesisValidationEnabled !== false && analysis.direction) {
          try {
            const preCandles = await loadThesisCandles(cachedFetch, pair, {
              style: resolvedStyle, wantStyleCandles: true, confirmCandles: candles, h4Window: LEGACY_H4_WINDOW,
            });
            const pre = validatePendingOrderThesis(
              { order_id: `precheck:${pair}`, symbol: pair, direction: analysis.direction as "long" | "short", entry_price: limitEntry?.price ?? analysis.lastPrice },
              thesisValidationOpts(config, preCandles, { fotsiResult: _fotsiResult, lastGamePlan: _lastGamePlanForValidation, style: resolvedStyle }),
            );
            (detail as any).thesisPrecheck = { valid: pre.valid, checkType: pre.checkType, reason: pre.reason, checks: pre.checks };
            if (!pre.valid) {
              detail.status = "skipped_thesis_conflict";
              detail.skipReason = `Not placed — the thesis check would cancel it on arrival (${pre.checkType}): ${pre.reason}`;
              console.log(`[scan ${scanCycleId}] ⛔ ${pair} ${analysis.direction}: THESIS PRE-CHECK — ${pre.reason}`);
              scanDetails.push(detail);
              continue;
            }
          } catch (e: any) {
            console.warn(`[scan ${scanCycleId}] ${pair}: thesis pre-check error (fail-open): ${e?.message}`);
          }
        }
        // ── Candidate C shadow: C's order from the same inputs ──
        // Same condition as A's Route 2 branch below, which this precedes
        // untouched. Pure and synchronous — no I/O, no write to `detail` or
        // `cap`, nothing A reads afterwards. C applies the distance and R:R
        // gates to its own geometry; the intent is written after the pair
        // loop. A failure is logged and dropped; A is unaffected.
        if (effectiveLimitEnabled && limitEntry && shadowPlaces(shadowMode) && shadowEligibleSource(limitEntrySource) && izData?.bestZone) {
          try {
            const cfgVersion = (config as any).__configVersion as string | null;
            const cLimit = zoneMidLimit(izData.bestZone);
            const cH1Atr = hourlyCandles.length >= 15 ? calculateATR(hourlyCandles, 14) : null;
            const cGeo = cLimit === null || !(typeof cfgVersion === "string" && /^[0-9a-f]{32}$/.test(cfgVersion)) ? null : shadowRoute2Geometry({
              direction: analysis.direction as "long" | "short", limit: cLimit, lastPrice: analysis.lastPrice, h1Atr: cH1Atr,
              marketSL: sl, tpRatio: config.tpRatio, stopAnchor: simp.stopAnchor,
              swingSL: typeof slFloorTrace.slBeforeFloor === "number" ? slFloorTrace.slBeforeFloor : null,
              impulseSL: impulseStopCandidate?.sl ?? null, impulseCapPips: impulseStopCandidate?.capPips ?? null,
              minSlPips: effectiveMinSlPips, pipSize: spec.pipSize, symbol: pair, rateMap, commissionPerLot: avgCommissionPerLot,
              orderRRMin: simp.orderRRMin, rrGateMode: simp.rrGateMode, sizingMode: simp.sizingMode, balance,
              riskPercent: simp.riskPercent, maxLotsPerTrade: simp.maxLotsPerTrade,
              legacyLots: (entry: number, stop: number) => computePositionSize(
                {
                  balance, riskPercent: pairRiskPercent, entryPrice: entry, stopLoss: stop, symbol: pair,
                  method: (pairConfig as any).positionSizingMethod || "percent_risk",
                  fixedLotSize: (pairConfig as any).fixedLotSize, atrValue: atrForConsumers,
                  atrVolatilityMultiplier: (pairConfig as any).atrVolatilityMultiplier,
                  rateMap, commissionPerLot: avgCommissionPerLot,
                },
                undefined, volCtx, propFirmCtx,
              ).lots,
              halveLegacy: (detail as any).signalSource !== "unified",
            });
            if (cGeo && cGeo.ok && cLimit !== null && typeof cfgVersion === "string") {
              const bz = izData.bestZone;
              const cPlacedAt = new Date().toISOString();
              const cExpiresAt = route2ExpiresAt(cPlacedAt);
              const cSelTF = (detail as any).impulseZone?.selectedTF ?? null;
              const cSeries = cSelTF === "5m" ? candles : cSelTF === "15m" ? m15Candles : hourlyCandles;
              const cTelem: Record<string, unknown> = {
                ...buildRoute2OrderTelemetry({
                  zoneId: route2ZoneId(pair, cSelTF, analysis.direction, Number(bz.high), Number(bz.low)),
                  zoneTimeframe: cSelTF,
                  zoneCreatedAt: locatePoiFormation(cSeries, bz.type ?? null, Number(bz.high), Number(bz.low)),
                  pendingCreatedAt: cPlacedAt,
                  entrySource: "zoneMid",
                  pendingEntryPrice: cLimit,
                  currentPriceAtCreation: analysis.lastPrice,
                  h1Atr: cH1Atr,
                  distanceAtr: cGeo.distanceAtr,
                  initialStopLoss: cGeo.stop,
                  initialTakeProfit: cGeo.target,
                  configHash: String(cfgVersion),
                  wouldHaveBeenRoute1: priceIsAtValidatedZone && priceOnCorrectSide,
                  zoneStory: (detail as any).unifiedZone ?? null,
                }),
                strategy_version: SHADOW_STRATEGY_VERSION,
              };
              const refined = bz.ltfRefined && bz.refinedEntry != null && bz.refinedSL != null;
              const cShadowCtx = {
                arm: "C", pairedDecisionId: cap.id ?? null, pairedScanCycleId: scanCycleId,
                pairedSignalId: null as string | null, aFinalStatus: null as string | null,
                aLimit: limitEntry.price, aEntrySource: limitEntrySource,
                aDistanceAtr: pendingDistanceAtr(analysis.lastPrice, limitEntry.price, cH1Atr),
              };
              const cOrder: Record<string, unknown> = {
                user_id: userId,
                bot_id: SHADOW_BOT_ID,
                order_id: shadowOrderId(),
                ...cTelem,
                symbol: pair,
                direction: analysis.direction,
                order_type: "limit",
                entry_price: cLimit,
                frozen_strategy_context: buildFrozenDecision({
                  route: "pending-order", balanceAtEntry: balance, riskPercent: pairRiskPercent, sizeLots: cGeo.size,
                  entryPrice: cLimit, stopAtEntry: cGeo.stop, pipSize: spec.pipSize, slFloor: slFloorTrace,
                  sizing: sizingProvenance, tradingStyle: config.tradingStyle?.mode ?? null,
                  leg: (detail as any).unifiedZone?.impulse
                    ? {
                        displacement: (detail as any).unifiedZone.impulse.displacement ?? null,
                        candleQuality: (detail as any).unifiedZone.impulse.candleQuality ?? null,
                        sequence: (detail as any).unifiedZone.impulse.sequence ?? null,
                      }
                    : null,
                }),
                current_price: analysis.lastPrice,
                stop_loss: cGeo.stop,
                take_profit: cGeo.target,
                size: cGeo.size,
                entry_zone_type: `IZ-${bz.type?.toUpperCase() || "ZONE"}`,
                entry_zone_low: bz.low,
                entry_zone_high: bz.high,
                refined_zone_low: refined ? Math.min(bz.refinedEntry, bz.refinedSL) : null,
                refined_zone_high: refined ? Math.max(bz.refinedEntry, bz.refinedSL) : null,
                status: "pending",
                expiry_minutes: ROUTE2_TTL_MINUTES,
                expires_at: cExpiresAt,
                signal_reason: JSON.stringify({ bot: SHADOW_BOT_ID, shadow: { arm: "C", pairedWith: BOT_ID }, summary: analysis.summary, setupType: setupClassification.setupType, setupConfidence: setupClassification.confidence, entryTimeframe: pairConfig.entryTimeframe, originalSL: cGeo.stop, originalTP: cGeo.target, exitFlags, factorScores: analysis.factors, regimeData: detail.regimeData || null, confluenceStacking: detail.confluenceStacking || null, sweepReclaim: detail.sweepReclaim || null, pullbackHealth: detail.pullbackHealth || null, structureIntel: detail.structureIntel || null, entityLifecycles: detail.analysis_snapshot?.entityLifecycles || null, gates: detail.gates || null, setupClassification: detail.setupClassification || null, fibLevels: detail.fibLevels || null, unifiedZone: (detail as any).unifiedZone || null, impulseZone: (detail as any).impulseZone || null, directionVerdict: (detail as any).directionVerdict || null, slFloor: slFloorTrace, legPd: (analysis as any).legPd ?? null, sizing: cGeo.plannedSizing ? { mode: "fill_time_planned", ...cGeo.plannedSizing } : sizingProvenance }),
                setup_type: setupClassification.setupType,
                setup_confidence: setupClassification.confidence,
                exit_flags: exitFlags,
                placed_at: cPlacedAt,
                dry_run: true,
                dry_run_context: {
                  switches: simp,
                  loggedOnlyWouldBlock: (detail as any).loggedOnlyGates ?? [],
                  tpTooSmall: (detail as any).tpTooSmall ?? null,
                  ictFVGGate: (detail as any).ictFVGGate ?? null,
                  orderRR: cGeo.orderRR,
                  route2Stop: cGeo.route2Stop,
                  plannedSizing: cGeo.plannedSizing,
                  unifiedDetected: (detail as any).unifiedDetected ?? null,
                  unifiedComparison: (detail as any).unifiedComparison ?? null,
                  legacyWouldAdmit: ((detail as any).loggedOnlyGates ?? []).length === 0
                    && !((detail as any).ictFVGGate?.wouldBlock),
                  legacyGeometryDiffers: !!(detail as any).unifiedDetected,
                  shadow: cShadowCtx,
                },
                config_hash: cfgVersion,
              };
              const pfDecision = propFirmGateResult.decision;
              const cAttribution = buildAttribution({
                signalId: crypto.randomUUID(), decisionId: cap.id as string, scanCycleId, userId, botId: SHADOW_BOT_ID,
                symbol: pair, direction: analysis.direction as "long" | "short", dryRun: true,
                decisionAt: cPlacedAt, configVersion: cfgVersion, strategyVersion: SHADOW_STRATEGY_VERSION,
                switches: simp, legacyRiskPercent: pairConfig.riskPerTrade,
                management: { breakEvenEnabled: pairConfig.breakEvenEnabled, trailingStopEnabled: pairConfig.trailingStopEnabled,
                  partialTPEnabled: pairConfig.partialTPEnabled, maxHoldEnabled: pairConfig.maxHoldEnabled, maxHoldHours: pairConfig.maxHoldHours },
                caps: resolvePositionCaps((pairConfig as any).__rawConfigJson, "placement", pairConfig),
                impulseSlCapMultiplier: pairConfig.impulseSlCapMultiplier,
                riskProfileVersion: propFirmGateResult.enabled ? (propFirmGateResult.profileVersion ?? null) : null,
                entrySource: "zoneMid", izGateMode,
                gamePlanEnabled: (config as any).gamePlanEnabled !== false,
                gamePlanContext: (pairConfig as any)._gamePlanContext ?? null,
                directionVerdict: (detail as any).directionVerdict ?? null,
                impulse: { hasZone: !!izData.hasZone, selectedTF: izData.selectedTF ?? null, impulse: izData.impulse ?? null, bestZone: izData.bestZone ?? null },
                obFvgZone: null,
                unifiedDetected: (detail as any).unifiedDetected ?? null,
                unifiedComparison: (detail as any).unifiedComparison ?? null,
                factors: analysis.factors ?? null,
                gates: gates as any, ictFvgGate: (detail as any).ictFVGGate ?? null, orderRR: cGeo.orderRR as any,
                loggedOnlyWouldBlock: (detail as any).loggedOnlyGates ?? [],
                tpSmallGate: (detail as any).tpTooSmall ?? null,
                riskGate: propFirmGateResult.enabled ? {
                  enabled: true, allowed: propFirmGateResult.allowed, reason: propFirmGateResult.reason,
                  severity: pfDecision?.severity ?? null, trading_day: propFirmGateResult.tradingDay ?? null,
                  day_start_balance: pfDecision?.dayStartBalance ?? null, equity: pfDecision?.equity ?? null,
                  daily_loss_usd: pfDecision?.dailyLossUsd ?? null, thresholds: pfDecision?.thresholds ?? null,
                } : { enabled: false, allowed: true, reason: "no active risk profile" },
                zoneId: (cTelem as any).zone_id ?? null, entryDepth: (pairConfig as any).zoneEntryDepth ?? null,
                limitPrice: cLimit, stopPrice: cGeo.stop, targetPrice: cGeo.target, pipSize: spec.pipSize,
                route2Stop: cGeo.route2Stop as any, plannedSizing: cGeo.plannedSizing as any,
                balance, expiresAt: cExpiresAt,
              });
              shadowIntents.push({
                symbol: pair, direction: analysis.direction, limit: cLimit, pipSize: spec.pipSize,
                lastPrice: analysis.lastPrice, stop: cGeo.stop, target: cGeo.target, size: cGeo.size,
                order: cOrder, attribution: cAttribution, shadowCtx: cShadowCtx, cap, detail,
              });
            } else if (cGeo && !cGeo.ok) {
              console.log(`[shadow-zonemid] ${pair} ${analysis.direction}: C not placed — ${cGeo.status} (${cGeo.reason})`);
            }
          } catch (e: any) {
            console.warn(`[shadow-zonemid] ${pair}: intent build failed (A unaffected): ${e?.message}`);
          }
        }
        if (effectiveLimitEnabled && limitEntry) {
          // ── ROUTE 2 DISTANCE GUARD (research-registered, 1.5 H1 ATR) ──────
          //
          // Applied AFTER the final entry price has been chosen from
          // refinedEntry / zoneMid / unified and BEFORE insertion. It REJECTS
          // the setup; it never moves the entry and never substitutes a zone.
          //
          // `limitOrderMaxDistancePips` cannot do this job: it lives inside
          // computeLimitEntryPrice, which returns null when limitOrderEnabled
          // is false and is unreachable whenever a bestZone exists (see
          // `zoneEngineWillOverride` above). Measured over 180 days: 73% of
          // Route 2 entries sat beyond 1.5 ATR and filled 2.4% of the time
          // inside the TTL, against 40-73% for entries inside 1.0 ATR.
          //
          // ATR uses production's own calculateATR on the 1H series already
          // fetched for this pair — NOT `atrForConsumers`, which is gated to
          // zero unless atrDerivedFloorsEnabled is on.
          const r2H1Atr = hourlyCandles.length >= 15 ? calculateATR(hourlyCandles, 14) : null;
          const r2DistanceAtr = pendingDistanceAtr(analysis.lastPrice, limitEntry.price, r2H1Atr);
          if (!passesDistanceGuard(r2DistanceAtr)) {
            detail.status = "zone_setup_rejected_distance";
            detail.skipReason = r2DistanceAtr === null
              ? `Route 2 distance guard: H1 ATR unavailable (${hourlyCandles.length} 1h candles) — cannot bound entry distance`
              : `Route 2 distance guard: entry ${r2DistanceAtr.toFixed(2)} ATR from price, limit ${ROUTE2_MAX_PENDING_DISTANCE_ATR}`;
            (detail as any).route2DistanceAtr = r2DistanceAtr;
            console.log(`[pending] ${pair} ${analysis.direction} — REJECTED by distance guard: ${detail.skipReason}`);
            scanDetails.push(detail);
            continue;
          }

          // Place a pending limit order instead of executing immediately
          const pendingOrderId = crypto.randomUUID().slice(0, 8);
          // ── TTL: 8h, FIXED FROM CREATION (research-registered) ────────────
          //
          // `stylePendingExpiryMinutes` caps a scalper at 60 minutes, so the
          // configured value cannot express this and is bypassed for Route 2.
          // Measured on the bounded population: 8h captures 84.1% of valid
          // 24h touches vs 50.6% at 2h, and the valid share of arrivals is
          // flat across horizons (88.3/87.9/87.3), so the longer window does
          // not buy worse arrivals.
          //
          // Fixed, not rolling: refresh-in-place used to reset expires_at on
          // every re-detection, which never expires a persistently re-detected
          // zone. See the refresh block below.
          const r2PlacedAt = new Date().toISOString();
          const expiryMinutes = ROUTE2_TTL_MINUTES;
          const expiresAt = route2ExpiresAt(r2PlacedAt);

          // Recalculate SL/TP relative to the limit entry price for better R:R
          let limitSL = sl;
          let limitTP = tp;
          const riskFromLimit = Math.abs(limitEntry.price - sl);
          if (analysis.direction === "long") {
            limitTP = limitEntry.price + riskFromLimit * config.tpRatio;
          } else {
            limitTP = limitEntry.price - riskFromLimit * config.tpRatio;
          }
          // Step 10: the same stop rules measured from the ORDER's entry (the
          // market-anchored chain left 33 of 53 FX orders inside the floor).
          // Both geometries are recorded; the switch picks the one used.
          {
            const anchored = route2StopFromLimit({
              direction: analysis.direction as "long" | "short",
              limit: limitEntry.price,
              swingSL: typeof slFloorTrace.slBeforeFloor === "number" ? slFloorTrace.slBeforeFloor : null,
              impulseSL: impulseStopCandidate?.sl ?? null,
              impulseCapPips: impulseStopCandidate?.capPips ?? null,
              minSlPips: effectiveMinSlPips,
              pipSize: spec.pipSize,
              tpRatio: config.tpRatio,
            });
            (detail as any).route2Stop = {
              anchor: simp.stopAnchor,
              limitEntry: limitEntry.price,
              market: {
                sl: limitSL, tp: limitTP, riskPipsFromLimit: riskFromLimit / spec.pipSize,
                targetPips: Math.abs(limitTP - limitEntry.price) / spec.pipSize,
                belowFloor: riskFromLimit / spec.pipSize < effectiveMinSlPips,
              },
              limit: anchored.ok
                ? { ...anchored, targetPips: Math.abs(anchored.tp - limitEntry.price) / spec.pipSize, belowFloor: anchored.riskPips < effectiveMinSlPips - 1e-9 }
                : anchored,
              floorPips: effectiveMinSlPips,
              capPips: impulseStopCandidate?.capPips ?? null,
            };
            if (simp.stopAnchor === "limit") {
              if (!anchored.ok) {
                detail.status = "zone_setup_rejected_stop";
                detail.skipReason = `Route 2 stop geometry unavailable: ${anchored.reason}`;
                scanDetails.push(detail);
                continue;
              }
              limitSL = anchored.sl;
              limitTP = anchored.tp;
            }
          }

          // Step 8: effective R:R of the order as actually placed (after spread +
          // commission). Recorded always; blocks only in order_geometry mode.
          {
            const orr = orderEffectiveRR({ entry: limitEntry.price, stop: limitSL, target: limitTP, symbol: pair, rateMap, commissionPerLot: avgCommissionPerLot });
            const orrBlocks = orr.effectiveRR < simp.orderRRMin;
            (detail as any).orderRR = { ...orr, min: simp.orderRRMin, mode: simp.rrGateMode, wouldBlock: orrBlocks };
            if (simp.rrGateMode === "order_geometry" && orrBlocks) {
              detail.status = "zone_setup_rejected_rr";
              detail.skipReason = `Order R:R ${orr.effectiveRR.toFixed(2)} effective (${orr.rawRR.toFixed(2)} raw, spread ${orr.spreadPips}p) < ${simp.orderRRMin} min`;
              console.log(`[pending] ${pair} ${analysis.direction} — REJECTED by order R:R: ${detail.skipReason}`);
              scanDetails.push(detail);
              continue;
            }
          }

          // Recalculate position size based on limit entry price (unified sizing)
          const limitSizingResult = computePositionSize(
            {
              balance,
              riskPercent: pairRiskPercent,
              entryPrice: limitEntry.price,
              stopLoss: limitSL,
              symbol: pair,
              method: (pairConfig as any).positionSizingMethod || "percent_risk",
              fixedLotSize: (pairConfig as any).fixedLotSize,
              atrValue: atrForConsumers,
              atrVolatilityMultiplier: (pairConfig as any).atrVolatilityMultiplier,
              rateMap,
              commissionPerLot: avgCommissionPerLot,
            },
            undefined, // No portfolio context — Gates handle this
            volCtx,
            propFirmCtx,
          );
          let limitSize = limitSizingResult.lots;
          // Apply signal source size multiplier to limit orders too
          if ((detail as any).signalSource !== "unified") {
            limitSize = Math.round(limitSize * 0.5 * 100) / 100;
            if (limitSize < 0.01) limitSize = 0.01;
          }
          // Step 9: under fill_time sizing the order carries a PLANNED size at
          // the limit price (one rule, no 0.5× cut); the fill re-sizes it.
          let plannedSizing: ReturnType<typeof fillTimeSize> | null = null;
          if (simp.sizingMode === "fill_time") {
            plannedSizing = fillTimeSize({
              balance, riskPercent: simp.riskPercent, fillPrice: limitEntry.price, stop: limitSL,
              symbol: pair, rateMap, commissionPerLot: avgCommissionPerLot, maxLotsPerTrade: simp.maxLotsPerTrade,
            });
            if (plannedSizing.ok) limitSize = plannedSizing.lots;
            (detail as any).plannedSizing = plannedSizing;
          }

          // ── Replace stale pending: expire any existing pending order for same symbol+direction ──
          // Market evolves — a new setup for the same symbol/direction is a different trade idea
          // with different entry zone and SL/TP. Expire the old one and insert fresh.
          const { data: stalePendingAll } = await supabase.from("pending_orders")
            .select("order_id, entry_price, signal_id, entry_zone_type")
            .eq("user_id", userId).eq("bot_id", BOT_ID)
            .eq("symbol", pair).eq("direction", analysis.direction)
            .eq("status", "pending");
          // Breaker Live orders are their own trade idea with their own lifecycle: never refreshed or superseded here.
          const stalePending = (stalePendingAll ?? []).filter((o: any) => !isBreakerOrder(o) && !isMyLevelsOrder(o));
          // Measured 2026-09-06 over 60 days: 400 of 645 cancellations were
          // "superseded", and 309 of those 400 replaced the order at the
          // IDENTICAL entry price. Average movement on the rest was under a
          // pip on FX. So the dominant case is a setup being re-detected
          // unchanged, and the order being torn down and rebuilt for nothing —
          // a new order_id, a reset confirmation_attempts, and 400 rows of
          // "cancelled" that make the log look like the bot keeps changing its
          // mind.
          //
          // When the level has not moved, refresh the existing order in place
          // instead. expires_at is NOT extended (see below): the order keeps the
          // fixed ROUTE2_TTL_MINUTES window from its first placement.
          // Step 16-C: same level within ROUTE2_SAME_LEVEL_TOLERANCE_PIPS, compared
          // in pip space. Exact float equality turned representation noise
          // (0.8029075 vs 0.8029074999999999) into a supersede: 14 of 31.
          const { same: samePriceOrders, moved: movedOrders } =
            splitByLevel<any>(stalePending ?? [], limitEntry.price, spec.pipSize);
          if (samePriceOrders.length > 0) {
            // Refresh the RISK LEVELS too. The first version of this updated
            // expires_at/current_price only, so an order refreshed for hours kept the
            // stop, target and size computed on the scan that first armed it —
            // and could then fill against volatility that had moved on. The
            // entry price is unchanged by definition here (that is what makes
            // it a same-level refresh), so re-writing SL/TP/size is a strict
            // improvement over carrying stale ones.
            // expires_at is DELIBERATELY NOT REFRESHED.
            //
            // This used to reset it to now + TTL on every re-detection, so a
            // zone the scanner keeps seeing never expired. At a 60-minute TTL
            // that was a slow leak; at 8 hours it is an unbounded order. The
            // research also measured arrival from the FIRST detection, so a
            // fixed window is the only thing that matches what was validated.
            // Max practical lifetime is therefore exactly ROUTE2_TTL_MINUTES.
            await supabase.from("pending_orders").update({
              current_price: analysis.lastPrice,
              stop_loss: limitSL,
              take_profit: limitTP,
              size: limitSize,
            }).in("order_id", samePriceOrders.map((s: any) => s.order_id)).eq("user_id", userId);
            console.log(`[pending] ${pair} ${analysis.direction} — setup re-detected at the same level ${limitEntry.price}; refreshed ${samePriceOrders.length} order(s) in place instead of replacing`);
            // Same tracked setup: the decision links to its lifecycle identity.
            // The refresh itself is recorded as an event by the DB trigger; the
            // attribution plan (A–D) cannot change.
            cap.signal_id = samePriceOrders[0]?.signal_id ?? null;
          }
          // Superseded orders are cancelled INSIDE route2_place_order, in the
          // same transaction as the new order and its attribution, so the old
          // and new records link both ways. Fields written are unchanged.
          const supersede = movedOrders.map((s: any) => ({
            order_id: s.order_id as string,
            cancel_reason: `Superseded by new setup (entry ${limitEntry.price} vs old ${movedOrders[0].entry_price})`,
          }));

          // Refreshed in place — inserting as well would leave two live orders
          // at the same level for the same symbol and direction.
          if (samePriceOrders.length > 0) {
            (detail as any).pendingOrder = {
              action: "refreshed_in_place",
              orderIds: samePriceOrders.map((s: any) => s.order_id),
              price: limitEntry.price,
            };
            scanDetails.push(detail);
            continue;
          }

          // A pending order's decision is made HERE, at placement — not when it
          // later fills. The fill routes copy this rather than recomputing, so
          // the record describes the setup that was judged, not the market at
          // the moment of execution.
          const pendingFrozenDecision = buildFrozenDecision({
            route: "pending-order",
            balanceAtEntry: balance,
            riskPercent: pairRiskPercent,
            sizeLots: limitSize,
            entryPrice: limitEntry.price,
            stopAtEntry: limitSL,
            pipSize: spec.pipSize,
            slFloor: slFloorTrace,
            sizing: sizingProvenance,
            tradingStyle: config.tradingStyle?.mode ?? null,
            leg: (detail as any).unifiedZone?.impulse
              ? {
                  displacement: (detail as any).unifiedZone.impulse.displacement ?? null,
                  candleQuality: (detail as any).unifiedZone.impulse.candleQuality ?? null,
                  sequence: (detail as any).unifiedZone.impulse.sequence ?? null,
                }
              : null,
          });

          // ── Route 2 forward-validation telemetry ──
          // Observational. Written after the decision, read only by analysis.
          const r2SelTF = (detail as any).impulseZone?.selectedTF ?? null;
          const r2Series = r2SelTF === "5m" ? candles
            : r2SelTF === "15m" ? m15Candles
            : hourlyCandles;
          const r2ZoneFormed = izData?.bestZone
            ? locatePoiFormation(r2Series, izData.bestZone.type ?? null,
                Number(izData.bestZone.high), Number(izData.bestZone.low))
            : null;
          const r2Telem = buildRoute2OrderTelemetry({
            zoneId: izData?.bestZone
              ? route2ZoneId(pair, r2SelTF, analysis.direction,
                  Number(izData.bestZone.high), Number(izData.bestZone.low))
              : null,
            zoneTimeframe: r2SelTF,
            zoneCreatedAt: r2ZoneFormed,
            pendingCreatedAt: r2PlacedAt,
            entrySource: limitEntrySource,
            pendingEntryPrice: limitEntry.price,
            currentPriceAtCreation: analysis.lastPrice,
            h1Atr: r2H1Atr,
            distanceAtr: r2DistanceAtr,
            initialStopLoss: limitSL,
            initialTakeProfit: limitTP,
            // Step 15: the canonical stored-config hash (md5(config_json::text),
            // the change log's next_hash) — the same value the attribution row
            // carries. A missing hash never reaches an order: placement fails
            // closed on attribution first.
            configHash: String((config as any).__configVersion ?? ""),
            // The Route 1 arming condition minus the config flag, so the two
            // strata stay separable once Route 1 is switched off.
            wouldHaveBeenRoute1: priceIsAtValidatedZone && priceOnCorrectSide,
            // Zone Story: OBSERVATIONAL ONLY. Recorded here, never consulted.
            zoneStory: (detail as any).unifiedZone ?? null,
          });
          const route2OrderRow: Record<string, unknown> = {
            user_id: userId,
            bot_id: BOT_ID,
            order_id: pendingOrderId,
            ...r2Telem,
            symbol: pair,
            direction: analysis.direction,
            order_type: "limit",
            entry_price: limitEntry.price,
            frozen_strategy_context: pendingFrozenDecision,
            current_price: analysis.lastPrice,
            stop_loss: limitSL,
            take_profit: limitTP,
            size: limitSize,
            entry_zone_type: limitEntry.zoneType,
            entry_zone_low: limitEntry.zoneLow,
            entry_zone_high: limitEntry.zoneHigh,
            refined_zone_low: izData?.bestZone?.ltfRefined && izData.bestZone.refinedEntry != null && izData.bestZone.refinedSL != null
              ? Math.min(izData.bestZone.refinedEntry, izData.bestZone.refinedSL) : null,
            refined_zone_high: izData?.bestZone?.ltfRefined && izData.bestZone.refinedEntry != null && izData.bestZone.refinedSL != null
              ? Math.max(izData.bestZone.refinedEntry, izData.bestZone.refinedSL) : null,
            status: "pending",
            expiry_minutes: expiryMinutes,
            expires_at: expiresAt,
            signal_reason: JSON.stringify({ bot: BOT_ID, summary: analysis.summary, setupType: setupClassification.setupType, setupConfidence: setupClassification.confidence, entryTimeframe: pairConfig.entryTimeframe, originalSL: limitSL, originalTP: limitTP, exitFlags, factorScores: analysis.factors, regimeData: detail.regimeData || null, confluenceStacking: detail.confluenceStacking || null, sweepReclaim: detail.sweepReclaim || null, pullbackHealth: detail.pullbackHealth || null, structureIntel: detail.structureIntel || null, entityLifecycles: detail.analysis_snapshot?.entityLifecycles || null, gates: detail.gates || null, setupClassification: detail.setupClassification || null, fibLevels: detail.fibLevels || null, unifiedZone: (detail as any).unifiedZone || null, impulseZone: (detail as any).impulseZone || null, directionVerdict: (detail as any).directionVerdict || null, slFloor: slFloorTrace, legPd: (analysis as any).legPd ?? null, sizing: plannedSizing ? { mode: "fill_time_planned", ...plannedSizing } : sizingProvenance }),
            setup_type: setupClassification.setupType,
            setup_confidence: setupClassification.confidence,
            exit_flags: exitFlags,
            placed_at: r2PlacedAt,
            dry_run: dryRunActive,
            dry_run_context: dryRunActive ? {
              switches: simp,
              loggedOnlyWouldBlock: (detail as any).loggedOnlyGates ?? [],
              // Step 17-B: the logged-only TP gate's measurement (null unless it would have blocked)
              tpTooSmall: (detail as any).tpTooSmall ?? null,
              ictFVGGate: (detail as any).ictFVGGate ?? null,
              orderRR: (detail as any).orderRR ?? null,
              // Step 10: old (market-anchored) vs corrected (limit-anchored) stop,
              // floor, cap, distances — and the step 9 planned 0.5% size.
              route2Stop: (detail as any).route2Stop ?? null,
              plannedSizing: (detail as any).plannedSizing ?? null,
              unifiedDetected: (detail as any).unifiedDetected ?? null,
              unifiedComparison: (detail as any).unifiedComparison ?? null,
              // Would the pre-step-8 (legacy) rules have placed this order too?
              // (legacy config: R:R/reaction/news gating, ICT FVG "hard").
              legacyWouldAdmit: ((detail as any).loggedOnlyGates ?? []).length === 0
                && !((detail as any).ictFVGGate?.wouldBlock),
              // Legacy would have used Unified's entry/SL/size for this setup.
              legacyGeometryDiffers: !!(detail as any).unifiedDetected,
            } : null,
          };

          // ── Step 15: attribution (A–D), built here — the decision as judged ──
          // Immutable once written. New entries FAIL CLOSED: if the record
          // cannot be built, no order is placed and the decision log says why.
          const route2SignalId = crypto.randomUUID();
          const configVersion = (config as any).__configVersion as string | null;
          let route2Attribution: Record<string, unknown> | null = null;
          let attributionInvalid: string | null = null;
          if (!(typeof configVersion === "string" && /^[0-9a-f]{32}$/.test(configVersion))) {
            attributionInvalid = `canonical config hash unavailable (${configVersion === null ? "null" : "invalid"})`;
          } else {
            try {
              const pfDecision = propFirmGateResult.decision;
              const attrCaps = resolvePositionCaps((pairConfig as any).__rawConfigJson, "placement", pairConfig);
              route2Attribution = buildAttribution({
                signalId: route2SignalId, decisionId: cap.id as string, scanCycleId, userId, botId: BOT_ID,
                symbol: pair, direction: analysis.direction as "long" | "short", dryRun: dryRunActive,
                decisionAt: r2PlacedAt, configVersion, strategyVersion: String((r2Telem as any).strategy_version ?? "unknown"),
                switches: simp, legacyRiskPercent: pairConfig.riskPerTrade,
                management: { breakEvenEnabled: pairConfig.breakEvenEnabled, trailingStopEnabled: pairConfig.trailingStopEnabled,
                  partialTPEnabled: pairConfig.partialTPEnabled, maxHoldEnabled: pairConfig.maxHoldEnabled, maxHoldHours: pairConfig.maxHoldHours },
                caps: attrCaps, impulseSlCapMultiplier: pairConfig.impulseSlCapMultiplier,
                riskProfileVersion: propFirmGateResult.enabled ? (propFirmGateResult.profileVersion ?? null) : null,
                entrySource: limitEntrySource, izGateMode,
                gamePlanEnabled: (config as any).gamePlanEnabled !== false,
                gamePlanContext: (pairConfig as any)._gamePlanContext ?? null,
                directionVerdict: (detail as any).directionVerdict ?? null,
                impulse: izData ? { hasZone: !!izData.hasZone, selectedTF: izData.selectedTF ?? null, impulse: izData.impulse ?? null, bestZone: izData.bestZone ?? null } : null,
                obFvgZone: limitEntrySource === "legacy" ? { type: limitEntry.zoneType, low: limitEntry.zoneLow, high: limitEntry.zoneHigh } : null,
                unifiedDetected: (detail as any).unifiedDetected ?? null,
                unifiedComparison: (detail as any).unifiedComparison ?? null,
                factors: analysis.factors ?? null,
                gates: gates as any, ictFvgGate: (detail as any).ictFVGGate ?? null, orderRR: (detail as any).orderRR ?? null,
                loggedOnlyWouldBlock: (detail as any).loggedOnlyGates ?? [],
                tpSmallGate: (detail as any).tpTooSmall ?? null,
                riskGate: propFirmGateResult.enabled ? {
                  enabled: true, allowed: propFirmGateResult.allowed, reason: propFirmGateResult.reason,
                  severity: pfDecision?.severity ?? null, trading_day: propFirmGateResult.tradingDay ?? null,
                  day_start_balance: pfDecision?.dayStartBalance ?? null, equity: pfDecision?.equity ?? null,
                  daily_loss_usd: pfDecision?.dailyLossUsd ?? null, thresholds: pfDecision?.thresholds ?? null,
                } : { enabled: false, allowed: true, reason: "no active risk profile" },
                zoneId: (r2Telem as any).zone_id ?? null, entryDepth: (pairConfig as any).zoneEntryDepth ?? null,
                limitPrice: limitEntry.price, stopPrice: limitSL, targetPrice: limitTP, pipSize: spec.pipSize,
                route2Stop: (detail as any).route2Stop ?? null, plannedSizing: (detail as any).plannedSizing ?? null,
                balance, expiresAt,
              });
            } catch (attrErr: any) {
              attributionInvalid = `build failed: ${attrErr?.message ?? attrErr}`;
              route2Attribution = null;
            }
          }
          if (attributionInvalid || !route2Attribution) {
            const why = attributionInvalid ?? "no attribution record";
            console.error(`[attribution] ${pair} ${analysis.direction}: ATTRIBUTION_INVALID — order NOT placed: ${why}`);
            detail.status = "attribution_invalid";
            (detail as any).attributionOutcome = "ATTRIBUTION_INVALID";
            detail.error = why;
            detail.skipReason = `Order not placed: attribution invalid (${why})`;
            scanDetails.push(detail);
            continue;
          }

          // The order and its attribution carry the exact same config hash.
          route2OrderRow.config_hash = configVersion;
          const placement = await placeRoute2Order(supabase, { attribution: route2Attribution, order: route2OrderRow, supersede });
          if (placement.superseded.length > 0) {
            console.log(`[pending] Expired ${placement.superseded.length} stale pending order(s) for ${pair} ${analysis.direction} — superseded, level moved`);
          }
          if (placement.outcome === "attribution_write_failed") {
            const msg = placement.error ?? "unknown";
            console.error(`[attribution] ${pair} ${analysis.direction}: ATTRIBUTION_WRITE_FAILED — order NOT placed: ${msg}`);
            detail.status = "attribution_write_failed";
            (detail as any).attributionOutcome = "ATTRIBUTION_WRITE_FAILED";
            detail.error = msg;
            detail.skipReason = `Order not placed: attribution write failed (${msg})`;
            scanDetails.push(detail);
            continue;
          }
          if (placement.outcome !== "placed") {
            const msg = placement.error ?? "unknown";
            console.error(`[pending] INSERT failed for ${pair}: ${msg}`);
            detail.status = "zone_setup_insert_failed";
            detail.error = msg;
            (detail as any).placementCode = placement.code;
            detail.skipReason = placement.outcome === "duplicate"
              ? "Zone setup already active (see Zone Setups panel)"
              : `Zone setup insert failed: ${msg}`;
            // A re-detection of the setup already being tracked keeps ITS identity.
            if (placement.outcome === "duplicate") cap.signal_id = placement.existingSignalId ?? null;
            scanDetails.push(detail);
            continue;
          }
          cap.signal_id = placement.signalId;
          (detail as any).signalId = placement.signalId;

          pendingPlaced++;
          detail.status = dryRunActive ? "dry_run_setup_active" : "zone_setup_active";
          detail.limitOrder = {
            orderId: pendingOrderId,
            entryPrice: limitEntry.price,
            zoneType: limitEntry.zoneType,
            zoneLow: limitEntry.zoneLow,
            zoneHigh: limitEntry.zoneHigh,
            expiresAt,
            currentPrice: analysis.lastPrice,
            distancePips: (Math.abs(analysis.lastPrice - limitEntry.price) / (SPECS[pair] || SPECS["EUR/USD"]).pipSize).toFixed(1),
          };
          detail.size = limitSize;
          detail.entryPrice = limitEntry.price;
          detail.stopLoss = limitSL;
          detail.takeProfit = limitTP;

          // Telegram notification for zone setup activation
          if (telegramChatIds.length > 0 && shouldNotify("zone_setup_active")) {
            const emoji = analysis.direction === "long" ? "🟢" : "🔴";
            const mode = account.execution_mode === "live" ? "LIVE" : "PAPER";
            const msg = `${emoji} <b>${mode} Zone Setup ACTIVE</b>

` +
              `<b>Symbol:</b> ${pair}
` +
              `<b>Direction:</b> ${analysis.direction.toUpperCase()}
` +
              `<b>Zone Trigger:</b> ${limitEntry.price.toFixed(5)} (${limitEntry.zoneType} zone)
` +
              `<b>Current Price:</b> ${analysis.lastPrice}
` +
              `<b>Size:</b> ${limitSize} lots
` +
              `<b>SL:</b> ${limitSL}
` +
              `<b>TP:</b> ${limitTP}
` +
              `<b>Confirmation:</b> ${unifiedZoneData?.confirmation ? `${unifiedZoneData.confirmation.type.replace(/_/g, " ")}${unifiedZoneData.confirmation.entryReady ? " \u2713" : " (pending)"} — ${unifiedZoneData.confirmation.detail}` : "Waiting for 5m CHoCH at zone"}
` +
              `<b>Expires:</b> ${expiryMinutes}min`;
            await Promise.all(telegramChatIds.map(async (chatId: string) => {
              try {
                await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/telegram-notify`, {
                  method: "POST",
                  headers: { "Content-Type": "application/json", Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}` },
                  body: JSON.stringify({ chat_id: chatId, message: msg }),
                });
              } catch (e: any) { console.warn(`Telegram notify failed [${chatId}]:`, e?.message); }
            }));
          }

          scanDetails.push(detail);
          continue; // Skip the market order path below
        }

        // Place position (market order)
        // Two scenarios reach here:
        // 1. marketFillAtZone=true + price IS at validated impulse zone (primary path)
        // 2. Limit orders disabled and no zone entry found (legacy fallback)
        // Market orders ALWAYS fill at current price (analysis.lastPrice).
        const marketEntryPrice = analysis.lastPrice;
        // What the position will actually carry, after every override. If this
        // disagrees with slFloor.effectiveMinSlPips the violation is provable
        // rather than inferred, and the overrides that ran are already recorded
        // alongside it in the same detail object.
        (detail as any).slAtEntry = {
          entry: marketEntryPrice,
          sl,
          tp,
          slPips: Math.abs(marketEntryPrice - sl) / spec.pipSize,
          floorPips: (detail as any).slFloor?.effectiveMinSlPips ?? null,
          belowFloor: Math.abs(marketEntryPrice - sl) / spec.pipSize
            < (((detail as any).slFloor?.effectiveMinSlPips ?? 0) - 0.01),
        };
        if (useMarketFillAtZone) {
          console.log(`[scan ${scanCycleId}] 🎯 ${pair}: MARKET FILL AT ZONE — price ${marketEntryPrice.toFixed(5)} is at validated impulse zone [${izData?.bestZone?.low?.toFixed(5)}-${izData?.bestZone?.high?.toFixed(5)}]. No CHoCH wait.`);
        }
        // SL sanity guard: reject if current price is already past the SL
        // (e.g., for shorts: if price > SL, the trade is already a loser at entry)
        const slSanityFailed = analysis.direction === "long"
          ? marketEntryPrice <= sl  // For longs, entry below SL makes no sense
          : marketEntryPrice >= sl; // For shorts, entry above SL makes no sense
        if (slSanityFailed) {
          detail.status = "skipped_sl_sanity";
          detail.skipReason = `Market entry ${marketEntryPrice} already past SL ${sl} for ${analysis.direction} — trade would be instant loss`;
          console.log(`[scan ${scanCycleId}] ⛔ ${pair}: SL SANITY FAILED — entry ${marketEntryPrice} vs SL ${sl} (${analysis.direction}). Skipping.`);
          scanDetails.push(detail);
          continue;
        }
        // Close on Reverse: close existing opposite-direction positions for this symbol.
        // MOVED here (from before the pending-order branch) so this only fires when the
        // new signal is actually about to open a live market position — never on signals
        // that get queued as pending limit orders which may never trigger.
        if (pairConfig.closeOnReverse) {
          const oppositeDir = analysis.direction === "long" ? "short" : "long";
          const oppositePositions = openPosArr.filter((p: any) => p.symbol === pair && p.direction === oppositeDir && p.position_status === "open");
          for (const opp of oppositePositions) {
            const oppEntry = parseFloat(opp.entry_price);
            const oppSize = parseFloat(opp.size);
            const oppSpec = SPECS[pair] || SPECS["EUR/USD"];
            const oppDiff = opp.direction === "long" ? analysis.lastPrice - oppEntry : oppEntry - analysis.lastPrice;
            const oppQuoteToUSD = getQuoteToUSDRate(pair, rateMap);
            const oppPnl = oppDiff * oppSpec.lotUnits * oppSize * oppQuoteToUSD;
            const oppPnlPips = oppDiff / oppSpec.pipSize;

            // One transaction: history, ledger, balance, position delete. This
            // path deleted without a claim and credited unconditionally, so a
            // breach close of the same position in the same moment credited
            // twice. A second settlement now books nothing.
            const oppSettlement = await settlePaperPosition(supabase, {
              positionRowId: opp.id, userId, botId: BOT_ID, source: "scanner_reverse_signal",
              history: {
                // Immutable entry block + provenance. This path archived without
                // it, so a Route 2 trade closed on a reverse signal lost its
                // strategy version, route and pending-order link.
                ...carryToHistory(opp as Record<string, unknown>, {
                  exitPrice: analysis.lastPrice, direction: opp.direction as "long" | "short",
                }),
                order_id: opp.order_id || orderId,
                symbol: pair, direction: opp.direction, size: opp.size,
                entry_price: opp.entry_price, exit_price: analysis.lastPrice.toString(),
                open_time: opp.open_time || nowStr, closed_at: nowStr,
                close_reason: "reverse_signal",
                pnl: oppPnl.toFixed(2), pnl_pips: oppPnlPips.toFixed(1),
              },
            });
            if (oppSettlement.outcome !== "settled") {
              const msg = `[close] reverse_signal ${pair} ${opp.position_id} — ${describeSettlementMiss(oppSettlement)}`;
              if (oppSettlement.outcome === "failed") console.error(msg); else console.log(msg);
              continue;
            }
            if (oppSettlement.balance !== null) {
              account.balance = oppSettlement.balance.toFixed(2);
              account.peak_balance = Math.max(oppSettlement.balance, parseFloat(account.peak_balance || "0")).toFixed(2);
            }

            // Audit log entry for the reverse-signal close
            const oppMirroredIds: string[] = Array.isArray(opp.mirrored_connection_ids) ? opp.mirrored_connection_ids : [];
            console.log("[close]", JSON.stringify({
              position_id: opp.position_id, symbol: pair, direction: opp.direction,
              broker_connection_ids: oppMirroredIds, pnl: oppPnl, exit_price: analysis.lastPrice,
              close_reason: "reverse_signal", close_source: "scanner", scan_cycle_id: scanCycleId,
            }));
            try {
              const auditRows = (oppMirroredIds.length > 0 ? oppMirroredIds : [null]).map((cid: string | null) => ({
                user_id: userId, position_id: opp.position_id, symbol: pair,
                broker_connection_id: cid, close_reason: "reverse_signal", close_source: "scanner",
                pnl: oppPnl.toFixed(2), exit_price: analysis.lastPrice.toString(),
                scan_cycle_id: scanCycleId,
                detail_json: { triggered_by_new_signal: positionId, new_direction: analysis.direction, opp_direction: opp.direction },
              }));
              await supabase.from("close_audit_log").insert(auditRows);
            } catch (e: any) {
              console.warn(`[close] audit insert failed for reverse ${opp.position_id}: ${e?.message}`);
            }

            // Mirror close ONLY to the broker connections this position was actually mirrored to.
            if (account.execution_mode === "live" && oppMirroredIds.length > 0) {
              const { data: closeConns } = await supabase.from("broker_connections")
                .select("*").eq("user_id", userId).in("broker_type", ["metaapi", "oanda"])
                .eq("is_active", true).in("id", oppMirroredIds);
              if (closeConns && closeConns.length > 0) {
                for (const conn of closeConns) {
                  try {
                    let authToken = conn.api_key;
                    let metaAccountId = conn.account_id;
                    if (metaAccountId.startsWith("eyJ") && /^[0-9a-f-]{36}$/.test(authToken)) {
                      authToken = conn.account_id;
                      metaAccountId = conn.api_key;
                    }
                    const { res: posRes, body: posBody } = await metaFetch(metaAccountId, authToken, (base) => `${base}/positions`);
                    if (!posRes.ok) { console.warn(`Reverse close [${conn.display_name}]: positions fetch failed ${posRes.status}`); continue; }
                    const brokerPositions: any[] = JSON.parse(posBody);
                    const commentTag = `paper:${opp.position_id}`;
                    const shortTag = commentTag.slice(0, 28);
                    const brokerPos = brokerPositions.find((p: any) =>
                      p.comment && (p.comment.includes(commentTag) || p.comment.startsWith(shortTag))
                    );
                    if (!brokerPos) {
                      console.log(`Reverse close [${conn.display_name}]: no matching comment-tagged position for paper:${opp.position_id} — skipping (no symbol fallback to avoid closing unrelated trades)`);
                      continue;
                    }
                    const { res: closeRes } = await metaFetch(metaAccountId, authToken, (base) => `${base}/trade`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ actionType: "POSITION_CLOSE_ID", positionId: brokerPos.id }) });
                    console.log(`Reverse close [${conn.display_name}]: ${closeRes.ok ? "closed" : "failed " + closeRes.status} paper:${opp.position_id}`);
                  } catch (e: any) {
                    console.warn(`Reverse close [${conn.display_name}] error: ${e?.message}`);
                  }
                }
              }
            } else if (account.execution_mode === "live") {
              console.log(`Reverse close: paper:${opp.position_id} had no mirrored_connection_ids — skipping broker fan-out`);
            }
          }
          // Remove closed opposite positions from the in-memory array so subsequent
          // gate checks in this scan cycle don't over-count.
          const closedIds = new Set(oppositePositions.map((p: any) => p.position_id));
          openPosArr = openPosArr.filter((p: any) => !closedIds.has(p.position_id));
        }
        // The decision, frozen. stop_loss below will be overwritten by trailing;
        // this keeps what was actually placed. See docs/FROZEN_DECISION_RECORD.md.
        const frozenDecision = buildFrozenDecision({
          route: "market-entry",
          balanceAtEntry: balance,
          riskPercent: pairRiskPercent,
          sizeLots: size,
          entryPrice: marketEntryPrice,
          stopAtEntry: sl,
          pipSize: spec.pipSize,
          slFloor: slFloorTrace,
          sizing: sizingProvenance,
          tradingStyle: config.tradingStyle?.mode ?? null,
          leg: (detail as any).unifiedZone?.impulse
            ? {
                displacement: (detail as any).unifiedZone.impulse.displacement ?? null,
                candleQuality: (detail as any).unifiedZone.impulse.candleQuality ?? null,
                sequence: (detail as any).unifiedZone.impulse.sequence ?? null,
              }
            : null,
        });

        // TELEMETRY ONLY — written after the decision, read only by analysis.
        // `sl`/`tp` are captured here because management mutates the live
        // columns and the archive's copy of stop_loss is the stop at close.
        const r1Telemetry = buildEntryTelemetry({
          route: "route1_market",
          direction: analysis.direction as "long" | "short",
          entryPrice: marketEntryPrice,
          entryStopLoss: sl,
          entryTakeProfit: tp ?? null,
          entryTime: nowStr,
          strategyBarTime: candles[candles.length - 1]?.datetime ?? null,
          pipSize: spec.pipSize,
          tradingStyle: resolvedStyle,
          zoneTimeframe: (detail as any).unifiedZone?.selectedTF ?? null,
          configSnapshot: entryConfigSnapshot(pairConfig as Record<string, unknown>),
          decisionSnapshot: entryDecisionSnapshot({
            zoneScore: (detail as any).impulseZone?.bestZone?.totalScore ?? null,
            directionVerdict: (detail as any).directionVerdict?.verdict ?? null,
            directionConfidence: (detail as any).directionVerdict?.confidence ?? null,
            zoneTimeframe: (detail as any).unifiedZone?.selectedTF ?? null,
            zoneHigh: (detail as any).impulseZone?.bestZone?.high ?? null,
            zoneLow: (detail as any).impulseZone?.bestZone?.low ?? null,
            zoneType: (detail as any).unifiedZone?.zone?.type ?? null,
            impulseDirection: (detail as any).unifiedZone?.impulse?.direction ?? null,
            displacementCandles: (detail as any).unifiedZone?.impulse?.displacement?.displacementCandles ?? null,
            priceAtZoneStrict: (detail as any).impulseZone?.bestZone?.priceAtZoneStrict ?? null,
            sideOk: (detail as any).impulseZone?.bestZone?.sideOk ?? null,
            signalSource: (detail as any).signalSource ?? null,
          }),
        });
        // ── Attribution for the market entry — TRACKING ONLY, never blocks the trade ──
        // Route 2 orders get their trade_attribution row from route2_place_order and its
        // triggers; market entries never had one, so their trades had no signal_id and no
        // intended risk. Same builder, the market route, and the fill section written at
        // once (a market entry fills when decided). Unlike Route 2 this fails OPEN: if the
        // row cannot be built or written, the position still opens, unattributed, as before.
        let marketSignalId: string | null = null;
        {
          const mConfigVersion = (config as any).__configVersion as string | null;
          if (typeof mConfigVersion === "string" && /^[0-9a-f]{32}$/.test(mConfigVersion)) {
            try {
              const sid = crypto.randomUUID();
              const mEntrySource = (detail as any).signalSource === "unified" ? "unified"
                : izData?.bestZone?.refinedEntry ? "refinedEntry" : "zoneMid";
              const mAttribution = {
                ...buildAttribution({
                  signalId: sid, decisionId: cap.id as string, scanCycleId, userId, botId: BOT_ID,
                  symbol: pair, direction: analysis.direction as "long" | "short", dryRun: dryRunActive,
                  decisionAt: nowStr, strategyBarTime: candles[candles.length - 1]?.datetime ?? null,
                  configVersion: mConfigVersion, strategyVersion: String((r1Telemetry as any).strategy_version ?? "unknown"),
                  switches: simp, legacyRiskPercent: pairConfig.riskPerTrade,
                  management: { breakEvenEnabled: pairConfig.breakEvenEnabled, trailingStopEnabled: pairConfig.trailingStopEnabled,
                    partialTPEnabled: pairConfig.partialTPEnabled, maxHoldEnabled: pairConfig.maxHoldEnabled, maxHoldHours: pairConfig.maxHoldHours },
                  caps: resolvePositionCaps((pairConfig as any).__rawConfigJson, "placement", pairConfig),
                  impulseSlCapMultiplier: pairConfig.impulseSlCapMultiplier,
                  riskProfileVersion: propFirmGateResult.enabled ? (propFirmGateResult.profileVersion ?? null) : null,
                  entrySource: mEntrySource as never, izGateMode,
                  gamePlanEnabled: (config as any).gamePlanEnabled !== false,
                  gamePlanContext: (pairConfig as any)._gamePlanContext ?? null,
                  directionVerdict: (detail as any).directionVerdict ?? null,
                  impulse: izData ? { hasZone: !!izData.hasZone, selectedTF: izData.selectedTF ?? null, impulse: izData.impulse ?? null, bestZone: izData.bestZone ?? null } : null,
                  unifiedDetected: (detail as any).unifiedDetected ?? null,
                  unifiedComparison: (detail as any).unifiedComparison ?? null,
                  factors: analysis.factors ?? null,
                  gates: gates as any, ictFvgGate: (detail as any).ictFVGGate ?? null, orderRR: (detail as any).orderRR ?? null,
                  loggedOnlyWouldBlock: (detail as any).loggedOnlyGates ?? [],
                  tpSmallGate: (detail as any).tpTooSmall ?? null,
                  riskGate: propFirmGateResult.enabled
                    ? { enabled: true, allowed: propFirmGateResult.allowed, reason: propFirmGateResult.reason }
                    : { enabled: false, allowed: true, reason: "no active risk profile" },
                  limitPrice: marketEntryPrice, stopPrice: sl, targetPrice: tp, pipSize: spec.pipSize,
                  balance, expiresAt: null,
                  route: useMarketFillAtZone ? "market_fill_at_zone" : "route1_market",
                }),
                ...marketFillSection({
                  dryRun: dryRunActive, filledAt: nowStr, fillPrice: marketEntryPrice, stop: sl, target: tp ?? null,
                  pipSize: spec.pipSize, lots: size, riskUsd: (frozenDecision as any).risk?.riskDollars ?? null,
                  riskPercent: pairRiskPercent ?? null, positionId,
                }),
              };
              const { error: mAttrErr } = await supabase.from("trade_attribution").insert(mAttribution);
              if (mAttrErr) console.warn(`[attribution] ${pair} market entry — not attributed: ${mAttrErr.message}`);
              else { marketSignalId = sid; cap.signal_id = sid; }
            } catch (e: any) {
              console.warn(`[attribution] ${pair} market entry — build failed, not attributed: ${e?.message ?? e}`);
            }
          } else {
            console.warn(`[attribution] ${pair} market entry — canonical config hash unavailable, not attributed`);
          }
        }
        await supabase.from("paper_positions").insert({
          user_id: userId,
          position_id: positionId,
          symbol: pair,
          direction: analysis.direction,
          size: size.toString(),
          entry_price: marketEntryPrice.toString(),
          ...r1Telemetry,
          signal_id: marketSignalId,   // after the spread so telemetry can never overwrite it
          frozen_strategy_context: frozenDecision,
          current_price: analysis.lastPrice.toString(),
          stop_loss: sl.toString(),
          take_profit: tp.toString(),
          open_time: nowStr,
          signal_reason: JSON.stringify({ bot: BOT_ID, summary: analysis.summary, setupType: setupClassification.setupType, setupConfidence: setupClassification.confidence, setupRationale: setupClassification.rationale, entryTimeframe: pairConfig.entryTimeframe, originalSL: sl, originalTP: tp, exitFlags, spreadFilter: { enabled: pairConfig.spreadFilterEnabled, maxPips: pairConfig.maxSpreadPips }, newsFilter: { enabled: pairConfig.newsFilterEnabled, pauseMinutes: pairConfig.newsFilterPauseMinutes }, fotsi: analysis.fotsiAlignment ? { base: analysis.fotsiAlignment.baseTSI, quote: analysis.fotsiAlignment.quoteTSI, spread: analysis.fotsiAlignment.spread, score: analysis.fotsiAlignment.score, label: analysis.fotsiAlignment.label } : null, factorScores: analysis.factors, regimeData: detail.regimeData || null, confluenceStacking: detail.confluenceStacking || null, sweepReclaim: detail.sweepReclaim || null, pullbackHealth: detail.pullbackHealth || null, structureIntel: detail.structureIntel || null, entityLifecycles: detail.analysis_snapshot?.entityLifecycles || null, gates: detail.gates || null, setupClassification: detail.setupClassification || null, fibLevels: detail.fibLevels || null, unifiedZone: (detail as any).unifiedZone || null, impulseZone: (detail as any).impulseZone || null, directionVerdict: (detail as any).directionVerdict || null, slFloor: slFloorTrace, legPd: (analysis as any).legPd ?? null, sizing: sizingProvenance }),
          order_id: orderId,
          position_status: "open",
          bot_id: BOT_ID,
        });

        // Store trade reasoning
        await supabase.from("trade_reasonings").insert({
          user_id: userId,
          position_id: positionId,
          symbol: pair,
          direction: analysis.direction,
          confluence_score: 0, // placeholder: NOT NULL legacy column — the confluence score no longer exists
          summary: `[${setupClassification.setupType.toUpperCase()}] ${analysis.summary}`,
          bias: analysis.bias,
          session: analysis.session.name,
          timeframe: pairConfig.entryTimeframe,
          factors_json: analysis.factors,
          // How forcefully the impulse leg moved. Kept out of factors_json
          // because that column is an array and bot-weekly-advisor iterates it.
          // Joins to paper_trade_history on position_id, so trades can be
          // grouped by leg quality after the fact.
          leg_displacement: (detail as any).unifiedZone?.impulse?.displacement ?? null,
        });

        tradesPlaced++;
        detail.status = useMarketFillAtZone ? "trade_placed_at_zone" : "trade_placed";
        if (useMarketFillAtZone) {
          detail.entryMethod = "market_fill_at_zone";
          detail.zoneConfirmation = "zone_touch_is_confirmation";
          detail.impulseZoneEntry = { zoneLow: izData?.bestZone?.low, zoneHigh: izData?.bestZone?.high, zoneType: izData?.bestZone?.type, refinedEntry: izData?.bestZone?.refinedEntry };
        }
        detail.size = size;
        detail.entryPrice = marketEntryPrice;
        detail.stopLoss = sl;
        detail.takeProfit = tp;
        detail.positionId = positionId;
                detail.exitFlags = exitFlags;
        // Send Telegram notification to all configured chat IDs
        if (telegramChatIds.length > 0 && shouldNotify("trade_opened")) {
          const emoji = analysis.direction === "long" ? "🟢" : "🔴";
          const mode = account.execution_mode === "live" ? "LIVE" : "PAPER";
          const msg = `${emoji} <b>${mode} Trade Opened</b>\n\n` +
            `<b>Symbol:</b> ${pair}\n` +
            `<b>Direction:</b> ${analysis.direction.toUpperCase()}\n` +
            `<b>Size:</b> ${size} lots\n` +
            `<b>Entry:</b> ${analysis.lastPrice}\n` +
            `<b>SL:</b> ${sl}\n` +
            `<b>TP:</b> ${tp}\n` +
            `<b>Session:</b> ${analysis.session.name}\n` +
            `<b>Setup:</b> ${setupClassification.setupType.toUpperCase()} (${(setupClassification.confidence * 100).toFixed(0)}% conf)\n` +
            `<b>Summary:</b> ${analysis.summary || "—"}` +
            (useMarketFillAtZone ? `\n\n🎯 <b>Market Fill at Zone</b>\n<b>Zone:</b> ${izData?.bestZone?.type || "IZ"} [${izData?.bestZone?.low?.toFixed(5)} \u2013 ${izData?.bestZone?.high?.toFixed(5)}]${izData?.bestZone?.priceInsideZone ? " (inside)" : ` (${izData?.bestZone?.distancePips?.toFixed(1) ?? "?"}p from edge)`}${izData?.bestZone?.refinedEntry ? `\n<b>Refined Entry:</b> ${izData.bestZone.refinedEntry.toFixed(5)}` : ""}` : "") +
            (unifiedZoneData?.confirmation ? `\n\n🎯 <b>Entry Confirmation</b>\n<b>Type:</b> ${unifiedZoneData.confirmation.type.replace(/_/g, " ")}${unifiedZoneData.confirmation.entryReady ? " ✓" : ""}\n<b>Detail:</b> ${unifiedZoneData.confirmation.detail}${unifiedZoneData.confirmation.score > 0 ? `\n<b>Score:</b> +${unifiedZoneData.confirmation.score.toFixed(1)}` : ""}` : "");
          await Promise.all(telegramChatIds.map(async (chatId) => {
            try {
              const notifyResp = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/telegram-notify`, {
                method: "POST",
                headers: { "Content-Type": "application/json", Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}` },
                body: JSON.stringify({ chat_id: chatId, message: msg }),
              });
              const notifyBody = await notifyResp.text();
              if (!notifyResp.ok) console.warn(`Telegram notify HTTP error [${chatId}]:`, notifyResp.status, notifyBody);
              else console.log(`Telegram notify sent OK [${chatId}]`);
            } catch (e: any) {
              console.warn(`Telegram notify failed [${chatId}]:`, e?.message);
            }
          }));
        }

        // Mirror to brokers only when the account is explicitly in live mode
        console.log(`Mirror check for ${pair}: execution_mode=${account.execution_mode}, positionId=${positionId}`);
        try {
          if (account.execution_mode === "live") {
            const { data: connections } = await supabase.from("broker_connections")
              .select("*").eq("user_id", userId).in("broker_type", ["metaapi", "oanda"]).eq("is_active", true);
            if (connections && connections.length > 0) {
              const mirrorResults: string[] = [];
              const mirroredConnIds: string[] = []; // Track which connections actually opened the trade — used at close time
              let brokerFillPrice: number | null = null; // Actual fill price from first successful broker execution
              for (const conn of connections) {
                let connHealth: BrokerHealth = brokerHealthMap[conn.id] || createInitialHealth(conn.id);
                try {
                  // ── Circuit Breaker: skip connections that have failed repeatedly ──
                  connHealth = brokerHealthMap[conn.id] || createInitialHealth(conn.id);
                  if (!isConnectionAvailable(connHealth)) {
                    mirrorResults.push(`${conn.display_name}: skipped (circuit-breaker open until ${connHealth.cooldownUntil})`);
                    continue;
                  }
                  if (conn.broker_type !== "metaapi") {
                    // ── Unified spread check for OANDA ──
                    const oandaSpread = await fetchBrokerSpread(conn, pair, pairConfig);
                    if (oandaSpread && !oandaSpread.passed) {
                      mirrorResults.push(`${conn.display_name}: skipped (spread ${oandaSpread.spreadPips.toFixed(1)} > ${oandaSpread.effectiveMax} max)`);
                      continue;
                    }
                    // Adjust SL/TP for spread (was missing for OANDA — broker-execute doesn't do it)
                    let oandaSL = sl;
                    let oandaTP = tp;
                    if (oandaSpread) {
                      const adj = adjustSLTPForSpread(sl, tp, analysis.direction, oandaSpread.halfSpreadPrice);
                      oandaSL = adj.brokerSL;
                      oandaTP = adj.brokerTP;
                      console.log(`OANDA SL/TP adjusted for spread [${conn.display_name}]: SL ${sl} → ${oandaSL}, TP ${tp} → ${oandaTP}`);
                    }
                    // Non-MetaAPI brokers (e.g. OANDA) are mirrored via the broker-execute function
                    const exRes = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/broker-execute`, {
                      method: "POST",
                      headers: {
                        "Content-Type": "application/json",
                        Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}`,
                      },
                      body: JSON.stringify({
                        action: "place_order",
                        connectionId: conn.id,
                        symbol: pair,
                        direction: analysis.direction,
                        size,
                        stopLoss: oandaSL,
                        takeProfit: oandaTP,
                        userId,
                      }),
                    });
                    const exBody = await exRes.text();
                    let parsedEx: any = null;
                    try { parsedEx = JSON.parse(exBody); } catch {}
                    if (exRes.ok && !(parsedEx?.error)) {
                      console.log(`Broker mirror [${conn.display_name}] (${conn.broker_type}): SUCCESS — ${exBody.slice(0, 300)}`);
                      mirrorResults.push(`${conn.display_name}: success`);
                      mirroredConnIds.push(conn.id);
                      // Circuit breaker: record success
                      brokerHealthMap[conn.id] = updateHealth(connHealth, { connectionId: conn.id, success: true, latencyMs: 0, isTransient: false });
                      // Auto-detect commission from OANDA fill response
                      try {
                        const fillTx = parsedEx?.orderFillTransaction || parsedEx?.data?.orderFillTransaction;
                        if (fillTx && fillTx.commission !== undefined) {
                          const fillComm = Math.abs(parseFloat(fillTx.commission || "0"));
                          const fillUnits = Math.abs(parseFloat(fillTx.units || fillTx.tradeOpened?.units || "0"));
                          if (fillUnits > 0 && fillComm > 0) {
                            const spec = SPECS[pair] || SPECS["EUR/USD"];
                            const commPerLot = fillComm / (fillUnits / spec.lotUnits); // per-side
                            console.log(`[commission auto-detect] OANDA [${conn.display_name}]: $${commPerLot.toFixed(3)}/lot/side from fill (comm=$${fillComm}, units=${fillUnits})`);
                            await supabase.from("broker_connections")
                              .update({ detected_commission_per_lot: commPerLot })
                              .eq("id", conn.id);
                          }
                        }
                        // Extract actual broker fill price from OANDA response
                        if (!brokerFillPrice && fillTx) {
                          const oandaFillPrice = parseFloat(fillTx.price || fillTx.tradeOpened?.price || "0");
                          if (oandaFillPrice > 0) {
                            brokerFillPrice = oandaFillPrice;
                            console.log(`[broker-fill-price] OANDA [${conn.display_name}]: fill price ${oandaFillPrice}`);
                          }
                        }
                      } catch (commErr: any) {
                        console.warn(`Commission auto-detect failed [${conn.display_name}]: ${commErr?.message}`);
                      }
                    } else {
                      const reason = parsedEx?.error || exBody.slice(0, 200);
                      console.warn(`Broker mirror [${conn.display_name}] (${conn.broker_type}) failed: ${reason}`);
                      mirrorResults.push(`${conn.display_name}: skipped — ${reason}`);
                      // Circuit breaker: record failure (transient if HTTP error, permanent if auth)
                      const isTransient = !reason.includes("auth") && !reason.includes("invalid");
                      brokerHealthMap[conn.id] = updateHealth(connHealth, { connectionId: conn.id, success: false, latencyMs: 0, error: reason, isTransient });
                    }
                    continue;
                  }
                  let authToken = conn.api_key;
                  let metaAccountId = conn.account_id;
                  if (metaAccountId.startsWith("eyJ") && /^[0-9a-f-]{36}$/.test(authToken)) {
                    authToken = conn.account_id;
                    metaAccountId = conn.api_key;
                  }
                  // Use region-failover metaFetch instead of hardcoded London URL
                   const brokerSymbol = resolveSymbol(pair, conn);

                   // ── Fetch per-broker account balance and recalc lot size ──
                   let brokerVolume = size;
                     try {
                       if (balanceCache[conn.id] === undefined) {
                         const { res: balRes, body: balBody } = await metaFetch(metaAccountId, authToken, (base) => `${base}/account-information`);
                         if (balRes.ok) {
                           const balData: any = JSON.parse(balBody);
                           balanceCache[conn.id] = parseFloat(balData.balance ?? balData.equity ?? "0");
                         } else {
                           const notConnected = /not connected to broker|region/i.test(balBody);
                           const reason = notConnected
                             ? "MetaAPI account not deployed/connected to broker"
                             : `balance fetch ${balRes.status}`;
                           console.warn(`Broker balance fetch failed [${conn.display_name}] ${balRes.status} — ${reason}`);
                           mirrorResults.push(`${conn.display_name}: skipped — ${reason}`);
                           continue;
                         }
                       }
                     const brokerBalance = balanceCache[conn.id];
                     if (!brokerBalance || brokerBalance <= 0) {
                       console.warn(`Broker [${conn.display_name}] balance is 0 — skipping mirror`);
                       mirrorResults.push(`${conn.display_name}: skipped (zero balance)`);
                       continue;
                     }
                     const cappedRisk = Math.min(pairRiskPercent, MAX_BROKER_RISK_PERCENT);
                     // Get per-connection commission: user-set takes priority, then auto-detected (per-side × 2 for round-trip)
                     const connUserComm = parseFloat(conn.commission_per_lot ?? "0");
                     const connDetectedComm = parseFloat(conn.detected_commission_per_lot ?? "0") * 2;
                     const connCommRT = connUserComm > 0 ? connUserComm : connDetectedComm;
                     // Unified sizing for broker mirror (volatility scaling applies)
                     const brokerSizingResult = computePositionSize(
                       {
                         balance: brokerBalance,
                         riskPercent: cappedRisk,
                         entryPrice: analysis.lastPrice,
                         stopLoss: sl,
                         symbol: pair,
                         method: (pairConfig as any).positionSizingMethod || "percent_risk",
                         fixedLotSize: (pairConfig as any).fixedLotSize,
                         atrValue: atrForConsumers,
                         atrVolatilityMultiplier: (pairConfig as any).atrVolatilityMultiplier,
                         rateMap,
                         commissionPerLot: connCommRT,
                       },
                       undefined, // No portfolio context for broker
                       volCtx,
                       undefined, // No prop firm context for broker (broker has own limits)
                     );
                     brokerVolume = brokerSizingResult.lots;
                     console.log(`[${conn.display_name} $${brokerBalance.toFixed(2)}] risk=${cappedRisk}% → size=${brokerVolume} (paper size was ${size})${brokerSizingResult.adjustments.length > 0 ? ` [${brokerSizingResult.adjustments.map(a => a.type).join(",")}]` : ""}`);
                   } catch (balErr: any) {
                     console.warn(`Broker balance error [${conn.display_name}]: ${balErr?.message} — skipping mirror`);
                     mirrorResults.push(`${conn.display_name}: skipped (balance error)`);
                     continue;
                   }

                   // ── Fetch live symbol specs from broker to clamp lot size ──
                   const specCacheKey = `${conn.id}:${brokerSymbol}`;
                   if (!specCache[specCacheKey]) {
                     try {
                       const { res: specRes, body: specBody } = await metaFetch(metaAccountId, authToken, (base) => `${base}/symbols/${encodeURIComponent(brokerSymbol)}/specification`);
                       if (specRes.ok) {
                         const specData: any = JSON.parse(specBody);
                         specCache[specCacheKey] = {
                           minVolume: specData.minVolume ?? 0.01,
                           maxVolume: specData.maxVolume ?? 100,
                           volumeStep: specData.volumeStep ?? 0.01,
                         };
                       }
                     } catch (e: any) {
                       console.warn(`Spec fetch failed for ${brokerSymbol} on [${conn.display_name}]: ${e?.message}`);
                     }
                   }
                   const brokerSpec = specCache[specCacheKey];
                   if (brokerSpec) {
                     const preClamp = brokerVolume;
                     brokerVolume = Math.max(brokerSpec.minVolume, Math.min(brokerSpec.maxVolume, brokerVolume));
                     brokerVolume = Math.round(brokerVolume / brokerSpec.volumeStep) * brokerSpec.volumeStep;
                     brokerVolume = parseFloat(brokerVolume.toFixed(6)); // avoid floating-point artifacts
                     console.log(`Broker specs [${conn.display_name}] ${brokerSymbol}: min=${brokerSpec.minVolume}, max=${brokerSpec.maxVolume}, step=${brokerSpec.volumeStep} → clamped ${preClamp} → ${brokerVolume}`);
                   }

                   // ── Unified spread check for MetaApi ──
                   const metaSpread = await fetchBrokerSpread(conn, pair, pairConfig, metaAccountId, authToken);
                   if (metaSpread && !metaSpread.passed) {
                     mirrorResults.push(`${conn.display_name}: skipped (spread ${metaSpread.spreadPips.toFixed(1)} > ${metaSpread.effectiveMax} max)`);
                     continue;
                   }

                   // Adjust SL/TP for broker spread using unified helper
                   let brokerSL = sl;
                   let brokerTP = tp;
                   if (metaSpread) {
                     const adj = adjustSLTPForSpread(sl, tp, analysis.direction, metaSpread.halfSpreadPrice);
                     brokerSL = adj.brokerSL;
                     brokerTP = adj.brokerTP;
                     console.log(`MetaApi SL/TP adjusted for spread [${conn.display_name}]: SL ${sl} → ${brokerSL}, TP ${tp} → ${brokerTP}`);
                   }

                   const mt5Body: any = {
                     actionType: analysis.direction === "long" ? "ORDER_TYPE_BUY" : "ORDER_TYPE_SELL",
                     symbol: brokerSymbol,
                     volume: brokerVolume,
                     comment: `paper:${positionId}`,
                   };
                   if (brokerSL) mt5Body.stopLoss = brokerSL;
                   if (brokerTP) mt5Body.takeProfit = brokerTP;
                   console.log(`Broker mirror [${conn.display_name}]: sending ${pair} → ${brokerSymbol} ${analysis.direction} ${brokerVolume} lots, SL=${brokerSL}, TP=${brokerTP}, spread=${metaSpread?.spreadPips?.toFixed(2) ?? "?"} pips`);
                   const { res: mt5Res, body: resBody } = await metaFetch(metaAccountId, authToken, (base) => `${base}/trade`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(mt5Body) });
                   if (mt5Res.ok) {
                     console.log(`Broker mirror [${conn.display_name}]: SUCCESS ${mt5Res.status} — ${resBody.slice(0, 500)}`);
                     try {
                       const parsed = JSON.parse(resBody);
                         if (parsed.stringCode && parsed.stringCode !== "TRADE_RETCODE_DONE" && parsed.stringCode !== "ERR_NO_ERROR") {
                           console.warn(`Broker mirror [${conn.display_name}]: trade rejected by broker — ${parsed.stringCode}: ${parsed.message || ""}`);
                           mirrorResults.push(`${conn.display_name}: rejected ${parsed.stringCode}`);
                           // Circuit breaker: broker rejection is NOT transient (won't open circuit)
                           brokerHealthMap[conn.id] = updateHealth(connHealth, { connectionId: conn.id, success: false, latencyMs: 0, error: parsed.stringCode, isTransient: false });
                        } else {
                          mirrorResults.push(`${conn.display_name}: success`);
                          mirroredConnIds.push(conn.id);
                          // Circuit breaker: record success
                          brokerHealthMap[conn.id] = updateHealth(connHealth, { connectionId: conn.id, success: true, latencyMs: 0, isTransient: false });
                          // Auto-detect commission from MetaApi trade response
                          try {
                            const orderId = parsed.orderId || parsed.positionId;
                            if (orderId) {
                              // Fetch the deal associated with this order to get commission + fill price
                              const { res: dealRes, body: dealBody } = await metaFetch(metaAccountId, authToken, (base) => `${base}/history-deals/position/${orderId}`);
                              if (dealRes.ok) {
                                const deals = JSON.parse(dealBody);
                                const dealArr = Array.isArray(deals) ? deals : [];
                                for (const deal of dealArr) {
                                  // Extract actual fill price from deal (first deal with price is the entry)
                                  if (!brokerFillPrice && deal.price != null) {
                                    const metaFillPrice = parseFloat(deal.price);
                                    if (metaFillPrice > 0) {
                                      brokerFillPrice = metaFillPrice;
                                      console.log(`[broker-fill-price] MetaApi [${conn.display_name}]: fill price ${metaFillPrice}`);
                                    }
                                  }
                                  if (deal.commission !== undefined && deal.volume > 0) {
                                    const dealComm = Math.abs(parseFloat(deal.commission || "0"));
                                    const dealVol = parseFloat(deal.volume || "0");
                                    if (dealComm > 0 && dealVol > 0) {
                                      const commPerLot = dealComm / dealVol; // per-side per lot
                                      console.log(`[commission auto-detect] MetaApi [${conn.display_name}]: $${commPerLot.toFixed(3)}/lot/side from deal (comm=$${dealComm}, vol=${dealVol})`);
                                      await supabase.from("broker_connections")
                                        .update({ detected_commission_per_lot: commPerLot })
                                        .eq("id", conn.id);
                                      break;
                                    }
                                  }
                                }
                              }
                            }
                          } catch (commErr: any) {
                            console.warn(`Commission auto-detect failed [${conn.display_name}]: ${commErr?.message}`);
                          }
                        }
                      } catch { mirrorResults.push(`${conn.display_name}: success`); mirroredConnIds.push(conn.id); }
                   } else {
                     console.warn(`Broker mirror [${conn.display_name}] failed [${mt5Res.status}]: ${resBody.slice(0, 500)}`);
                     mirrorResults.push(`${conn.display_name}: failed ${mt5Res.status}`);
                     // Circuit breaker: record failure
                     const isTransient = mt5Res.status >= 500 || mt5Res.status === 429;
                     brokerHealthMap[conn.id] = updateHealth(connHealth, { connectionId: conn.id, success: false, latencyMs: 0, error: `HTTP ${mt5Res.status}`, isTransient });
                   }
                 } catch (connErr: any) {
                  console.warn(`Broker mirror [${conn.display_name}] error: ${connErr?.message || connErr}`);
                  mirrorResults.push(`${conn.display_name}: error`);
                  // Circuit breaker: record transient failure
                  brokerHealthMap[conn.id] = updateHealth(connHealth, {
                    connectionId: conn.id, success: false, latencyMs: 0,
                    error: connErr?.message || "unknown", isTransient: true,
                  });
                }
              }
              detail.mt5Mirror = mirrorResults.join("; ");
              detail.mirroredConnectionIds = mirroredConnIds;
              // Persist which broker connections this paper position was actually mirrored to.
              // Close paths use this list to fan out — never iterate ALL active connections.
              if (mirroredConnIds.length > 0) {
                // Also persist the actual broker fill price in signal_reason for accurate BE/trailing calculations.
                // Without this, management uses the paper entry price which may differ from broker execution price.
                const mirrorUpdate: any = { mirrored_connection_ids: mirroredConnIds };
                if (brokerFillPrice != null) {
                  // Read existing signal_reason, inject brokerEntryPrice, write back
                  const { data: posRow } = await supabase.from("paper_positions")
                    .select("signal_reason").eq("position_id", positionId).eq("user_id", userId).single();
                  let existingSignal: any = {};
                  try { existingSignal = JSON.parse(posRow?.signal_reason || "{}"); } catch {}
                  existingSignal.brokerEntryPrice = brokerFillPrice;
                  mirrorUpdate.signal_reason = JSON.stringify(existingSignal);
                  console.log(`[broker-fill-price] Stored brokerEntryPrice=${brokerFillPrice} for ${pair} (paper entry was ${marketEntryPrice})`);
                }
                await supabase.from("paper_positions")
                  .update(mirrorUpdate)
                  .eq("position_id", positionId).eq("user_id", userId);
              }
            } else {
              detail.mt5Mirror = "skipped_no_connection";
            }
          } else {
            detail.mt5Mirror = "skipped_paper_mode";
          }
        } catch (e: any) {
          console.warn(`MT5 mirror error: ${e?.message || e}`);
          detail.mt5Mirror = "error";
        }

        // Add to virtual open positions for subsequent gates
        openPosArr.push({ symbol: pair, size: size.toString(), entry_price: analysis.lastPrice.toString(), direction: analysis.direction, position_id: positionId, position_status: "open", order_id: orderId, open_time: nowStr });
      } else {
        rejectedCount++;
        detail.status = "rejected";
        const failedGates = gates.filter(g => !g.passed);
        detail.rejectionReasons = failedGates.map(g => g.reason);
        // ── Rejected Setup Logging: gate-blocked setup ──
        try {
          const _rsCurrencies = parsePairCurrencies(pair);
          const _rsPairPlan = activeGamePlan?.plans?.find((p: any) => p.symbol === pair);
          await logRejectedSetup({
            supabase,
            userId,
            symbol: pair,
            direction: analysis.direction as "long" | "short",
            rejectionType: "gate_blocked",
            failedGates: failedGates.map(g => g.reason),
            entryPrice: analysis.lastPrice,
            stopLoss: analysis.stopLoss,
            takeProfit: analysis.takeProfit,
            rrRatio: analysis.stopLoss && analysis.takeProfit
              ? parseFloat((Math.abs(analysis.takeProfit - analysis.lastPrice) / Math.abs(analysis.lastPrice - analysis.stopLoss)).toFixed(2))
              : undefined,
            sessionName: analysis.session?.name,
            regime: (pairConfig as any)._gamePlanContext?.regime,
            gpBias: _rsPairPlan?.bias,
            gpBiasConfidence: _rsPairPlan?.biasConfidence,
            fotsiBaseTsi: _rsCurrencies && _fotsiResult ? _fotsiResult.strengths[_rsCurrencies[0]] : undefined,
            fotsiQuoteTsi: _rsCurrencies && _fotsiResult ? _fotsiResult.strengths[_rsCurrencies[1]] : undefined,
            priceAtRejection: analysis.lastPrice,
            // The P/D gate reads analysis.pd — the ENTRY timeframe, which is 5m
            // for a scalper. htfPDD/htfPD4H/htfPD1H are computed at the top of
            // the scan and no gate consults them. So when a setup is rejected
            // for "selling in discount", we have never recorded whether the
            // higher timeframes agreed. Gold on 2026-09-03 read 39.1% discount
            // on 5m while the 1H impulse had it at 80.9% premium.
            //
            // Storing all four readings makes the disagreement cases countable:
            // if setups rejected on 5m but in HTF premium go on to win, the gate
            // is reading noise and being credited for it by a metric that never
            // sees what it blocked.
            rawDetail: buildPdSnapshot(analysis, pairConfig, resolvedStyle),
          });
        } catch (rsErr: any) {
          // Non-fatal: logging failure must never block the scanner
          console.warn(`[rejected-setup] Logging error for ${pair}: ${rsErr?.message}`);
        }
      }
    } else {
      detail.status = isPaused ? "paused" : "no_direction";
    }

    scanDetails.push(detail);
  }

  // ── OBSERVABILITY: persist the per-symbol decision inputs ────────────────
  //
  // One batched write AFTER the pair loop, from objects accumulated by
  // reference during it. Nothing here is read by any gate, score or execution
  // path; the loop has already finished and every trade decision is made.
  //
  // Fail-open by construction: its own try/catch, warns and counts, never
  // rethrows. A snapshot must not be able to fail a trading cycle.
  //
  // This exists so the remaining decision stages can be extracted and proved
  // the way the zone slice was — against recorded production truth rather than
  // against another copy of the same code.
  try {
    // The final verdict per symbol, read off the detail the scan just built.
    // Derived rather than duplicated: `detail` is what scan_logs records, so
    // taking the verdict from it keeps the two from disagreeing.
    const detailBySymbol = new Map<string, any>();
    for (const d of scanDetails) if (d && (d as any).pair) detailBySymbol.set((d as any).pair, d);
    for (const c of decisionCaptures) {
      const d = detailBySymbol.get(c.symbol);
      if (!d) continue;
      c.final_decision = {
        status: d.status ?? null,
        skipReason: d.skipReason ?? null,
        reason: d.reason ?? null,
        signalSource: d.signalSource ?? null,
        direction: d.direction ?? null,
        entry: d.entry ?? d.suggestedEntry ?? null,
        stopLoss: d.stopLoss ?? d.sl ?? null,
        takeProfit: d.takeProfit ?? d.tp ?? null,
        riskPips: d.riskPips ?? null,
        tradePlaced: d.status === "signal" || d.status === "entered",
        correlationAdvisory: d.correlationAdvisory ?? null,
        // Step 17-B: present only when the logged-only TP gate would have blocked
        ...(d.tpTooSmall ? { tpTooSmall: d.tpTooSmall } : {}),
      };
      if (c.reached_stage === "portfolio" || c.reached_stage === "gates") c.reached_stage = "final";
    }
    const rows = decisionCaptures.map(decisionRow);
    if (rows.length) {
      const { error } = await supabase.from("smc_scan_decision")
        .upsert(rows, { onConflict: "scan_cycle_id,symbol" });
      if (error) throw new Error(error.message);
      decisionsWritten += rows.length;
    }
  } catch (e: any) {
    decisionFailures++;
    console.warn(`[scan ${scanCycleId}] decision capture write failed (non-fatal): ${e?.message}`);
  }

  // ── Candidate C shadow: write the queued intents ──
  // After the pair loop and A's decision capture: every A decision and write
  // for this cycle is already made. Each intent has its own try/catch and
  // never rethrows. The same Route 2 placement rules as A — same-level refresh
  // in place, otherwise supersede + insert through route2_place_order — inside
  // the shadow bot's own namespace. A's decision rows and `cap` are only read.
  if (shadowIntents.length > 0) {
    try {
      const t = await writeShadowIntents(supabase, userId, shadowIntents);
      console.log(`[shadow-zonemid] placement: ${shadowIntents.length} intents — ${t.placed} placed, ${t.refreshed} refreshed, ${t.duplicate} duplicate, ${t.failed} failed`);
    } catch (e: any) {
      console.warn(`[shadow-zonemid] placement threw (A unaffected): ${e?.message}`);
    }
  }

  // Update counters — scope to this bot's account
  const counterUpdate = supabase.from("paper_accounts").update({
    scan_count: (account.scan_count || 0) + 1,
    signal_count: (account.signal_count || 0) + signalsFound,
    rejected_count: (account.rejected_count || 0) + rejectedCount,
  }).eq("user_id", userId);
  if (account.bot_id) counterUpdate.eq("bot_id", BOT_ID);
  await counterUpdate;

  // End source tally and prepend a __meta entry so the UI can display
  // which feed served this scan cycle.
  const sourceTally = endScanSourceTally();
  const throttleStats = resetThrottleStats();
  const cacheStats = scanCache.stats();
  console.log(`[scan ${scanCycleId}] Data cache: ${cacheStats.hits} hits, ${cacheStats.misses} fetches, ${cacheStats.errors} errors, ${cacheStats.seeded} seeded (${scanCache.size()} unique keys)`);

  // Persist freshly-fetched daily/weekly candles to kv_cache for next cycle
  if (freshlyFetchedCandles.length > 0) {
    await batchSetCachedCandles(supabase, freshlyFetchedCandles);
    console.log(`[scan ${scanCycleId}] Persistent candle cache: wrote ${freshlyFetchedCandles.length} entries to DB`);
  }

  scanCache.clear();
  // ── Persist thesis conviction states to kv_cache ──
  if ((config as any).thesisConvictionEnabled && convictionStates.size > 0) {
    try {
      const savePromises: Promise<void>[] = [];
      for (const [_key, state] of convictionStates.entries()) {
        savePromises.push(saveConvictionState(supabase, userId, BOT_ID, state));
      }
      await Promise.allSettled(savePromises);
      console.log(`[conviction] Persisted ${convictionStates.size} conviction states to kv_cache`);
    } catch (e: any) {
      console.warn(`[conviction] Failed to persist conviction states: ${e?.message}`);
    }
  }
  // ── Rejection telemetry: classify each scanDetail so we can see why pairs died ──
  const rejectionSummary = (() => {
    const izSubReason = (r?: string): string => {
      if (!r) return "unknown";
      const s = r.toLowerCase();
      if (s.includes("no valid") && s.includes("impulse leg")) return "no_impulse_leg";
      if (s.includes("no pois") || s.includes("no fvgs/obs")) return "no_pois_in_impulse";
      if (s.includes("none align with key fib")) return "no_fib_alignment";
      if (s.includes("scored high enough") || s.includes("fibscore")) return "not_deep_enough";
      if (s.includes("no valid zone on any timeframe")) return "no_zone_either_tf";
      if (s.startsWith("no direction")) return "no_direction";
      if (s.startsWith("error")) return "engine_error";
      return "other";
    };
    const dirSubReason = (r?: string): string => {
      if (!r) return "unknown";
      const s = r.toLowerCase();
      if (s.includes("both") && s.includes("ranging")) return "daily_and_4h_ranging";
      if (s.includes("daily ranging") && s.includes("insufficient 4h")) return "daily_ranging_no_4h";
      if (s.includes("daily ranging") && s.includes("weak structure")) return "daily_ranging_4h_weak";
      if (s.includes("daily ranging")) return "daily_ranging";
      if (s.includes("4h choch against")) return "4h_choch_against";
      if (s.includes("1h choch against")) return "1h_choch_against";
      if (s.includes("insufficient daily")) return "insufficient_daily_candles";
      if (s.includes("1h not confirmed") || s.includes("no recent")) return "1h_unconfirmed";
      return "other";
    };
    const buckets: Record<string, number> = {};
    const izBreakdown: Record<string, number> = {};
    const dirBreakdown: Record<string, number> = {};
    const samples: Record<string, string[]> = {};
    const bump = (k: string, pair?: string) => {
      buckets[k] = (buckets[k] ?? 0) + 1;
      if (pair) {
        samples[k] = samples[k] ?? [];
        if (samples[k].length < 5) samples[k].push(pair);
      }
    };
    for (const d of scanDetails) {
      const status = (d as any)?.status as string | undefined;
      const pair = (d as any)?.pair as string | undefined;
      const iz = (d as any)?.impulseZone;
      const sd = (d as any)?.simpleDirection;
      if (!status) continue;
      bump(status, pair);
      if (status === "skipped_no_impulse_zone") {
        const sub = izSubReason(iz?.reason);
        izBreakdown[sub] = (izBreakdown[sub] ?? 0) + 1;
      } else if (status === "watching_zone") {
        izBreakdown["price_not_at_zone"] = (izBreakdown["price_not_at_zone"] ?? 0) + 1;
      } else if (status === "no_direction") {
        const sub = dirSubReason(sd?.reason);
        dirBreakdown[sub] = (dirBreakdown[sub] ?? 0) + 1;
      }
    }
    return {
      buckets,
      impulseZoneBreakdown: izBreakdown,
      directionBreakdown: dirBreakdown,
      samplePairs: samples,
      totalScanned: scanDetails.length,
    };
  })();
  console.log(`[scan ${scanCycleId}] rejection summary: ${JSON.stringify(rejectionSummary.buckets)} | IZ: ${JSON.stringify(rejectionSummary.impulseZoneBreakdown)} | Dir: ${JSON.stringify(rejectionSummary.directionBreakdown)}`);
  const detailsWithMeta = [
    {
      __meta: true,
      // The join key between this recorded result and the input snapshot in
      // smc_scan_manifest / smc_scan_context. Without it a determinism replay
      // can only match inputs to outputs by timestamp proximity, which is a
      // guess. Observability only — nothing reads it in the scanner.
      scan_cycle_id: scanCycleId,
      // Observational only. Surfaced so a snapshot writer that has quietly
      // stopped is visible in the scan meta rather than discovered later as an
      // empty table — which is exactly how scan_candle_snapshots went unnoticed.
      scanSnapshots: { written: snapshotsWritten, failed: snapshotFailures },
      decisionCapture: { written: decisionsWritten, failed: decisionFailures },
      candleSource: sourceTally.primary,         // "metaapi" | "twelvedata" | "polygon" | "none"
      sourceBreakdown: {
        metaapi: sourceTally.metaapi,
        twelvedata: sourceTally.twelvedata,
        polygon: sourceTally.polygon,
        none: sourceTally.none,
      },
      brokerConnected: !!_scanBrokerConn,
      managementActions: managementActions.filter(a => a.action !== "no_change"),
      // My Levels step 2: what the owner's marked 1H structure says per pair, and any break (alerted once).
      ownerStructure: ownerStructureChecks,
      rateLimitThrottles: throttleStats.throttleCount,
      // Which source each FX conversion rate came from this cycle. Anything
      // other than LIVE means sizing used a rate this cycle did not observe,
      // and that must be visible rather than inferred from an absence. This
      // path always fetches, so CACHED_BY_DESIGN cannot occur here.
      rateMapHealth: { degraded: rateDegraded, pairs: rateProvenance },
      // Credit budget health. `unenforced` non-zero means the shared budget
      // failed open and we are back to per-isolate limiting; `gaveUp` counts
      // fetches abandoned at the wait ceiling, which surface downstream as
      // skipped pairs. Both read 0 in a healthy cycle.
      creditBudget: {
        rateLimited429: throttleStats.rateLimited429,
        unenforced: throttleStats.unenforcedCount,
        gaveUp: throttleStats.gaveUpCount,
        rpcFailures: throttleStats.budgetRpcFailures,
        refused: throttleStats.budgetRefused,
      },
      fotsiStrengths: _fotsiResult?.strengths ?? null,  // Currency strength values for UI meter
      dataCache: { hits: cacheStats.hits, fetches: cacheStats.misses, errors: cacheStats.errors, seeded: cacheStats.seeded },
      pendingOrders: (config.limitOrderEnabled || config.impulseZoneGateMode === "hard") ? { enabled: true, autoEnabled: !config.limitOrderEnabled && config.impulseZoneGateMode === "hard", active: (activePendingOrders?.length || 0) - pendingFilled - pendingExpired - pendingCancelled, filled: pendingFilled, expired: pendingExpired, cancelled: pendingCancelled, placed: pendingPlaced, awaitingConfirmation: pendingConfirmationHunting } : { enabled: false },
      rejectionSummary,
      thesisObservations,
      touchChecks,
      confirmationHunt,
      activeStyle: resolvedStyle,  // Trading style used for this scan cycle
      weekendCryptoMode,
    },
    ...scanDetails,
  ];
  console.log(`[scan ${scanCycleId}] Primary candle source: ${sourceTally.primary} (meta=${sourceTally.metaapi}, td=${sourceTally.twelvedata}, polygon=${sourceTally.polygon}, none=${sourceTally.none}, throttles=${throttleStats.throttleCount})`);
  console.log(`[scan ${scanCycleId}] TwelveData budget: 429s=${throttleStats.rateLimited429}, gaveUp=${throttleStats.gaveUpCount}, refused=${throttleStats.budgetRefused}, unenforced=${throttleStats.unenforcedCount}, rpcFailures=${throttleStats.budgetRpcFailures}`);

  // Log the scan
  await supabase.from("scan_logs").insert({
    user_id: userId,
    bot_id: BOT_ID,
    pairs_scanned: config.instruments.length,
    signals_found: signalsFound,
    trades_placed: tradesPlaced,
    details_json: detailsWithMeta,
  });

  // ── Silent-stall alert: every pair blocked by the same reason for 6h → one Telegram message ──
  // Observation only; updateBlockStall never throws (see _shared/blockStall.ts).
  if (!opts?.isManagementOnly) {
    await updateBlockStall(supabase, userId, BOT_ID, scanDetails, async (msg: string) => {
      if (telegramChatIds.length === 0 || !shouldNotify("bot_health")) return;
      await Promise.all(telegramChatIds.map(async (chatId: string) => {
        try {
          await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/telegram-notify`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}` },
            body: JSON.stringify({ chat_id: chatId, message: msg }),
          });
        } catch { /* non-fatal */ }
      }));
    });
  }

  return { pairsScanned: config.instruments.length, signalsFound, tradesPlaced, rejected: rejectedCount, details: scanDetails, weekendCryptoMode, activeStyle: resolvedStyle, scanCycleId, managementActions: managementActions.filter(a => a.action !== "no_change"), pendingOrders: (config.limitOrderEnabled || config.impulseZoneGateMode === "hard") ? { active: (activePendingOrders?.length || 0) - pendingFilled - pendingExpired - pendingCancelled, filled: pendingFilled, expired: pendingExpired, cancelled: pendingCancelled, placed: pendingPlaced, awaitingConfirmation: pendingConfirmationHunting } : null };
  } finally {
    // Always release the scan lock and clear the source tally, even on error.
    try { endScanSourceTally(); } catch { /* ignore */ }
    try { scanCache.clear(); } catch { /* ignore */ }
    // Only release lock if we acquired one (management-only skips locking)
    if (!opts?.isManagementOnly) {
      try {
        const lockRelease = supabase.from("paper_accounts").update({ scan_lock_until: null }).eq("user_id", userId);
        if (account?.bot_id) lockRelease.eq("bot_id", BOT_ID);
        await lockRelease;
      } catch (e: any) {
        console.warn(`[scan-lock] release failed for ${userId}: ${e?.message}`);
      }
    }
  }
}

function respond(data: any, status = 200) {
  return new Response(JSON.stringify(data), {
    status, headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

/**
 * Writes the management-loop market-data telemetry. OBSERVATION ONLY.
 *
 * NEVER THROWS. This measures a cycle that has already done its trading work;
 * letting a monitoring write fail the cycle would be strictly worse than losing
 * the measurement. Budget counters are read with `peekThrottleStats`, which does
 * not reset — the full scan still reports the same numbers it always did.
 */
async function recordMgmtTelemetry(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  userId: string,
  mode: "manage" | "scan",
  startedAtMs: number,
  fetches: FetchRecord[],
  ctx: { openPositions: number; pendingOrders: number; managementActions: number },
): Promise<void> {
  try {
    const budget = peekThrottleStats();
    const symbols = new Set(fetches.map((f) => f.symbol));
    const rec = summariseInvocation({
      mode,
      startedAtMs,
      endedAtMs: Date.now(),
      openPositions: ctx.openPositions,
      pendingOrders: ctx.pendingOrders,
      distinctSymbols: symbols.size,
      managementActions: ctx.managementActions,
      // `refused` has no non-destructive reader, so it is reported as 0 here
      // rather than stolen from the scan cycle. The scan log remains the source
      // of truth for refusals.
      budgetRefused: 0,
      budgetGaveUp: budget.gaveUpCount,
      budgetUnenforced: budget.unenforcedCount,
    }, fetches);

    const key = mgmtTelemetryKey(userId, BOT_ID);
    const { data } = await supabase.from("kv_cache").select("value").eq("key", key).maybeSingle();
    const next = accumulateKeys(accumulate(parseTelemetry(data?.value), rec), fetches);

    await supabase.from("kv_cache").upsert({
      key,
      value: JSON.stringify(next),
      expires_at: new Date(Date.now() + 30 * 24 * 3_600_000).toISOString(),
      updated_at: new Date().toISOString(),
    }, { onConflict: "key" });
  } catch (e: any) {
    console.warn(`[mgmt-telemetry] write failed (non-fatal): ${e?.message}`);
  }
}
