// Token Launch Radar — Probability-Weighted 12-Month Launch EV & Farmer Net EV Model (ev-hazard-2)
//
// ev-hazard-2 is the defect-fix revision of ev-hazard-1. The scoring side is intentionally
// untouched: classification, the trimmed log-log OLS calibration, the launch-hazard features
// and the probability-weighted EV ranking produce byte-identical values to ev-hazard-1.
// What changed is only the farmer-economics presentation layer:
//
//   1. Gas is now an itemized five-part ledger (funding / setup / secondary / cadence / exit)
//      whose parts sum to gas_cost_usd to the cent on every row, and every dollar figure quoted
//      inside the 6-step farm plan text is one of those ledger parts or a published total.
//      boardIssue() asserts both identities (parts == gas, gas + opp == total) before output.
//   2. Collateral Markets get their own deposit-only farm action instead of being folded into
//      the lending branch, which incorrectly told farmers to open a borrow leg there.
//   3. Protocols whose cheapest execution chain is still a high-gas chain (Ethereum, Bitcoin)
//      farm on a bi-weekly cadence with a $500 minimum capital, which compresses the negative
//      net-EV tail without touching implied_value_usd or the ranking.
//
// The engine is deterministic, offline, and standard-library-only. It classifies every snapshot
// protocol into pre-token, excluded derivative/CEX/sibling, or live-token using transparent,
// name-agnostic rules (no hardcoded protocol names), calibrates a global concave TVL->MCap
// power law (alpha * TVL^beta) plus the snapshot's median 7-day market return, and ranks all
// pre-token protocols by implied_value_usd = max(1, round(P_launch * V_launch)).

/** One protocol record exactly as it appears in the sealed snapshot (ten fields, nothing else). */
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

/** The sealed snapshot envelope: valuation date, provenance, TVL floor, protocols, watchlist. */
export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

/**
 * Every tunable constant of the model, serialized into board.json and data.js so that any
 * reader (including the dashboard's client-side recompute) can reproduce the numbers exactly.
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

/** Snapshot-derived calibration: the OLS cohort sizes, the fitted power law, and market drift. */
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

/** Verdict of the classifier for one protocol, with a human-readable reason for the audit tabs. */
export interface ClassificationResult {
  status: TokenClassification;
  tier: PreTokenTier | null;
  reason: string;
}

/** Full per-row valuation audit trail: every intermediate that feeds implied_value_usd. */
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
 * Farmer participation economics for one row. The five *_gas_usd ledger fields always satisfy
 * funding + setup + secondary + cadence + exit === gas_cost_usd (to the cent), and
 * gas_cost_usd + opp_cost_usd === total_cost_usd. cadence_days is 7 on low-gas chains and 14
 * on high-gas chains (Ethereum / Bitcoin), where capital_usd is floored at $500.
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

/** One farm-plan step before serialization: a title, the concrete action, its cost, its time. */
export interface FarmStep {
  title: string;
  action: string;
  cost: string;
  time: string;
}

/** A ranked board row as written to board.json (full audit payload, farm steps serialized). */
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

/** The dashboard-facing projection of a board row (data.js): same numbers, no step strings. */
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

/** A live-token benchmark row for the dashboard's Live tab (never mixed into the ranking). */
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

/** An excluded protocol with the rule that caught it, for the dashboard's Excluded tab. */
export interface ExcludedRow {
  slug: string;
  name: string;
  category: string | null;
  tvl_usd: number;
  reason: string;
}

/** Universe accounting: every snapshot protocol lands in exactly one of these buckets. */
export interface UniverseCounts {
  total_protocols: number;
  pre_token_total: number;
  watchlist_count: number;
  above_floor_count: number;
  early_count: number;
  excluded_derivative_count: number;
  live_token_count: number;
}

/** The complete data.js payload: config, calibration, counts, ranked rows, audit samples. */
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

/** Raised when snapshot.json is malformed; main.ts turns this into a clean exit(2)-style error. */
export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

const DAY_MS = 86_400_000;

