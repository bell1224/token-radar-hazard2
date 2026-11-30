// Token Launch Radar — launch-probability weighted EV model (ev-hazard-2).
//
// What this module does, end to end:
//   1. Reads a sealed DefiLlama snapshot and sorts every protocol into one of
//      three buckets — already-live token, excluded derivative/CEX/sibling, or
//      genuine pre-token candidate — using only the snapshot's own fields.
//   2. Calibrates a single global TVL -> market-cap power law from the live
//      cohort (outliers trimmed) and measures the market's median 7d drift.
//   3. Scores each pre-token protocol: a conditional launch value from the
//      power law, adjusted for relative momentum and chain footprint, times a
//      12-month launch probability from an age/TVL/momentum hazard blend.
//   4. Attaches farmer economics whose gas figures form a five-line ledger
//      that always reconciles to the cent, plus a concrete six-step plan.
//
// ev-hazard-2 is a presentation-layer fix over ev-hazard-1: scoring is
// unchanged, but collateral markets no longer receive borrow instructions,
// high-gas chains farm bi-weekly with a capital floor, and boardIssue()
// refuses to emit a board whose gas ledger does not reconcile.

/** A single protocol entry of the sealed snapshot: exactly ten fields. */
export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

/** The snapshot file as a whole: dating, provenance, TVL floor, payload. */
export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

/**
 * All model knobs in one record. The config is serialized into the outputs,
 * so anyone holding board.json or data.js can replay the numbers exactly.
 */
export interface ModelConfig {
  version: string;
  tge_float_ratio: number;
  momentum_weight: number;
  rel_growth_floor: number;
  rel_growth_cap: number;
  chain_log_weight: number;
  chain_mult_cap: number;
  hazard_peak_days: number;
  hazard_log_sigma: number;
  unknown_age_score: number;
  hazard_age_weight: number;
  hazard_tvl_weight: number;
  hazard_mom_weight: number;
  prob_floor: number;
  prob_span: number;
  airdrop_share: number;
  active_tvl_share: number;
  risk_free_apr: number;
  ols_trim_tail: number;
}

export const MODEL_CONFIG: ModelConfig = {
  version: 'ev-hazard-2',
  tge_float_ratio: 0.25,
  momentum_weight: 0.4,
  rel_growth_floor: -50,
  rel_growth_cap: 100,
  chain_log_weight: 0.08,
  chain_mult_cap: 1.25,
  hazard_peak_days: 365,
  hazard_log_sigma: 1.15,
  unknown_age_score: 0.45,
  hazard_age_weight: 0.45,
  hazard_tvl_weight: 0.35,
  hazard_mom_weight: 0.2,
  prob_floor: 0.12,
  prob_span: 0.68,
  airdrop_share: 0.06,
  active_tvl_share: 0.25,
  risk_free_apr: 0.045,
  ols_trim_tail: 0.1,
};

/** Calibration outcome: cohort sizes, the fitted power law, market drift. */
export interface SnapshotCalibration {
  live_sample_total: number;
  live_sample_trimmed: number;
  ols_alpha: number;
  ols_beta: number;
  ols_r2: number;
  market_median_7d_pct: number;
}

export type TokenClassification = 'pre-token' | 'excluded-derivative' | 'live-token';
export type PreTokenTier = 'watchlist' | 'above-floor' | 'early';

/** Classifier output for one protocol; `reason` feeds the audit views. */
export interface ClassificationResult {
  status: TokenClassification;
  tier: PreTokenTier | null;
  reason: string;
}

/** Every intermediate behind one row's implied value, kept for auditability. */
export interface ModelBreakdown {
  v_mcap_base_usd: number;
  v_fdv_base_usd: number;
  rel_growth_7d_pct: number;
  momentum_mult: number;
  chain_mult: number;
  v_launch_usd: number;
  age_days: number | null;
  s_age: number;
  s_tvl: number;
  s_mom: number;
  hazard_score: number;
  p_launch_12m: number;
}

/**
 * Farmer economics for one row. Invariants, asserted by boardIssue():
 * funding + setup + secondary + cadence + exit === gas_cost_usd (to the
 * cent) and gas_cost_usd + opp_cost_usd === total_cost_usd. cadence_days is
 * 7 normally and 14 when the primary chain is a high-gas chain, in which
 * case capital_usd is also floored at $500.
 */
export interface FarmEconomics {
  primary_chain: string;
  secondary_chain: string | null;
  capital_usd: number;
  hold_days: number;
  weekly_tx_count: number;
  cadence_days: number;
  high_gas_chain: boolean;
  funding_gas_usd: number;
  setup_gas_usd: number;
  secondary_gas_usd: number;
  cadence_gas_usd: number;
  exit_gas_usd: number;
  gas_cost_usd: number;
  opp_cost_usd: number;
  total_cost_usd: number;
  time_hours: number;
  airdrop_pool_ev_usd: number;
  farmer_gross_ev_usd: number;
  farmer_net_ev_usd: number;
  farmer_roi_pct: number;
  ev_per_hour_usd: number;
}

/** One farm-plan step prior to serialization into a single string. */
export interface FarmStep {
  title: string;
  action: string;
  cost: string;
  time: string;
}

/** A ranked row of board.json: identity, score, audit trail, farm plan. */
export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  token_status: 'pre-token';
  tier: PreTokenTier;
  on_watchlist: boolean;
  age_days: number | null;
  implied_value_usd: number;
  p_launch_12m: number;
  v_launch_usd: number;
  model: ModelBreakdown;
  farm_economics: FarmEconomics;
  farm_steps: string[];
}

