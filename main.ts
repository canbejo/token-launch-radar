import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDossier } from './vendor/makefun-board.ts';

// ---------------------------------------------------------------------------
// Types (erasable TypeScript only — runs natively on Node 22+ without build)
// ---------------------------------------------------------------------------

interface SnapshotProtocol {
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

interface SnapshotFile {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

interface PeerBenchmark {
  category: string;
  peer_count: number;
  raw_median: number | null;
  applied_multiple: number;
  source: 'category' | 'global_fallback';
}

interface CategorySummary {
  category: string;
  row_count: number;
  watchlist_count: number;
  combined_tvl_usd: number;
  combined_implied_usd: number;
  median_peer_multiple: number | null;
  applied_multiple: number;
  peer_source: 'category' | 'global_fallback';
  peer_count: number;
}

interface BoardRow {
  slug: string;
  name: string;
  rank: number;
  implied_value_usd: number;
  implied_low_usd: number;
  implied_high_usd: number;
  confidence: 'High' | 'Medium' | 'Low';
  farm_steps: string[];
  category: string;
  chains: string[];
  tier: 'Watchlist' | 'Early radar';
  tvl_usd: number;
  change_7d: number | null;
  listed_at: string | null;
  age_days: number | null;
  signal_score: number;
  peer_multiple: number;
  peer_multiple_source: 'category' | 'global_fallback';
  peer_sample_size: number;
  growth_factor: number;
  age_factor: number;
  breadth_factor: number;
  farm_cost_band: string;
  time_horizon: string;
  exposure_cap_pct: number;
  risk_note: string;
}

interface FarmPlanBundle {
  steps: string[];
  costBand: string;
  timeHorizon: string;
  exposureCapPct: number;
  riskNote: string;
}

// ---------------------------------------------------------------------------
// Model Constants (transparent, snapshot-derived, deterministic)
// ---------------------------------------------------------------------------

const MODEL_CONSTANTS = {
  target_early_rows: 120,
  min_category_peers: 3,
  high_confidence_peers: 7,
  peer_multiple_clip: [0.05, 1.25] as const,
  sensitivity_band: [0.7, 1.4] as const,
  growth_change_clip_pct: [-40, 60] as const,
  growth_factor_band: [0.8, 1.3] as const,
  age_horizon_days: 1095,
  age_factor_band: [0.95, 1.25] as const,
  breadth_factor_band: [1.0, 1.2] as const,
  dossier_text_max_bytes: 65536,
};

// Mirror watchlist exclusions when picking Early radar protocols below the floor
const EXCLUDED_CATEGORIES = new Set<string>([
  'Bridge',
  'Canonical Bridge',
  'Cross Chain Bridge',
  'Liquid Staking',
  'Liquid Restaking',
  'Restaked BTC',
  'CEX',
]);

const VERSION_SUFFIX_RE = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_STAKED_RE = /\b(wrapped|staked|staking)\b/i;
const EXCHANGE_PREFIX_RE = /^(Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)\b/i;

const HIGH_GAS_CHAINS = new Set<string>(['Ethereum', 'Bitcoin']);

// ---------------------------------------------------------------------------
// Math & Utility Helpers
// ---------------------------------------------------------------------------

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function formatUsdCompact(usd: number): string {
  if (usd >= 1e9) return `$${(usd / 1e9).toFixed(2)}B`;
  if (usd >= 1e6) return `$${(usd / 1e6).toFixed(1)}M`;
  if (usd >= 1e3) return `$${Math.round(usd / 1e3)}K`;
  return `$${Math.round(usd)}`;
}

function daysBetweenIso(startIso: string | null, asOfIso: string): number | null {
  if (!startIso) return null;
  const startMs = Date.parse(`${startIso}T00:00:00Z`);
  const endMs = Date.parse(`${asOfIso}T00:00:00Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  return Math.max(0, Math.round((endMs - startMs) / 86_400_000));
}

// ---------------------------------------------------------------------------
// CLI Argument Parsing
// ---------------------------------------------------------------------------

function parseArgs(argv: string[]): { inputPath: string; outputDir: string } {
  let inputArg = '/input/snapshot.json';
  let outputArg = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === '--input' && i + 1 < argv.length) {
      inputArg = argv[++i]!;
    } else if (token.startsWith('--input=')) {
      inputArg = token.slice('--input='.length);
    } else if (token === '--output' && i + 1 < argv.length) {
      outputArg = argv[++i]!;
    } else if (token.startsWith('--output=')) {
      outputArg = token.slice('--output='.length);
    }
  }

  let resolvedInput = resolve(inputArg);
  if (existsSync(resolvedInput) && statSync(resolvedInput).isDirectory()) {
    resolvedInput = join(resolvedInput, 'snapshot.json');
  }

  return {
    inputPath: resolvedInput,
    outputDir: resolve(outputArg),
  };
}

// ---------------------------------------------------------------------------
// Peer Multiples & Value Model
// ---------------------------------------------------------------------------

interface PeerContext {
  globalMedian: number;
  totalPeers: number;
  byCategory: Map<string, number[]>;
}

function buildPeerContext(protocols: SnapshotProtocol[]): PeerContext {
  const allRatios: number[] = [];
  const byCategory = new Map<string, number[]>();

  for (const p of protocols) {
    const hasRecordedToken = p.gecko_id !== null || p.symbol !== null;
    if (!hasRecordedToken) continue;
    if (p.mcap_usd === null || p.mcap_usd <= 0 || p.tvl_usd <= 0) continue;

    const ratio = p.mcap_usd / p.tvl_usd;
    allRatios.push(ratio);

    const cat = p.category ?? 'Uncategorized';
    const bucket = byCategory.get(cat);
    if (bucket) {
      bucket.push(ratio);
    } else {
      byCategory.set(cat, [ratio]);
    }
  }

  const globalMedian = allRatios.length > 0 ? median(allRatios) : 0.2;
  return {
    globalMedian,
    totalPeers: allRatios.length,
    byCategory,
  };
}

function resolveCategoryMultiple(category: string, peers: PeerContext): {
  multiple: number;
  rawMedian: number | null;
  sampleSize: number;
  source: 'category' | 'global_fallback';
} {
  const bucket = peers.byCategory.get(category) ?? [];
  const sampleSize = bucket.length;
  const rawMedian = sampleSize > 0 ? median(bucket) : null;
  const [lo, hi] = MODEL_CONSTANTS.peer_multiple_clip;

  if (sampleSize >= MODEL_CONSTANTS.min_category_peers && rawMedian !== null) {
    return {
      multiple: clamp(rawMedian, lo, hi),
      rawMedian,
      sampleSize,
      source: 'category',
    };
  }

  return {
    multiple: clamp(peers.globalMedian, lo, hi),
    rawMedian,
    sampleSize,
    source: 'global_fallback',
  };
}

function computeGrowthFactor(change7d: number | null): number {
  if (change7d === null || !Number.isFinite(change7d)) return 1.0;
  const [chgLo, chgHi] = MODEL_CONSTANTS.growth_change_clip_pct;
  const [fLo, fHi] = MODEL_CONSTANTS.growth_factor_band;
  const clipped = clamp(change7d, chgLo, chgHi);
  return clamp(1 + clipped / 200, fLo, fHi);
}

function computeAgeFactor(ageDays: number | null): number {
  if (ageDays === null) return 1.0;
  const [fLo, fHi] = MODEL_CONSTANTS.age_factor_band;
  const progress = Math.min(ageDays / MODEL_CONSTANTS.age_horizon_days, 1);
  return clamp(fLo + (fHi - fLo) * progress, fLo, fHi);
}

function computeBreadthFactor(chainCount: number): number {
  const [fLo, fHi] = MODEL_CONSTANTS.breadth_factor_band;
  const n = Math.max(1, chainCount);
  return clamp(1 + 0.05 * Math.log2(n), fLo, fHi);
}

function computeSignalScore(
  tvlUsd: number,
  change7d: number | null,
  ageDays: number | null,
  chainCount: number,
): number {
  // 1) TVL scale (0..35 pts): log10 from $5M floor to $2.5B ceiling
  const logMin = Math.log10(5_000_000);
  const logMax = Math.log10(2_500_000_000);
  const tvlPts = clamp((Math.log10(Math.max(tvlUsd, 5_000_000)) - logMin) / (logMax - logMin), 0, 1) * 35;

  // 2) 7-day momentum (0..25 pts): clipped [-30%, +30%], null = neutral 12.5
  const momPts =
    change7d === null || !Number.isFinite(change7d)
      ? 12.5
      : clamp((clamp(change7d, -30, 30) + 30) / 60, 0, 1) * 25;

  // 3) Operating track record without a recorded token (4..20 pts): 0..900 days, null = 10
  const agePts =
    ageDays === null ? 10 : 4 + clamp(ageDays / 900, 0, 1) * 16;

  // 4) Multi-chain breadth (4..20 pts): log2(chains) up to 16 chains
  const breadthPts = 4 + clamp(Math.log2(Math.max(1, chainCount)) / 4, 0, 1) * 16;

  return clamp(Math.round(tvlPts + momPts + agePts + breadthPts), 0, 100);
}

// ---------------------------------------------------------------------------
// Category-Aware Farm Plan Generator (5 concrete, risk-capped steps per row)
// ---------------------------------------------------------------------------

interface SizeProfile {
  coreBand: string;
  probeBand: string;
  swapBand: string;
  gasBand: string;
  feeRange: string;
  totalFeeBand: string;
  horizon: string;
  exposureCapPct: number;
  tvlDropTriggerPct: number;
}

function buildSizeProfile(tvlUsd: number, tier: 'Watchlist' | 'Early radar', chains: string[]): SizeProfile {
  const primary = chains[0] ?? 'Ethereum';
  const lowGasChain = !HIGH_GAS_CHAINS.has(primary);

  if (tvlUsd >= 500_000_000) {
    const feeRange = lowGasChain ? '$15-$35' : '$30-$75';
    return {
      coreBand: '$2,500-$5,000',
      probeBand: '$500-$1,000',
      swapBand: '$300-$750',
      gasBand: lowGasChain ? '$10-$25' : '$25-$60',
      feeRange,
      totalFeeBand: `${feeRange} gas/fees`,
      horizon: '10-14 weeks',
      exposureCapPct: 3.0,
      tvlDropTriggerPct: 25,
    };
  }
  if (tvlUsd >= 100_000_000) {
    const feeRange = lowGasChain ? '$12-$28' : '$25-$55';
    return {
      coreBand: '$1,000-$2,500',
      probeBand: '$250-$500',
      swapBand: '$200-$450',
      gasBand: lowGasChain ? '$8-$20' : '$20-$45',
      feeRange,
      totalFeeBand: `${feeRange} gas/fees`,
      horizon: '8-12 weeks',
      exposureCapPct: 2.5,
      tvlDropTriggerPct: 25,
    };
  }
  if (tvlUsd >= 50_000_000) {
    const feeRange = lowGasChain ? '$10-$22' : '$20-$45';
    return {
      coreBand: '$500-$1,200',
      probeBand: '$150-$300',
      swapBand: '$150-$300',
      gasBand: lowGasChain ? '$6-$16' : '$16-$38',
      feeRange,
      totalFeeBand: `${feeRange} gas/fees`,
      horizon: '8-12 weeks',
      exposureCapPct: 2.0,
      tvlDropTriggerPct: 25,
    };
  }
  if (tvlUsd >= 20_000_000) {
    const feeRange = lowGasChain ? '$8-$18' : '$15-$35';
    return {
      coreBand: '$250-$600',
      probeBand: '$100-$200',
      swapBand: '$75-$175',
      gasBand: lowGasChain ? '$5-$12' : '$12-$28',
      feeRange,
      totalFeeBand: `${feeRange} gas/fees`,
      horizon: '8-10 weeks',
      exposureCapPct: tier === 'Watchlist' ? 2.0 : 1.5,
      tvlDropTriggerPct: 30,
    };
  }
  const feeRange = lowGasChain ? '$6-$14' : '$12-$26';
  return {
    coreBand: '$100-$300',
    probeBand: '$50-$100',
    swapBand: '$50-$100',
    gasBand: lowGasChain ? '$4-$10' : '$10-$22',
    feeRange,
    totalFeeBand: `${feeRange} gas/fees`,
    horizon: '6-10 weeks',
    exposureCapPct: 1.0,
    tvlDropTriggerPct: 30,
  };
}

type FarmArchetype =
  | 'curator'
  | 'lending'
  | 'dex'
  | 'perps'
  | 'vault'
  | 'rwa'
  | 'infra'
  | 'generic';

function classifyArchetype(category: string): FarmArchetype {
  switch (category) {
    case 'Risk Curators':
      return 'curator';
    case 'Lending':
    case 'CDP':
    case 'Collateral Markets':
    case 'Uncollateralized Lending':
    case 'Restaking':
    case 'Staking Pool':
      return 'lending';
    case 'Dexs':
      return 'dex';
    case 'Derivatives':
    case 'Interest Rate Derivatives':
    case 'Prediction Market':
    case 'Basis Trading':
      return 'perps';
    case 'Onchain Capital Allocator':
    case 'Yield':
    case 'Yield Aggregator':
    case 'Farm':
    case 'Leveraged Farming':
    case 'Liquidity Manager':
    case 'Indexes':
      return 'vault';
    case 'RWA':
    case 'Stablecoin Wrapper':
    case 'Dual-Token Stablecoin':
    case 'CeDeFi':
    case 'Crypto Card Issuer':
      return 'rwa';
    case 'Chain':
    case 'Payments':
    case 'Anchor BTC':
    case 'Decentralized BTC':
    case 'Governance Incentives':
    case 'Insurance':
      return 'infra';
    default:
      return 'generic';
  }
}

function buildFarmPlan(p: SnapshotProtocol, tier: 'Watchlist' | 'Early radar'): FarmPlanBundle {
  const category = p.category ?? 'Uncategorized';
  const chains = p.chains.length > 0 ? p.chains : ['Ethereum'];
  const primary = chains[0]!;
  const secondary = chains.length > 1 ? chains[1]! : null;
  const chainSummary =
    chains.length > 2 ? `${primary}, ${secondary}, and ${chains.length - 2} more` : chains.join(' & ');
  const tvlLabel = formatUsdCompact(p.tvl_usd);
  const sz = buildSizeProfile(p.tvl_usd, tier, chains);
  const arch = classifyArchetype(category);

  const multiNote = secondary
    ? `across ${primary} and ${secondary}`
    : `on ${primary}`;

  let steps: string[];

  switch (arch) {
    case 'curator':
      steps = [
        `Deposit ${sz.coreBand} in blue-chip stablecoins or ETH into ${p.name}'s flagship curated vault on ${primary} (TVL ${tvlLabel}), holding continuously for ${sz.horizon}; reserve ${sz.gasBand} for entry/exit gas and cap single-vault weight at ${sz.exposureCapPct}% of liquid portfolio.`,
        secondary
          ? `Split ${sz.probeBand} into a second ${p.name} curated market on ${secondary} to record multi-chain usage across ${chains.length} chains, rebalancing bi-weekly over ${sz.horizon} within a ${sz.gasBand} fee cap; exit secondary sleeve if market utilization stays above 95%.`
          : `Add a ${sz.probeBand} secondary deposit into a lower-utilization ${p.name} vault on ${primary}, reviewing collateral whitelist weekly for ${sz.horizon} with under ${sz.gasBand} in fees; withdraw if bad-debt alerts appear.`,
        `Claim or compound accrued vault yield on ${p.name} every 2-3 weeks for ${sz.horizon} rather than daily, keeping cumulative gas/fees within ${sz.feeRange}; pause compounding if gas exceeds 15% of earned yield.`,
        `Track ${p.name} curator risk reports and underlying lending-pool liquidity weekly across ${chainSummary}, logging deposit receipts without looping; never chase points with borrowed leverage or recursive vaults.`,
        `Enforce hard exit rules on ${p.name}: cap total exposure at ${sz.exposureCapPct}% of portfolio, redeem back to spot if 7-day protocol TVL falls >${sz.tvlDropTriggerPct}% or withdrawal queues exceed 48 hours, and keep ${sz.gasBand} liquid for emergency unwind.`,
      ];
      break;

    case 'lending':
      steps = [
        `Supply ${sz.coreBand} of core collateral (USDC, USDT, or native blue-chip asset) to ${p.name}'s deepest ${category} pool on ${primary} (TVL ${tvlLabel}) for ${sz.horizon}; budget ${sz.gasBand} for approvals and deposits, capping total exposure at ${sz.exposureCapPct}%.`,
        `Execute one modest activity cycle every 2 weeks on ${p.name} (${sz.probeBand} incremental supply or conservative <=30% LTV test borrow repaid within 7 days) over ${sz.horizon} within ${sz.gasBand} in fees; never chase points with high leverage or recursive loops.`,
        secondary
          ? `Deploy ${sz.probeBand} on ${p.name}'s ${secondary} deployment to build multi-chain history across ${chains.length} supported chains for ${sz.horizon}, spending <=${sz.gasBand} on bridge/gas fees; skip any chain with <$2M pool liquidity.`
          : `Spread ${sz.probeBand} across a second isolated ${p.name} market on ${primary} over ${sz.horizon}, keeping gas inside ${sz.gasBand}; avoid illiquid long-tail collateral pairs regardless of reward multipliers.`,
        `Audit ${p.name} borrow utilization, oracle feeds, and reserve factor weekly across ${chainSummary} during the ${sz.horizon} window, keeping net fee drag within ${sz.feeRange}; exit any pool whose utilization holds above 92% for 48 hours.`,
        `Apply strict capital guardrails on ${p.name}: hold total allocation <=${sz.exposureCapPct}% of liquid net worth, unwind all positions immediately if protocol TVL drops >${sz.tvlDropTriggerPct}% in 7 days, and treat any future token distribution as uncertain.`,
      ];
      break;

    case 'dex':
      steps = [
        `Route organic spot swaps of ${sz.swapBand} weekly on ${p.name} (${primary}, TVL ${tvlLabel}) across top-depth pairs for ${sz.horizon}, limiting slippage to <=0.30% and keeping total gas and swap fees within ${sz.feeRange}.`,
        `Provide ${sz.coreBand} of wide-range or correlated-pair liquidity (e.g., stable/stable or major/ETH) on ${p.name} ${multiNote} for ${sz.horizon}, budgeting ${sz.gasBand} for mint/burn gas; cap LP exposure at ${sz.exposureCapPct}% and avoid thin volatile pairs.`,
        `Rebalance or collect LP fees on ${p.name} bi-weekly over ${sz.horizon} only when accrued fees exceed 3x the gas cost (target ${sz.gasBand} total maintenance); never borrow funds to amplify DEX LP size.`,
        secondary
          ? `Complete at least 1 monthly swap of ${sz.probeBand} on ${p.name}'s ${secondary} market to establish multi-chain footprint (${chains.length} chains total) within ${sz.gasBand} gas; skip thin pools with >0.5% price impact.`
          : `Test ${p.name}'s limit-order or multi-hop router with ${sz.probeBand} bi-weekly on ${primary} over ${sz.horizon} inside a ${sz.gasBand} fee cap; discontinue if execution trails aggregator quotes by >0.4%.`,
        `Maintain hard exit triggers on ${p.name}: pull LP and halt swaps if 7-day TVL falls >${sz.tvlDropTriggerPct}%, pool depth thins abruptly, or impermanent loss exceeds 5%; cap total capital at ${sz.exposureCapPct}% with zero leverage.`,
      ];
      break;

    case 'perps':
      steps = [
        `Deposit ${sz.coreBand} in stablecoin margin into ${p.name} on ${primary} (TVL ${tvlLabel}) to build steady ${category} usage over ${sz.horizon}; budget ${sz.feeRange} for trading fees/gas and cap total collateral at ${sz.exposureCapPct}% of portfolio.`,
        `Place low-slippage maker/limit orders of ${sz.swapBand} notional 1-2 times weekly on ${p.name} for ${sz.horizon}, targeting balanced spot-hedged or <=1.5x directional exposure; never chase points with high leverage or wash-trading churn.`,
        `If ${p.name} offers a liquidity vault or delta-neutral basis sleeve, allocate ${sz.probeBand} unlevered ${multiNote} for ${sz.horizon} within a ${sz.gasBand} gas cap; withdraw if funding flips sharply negative for 7 consecutive days.`,
        `Review ${p.name} open interest, insurance-fund balance, and liquidation spread weekly across ${chainSummary} during ${sz.horizon}, ensuring net fee burn stays under ${sz.feeRange}; pause activity if spreads widen >3x normal.`,
        `Enforce strict risk limits on ${p.name}: cap margin at ${sz.exposureCapPct}% of liquid capital, keep effective leverage <=1.5x with stop-losses active, and withdraw all collateral if 7-day protocol TVL drops >${sz.tvlDropTriggerPct}%.`,
      ];
      break;

    case 'vault':
      steps = [
        `Deposit ${sz.coreBand} of spot stablecoins or major L1 assets into ${p.name}'s primary ${category} vault on ${primary} (TVL ${tvlLabel}), maintaining continuous balance for ${sz.horizon} with ${sz.gasBand} gas budget and <=${sz.exposureCapPct}% portfolio cap.`,
        secondary
          ? `Allocate ${sz.probeBand} into a second ${p.name} strategy vault on ${secondary} across its ${chains.length}-chain footprint over ${sz.horizon}, keeping bridge and deposit fees inside ${sz.gasBand}; avoid unverified strategy modules.`
          : `Split ${sz.probeBand} into a secondary ${p.name} yield strategy on ${primary} for ${sz.horizon} within ${sz.gasBand} in gas, favoring strategies with transparent underlying venues and instant liquidity.`,
        `Run a bi-weekly harvest/rebalance check on ${p.name} for ${sz.horizon}, executing on-chain adjustments only when cumulative fees stay within ${sz.feeRange}; never stack leveraged looping vaults to chase points.`,
        `Verify ${p.name}'s smart-contract timelocks, strategy allocation weights, and withdrawal queue depth weekly across ${chainSummary}; exit early if underlying yield sources shift into opaque counterparties.`,
        `Apply disciplined exit rules on ${p.name}: limit total allocation to ${sz.exposureCapPct}%, exit fully if 7-day TVL declines >${sz.tvlDropTriggerPct}% or vault share price diverges from NAV by >1%, and keep ${sz.gasBand} for unwind gas.`,
      ];
      break;

    case 'rwa':
      steps = [
        `Complete ${p.name}'s official eligibility or onboarding verification and fund a ${sz.coreBand} position in its core ${category} product on ${primary} (TVL ${tvlLabel}) for ${sz.horizon}; budget ${sz.gasBand} for gas/mint fees and cap exposure at ${sz.exposureCapPct}%.`,
        `Execute one full subscribe-and-partial-redeem check of ${sz.probeBand} on ${p.name} during weeks 2-4 of the ${sz.horizon} plan (gas cap ${sz.gasBand}) to confirm settlement speed and real exit liquidity before scaling up.`,
        secondary
          ? `Hold ${sz.probeBand} of ${p.name}'s yield-bearing instrument on ${secondary} (part of ${chains.length} chains) or provide correlated stable liquidity over ${sz.horizon}, keeping fees under ${sz.feeRange}; never use leverage on RWA collateral.`
          : `Keep ${sz.coreBand} passively accruing in ${p.name} on ${primary} with monthly balance checks over ${sz.horizon} (fee cap ${sz.feeRange}), avoiding illiquid secondary wrappers or leveraged looping.`,
        `Inspect ${p.name}'s monthly reserve attestations, custodian disclosures, and secondary-market peg across ${chainSummary}; halt new inflows if attestation reports lag >30 days or peg discount widens past 0.75%.`,
        `Enforce exit discipline on ${p.name}: hold exposure <=${sz.exposureCapPct}% of portfolio, redeem to spot USDC/USD if 7-day TVL falls >${sz.tvlDropTriggerPct}% or redemption windows stretch beyond stated SLA, with no reliance on an uncertain token launch.`,
      ];
      break;

    case 'infra':
      steps = [
        `Fund a dedicated wallet on ${p.name} (${primary}, TVL ${tvlLabel}) with ${sz.coreBand} via official canonical onboarding and maintain active balance for ${sz.horizon}; keep total bridge and gas fees within ${sz.feeRange}.`,
        `Generate steady organic ${category} activity on ${p.name} with ${sz.swapBand} weekly transfers, settlements, or native-pool interactions over ${sz.horizon} (gas budget ${sz.gasBand}); avoid scripted spam transactions.`,
        `Deploy ${sz.probeBand} into an established ecosystem liquidity or safety pool tied to ${p.name} ${multiNote} for ${sz.horizon}, spending <=${sz.gasBand} on setup; never borrow against bridged assets to multiply activity.`,
        `Review ${p.name} validator/operator health, bridge backing, and ecosystem TVL weekly across ${chainSummary} throughout the ${sz.horizon} horizon; pause inflows if sequencer or bridge downtime occurs.`,
        `Apply strict risk controls on ${p.name}: cap total deployed capital at ${sz.exposureCapPct}% of liquid portfolio, bridge back to base assets if 7-day TVL drops >${sz.tvlDropTriggerPct}%, and retain ${sz.gasBand} in native gas for clean exit.`,
      ];
      break;

    default:
      steps = [
        `Allocate ${sz.coreBand} into ${p.name}'s primary ${category} pool on ${primary} (TVL ${tvlLabel}) and hold continuously across ${sz.horizon}; budget ${sz.gasBand} for entry/exit gas and cap total exposure at ${sz.exposureCapPct}%.`,
        `Perform a weekly on-chain interaction of ${sz.probeBand} on ${p.name} ${multiNote} over ${sz.horizon}, keeping cumulative transaction costs within ${sz.feeRange}; never chase points with borrowed leverage.`,
        `Verify ${p.name} liquidity depth and smart-contract permissions bi-weekly across ${chainSummary} during ${sz.horizon}, revoking unused token approvals (budget ${sz.gasBand} for maintenance).`,
        `Document ${p.name} deposit/withdrawal execution with one ${sz.probeBand} round-trip liquidity check by week 4 to verify slippage stays under 0.5% and total fees stay within ${sz.feeRange}.`,
        `Enforce hard exit triggers on ${p.name}: cap allocation at ${sz.exposureCapPct}% of liquid portfolio, withdraw immediately if 7-day protocol TVL falls >${sz.tvlDropTriggerPct}%, and treat any future token issuance as unconfirmed.`,
      ];
      break;
  }