/** Categories that are never independent pre-token protocols (exchanges, bridges, staking wrappers). */
const EXCLUDED_CATEGORIES = new Set<string>([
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

/** Trailing release markers (V2, v3, 2.0, ...) flag a versioned deployment of an existing protocol. */
const VERSION_MARKER_RE = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
/** Whole words that mark a wrapped / staked / bridged derivative product rather than a protocol. */
const DERIVATIVE_WORD_RE = /\b(wrapped|staked|staking|bridge|bridged|lst|lsd|lsts|lsds|validator)\b/i;
/** Centralized-exchange brand prefixes: a CEX's house product is not a pre-token candidate. */
const EXCHANGE_PREFIX_RE =
  /^(binance|coinbase|bybit|kraken|bitget|okx|bitfinex|gemini|kucoin|gate|htx|bitstamp|crypto-com|robinhood|deribit|poloniex|bingx|bitvavo|bitunix|blofin|toobit|bydfi|coinstore|pionex|bitrue|coindcx|indodax|korbit|ourbit|valr|osl|hashkey)\b/i;
/** Ticker shapes of wrapped/staked asset representations (wBTC, stETH, cbETH, USDT0, ...). */
const WRAPPED_TICKER_RE =
  /^((w|st|cb|b|m|e|r|x|s|gt|bg|t)(btc|eth|sol|usdc|usdt|hype|sui|bnb|avax|matic|ton|xrp)|(usdc|usdt|dai)(x|0|e|b))$/i;

/** Chains whose gas dominates farm economics; they get the bi-weekly cadence treatment. */
const HIGH_GAS_CHAINS = new Set<string>(['Ethereum', 'Bitcoin']);

/** Minimum farming capital on high-gas chains, so fixed gas cannot swamp the position. */
const HIGH_GAS_MIN_CAPITAL_USD = 500;

/** Round to whole cents; every published money figure passes through here exactly once. */
const round2 = (n: number): number => Math.round(n * 100) / 100;
/** Round to 4 decimal places; used for multipliers, probabilities, and calibration output. */
const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;
/** Clamp n into [lo, hi]; the model's standard way of bounding scores and multipliers. */
const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));
/** Total order on slugs so every sort in the engine is deterministic across runtimes. */
const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Whole days between a protocol's listed_at date and the snapshot's as_of date.
 * Returns null when listed_at is unknown or unparsable — the hazard model treats unknown
 * age as its own signal (unknown_age_score) instead of silently assuming zero.
 */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

/** Lookup sets describing the live-token namespace, used to detect sibling sub-products. */
export interface LiveNamespaceIndex {
  rootSlugs: Set<string>;
  firstTokens: Set<string>;
  symbols: Set<string>;
}

/**
 * Index every live-token protocol's slug, slug root token, and ticker symbol. A null-token
 * protocol that lives inside one of these namespaces is a sub-product of something already
 * trading, not an independent pre-token candidate.
 */
export function buildLiveNamespaceIndex(protocols: SnapshotProtocol[]): LiveNamespaceIndex {
  const rootSlugs = new Set<string>();
  const firstTokens = new Set<string>();
  const symbols = new Set<string>();
  for (const p of protocols) {
    if (p.gecko_id === null && p.symbol === null && p.mcap_usd === null) continue;
    rootSlugs.add(p.slug);
    const first = p.slug.split('-')[0] ?? '';
    if (first.length >= 4) firstTokens.add(first);
    if (p.symbol !== null && p.symbol.length >= 3) symbols.add(p.symbol.toLowerCase());
  }
  return { rootSlugs, firstTokens, symbols };
}

/**
 * Classify one protocol using only the snapshot's ten fields — deterministic and name-agnostic.
 * Order matters: live-token evidence wins first, the sealed watchlist is guaranteed inclusion
 * second, and only then do the six derivative/sibling exclusion rules apply. A protocol that
 * survives all rules is pre-token, tiered by the snapshot floor (or as watchlist).
 */