/** The data.js projection of a board row (no serialized step strings). */
export interface RadarRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  listed_at: string | null;
  age_days: number | null;
  tier: PreTokenTier;
  on_watchlist: boolean;
  implied_value_usd: number;
  v_launch_usd: number;
  p_launch_12m: number;
  model: ModelBreakdown;
  farm_economics: FarmEconomics;
}

/** A live-token benchmark entry for the dashboard's Live tab. */
export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  symbol: string | null;
  change_7d: number | null;
  mcap_tvl_ratio: number | null;
}

/** An excluded protocol together with the rule that caught it. */
export interface ExcludedRow {
  slug: string;
  name: string;
  category: string | null;
  tvl_usd: number;
  reason: string;
}

/** Bucket sizes for the whole snapshot; the buckets partition the input. */
export interface UniverseCounts {
  total_protocols: number;
  pre_token_total: number;
  watchlist_count: number;
  above_floor_count: number;
  early_count: number;
  excluded_derivative_count: number;
  live_token_count: number;
}

/** Everything the dashboard needs, as one serializable payload. */
export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model_config: ModelConfig;
  calibration: SnapshotCalibration;
  counts: UniverseCounts;
  rows: RadarRow[];
  live: LiveRow[];
  excluded_sample: ExcludedRow[];
}

/** Error type for malformed snapshots, so callers can fail cleanly. */
export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

const MS_PER_DAY = 86_400_000;

/** Categories that denote a venue or a wrapper, never a standalone protocol. */
const NON_STANDALONE_CATEGORIES = new Set<string>([
  'CEX',
  'Bridge',
  'Canonical Bridge',
  'Cross Chain Bridge',
  'Liquid Staking',
  'Liquid Restaking',
  'Restaked BTC',
  'Anchor BTC',
  'Decentralized BTC',
]);

/** A trailing version tag (V2, v3, 2.0, ...) marks a redeployment, not a new protocol. */
const TRAILING_VERSION_RE = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
/** Vocabulary of wrapped / staked / bridged derivative products. */
const DERIVATIVE_TERM_RE = /\b(wrapped|staked|staking|bridge|bridged|lst|lsd|lsts|lsds|validator)\b/i;
/** Exchange brand prefixes: house products of a CEX are not launch candidates. */
const EXCHANGE_BRAND_RE =
  /^(binance|coinbase|bybit|kraken|bitget|okx|bitfinex|gemini|kucoin|gate|htx|bitstamp|crypto-com|robinhood|deribit|poloniex|bingx|bitvavo|bitunix|blofin|toobit|bydfi|coinstore|pionex|bitrue|coindcx|indodax|korbit|ourbit|valr|osl|hashkey)\b/i;
/** Ticker shapes typical of wrapped or staked asset representations. */
const WRAPPED_TICKER_RE =
  /^((w|st|cb|b|m|e|r|x|s|gt|bg|t)(btc|eth|sol|usdc|usdt|hype|sui|bnb|avax|matic|ton|xrp)|(usdc|usdt|dai)(x|0|e|b))$/i;

/** Chains where gas is expensive enough to change how a farmer should behave. */
const EXPENSIVE_GAS_CHAINS = new Set<string>(['Ethereum', 'Bitcoin']);

/** Capital floor on expensive chains, keeping fixed gas proportionally small. */
const EXPENSIVE_CHAIN_MIN_CAPITAL = 500;

/** Round a money figure to cents. All published amounts pass through here. */
const toCents = (n: number): number => Math.round(n * 100) / 100;
/** Round a ratio / probability / calibration figure to four decimals. */
const to4dp = (n: number): number => Math.round(n * 10_000) / 10_000;
/** Bound n to the inclusive range [lo, hi]. */
const bound = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));
/** Deterministic ascending comparison for slug tie-breaks. */
const slugAsc = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Age of a protocol in whole days at the snapshot date. A missing or
 * unparsable listed_at yields null rather than a fabricated age; the hazard
 * model scores unknown age through its own dedicated constant.
 */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const endMs = Date.parse(`${asOf}T00:00:00Z`);
  const startMs = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(endMs) || !Number.isFinite(startMs)) return null;
  return Math.max(0, Math.floor((endMs - startMs) / MS_PER_DAY));
}

/** The three lookup sets that describe the live-token namespace. */
export interface LiveNamespaceIndex {
  rootSlugs: Set<string>;
  firstTokens: Set<string>;
  symbols: Set<string>;
}

/** A protocol counts as live when the snapshot records any token evidence for it. */
function hasLiveToken(p: SnapshotProtocol): boolean {
  return p.gecko_id !== null || p.symbol !== null || p.mcap_usd !== null;
}

/**
 * Collect, over all live-token protocols, their full slugs, their slug head
 * tokens (length >= 4), and their ticker symbols (length >= 3, lowercased).
 * A tokenless protocol sitting inside one of these namespaces is treated as
 * a sub-product of an already-trading protocol.
 */
export function buildLiveNamespaceIndex(protocols: SnapshotProtocol[]): LiveNamespaceIndex {
  const rootSlugs = new Set<string>();
  const firstTokens = new Set<string>();
  const symbols = new Set<string>();
  for (const p of protocols) {
    if (!hasLiveToken(p)) continue;
    rootSlugs.add(p.slug);
    const head = p.slug.split('-')[0] ?? '';
    if (head.length >= 4) firstTokens.add(head);
    if (p.symbol !== null && p.symbol.length >= 3) symbols.add(p.symbol.toLowerCase());
  }
  return { rootSlugs, firstTokens, symbols };
}

/**
 * The name/category-based exclusion rules, as an ordered list of probes.
 * Each probe returns its reason string or null; every matching reason is
 * kept, in this fixed order, so audit output is stable.
 */