  const trimmedSteps = steps.map((s) => s.trim());
  for (const s of trimmedSteps) {
    if (s.length < 20 || s.length > 600) {
      throw new Error(`Farm step out of length bounds (${s.length}) for ${p.slug}`);
    }
  }

  const riskNote = `${p.name} currently records no token in DefiLlama; recording no token does not guarantee a launch or distribution. Cap exposure at ${sz.exposureCapPct}% of liquid portfolio, never use leverage to chase points, and exit if 7-day TVL drops >${sz.tvlDropTriggerPct}%.`;

  return {
    steps: trimmedSteps,
    costBand: sz.totalFeeBand,
    timeHorizon: sz.horizon,
    exposureCapPct: sz.exposureCapPct,
    riskNote,
  };
}

// ---------------------------------------------------------------------------
// Candidate Selection & Ranking Pipeline
// ---------------------------------------------------------------------------

function isEligibleEarlyRadar(p: SnapshotProtocol, watchlistSet: Set<string>, floorUsd: number): boolean {
  if (watchlistSet.has(p.slug)) return false;
  if (p.tvl_usd >= floorUsd) return false;
  if (p.gecko_id !== null || p.symbol !== null) return false;
  if (p.category !== null && EXCLUDED_CATEGORIES.has(p.category)) return false;
  if (VERSION_SUFFIX_RE.test(p.name)) return false;
  if (WRAPPED_STAKED_RE.test(p.name)) return false;
  if (EXCHANGE_PREFIX_RE.test(p.name)) return false;
  return true;
}

function computeConfidence(
  source: 'category' | 'global_fallback',
  sampleSize: number,
): 'High' | 'Medium' | 'Low' {
  if (source === 'category' && sampleSize >= MODEL_CONSTANTS.high_confidence_peers) return 'High';
  if (source === 'category' && sampleSize >= MODEL_CONSTANTS.min_category_peers) return 'Medium';
  return 'Low';
}

function scoreProtocol(
  p: SnapshotProtocol,
  tier: 'Watchlist' | 'Early radar',
  asOf: string,
  peers: PeerContext,
): BoardRow {
  const category = p.category ?? 'Uncategorized';
  const multInfo = resolveCategoryMultiple(category, peers);
  const ageDays = daysBetweenIso(p.listed_at, asOf);
  const growthFactor = computeGrowthFactor(p.change_7d);
  const ageFactor = computeAgeFactor(ageDays);
  const breadthFactor = computeBreadthFactor(p.chains.length);

  const [lowMult, highMult] = MODEL_CONSTANTS.sensitivity_band;
  const rawImplied = p.tvl_usd * multInfo.multiple * growthFactor * ageFactor * breadthFactor;
  const impliedValueUsd = Math.max(1, Math.round(rawImplied));
  const impliedLowUsd = Math.max(1, Math.min(impliedValueUsd, Math.round(rawImplied * lowMult)));
  const impliedHighUsd = Math.max(impliedValueUsd, Math.round(rawImplied * highMult));
  const confidence = computeConfidence(multInfo.source, multInfo.sampleSize);
  const signalScore = computeSignalScore(p.tvl_usd, p.change_7d, ageDays, p.chains.length);
  const farm = buildFarmPlan(p, tier);

  return {
    slug: p.slug,
    name: p.name,
    rank: 0,
    implied_value_usd: impliedValueUsd,
    implied_low_usd: impliedLowUsd,
    implied_high_usd: impliedHighUsd,
    confidence,
    farm_steps: farm.steps,
    category,
    chains: [...p.chains],
    tier,
    tvl_usd: p.tvl_usd,
    change_7d: p.change_7d,
    listed_at: p.listed_at,
    age_days: ageDays,
    signal_score: signalScore,
    peer_multiple: roundTo(multInfo.multiple, 4),
    peer_multiple_source: multInfo.source,
    peer_sample_size: multInfo.sampleSize,
    growth_factor: roundTo(growthFactor, 4),
    age_factor: roundTo(ageFactor, 4),
    breadth_factor: roundTo(breadthFactor, 4),
    farm_cost_band: farm.costBand,
    time_horizon: farm.timeHorizon,
    exposure_cap_pct: farm.exposureCapPct,
    risk_note: farm.riskNote,
  };
}

function rankSort(a: BoardRow, b: BoardRow): number {
  if (b.implied_value_usd !== a.implied_value_usd) return b.implied_value_usd - a.implied_value_usd;
  if (b.tvl_usd !== a.tvl_usd) return b.tvl_usd - a.tvl_usd;
  return compareCodeUnit(a.slug, b.slug);
}

function buildBoard(snapshot: SnapshotFile): {
  rows: BoardRow[];
  peers: PeerContext;
  peerBenchmarks: PeerBenchmark[];
} {
  const watchlistSet = new Set<string>(snapshot.watchlist);
  const peers = buildPeerContext(snapshot.protocols);

  const watchlistRows: BoardRow[] = [];
  const earlyCandidates: BoardRow[] = [];

  for (const p of snapshot.protocols) {
    if (watchlistSet.has(p.slug)) {
      watchlistRows.push(scoreProtocol(p, 'Watchlist', snapshot.as_of, peers));
    } else if (isEligibleEarlyRadar(p, watchlistSet, snapshot.floor_usd)) {
      earlyCandidates.push(scoreProtocol(p, 'Early radar', snapshot.as_of, peers));
    }
  }

  earlyCandidates.sort(rankSort);
  const selectedEarly = earlyCandidates.slice(0, MODEL_CONSTANTS.target_early_rows);

  const rows = [...watchlistRows, ...selectedEarly];
  rows.sort(rankSort);

  // Assign contiguous 1..N ranks and guarantee non-increasing positive integer values
  let prevValue = Number.MAX_SAFE_INTEGER;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    row.rank = i + 1;
    if (row.implied_value_usd > prevValue) {
      row.implied_value_usd = prevValue;
    }
    if (row.implied_value_usd < 1) {
      row.implied_value_usd = 1;
    }
    if (row.implied_low_usd > row.implied_value_usd) {
      row.implied_low_usd = row.implied_value_usd;
    }
    if (row.implied_high_usd < row.implied_value_usd) {
      row.implied_high_usd = row.implied_value_usd;
    }
    prevValue = row.implied_value_usd;
  }