export function classifyProtocol(
  p: SnapshotProtocol,
  watchlistSet: Set<string>,
  floorUsd: number,
  liveIndex: LiveNamespaceIndex,
): ClassificationResult {
  if (p.gecko_id !== null || p.symbol !== null || p.mcap_usd !== null) {
    return { status: 'live-token', tier: null, reason: 'Token already recorded in DefiLlama snapshot' };
  }
  if (watchlistSet.has(p.slug)) {
    return {
      status: 'pre-token',
      tier: 'watchlist',
      reason: 'Sealed watchlist protocol (TVL >= floor, no token recorded)',
    };
  }
  const reasons: string[] = [];
  if (p.category !== null && EXCLUDED_CATEGORIES.has(p.category)) {
    reasons.push(`excluded category (${p.category})`);
  }
  if (VERSION_MARKER_RE.test(p.name)) {
    reasons.push('versioned deployment of an existing protocol');
  }
  if (DERIVATIVE_WORD_RE.test(p.name)) {
    reasons.push('wrapped, staked, bridged, or validator product name');
  }
  if (EXCHANGE_PREFIX_RE.test(p.name)) {
    reasons.push('centralized exchange branded product');
  }
  if (WRAPPED_TICKER_RE.test(p.slug) || WRAPPED_TICKER_RE.test(p.name)) {
    reasons.push('wrapped or staked asset ticker pattern');
  }
  const parts = p.slug.split('-');
  if (parts.length >= 2) {
    for (let k = 1; k < parts.length; k++) {
      const prefix = parts.slice(0, k).join('-');
      if (prefix.length >= 3 && liveIndex.rootSlugs.has(prefix)) {
        reasons.push(`sub-product of live-token protocol (${prefix})`);
        break;
      }
    }
    const first = parts[0] ?? '';
    if (reasons.length === 0 && first.length >= 4 && liveIndex.firstTokens.has(first)) {
      reasons.push(`shares root namespace with live-token protocol (${first})`);
    }
    if (reasons.length === 0 && first.length >= 3 && liveIndex.symbols.has(first)) {
      reasons.push(`shares ticker namespace with live-token symbol (${first.toUpperCase()})`);
    }
  }
  if (reasons.length > 0) {
    return { status: 'excluded-derivative', tier: null, reason: reasons.join('; ') };
  }
  return {
    status: 'pre-token',
    tier: p.tvl_usd >= floorUsd ? 'above-floor' : 'early',
    reason: p.tvl_usd >= floorUsd ? 'Independent pre-token protocol above floor' : 'Early pre-token protocol below floor',
  };
}

/**
 * Fit the global TVL->MCap power law and the market's median 7-day drift from the snapshot
 * itself. The OLS cohort is live non-CEX protocols with the outer 10% MCap/TVL tails trimmed
 * on both sides (a middle-80% robust fit), so a handful of absurd ratios cannot bend the
 * curve that every pre-token valuation is read from. Falls back to a neutral prior when the
 * snapshot carries fewer than five usable live protocols.
 */
export function calibrateFromSnapshot(snapshot: Snapshot, cfg: ModelConfig = MODEL_CONFIG): SnapshotCalibration {
  const liveNonCex = snapshot.protocols
    .filter((p) => p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0 && p.category !== 'CEX')
    .sort((a, b) => a.mcap_usd! / a.tvl_usd - b.mcap_usd! / b.tvl_usd || cmpStr(a.slug, b.slug));

  const ch7d = snapshot.protocols
    .filter((p) => p.category !== 'CEX' && p.change_7d !== null && Number.isFinite(p.change_7d))
    .map((p) => p.change_7d as number)
    .sort((a, b) => a - b);

  const marketMedian =
    ch7d.length === 0
      ? 0
      : ch7d.length % 2 === 1
        ? ch7d[Math.floor(ch7d.length / 2)]!
        : (ch7d[ch7d.length / 2 - 1]! + ch7d[ch7d.length / 2]!) / 2;

  if (liveNonCex.length < 5) {
    return {
      live_sample_total: liveNonCex.length,
      live_sample_trimmed: liveNonCex.length,
      ols_alpha: 110.0,
      ols_beta: 0.65,
      ols_r2: 0,
      market_median_7d_pct: round4(marketMedian),
    };
  }

  const lo = Math.floor(liveNonCex.length * cfg.ols_trim_tail);
  const hi = Math.ceil(liveNonCex.length * (1 - cfg.ols_trim_tail));
  const trimmed = liveNonCex.slice(lo, hi);

  const xs = trimmed.map((p) => Math.log(p.tvl_usd));
  const ys = trimmed.map((p) => Math.log(p.mcap_usd!));
  const n = xs.length;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;

  let cov = 0;
  let varX = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i]! - mx;
    cov += dx * (ys[i]! - my);
    varX += dx * dx;
  }

  const rawBeta = varX > 0 ? cov / varX : 0.65;
  const beta = clamp(rawBeta, 0.35, 0.95);
  const intercept = my - beta * mx;
  const alpha = Math.exp(intercept);

  let ssTot = 0;
  let ssRes = 0;
  for (let i = 0; i < n; i++) {
    const pred = intercept + beta * xs[i]!;
    ssTot += (ys[i]! - my) ** 2;
    ssRes += (ys[i]! - pred) ** 2;
  }
  const r2 = ssTot > 0 ? Math.max(0, 1 - ssRes / ssTot) : 0;

  return {
    live_sample_total: liveNonCex.length,
    live_sample_trimmed: trimmed.length,
    ols_alpha: round4(alpha),
    ols_beta: round4(beta),
    ols_r2: round4(r2),
    market_median_7d_pct: round4(marketMedian),
  };
}