function nameBasedFlags(p: SnapshotProtocol): string[] {
  const probes: Array<() => string | null> = [
    () =>
      p.category !== null && NON_STANDALONE_CATEGORIES.has(p.category)
        ? `excluded category (${p.category})`
        : null,
    () => (TRAILING_VERSION_RE.test(p.name) ? 'versioned deployment of an existing protocol' : null),
    () => (DERIVATIVE_TERM_RE.test(p.name) ? 'wrapped, staked, bridged, or validator product name' : null),
    () => (EXCHANGE_BRAND_RE.test(p.name) ? 'centralized exchange branded product' : null),
    () =>
      WRAPPED_TICKER_RE.test(p.slug) || WRAPPED_TICKER_RE.test(p.name)
        ? 'wrapped or staked asset ticker pattern'
        : null,
  ];
  const flags: string[] = [];
  for (const probe of probes) {
    const hit = probe();
    if (hit !== null) flags.push(hit);
  }
  return flags;
}

/**
 * The namespace-based exclusion: a multi-segment slug whose leading part is
 * itself a live protocol's slug marks a sub-product. When no name-based
 * flag and no such prefix matched, fall back to the weaker signals — a
 * shared slug head token, then a shared ticker symbol.
 */
function siblingFlag(p: SnapshotProtocol, liveIndex: LiveNamespaceIndex, nameFlagged: boolean): string | null {
  const segments = p.slug.split('-');
  if (segments.length < 2) return null;
  for (let k = 1; k < segments.length; k++) {
    const prefix = segments.slice(0, k).join('-');
    if (prefix.length >= 3 && liveIndex.rootSlugs.has(prefix)) {
      return `sub-product of live-token protocol (${prefix})`;
    }
  }
  if (nameFlagged) return null;
  const head = segments[0] ?? '';
  if (head.length >= 4 && liveIndex.firstTokens.has(head)) {
    return `shares root namespace with live-token protocol (${head})`;
  }
  if (head.length >= 3 && liveIndex.symbols.has(head)) {
    return `shares ticker namespace with live-token symbol (${head.toUpperCase()})`;
  }
  return null;
}

/**
 * Classify one protocol. Precedence: recorded token evidence makes it
 * live; the sealed watchlist guarantees pre-token inclusion; otherwise the
 * exclusion rules decide between excluded-derivative and a pre-token tier
 * split at the snapshot's TVL floor.
 */
export function classifyProtocol(
  p: SnapshotProtocol,
  watchlistSet: Set<string>,
  floorUsd: number,
  liveIndex: LiveNamespaceIndex,
): ClassificationResult {
  if (hasLiveToken(p)) {
    return { status: 'live-token', tier: null, reason: 'Token already recorded in DefiLlama snapshot' };
  }
  if (watchlistSet.has(p.slug)) {
    return {
      status: 'pre-token',
      tier: 'watchlist',
      reason: 'Sealed watchlist protocol (TVL >= floor, no token recorded)',
    };
  }
  const flags = nameBasedFlags(p);
  const sibling = siblingFlag(p, liveIndex, flags.length > 0);
  if (sibling !== null) flags.push(sibling);
  if (flags.length > 0) {
    return { status: 'excluded-derivative', tier: null, reason: flags.join('; ') };
  }
  const aboveFloor = p.tvl_usd >= floorUsd;
  return {
    status: 'pre-token',
    tier: aboveFloor ? 'above-floor' : 'early',
    reason: aboveFloor ? 'Independent pre-token protocol above floor' : 'Early pre-token protocol below floor',
  };
}