  // Collect peer benchmarks for all categories present on the board
  const boardCategories = Array.from(new Set(rows.map((r) => r.category))).sort(compareCodeUnit);
  const peerBenchmarks: PeerBenchmark[] = boardCategories.map((cat) => {
    const info = resolveCategoryMultiple(cat, peers);
    return {
      category: cat,
      peer_count: info.sampleSize,
      raw_median: info.rawMedian === null ? null : roundTo(info.rawMedian, 4),
      applied_multiple: roundTo(info.multiple, 4),
      source: info.source,
    };
  });

  return { rows, peers, peerBenchmarks };
}

// ---------------------------------------------------------------------------
// Directory Copy & Dossier Emission
// ---------------------------------------------------------------------------

function copyDirectoryClean(srcDir: string, dstDir: string): void {
  if (existsSync(dstDir)) {
    rmSync(dstDir, { recursive: true, force: true });
  }
  mkdirSync(dstDir, { recursive: true });

  const entries = readdirSync(srcDir, { withFileTypes: true }).sort((a, b) =>
    compareCodeUnit(a.name, b.name),
  );
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const srcPath = join(srcDir, entry.name);
    const dstPath = join(dstDir, entry.name);
    const st = lstatSync(srcPath);
    if (st.isDirectory()) {
      copyDirectoryClean(srcPath, dstPath);
    } else if (st.isFile()) {
      copyFileSync(srcPath, dstPath);
    }
  }
}

function listImageFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const st = lstatSync(dir);
  if (!st.isDirectory()) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && !e.name.startsWith('.') && /\.(png|jpe?g)$/i.test(e.name))
    .map((e) => e.name)
    .sort(compareCodeUnit);
}

function buildCategorySummary(rows: BoardRow[], peers: PeerContext): CategorySummary[] {
  const agg = new Map<
    string,
    { rowCount: number; watchlistCount: number; tvl: number; implied: number }
  >();

  for (const r of rows) {
    const cur = agg.get(r.category);
    if (cur) {
      cur.rowCount += 1;
      if (r.tier === 'Watchlist') cur.watchlistCount += 1;
      cur.tvl += r.tvl_usd;
      cur.implied += r.implied_value_usd;
    } else {
      agg.set(r.category, {
        rowCount: 1,
        watchlistCount: r.tier === 'Watchlist' ? 1 : 0,
        tvl: r.tvl_usd,
        implied: r.implied_value_usd,
      });
    }
  }

  const summaries: CategorySummary[] = [];
  for (const [category, stat] of agg.entries()) {
    const multInfo = resolveCategoryMultiple(category, peers);
    summaries.push({
      category,
      row_count: stat.rowCount,
      watchlist_count: stat.watchlistCount,
      combined_tvl_usd: stat.tvl,
      combined_implied_usd: stat.implied,
      median_peer_multiple: multInfo.rawMedian === null ? null : roundTo(multInfo.rawMedian, 4),
      applied_multiple: roundTo(multInfo.multiple, 4),
      peer_source: multInfo.source,
      peer_count: multInfo.sampleSize,
    });
  }

  summaries.sort((a, b) => {
    if (b.combined_implied_usd !== a.combined_implied_usd) {
      return b.combined_implied_usd - a.combined_implied_usd;
    }
    if (b.combined_tvl_usd !== a.combined_tvl_usd) {
      return b.combined_tvl_usd - a.combined_tvl_usd;
    }
    return compareCodeUnit(a.category, b.category);
  });

  return summaries;
}