/**
 * Score one pre-token protocol. Valuation side: read base MCap off the calibrated power law,
 * gross it up to a conditional launch FDV at a 25% TGE float, then adjust for market-relative
 * 7-day momentum and multi-chain footprint. Probability side: a three-signal launch hazard
 * (log-normal age window peaking at one year, TVL scale readiness, excess inflow catalyst)
 * mapped into [prob_floor, prob_floor + prob_span]. implied_value_usd is their product.
 * This function is deliberately identical to ev-hazard-1 — ev-hazard-2 changes no score.
 */
export function scoreProtocol(
  p: SnapshotProtocol,
  asOf: string,
  cal: SnapshotCalibration,
  cfg: ModelConfig = MODEL_CONFIG,
): { implied_value_usd: number; breakdown: ModelBreakdown } {
  const age = ageDays(asOf, p.listed_at);
  const vMcapBase = cal.ols_alpha * Math.pow(Math.max(1, p.tvl_usd), cal.ols_beta);
  const vFdvBase = vMcapBase / cfg.tge_float_ratio;

  const rawRel = p.change_7d === null ? 0 : p.change_7d - cal.market_median_7d_pct;
  const relGrowth = clamp(rawRel, cfg.rel_growth_floor, cfg.rel_growth_cap);
  const momentumMult = 1 + cfg.momentum_weight * (relGrowth / 100);

  const chainCount = Math.max(1, p.chains.length);
  const chainMult = Math.min(cfg.chain_mult_cap, 1 + cfg.chain_log_weight * Math.log(1 + chainCount));

  const vLaunch = vFdvBase * momentumMult * chainMult;

  const sAge =
    age === null
      ? cfg.unknown_age_score
      : Math.exp(-Math.pow(Math.log(Math.max(30, age)) - Math.log(cfg.hazard_peak_days), 2) / (2 * cfg.hazard_log_sigma * cfg.hazard_log_sigma));
  const sTvl = clamp((Math.log10(Math.max(1, p.tvl_usd)) - 6.7) / 2.8, 0, 1);
  const sMom = clamp(0.5 + relGrowth / 60, 0, 1);
  const hazardScore = cfg.hazard_age_weight * sAge + cfg.hazard_tvl_weight * sTvl + cfg.hazard_mom_weight * sMom;
  const pLaunch = cfg.prob_floor + cfg.prob_span * hazardScore;

  const impliedValue = Math.max(1, Math.round(pLaunch * vLaunch));

  return {
    implied_value_usd: impliedValue,
    breakdown: {
      v_mcap_base_usd: Math.round(vMcapBase),
      v_fdv_base_usd: Math.round(vFdvBase),
      rel_growth_7d_pct: round2(relGrowth),
      momentum_mult: round4(momentumMult),
      chain_mult: round4(chainMult),
      v_launch_usd: Math.round(vLaunch),
      age_days: age,
      s_age: round4(sAge),
      s_tvl: round4(sTvl),
      s_mom: round4(sMom),
      hazard_score: round4(hazardScore),
      p_launch_12m: round4(pLaunch),
    },
  };
}

/**
 * Choose the execution chains for farming: the cheapest (non-high-gas) chain is primary so
 * gas never dominates the plan when a low-gas deployment exists; the first other chain is
 * the secondary used for the footprint step. Only when every deployment is high-gas does the
 * primary stay on Ethereum/Bitcoin — those rows get the bi-weekly treatment downstream.
 */