/** Median of an ascending-sorted numeric array (0 for an empty array). */
function medianOfSorted(sorted: number[]): number {
  if (sorted.length === 0) return 0;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * Derive the calibration from the snapshot itself: a log-log OLS power law
 * over live non-CEX protocols whose MCap/TVL ratios sit in the middle 80%
 * (outer tails trimmed so extreme ratios cannot bend the curve), plus the
 * median 7d change across non-CEX protocols. With fewer than five usable
 * live protocols the fit degrades to a neutral prior instead of guessing.
 */
export function calibrateFromSnapshot(snapshot: Snapshot, cfg: ModelConfig = MODEL_CONFIG): SnapshotCalibration {
  const cohort = snapshot.protocols
    .filter((p) => p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0 && p.category !== 'CEX')
    .sort((a, b) => a.mcap_usd! / a.tvl_usd - b.mcap_usd! / b.tvl_usd || slugAsc(a.slug, b.slug));

  const driftSeries = snapshot.protocols
    .filter((p) => p.category !== 'CEX' && p.change_7d !== null && Number.isFinite(p.change_7d))
    .map((p) => p.change_7d as number)
    .sort((a, b) => a - b);
  const marketMedian = medianOfSorted(driftSeries);

  if (cohort.length < 5) {
    return {
      live_sample_total: cohort.length,
      live_sample_trimmed: cohort.length,
      ols_alpha: 110.0,
      ols_beta: 0.65,
      ols_r2: 0,
      market_median_7d_pct: to4dp(marketMedian),
    };
  }

  const lo = Math.floor(cohort.length * cfg.ols_trim_tail);
  const hi = Math.ceil(cohort.length * (1 - cfg.ols_trim_tail));
  const sample = cohort.slice(lo, hi);

  const logTvl = sample.map((p) => Math.log(p.tvl_usd));
  const logMcap = sample.map((p) => Math.log(p.mcap_usd!));
  const n = logTvl.length;
  const meanX = logTvl.reduce((a, b) => a + b, 0) / n;
  const meanY = logMcap.reduce((a, b) => a + b, 0) / n;

  let cross = 0;
  let varX = 0;
  for (let i = 0; i < n; i++) {
    const dx = logTvl[i]! - meanX;
    cross += dx * (logMcap[i]! - meanY);
    varX += dx * dx;
  }

  const slopeRaw = varX > 0 ? cross / varX : 0.65;
  const beta = bound(slopeRaw, 0.35, 0.95);
  const intercept = meanY - beta * meanX;
  const alpha = Math.exp(intercept);

  let ssTot = 0;
  let ssRes = 0;
  for (let i = 0; i < n; i++) {
    const predicted = intercept + beta * logTvl[i]!;
    ssTot += (logMcap[i]! - meanY) ** 2;
    ssRes += (logMcap[i]! - predicted) ** 2;
  }
  const r2 = ssTot > 0 ? Math.max(0, 1 - ssRes / ssTot) : 0;

  return {
    live_sample_total: cohort.length,
    live_sample_trimmed: sample.length,
    ols_alpha: to4dp(alpha),
    ols_beta: to4dp(beta),
    ols_r2: to4dp(r2),
    market_median_7d_pct: to4dp(marketMedian),
  };
}

/** The value side of a score: what a launch would be worth, and its parts. */
interface LaunchValueParts {
  baseMcap: number;
  baseFdv: number;
  relGrowthPct: number;
  momentumMult: number;
  chainMult: number;
  launchValue: number;
  sMom: number;
}

/**
 * Read the base market cap off the calibrated power law, gross it up to a
 * full launch valuation at the configured TGE float, then scale by
 * market-relative momentum (clamped before it is applied) and by a
 * logarithmic multi-chain footprint bonus with a hard cap.
 */
function launchValueParts(p: SnapshotProtocol, cal: SnapshotCalibration, cfg: ModelConfig): LaunchValueParts {
  const baseMcap = cal.ols_alpha * Math.pow(Math.max(1, p.tvl_usd), cal.ols_beta);
  const baseFdv = baseMcap / cfg.tge_float_ratio;

  const rawRel = p.change_7d === null ? 0 : p.change_7d - cal.market_median_7d_pct;
  const relGrowthPct = bound(rawRel, cfg.rel_growth_floor, cfg.rel_growth_cap);
  const momentumMult = 1 + cfg.momentum_weight * (relGrowthPct / 100);

  const chainCount = Math.max(1, p.chains.length);
  const chainMult = Math.min(cfg.chain_mult_cap, 1 + cfg.chain_log_weight * Math.log(1 + chainCount));

  return {
    baseMcap,
    baseFdv,
    relGrowthPct,
    momentumMult,
    chainMult,
    launchValue: baseFdv * momentumMult * chainMult,
    sMom: bound(0.5 + relGrowthPct / 60, 0, 1),
  };
}

/** The probability side of a score: three hazard signals and their blend. */
interface LaunchHazardParts {
  age: number | null;
  sAge: number;
  sTvl: number;
  hazard: number;
  pLaunch: number;
}

/**
 * Blend the launch hazard: a log-normal age window peaking at the
 * configured day count (unknown ages take the neutral constant), a
 * log-scaled TVL readiness term, and the momentum catalyst. The blend is
 * mapped linearly into [prob_floor, prob_floor + prob_span].
 */
function launchHazardParts(
  p: SnapshotProtocol,
  asOf: string,
  cfg: ModelConfig,
  sMom: number,
): LaunchHazardParts {
  const age = ageDays(asOf, p.listed_at);
  const sAge =
    age === null
      ? cfg.unknown_age_score
      : Math.exp(-Math.pow(Math.log(Math.max(30, age)) - Math.log(cfg.hazard_peak_days), 2) / (2 * cfg.hazard_log_sigma * cfg.hazard_log_sigma));
  const sTvl = bound((Math.log10(Math.max(1, p.tvl_usd)) - 6.7) / 2.8, 0, 1);
  const hazard = cfg.hazard_age_weight * sAge + cfg.hazard_tvl_weight * sTvl + cfg.hazard_mom_weight * sMom;
  return { age, sAge, sTvl, hazard, pLaunch: cfg.prob_floor + cfg.prob_span * hazard };
}

/**
 * Score one pre-token protocol: implied value is the launch probability
 * times the conditional launch value, floored at $1 and rounded. The
 * breakdown records every intermediate at its published precision.
 */
export function scoreProtocol(
  p: SnapshotProtocol,
  asOf: string,
  cal: SnapshotCalibration,
  cfg: ModelConfig = MODEL_CONFIG,
): { implied_value_usd: number; breakdown: ModelBreakdown } {
  const value = launchValueParts(p, cal, cfg);
  const hazard = launchHazardParts(p, asOf, cfg, value.sMom);

  return {
    implied_value_usd: Math.max(1, Math.round(hazard.pLaunch * value.launchValue)),
    breakdown: {
      v_mcap_base_usd: Math.round(value.baseMcap),
      v_fdv_base_usd: Math.round(value.baseFdv),
      rel_growth_7d_pct: toCents(value.relGrowthPct),
      momentum_mult: to4dp(value.momentumMult),
      chain_mult: to4dp(value.chainMult),
      v_launch_usd: Math.round(value.launchValue),
      age_days: hazard.age,
      s_age: to4dp(hazard.sAge),
      s_tvl: to4dp(hazard.sTvl),
      s_mom: to4dp(value.sMom),
      hazard_score: to4dp(hazard.hazard),
      p_launch_12m: to4dp(hazard.pLaunch),
    },
  };
}

/**
 * Pick the chains a farmer would actually use: the first non-expensive
 * chain is primary (cheap gas keeps the plan viable), and the first chain
 * different from it is the secondary for the footprint step. A protocol
 * deployed only on expensive chains keeps its first chain as primary and
 * is handled by the high-gas adjustments in the economics.
 */
export function selectFarmChains(chains: string[]): { primary: string; secondary: string | null } {
  if (chains.length === 0) return { primary: 'its main chain', secondary: null };
  const cheap = chains.filter((c) => !EXPENSIVE_GAS_CHAINS.has(c));
  const primary = cheap.length > 0 ? cheap[0]! : chains[0]!;
  const secondary = chains.find((c) => c !== primary) ?? null;
  return { primary, secondary };
}

/** Suggested position size by TVL band, before any high-gas floor. */
export function recommendedCapital(tvlUsd: number): number {
  if (tvlUsd >= 1_000_000_000) return 1000;
  if (tvlUsd >= 100_000_000) return 500;
  if (tvlUsd >= 25_000_000) return 300;
  return 200;
}

/** Suggested hold length: younger protocols demand a longer proof window. */
export function recommendedHoldDays(age: number | null): number {
  if (age === null) return 45;
  if (age < 180) return 60;
  if (age < 365) return 45;
  return 30;
}

/** Per-chain-family gas pricing used by the farm economics. */
interface GasSchedule {
  setup: number;
  perTouch: number;
  funding: number;
  exit: number;
}

const GAS_SCHEDULE_CHEAP: GasSchedule = { setup: 2, perTouch: 0.5, funding: 1, exit: 0.5 };
const GAS_SCHEDULE_EXPENSIVE: GasSchedule = { setup: 14, perTouch: 3.5, funding: 4, exit: 6 };

/**
 * Farmer economics for one row. The gas total follows the schedule for the
 * primary chain's family: a one-off setup charge plus one charge per
 * cadence touch over the hold. On expensive chains the cadence stretches
 * to 14 days (fewer touches) and capital is floored, which is what keeps
 * mainnet rows from collapsing into deeply negative net EV.
 *
 * The total is then split into the published five-part ledger. Funding and
 * exit take their schedule values, setup keeps what remains of the setup
 * charge, secondary is a single touch, and cadence absorbs the residual —
 * so the parts sum back to gas_cost_usd exactly, by construction.
 * Opportunity cost is the position size at the risk-free APR over the
 * hold; gross EV is the row's capital share of the expected airdrop pool
 * relative to active farming TVL.
 */
export function computeFarmEconomics(
  p: SnapshotProtocol,
  age: number | null,
  impliedValueUsd: number,
  cfg: ModelConfig = MODEL_CONFIG,
): FarmEconomics {
  const { primary, secondary } = selectFarmChains(p.chains);
  const highGas = EXPENSIVE_GAS_CHAINS.has(primary);
  const schedule = highGas ? GAS_SCHEDULE_EXPENSIVE : GAS_SCHEDULE_CHEAP;

  const baseCapital = recommendedCapital(p.tvl_usd);
  const capital = highGas ? Math.max(EXPENSIVE_CHAIN_MIN_CAPITAL, baseCapital) : baseCapital;
  const holdDays = recommendedHoldDays(age);
  const cadenceDays = highGas ? 14 : 7;
  const touches = Math.ceil(holdDays / cadenceDays);

  const gasCost = toCents(schedule.setup + touches * schedule.perTouch);
  const fundingGas = schedule.funding;
  const setupGas = toCents(schedule.setup - schedule.funding);
  const secondaryGas = schedule.perTouch;
  const exitGas = schedule.exit;
  const cadenceGas = toCents(gasCost - fundingGas - setupGas - secondaryGas - exitGas);

  const oppCost = toCents(capital * cfg.risk_free_apr * (holdDays / 365));
  const totalCost = toCents(gasCost + oppCost);
  const timeHours = toCents(0.5 + touches * 0.15 + 0.25);

  const airdropPoolEv = Math.round(cfg.airdrop_share * impliedValueUsd);
  const activeTvl = Math.max(1, cfg.active_tvl_share * p.tvl_usd);
  const grossEv = toCents(airdropPoolEv * (capital / activeTvl));
  const netEv = toCents(grossEv - totalCost);
  const roiPct = toCents((netEv / (capital + gasCost)) * 100);
  const evPerHour = toCents(netEv / Math.max(0.25, timeHours));

  return {
    primary_chain: primary,
    secondary_chain: secondary,
    capital_usd: capital,
    hold_days: holdDays,
    weekly_tx_count: touches,
    cadence_days: cadenceDays,
    high_gas_chain: highGas,
    funding_gas_usd: toCents(fundingGas),
    setup_gas_usd: setupGas,
    secondary_gas_usd: toCents(secondaryGas),
    cadence_gas_usd: cadenceGas,
    exit_gas_usd: toCents(exitGas),
    gas_cost_usd: gasCost,
    opp_cost_usd: oppCost,
    total_cost_usd: totalCost,
    time_hours: timeHours,
    airdrop_pool_ev_usd: airdropPoolEv,
    farmer_gross_ev_usd: grossEv,
    farmer_net_ev_usd: netEv,
    farmer_roi_pct: roiPct,
    ev_per_hour_usd: evPerHour,
  };
}

/**
 * The protocol-specific core action used as farm step 2, chosen from the
 * category string. Branch order matters: "collateral market" is probed
 * before the generic lending branch because the phrase contains
 * "collateral" yet those markets accept deposits only — no borrow leg.
 * "Uncollateralized Lending" intentionally lands in the lending branch:
 * it lacks the "collateral market" phrase and borrowing is its product.
 */
function coreActionFor(p: SnapshotProtocol, econ: FarmEconomics): string {
  const cat = (p.category ?? '').toLowerCase();
  const cap = econ.capital_usd;
  const chain = econ.primary_chain;
  if (cat.includes('curator') || cat.includes('allocator')) {
    return `Deposit $${cap} of USDC or ETH into ${p.name}'s flagship curated vault on ${chain} and hold the vault receipt shares without withdrawing.`;
  }
  if (cat.includes('collateral market')) {
    return `Supply $${cap} of USDC into ${p.name}'s collateral vault on ${chain} and hold the vault receipt position untouched — this market takes deposits only, so no borrow leg is opened.`;
  }
  if (cat.includes('lend') || cat.includes('cdp') || cat.includes('collateral')) {
    return `Supply $${cap} of USDC as collateral on ${p.name} (${chain}) and borrow 20% against it to register both lender and borrower activity.`;
  }
  if (cat.includes('dex') || cat.includes('liquidity manager') || cat.includes('farm')) {
    return `Provide $${cap} into ${p.name}'s deepest stable or blue-chip liquidity pool on ${chain} and route two small organic swaps.`;
  }
  if (cat.includes('perpetual') || cat.includes('derivative') || cat.includes('options')) {
    return `Deposit $${cap} of USDC margin on ${p.name} (${chain}), open a low-leverage hedged position, and build steady weekly trading volume.`;
  }
  if (cat.includes('basis') || cat.includes('yield') || cat.includes('stablecoin')) {
    return `Mint or stake $${cap} into ${p.name}'s yield-bearing vault on ${chain} and enable points tracking if offered.`;
  }
  if (cat.includes('rwa')) {
    return `Complete onboarding if required, mint $${cap} of ${p.name}'s tokenized yield asset on ${chain}, and hold it in your farming wallet.`;
  }
  if (cat.includes('prediction')) {
    return `Fund $${cap} on ${p.name} (${chain}) and place balanced limit orders across three liquid markets to build volume and maker history.`;
  }
  if (cat.includes('restak') || cat.includes('staking')) {
    return `Delegate $${cap} of native staking collateral through ${p.name} on ${chain} and keep the delegated receipt untouched.`;
  }
  if (cat.includes('insurance')) {
    return `Underwrite or purchase $${cap} of active protocol cover through ${p.name} on ${chain} and retain the active policy position.`;
  }
  if (cat.includes('payment') || cat.includes('card') || cat.includes('chain')) {
    return `Bridge and maintain $${cap} of active liquidity on ${p.name} (${chain}) while executing recurring native transfers.`;
  }
  return `Deploy $${cap} of USDC into ${p.name}'s primary contract on ${chain} and keep the receipt position active.`;
}

/**
 * Assemble the six-step farm plan for a row. The cost line of each step
 * quotes exactly one ledger figure (or a published total), in ledger
 * order — funding, setup, secondary, cadence, opportunity cost, then exit
 * alongside both totals — so the plan text can never drift from the
 * economics it sits next to. Step 4 follows the row's cadence: weekly on
 * cheap chains, bi-weekly on expensive ones.
 */
export function buildFarmSteps(p: SnapshotProtocol, econ: FarmEconomics): FarmStep[] {
  const cadenceWord = econ.cadence_days === 14 ? 'bi-weekly' : 'weekly';
  const footprintAction =
    econ.secondary_chain !== null
      ? `Mirror a small 10% ($${Math.round(econ.capital_usd * 0.1)}) interaction on ${econ.secondary_chain} so your wallet qualifies for multi-chain loyalty multipliers.`
      : `Interact with a second contract surface on ${p.name} (${econ.primary_chain}), such as claiming accrued yield or rebalancing 10% of the position.`;

  const steps: FarmStep[] = [
    {
      title: 'Isolate a dedicated farming wallet',
      action: `Create a clean hardware-backed or fresh EOA wallet funded with $${econ.capital_usd} plus gas on ${econ.primary_chain}, avoiding direct transfers from other farming wallets.`,
      cost: `$${econ.funding_gas_usd.toFixed(2)} funding/bridge gas`,
      time: '10 minutes',
    },
    {
      title: 'Establish core qualifying position',
      action: coreActionFor(p, econ),
      cost: `$${econ.capital_usd} working capital + $${econ.setup_gas_usd.toFixed(2)} setup gas`,
      time: '15 minutes',
    },
    {
      title: 'Broaden contract & chain footprint',
      action: footprintAction,
      cost: `$${econ.secondary_gas_usd.toFixed(2)} secondary interaction gas (reuses allocated capital)`,
      time: '10 minutes',
    },
    {
      title: `Maintain ${cadenceWord} organic cadence`,
      action: `Execute one qualifying transaction every ${econ.cadence_days} days (${econ.weekly_tx_count} actions total) on ${p.name} — compound yield, adjust collateral, or rotate a small swap to avoid single-tx Sybil filters.`,
      cost: `$${econ.cadence_gas_usd.toFixed(2)} total cadence gas`,
      time: `10 minutes/action (${econ.time_hours.toFixed(2)}h total plan time)`,
    },
    {
      title: 'Hold through snapshot windows',
      action: `Keep the $${econ.capital_usd} position open for at least ${econ.hold_days} consecutive days so time-weighted TVL points accumulate across multiple snapshot epochs.`,
      cost: `~$${econ.opp_cost_usd.toFixed(2)} capital opportunity cost at 4.5% APR`,
      time: `${econ.hold_days} days passive hold`,
    },
    {
      title: 'Verify eligibility & unwind safely',
      action: `Record every tx hash and deposit date in a local log, verify TGE eligibility only on ${p.name}'s official domain before claiming, and unwind principal after snapshot confirmation.`,
      cost: `$${econ.exit_gas_usd.toFixed(2)} exit/claim gas (total gas $${econ.gas_cost_usd.toFixed(2)}; total est. cost $${econ.total_cost_usd.toFixed(2)})`,
      time: '15 minutes',
    },
  ];
  return steps;
}

/** Flatten one step into the single-string form the board carries (20..600 chars). */
export function formatFarmStep(step: FarmStep): string {
  let text = `${step.title}: ${step.action} Cost: ${step.cost}. Time: ${step.time}.`;
  if (text.length > 600) text = `${text.slice(0, 596)}...`;
  if (text.length < 20) text = `${text} Maintain the position and log all transactions.`;
  return text;
}

/** Internal scored candidate, before ranks are assigned. */
interface ScoredCandidate {
  protocol: SnapshotProtocol;
  tier: PreTokenTier;
  implied: number;
  breakdown: ModelBreakdown;
  econ: FarmEconomics;
  steps: string[];
}

/**
 * Run the whole model over a snapshot. Protocols are partitioned by the
 * classifier, the pre-token partition is scored and sorted by implied
 * value descending (slug ascending as the tie-break), and the result is
 * projected into both payloads: the board rows for board.json and the
 * dashboard data for data.js, together with the live benchmark sample
 * (non-CEX, top 40 by market cap) and the excluded sample (top 40 by TVL).
 */
export function buildRadar(
  snapshot: Snapshot,
  cfg: ModelConfig = MODEL_CONFIG,
): { board: BoardRow[]; radar: RadarData; calibration: SnapshotCalibration; counts: UniverseCounts } {
  const watchlistSet = new Set(snapshot.watchlist);
  const liveIndex = buildLiveNamespaceIndex(snapshot.protocols);
  const calibration = calibrateFromSnapshot(snapshot, cfg);

  const preToken: Array<{ protocol: SnapshotProtocol; tier: PreTokenTier }> = [];
  const liveToken: SnapshotProtocol[] = [];
  const excluded: ExcludedRow[] = [];

  for (const p of snapshot.protocols) {
    const verdict = classifyProtocol(p, watchlistSet, snapshot.floor_usd, liveIndex);
    if (verdict.status === 'pre-token' && verdict.tier !== null) {
      preToken.push({ protocol: p, tier: verdict.tier });
    } else if (verdict.status === 'live-token') {
      liveToken.push(p);
    } else {
      excluded.push({ slug: p.slug, name: p.name, category: p.category, tvl_usd: p.tvl_usd, reason: verdict.reason });
    }
  }

  const candidates: ScoredCandidate[] = preToken.map(({ protocol, tier }) => {
    const scored = scoreProtocol(protocol, snapshot.as_of, calibration, cfg);
    const econ = computeFarmEconomics(protocol, scored.breakdown.age_days, scored.implied_value_usd, cfg);
    return {
      protocol,
      tier,
      implied: scored.implied_value_usd,
      breakdown: scored.breakdown,
      econ,
      steps: buildFarmSteps(protocol, econ).map(formatFarmStep),
    };
  });
  candidates.sort((a, b) => b.implied - a.implied || slugAsc(a.protocol.slug, b.protocol.slug));

  const board: BoardRow[] = candidates.map((c, idx) => ({
    rank: idx + 1,
    slug: c.protocol.slug,
    name: c.protocol.name,
    category: c.protocol.category,
    chains: c.protocol.chains,
    tvl_usd: c.protocol.tvl_usd,
    change_7d: c.protocol.change_7d,
    mcap_usd: c.protocol.mcap_usd,
    listed_at: c.protocol.listed_at,
    gecko_id: c.protocol.gecko_id,
    symbol: c.protocol.symbol,
    token_status: 'pre-token',
    tier: c.tier,
    on_watchlist: c.tier === 'watchlist',
    age_days: c.breakdown.age_days,
    implied_value_usd: c.implied,
    p_launch_12m: c.breakdown.p_launch_12m,
    v_launch_usd: c.breakdown.v_launch_usd,
    model: c.breakdown,
    farm_economics: c.econ,
    farm_steps: c.steps,
  }));

  const liveSample: LiveRow[] = liveToken
    .filter((p) => p.category !== 'CEX')
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd || slugAsc(a.slug, b.slug))
    .slice(0, 40)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd,
      symbol: p.symbol,
      change_7d: p.change_7d,
      mcap_tvl_ratio: p.mcap_usd !== null && p.tvl_usd > 0 ? to4dp(p.mcap_usd / p.tvl_usd) : null,
    }));

  const excludedSample = excluded
    .slice()
    .sort((a, b) => b.tvl_usd - a.tvl_usd || slugAsc(a.slug, b.slug))
    .slice(0, 40);

  const tierCount = (tier: PreTokenTier): number => board.filter((r) => r.tier === tier).length;
  const counts: UniverseCounts = {
    total_protocols: snapshot.protocols.length,
    pre_token_total: board.length,
    watchlist_count: tierCount('watchlist'),
    above_floor_count: tierCount('above-floor'),
    early_count: tierCount('early'),
    excluded_derivative_count: excluded.length,
    live_token_count: liveToken.length,
  };

  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model_config: cfg,
    calibration,
    counts,
    rows: board.map((r) => ({
      rank: r.rank,
      slug: r.slug,
      name: r.name,
      category: r.category,
      chains: r.chains,
      tvl_usd: r.tvl_usd,
      change_7d: r.change_7d,
      listed_at: r.listed_at,
      age_days: r.age_days,
      tier: r.tier,
      on_watchlist: r.on_watchlist,
      implied_value_usd: r.implied_value_usd,
      v_launch_usd: r.v_launch_usd,
      p_launch_12m: r.p_launch_12m,
      model: r.model,
      farm_economics: r.farm_economics,
    })),
    live: liveSample,
    excluded_sample: excludedSample,
  };

  return { board, radar, calibration, counts };
}