// ---------------------------------------------------------------------------
// Main Entrypoint
// ---------------------------------------------------------------------------

function main(): void {
  const entryDir = dirname(fileURLToPath(import.meta.url));
  const { inputPath, outputDir } = parseArgs(process.argv.slice(2));

  const snapshot = JSON.parse(readFileSync(inputPath, 'utf8')) as SnapshotFile;
  const { rows, peers, peerBenchmarks } = buildBoard(snapshot);

  mkdirSync(outputDir, { recursive: true });

  // 1. Write board.json (deterministic canonical ordering)
  const boardPayload = { rows };
  writeFileSync(join(outputDir, 'board.json'), `${JSON.stringify(boardPayload, null, 2)}\n`, 'utf8');

  // 2. Write data.js at output root (loaded by dashboard/index.html via ../data.js)
  const categories = Array.from(new Set(rows.map((r) => r.category))).sort(compareCodeUnit);
  const chains = Array.from(new Set(rows.flatMap((r) => r.chains))).sort(compareCodeUnit);
  const watchlistCount = rows.filter((r) => r.tier === 'Watchlist').length;
  const earlyCount = rows.length - watchlistCount;
  const categorySummary = buildCategorySummary(rows, peers);

  const radarData = {
    meta: {
      title: 'PRE-TOKEN PULSE',
      subtitle: 'Launch Window Radar',
      as_of: snapshot.as_of,
      source_label: `DefiLlama protocols snapshot (${snapshot.as_of})`,
      floor_usd: snapshot.floor_usd,
      total_tracked: snapshot.protocols.length,
      token_bearing_peers: peers.totalPeers,
      watchlist_count: watchlistCount,
      early_radar_count: earlyCount,
      board_count: rows.length,
      categories,
      chains,
      category_summary: categorySummary,
    },
    model: {
      formula: 'Implied Value = TVL x Category Peer Multiple x Growth Factor x Age Factor x Breadth Factor',
      global_median_multiple: roundTo(peers.globalMedian, 4),
      min_category_peers: MODEL_CONSTANTS.min_category_peers,
      high_confidence_peers: MODEL_CONSTANTS.high_confidence_peers,
      peer_multiple_clip: [...MODEL_CONSTANTS.peer_multiple_clip],
      sensitivity_band: [...MODEL_CONSTANTS.sensitivity_band],
      sensitivity_label: '-30% / +40% peer multiple',
      confidence_rule: 'High >=7 cat peers, Medium 3-6 cat peers, Low global fallback (<3)',
      growth_change_clip_pct: [...MODEL_CONSTANTS.growth_change_clip_pct],
      growth_factor_band: [...MODEL_CONSTANTS.growth_factor_band],
      age_horizon_days: MODEL_CONSTANTS.age_horizon_days,
      age_factor_band: [...MODEL_CONSTANTS.age_factor_band],
      breadth_factor_band: [...MODEL_CONSTANTS.breadth_factor_band],
      signal_weights: {
        tvl_scale: 35,
        momentum_7d: 25,
        operating_age: 20,
        chain_breadth: 20,
      },
    },
    peer_benchmarks: peerBenchmarks,
    rows,
  };

  writeFileSync(
    join(outputDir, 'data.js'),
    `window.RADAR = ${JSON.stringify(radarData)};\n`,
    'utf8',
  );

  // 3. Copy dashboard/ into output
  const srcDashboard = join(entryDir, 'dashboard');
  if (!existsSync(srcDashboard)) {
    throw new Error(`Missing dashboard directory at ${srcDashboard}`);
  }
  copyDirectoryClean(srcDashboard, join(outputDir, 'dashboard'));

  // 4. Copy screenshots/ if present in entryDir (do not crash if absent or < 3)
  const srcShots = join(entryDir, 'screenshots');
  const dstShots = join(outputDir, 'screenshots');
  if (existsSync(srcShots) && lstatSync(srcShots).isDirectory()) {
    const srcImages = listImageFiles(srcShots);
    if (srcImages.length > 0) {
      copyDirectoryClean(srcShots, dstShots);
    } else if (!existsSync(dstShots)) {
      mkdirSync(dstShots, { recursive: true });
    }
  }

  const outImages = listImageFiles(dstShots);
  if (outImages.length < 3) {
    process.stderr.write(
      `[warn] screenshots/ has ${outImages.length} image(s) (expected 3 PNG/JPEG files for final submission).\n`,
    );
  }

  // 5. Build dossier.json via vendor/makefun-board.ts when screenshots are present
  if (outImages.length > 0) {
    const dossierBytes = buildDossier(outputDir, {
      text_max_bytes: MODEL_CONSTANTS.dossier_text_max_bytes,
    });
    writeFileSync(join(outputDir, 'dossier.json'), dossierBytes);
  } else {
    process.stderr.write(
      `[warn] Skipping dossier.json because screenshots/ contains no PNG/JPEG images yet.\n`,
    );
  }
}

main();