export function selectFarmChains(chains: string[]): { primary: string; secondary: string | null } {
  if (chains.length === 0) return { primary: 'its main chain', secondary: null };
  const lowGas = chains.filter((c) => !HIGH_GAS_CHAINS.has(c));
  const primary = lowGas.length > 0 ? lowGas[0]! : chains[0]!;
  const secondary = chains.find((c) => c !== primary) ?? null;
  return { primary, secondary };
}

/** Base recommended farming capital by TVL tier, before the high-gas floor is applied. */
export function recommendedCapital(tvlUsd: number): number {
  if (tvlUsd >= 1_000_000_000) return 1000;
  if (tvlUsd >= 100_000_000) return 500;
  if (tvlUsd >= 25_000_000) return 300;
  return 200;
}

/** Recommended qualifying hold duration: younger protocols need longer persistence proof. */
export function recommendedHoldDays(age: number | null): number {
  if (age === null) return 45;
  if (age < 180) return 60;
  if (age < 365) return 45;
  return 30;
}

/**
 * Derive the full farmer economics for one row.
 *
 * Totals keep the ev-hazard-1 formulas: gas is a one-off setup charge plus a per-touch
 * cadence charge, opportunity cost is capital at the risk-free APR over the hold, and the
 * gross EV is the row's share of the expected airdrop pool. Two ev-hazard-2 adjustments
 * apply on high-gas primaries only: the cadence stretches to bi-weekly (fewer touches over
 * the same hold) and capital is floored at $500, which together compress the negative
 * net-EV tail that fixed mainnet gas otherwise creates.
 *
 * The gas total is then decomposed into a five-part ledger — funding, setup, secondary,
 * cadence, exit — that sums back to gas_cost_usd to the cent. The split is presentational:
 * funding and exit keep the wallet-funding and claim/unwind charges the plan text has
 * always quoted, setup carries the remaining position-opening charge, secondary carries
 * one cadence touch for the footprint step, and cadence carries the rest. Every amount the
 * farm plan quotes is one of these parts (or a published total), so text and totals agree.
 */