/** Narrow an unknown JSON value to a plain record, or null. */
function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Optional string field: the string itself, or null for anything else. */
function optString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/** Optional numeric field: the number when finite, otherwise null. */
function optFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Validate and normalize one raw protocol entry; index is for error messages. */
function parseProtocolEntry(value: unknown, index: number): SnapshotProtocol {
  const rec = asRecord(value);
  if (rec === null) throw new SnapshotError(`protocol ${index} is not an object`);
  if (typeof rec.slug !== 'string' || typeof rec.name !== 'string' || typeof rec.tvl_usd !== 'number' || !Number.isFinite(rec.tvl_usd)) {
    throw new SnapshotError(`protocol ${index} is missing slug, name, or finite tvl_usd`);
  }
  return {
    slug: rec.slug,
    name: rec.name,
    category: optString(rec.category),
    chains: Array.isArray(rec.chains) ? rec.chains.filter((c): c is string => typeof c === 'string') : [],
    tvl_usd: rec.tvl_usd,
    change_7d: optFiniteNumber(rec.change_7d),
    mcap_usd: optFiniteNumber(rec.mcap_usd),
    listed_at: optString(rec.listed_at),
    gecko_id: optString(rec.gecko_id),
    symbol: optString(rec.symbol),
  };
}

/**
 * Parse snapshot.json strictly. The envelope must carry a well-formed
 * as_of date, a source string, a positive integer floor, a protocols
 * array, and a watchlist of slug strings; each protocol must at least
 * carry slug, name, and a finite TVL. Sparse optional fields degrade to
 * null (or [] for chains) rather than failing the parse.
 */
export function parseSnapshot(text: string): Snapshot {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not valid JSON');
  }
  const root = asRecord(parsed);
  if (root === null) throw new SnapshotError('snapshot.json must be a JSON object');
  if (typeof root.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(root.as_of)) {
    throw new SnapshotError('snapshot.json is missing a valid as_of date');
  }
  if (typeof root.source !== 'string') throw new SnapshotError('snapshot.json is missing source');
  if (typeof root.floor_usd !== 'number' || !Number.isSafeInteger(root.floor_usd) || root.floor_usd <= 0) {
    throw new SnapshotError('snapshot.json is missing a positive integer floor_usd');
  }
  if (!Array.isArray(root.protocols)) throw new SnapshotError('snapshot.json is missing protocols array');
  if (!Array.isArray(root.watchlist) || root.watchlist.some((s) => typeof s !== 'string')) {
    throw new SnapshotError('snapshot.json is missing watchlist array of slugs');
  }

  return {
    as_of: root.as_of,
    source: root.source,
    floor_usd: root.floor_usd,
    protocols: root.protocols.map((entry, i) => parseProtocolEntry(entry, i)),
    watchlist: root.watchlist as string[],
  };
}

/**
 * Validate a finished board, returning the first problem found or null.
 * Checks, in order: board size bounds; per-row membership in the snapshot,
 * uniqueness, non-empty name, implied-value sanity, the two gas-ledger
 * identities, and farm-step count/length bounds; watchlist completeness;
 * sequential ranks and non-increasing implied values; and a degenerate
 * all-equal-values guard.
 */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  if (board.length < 100 || board.length > 4000) {
    return `board has ${board.length} rows (gate requires 100..4000)`;
  }
  const knownSlugs = new Set(snapshot.protocols.map((p) => p.slug));
  const seenSlugs = new Set<string>();

  for (const row of board) {
    if (!knownSlugs.has(row.slug)) return `unknown protocol slug ${row.slug}`;
    if (seenSlugs.has(row.slug)) return `duplicate slug ${row.slug}`;
    seenSlugs.add(row.slug);
    if (!row.name.trim()) return `empty name for ${row.slug}`;
    if (!Number.isSafeInteger(row.implied_value_usd) || row.implied_value_usd <= 0 || row.implied_value_usd > 100_000_000_000_000) {
      return `invalid implied_value_usd for ${row.slug}: ${row.implied_value_usd}`;
    }
    const fe = row.farm_economics;
    const ledgerSum = toCents(fe.funding_gas_usd + fe.setup_gas_usd + fe.secondary_gas_usd + fe.cadence_gas_usd + fe.exit_gas_usd);
    if (ledgerSum !== fe.gas_cost_usd) {
      return `gas ledger mismatch for ${row.slug}: parts sum to ${ledgerSum}, gas_cost_usd is ${fe.gas_cost_usd}`;
    }
    if (toCents(fe.gas_cost_usd + fe.opp_cost_usd) !== fe.total_cost_usd) {
      return `total cost mismatch for ${row.slug}: gas ${fe.gas_cost_usd} + opp ${fe.opp_cost_usd} != total ${fe.total_cost_usd}`;
    }
    if (row.farm_steps.length < 3 || row.farm_steps.length > 12) {
      return `${row.slug} has ${row.farm_steps.length} farm steps (must be 3..12)`;
    }
    for (const step of row.farm_steps) {
      const len = step.trim().length;
      if (len < 20 || len > 600) return `${row.slug} farm step length ${len} outside 20..600`;
    }
  }

  const missingWatchlist = snapshot.watchlist.filter((s) => !seenSlugs.has(s));
  if (missingWatchlist.length > 0) {
    return `missing ${missingWatchlist.length} watchlist slugs: ${missingWatchlist.slice(0, 5).join(', ')}`;
  }

  for (let i = 0; i < board.length; i++) {
    if (board[i]!.rank !== i + 1) return `row ${i} has rank ${board[i]!.rank}, expected ${i + 1}`;
    if (i > 0 && board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) {
      return `row ${i + 1} (${board[i]!.slug}) outranks row ${i} on implied_value_usd`;
    }
  }

  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return 'all rows share the same implied_value_usd';
  }
  return null;
}

/** Render the dashboard payload as the script that defines window.RADAR. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