export function computeFarmEconomics(
  p: SnapshotProtocol,
  age: number | null,
  impliedValueUsd: number,
  cfg: ModelConfig = MODEL_CONFIG,
): FarmEconomics {
  const { primary, secondary } = selectFarmChains(p.chains);
  const highGas = HIGH_GAS_CHAINS.has(primary);
  const baseCapital = recommendedCapital(p.tvl_usd);
  const capital = highGas ? Math.max(HIGH_GAS_MIN_CAPITAL_USD, baseCapital) : baseCapital;
  const holdDays = recommendedHoldDays(age);
  const cadenceDays = highGas ? 14 : 7;
  const touches = Math.ceil(holdDays / cadenceDays);

  const setupCharge = highGas ? 14 : 2;
  const perTouchGas = highGas ? 3.5 : 0.5;
  const gasCost = round2(setupCharge + touches * perTouchGas);

  const fundingGas = highGas ? 4 : 1;
  const setupGas = round2(setupCharge - fundingGas);
  const secondaryGas = perTouchGas;
  const exitGas = highGas ? 6 : 0.5;
  const cadenceGas = round2(gasCost - fundingGas - setupGas - secondaryGas - exitGas);

  const oppCost = round2(capital * cfg.risk_free_apr * (holdDays / 365));
  const totalCost = round2(gasCost + oppCost);
  const timeHours = round2(0.5 + touches * 0.15 + 0.25);

  const airdropPoolEv = Math.round(cfg.airdrop_share * impliedValueUsd);
  const activeTvl = Math.max(1, cfg.active_tvl_share * p.tvl_usd);
  const grossEv = round2(airdropPoolEv * (capital / activeTvl));
  const netEv = round2(grossEv - totalCost);
  const roiPct = round2((netEv / (capital + gasCost)) * 100);
  const evPerHour = round2(netEv / Math.max(0.25, timeHours));

  return {
    primary_chain: primary,
    secondary_chain: secondary,
    capital_usd: capital,
    hold_days: holdDays,
    weekly_tx_count: touches,
    cadence_days: cadenceDays,
    high_gas_chain: highGas,
    funding_gas_usd: round2(fundingGas),
    setup_gas_usd: setupGas,
    secondary_gas_usd: round2(secondaryGas),
    cadence_gas_usd: cadenceGas,
    exit_gas_usd: round2(exitGas),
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
 * The category-specific core action for farm step 2. Branch order is load-bearing:
 * Collateral Markets are matched before the lending branch because their category string
 * also contains "collateral" — in ev-hazard-1 they fell into the lending branch and were
 * told to open a borrow leg, but these markets take deposits only, so ev-hazard-2 gives
 * them a deposit-and-hold action of their own. (Uncollateralized Lending deliberately
 * does NOT match: it contains "collateral" but not "collateral market", and borrowing
 * against future cash flows is exactly its product.)
 */
function coreActionFor(p: SnapshotProtocol, econ: FarmEconomics): string {
  const c = (p.category ?? '').toLowerCase();
  const cap = econ.capital_usd;
  const chain = econ.primary_chain;
  if (c.includes('curator') || c.includes('allocator')) {
    return `Deposit $${cap} of USDC or ETH into ${p.name}'s flagship curated vault on ${chain} and hold the vault receipt shares without withdrawing.`;
  }
  if (c.includes('collateral market')) {
    return `Supply $${cap} of USDC into ${p.name}'s collateral vault on ${chain} and hold the vault receipt position untouched — this market takes deposits only, so no borrow leg is opened.`;
  }
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral')) {
    return `Supply $${cap} of USDC as collateral on ${p.name} (${chain}) and borrow 20% against it to register both lender and borrower activity.`;
  }
  if (c.includes('dex') || c.includes('liquidity manager') || c.includes('farm')) {
    return `Provide $${cap} into ${p.name}'s deepest stable or blue-chip liquidity pool on ${chain} and route two small organic swaps.`;
  }
  if (c.includes('perpetual') || c.includes('derivative') || c.includes('options')) {
    return `Deposit $${cap} of USDC margin on ${p.name} (${chain}), open a low-leverage hedged position, and build steady weekly trading volume.`;
  }
  if (c.includes('basis') || c.includes('yield') || c.includes('stablecoin')) {
    return `Mint or stake $${cap} into ${p.name}'s yield-bearing vault on ${chain} and enable points tracking if offered.`;
  }
  if (c.includes('rwa')) {
    return `Complete onboarding if required, mint $${cap} of ${p.name}'s tokenized yield asset on ${chain}, and hold it in your farming wallet.`;
  }
  if (c.includes('prediction')) {
    return `Fund $${cap} on ${p.name} (${chain}) and place balanced limit orders across three liquid markets to build volume and maker history.`;
  }
  if (c.includes('restak') || c.includes('staking')) {
    return `Delegate $${cap} of native staking collateral through ${p.name} on ${chain} and keep the delegated receipt untouched.`;
  }
  if (c.includes('insurance')) {
    return `Underwrite or purchase $${cap} of active protocol cover through ${p.name} on ${chain} and retain the active policy position.`;
  }
  if (c.includes('payment') || c.includes('card') || c.includes('chain')) {
    return `Bridge and maintain $${cap} of active liquidity on ${p.name} (${chain}) while executing recurring native transfers.`;
  }
  return `Deploy $${cap} of USDC into ${p.name}'s primary contract on ${chain} and keep the receipt position active.`;
}

/**
 * Build the concrete 6-step farm plan. Every dollar figure in a step's cost string is a
 * ledger part or a published total from the same row's FarmEconomics — funding in step 1,
 * setup in step 2, secondary in step 3, cadence in step 4, opportunity cost in step 5, and
 * exit plus both totals in step 6 — so a reader who adds the plan up lands exactly on
 * gas_cost_usd and total_cost_usd. Step 4's title and wording follow the row's cadence
 * (weekly on low-gas chains, bi-weekly on high-gas chains).
 */
export function buildFarmSteps(p: SnapshotProtocol, econ: FarmEconomics): FarmStep[] {
  const cadenceLabel = econ.cadence_days === 14 ? 'bi-weekly' : 'weekly';
  const multiAction =
    econ.secondary_chain !== null
      ? `Mirror a small 10% ($${Math.round(econ.capital_usd * 0.1)}) interaction on ${econ.secondary_chain} so your wallet qualifies for multi-chain loyalty multipliers.`
      : `Interact with a second contract surface on ${p.name} (${econ.primary_chain}), such as claiming accrued yield or rebalancing 10% of the position.`;

  return [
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
      action: multiAction,
      cost: `$${econ.secondary_gas_usd.toFixed(2)} secondary interaction gas (reuses allocated capital)`,
      time: '10 minutes',
    },
    {
      title: `Maintain ${cadenceLabel} organic cadence`,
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
}

/** Serialize one farm step to a single gate-compliant string (20..600 chars). */
export function formatFarmStep(step: FarmStep): string {
  let s = `${step.title}: ${step.action} Cost: ${step.cost}. Time: ${step.time}.`;
  if (s.length > 600) s = `${s.slice(0, 596)}...`;
  if (s.length < 20) s = `${s} Maintain the position and log all transactions.`;
  return s;
}

/**
 * Build the complete deliverable from a snapshot: classify all protocols, calibrate, score
 * the pre-token set, sort by implied_value_usd (slug tie-break), and project the results
 * into the board payload (board.json) and the dashboard payload (data.js), plus the live
 * and excluded audit samples. Pure function of the snapshot and config — same input, same
 * bytes out, which is what makes the whole board reproducible offline.
 */
export function buildRadar(
  snapshot: Snapshot,
  cfg: ModelConfig = MODEL_CONFIG,
): { board: BoardRow[]; radar: RadarData; calibration: SnapshotCalibration; counts: UniverseCounts } {
  const watchlistSet = new Set(snapshot.watchlist);
  const liveIndex = buildLiveNamespaceIndex(snapshot.protocols);
  const calibration = calibrateFromSnapshot(snapshot, cfg);

  const preItems: { p: SnapshotProtocol; tier: PreTokenTier }[] = [];
  const liveItems: SnapshotProtocol[] = [];
  const excludedItems: ExcludedRow[] = [];

  for (const p of snapshot.protocols) {
    const cls = classifyProtocol(p, watchlistSet, snapshot.floor_usd, liveIndex);
    if (cls.status === 'pre-token' && cls.tier !== null) {
      preItems.push({ p, tier: cls.tier });
    } else if (cls.status === 'live-token') {
      liveItems.push(p);
    } else {
      excludedItems.push({
        slug: p.slug,
        name: p.name,
        category: p.category,
        tvl_usd: p.tvl_usd,
        reason: cls.reason,
      });
    }
  }

  const scored = preItems.map(({ p, tier }) => {
    const { implied_value_usd, breakdown } = scoreProtocol(p, snapshot.as_of, calibration, cfg);
    const econ = computeFarmEconomics(p, breakdown.age_days, implied_value_usd, cfg);
    const steps = buildFarmSteps(p, econ).map(formatFarmStep);
    return { p, tier, implied_value_usd, breakdown, econ, steps };
  });

  scored.sort((a, b) => b.implied_value_usd - a.implied_value_usd || cmpStr(a.p.slug, b.p.slug));

  const board: BoardRow[] = scored.map((s, idx) => ({
    rank: idx + 1,
    slug: s.p.slug,
    name: s.p.name,
    category: s.p.category,
    chains: s.p.chains,
    tvl_usd: s.p.tvl_usd,
    change_7d: s.p.change_7d,
    mcap_usd: s.p.mcap_usd,
    listed_at: s.p.listed_at,
    gecko_id: s.p.gecko_id,
    symbol: s.p.symbol,
    token_status: 'pre-token',
    tier: s.tier,
    on_watchlist: s.tier === 'watchlist',
    age_days: s.breakdown.age_days,
    implied_value_usd: s.implied_value_usd,
    p_launch_12m: s.breakdown.p_launch_12m,
    v_launch_usd: s.breakdown.v_launch_usd,
    model: s.breakdown,
    farm_economics: s.econ,
    farm_steps: s.steps,
  }));

  const liveRows: LiveRow[] = liveItems
    .filter((p) => p.category !== 'CEX')
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd || cmpStr(a.slug, b.slug))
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
      mcap_tvl_ratio: p.mcap_usd !== null && p.tvl_usd > 0 ? round4(p.mcap_usd / p.tvl_usd) : null,
    }));

  const excludedSample = excludedItems
    .slice()
    .sort((a, b) => b.tvl_usd - a.tvl_usd || cmpStr(a.slug, b.slug))
    .slice(0, 40);

  const counts: UniverseCounts = {
    total_protocols: snapshot.protocols.length,
    pre_token_total: board.length,
    watchlist_count: board.filter((r) => r.tier === 'watchlist').length,
    above_floor_count: board.filter((r) => r.tier === 'above-floor').length,
    early_count: board.filter((r) => r.tier === 'early').length,
    excluded_derivative_count: excludedItems.length,
    live_token_count: liveItems.length,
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
    live: liveRows,
    excluded_sample: excludedSample,
  };

  return { board, radar, calibration, counts };
}

/**
 * Parse and strictly validate snapshot.json. Anything structurally off — a missing as_of,
 * a non-integer floor, a protocol without slug/name/finite TVL — is a SnapshotError rather
 * than a silently degraded board, because the sealed snapshot is the one input the whole
 * competition entry stands on. Optional fields are coerced to null/[] only when absent or
 * of the wrong type, matching how DefiLlama emits sparse records.
 */
export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not valid JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new SnapshotError('snapshot.json must be a JSON object');
  }
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) {
    throw new SnapshotError('snapshot.json is missing a valid as_of date');
  }
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json is missing source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) {
    throw new SnapshotError('snapshot.json is missing a positive integer floor_usd');
  }
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json is missing protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) {
    throw new SnapshotError('snapshot.json is missing watchlist array of slugs');
  }

  const protocols: SnapshotProtocol[] = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) {
      throw new SnapshotError(`protocol ${i} is not an object`);
    }
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`protocol ${i} is missing slug, name, or finite tvl_usd`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });

  return {
    as_of: o.as_of,
    source: o.source,
    floor_usd: o.floor_usd,
    protocols,
    watchlist: o.watchlist as string[],
  };
}

/**
 * Gate validation over the finished board; returns the first violation found or null.
 * Beyond the competition's structural gates (row count, watchlist completeness, rank and
 * ordering, farm-step shape), ev-hazard-2 asserts its own accounting identities on every
 * row — the five gas ledger parts must sum to gas_cost_usd and gas + opportunity cost must
 * equal total_cost_usd, to the cent — so a plan text that disagrees with its totals can
 * never reach the output directory.
 */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  if (board.length < 100 || board.length > 4000) {
    return `board has ${board.length} rows (gate requires 100..4000)`;
  }
  const snapSlugs = new Set(snapshot.protocols.map((p) => p.slug));
  const seen = new Set<string>();
  for (const r of board) {
    if (!snapSlugs.has(r.slug)) return `unknown protocol slug ${r.slug}`;
    if (seen.has(r.slug)) return `duplicate slug ${r.slug}`;
    seen.add(r.slug);
    if (!r.name.trim()) return `empty name for ${r.slug}`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0 || r.implied_value_usd > 100_000_000_000_000) {
      return `invalid implied_value_usd for ${r.slug}: ${r.implied_value_usd}`;
    }
    const fe = r.farm_economics;
    const gasParts = round2(fe.funding_gas_usd + fe.setup_gas_usd + fe.secondary_gas_usd + fe.cadence_gas_usd + fe.exit_gas_usd);
    if (gasParts !== fe.gas_cost_usd) {
      return `gas ledger mismatch for ${r.slug}: parts sum to ${gasParts}, gas_cost_usd is ${fe.gas_cost_usd}`;
    }
    if (round2(fe.gas_cost_usd + fe.opp_cost_usd) !== fe.total_cost_usd) {
      return `total cost mismatch for ${r.slug}: gas ${fe.gas_cost_usd} + opp ${fe.opp_cost_usd} != total ${fe.total_cost_usd}`;
    }
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) {
      return `${r.slug} has ${r.farm_steps.length} farm steps (must be 3..12)`;
    }
    for (const step of r.farm_steps) {
      const len = step.trim().length;
      if (len < 20 || len > 600) return `${r.slug} farm step length ${len} outside 20..600`;
    }
  }
  const missing = snapshot.watchlist.filter((s) => !seen.has(s));
  if (missing.length > 0) return `missing ${missing.length} watchlist slugs: ${missing.slice(0, 5).join(', ')}`;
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

/** Serialize the dashboard payload as the offline global script the dashboard loads. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
