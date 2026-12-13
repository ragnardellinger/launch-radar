// Launch Radar model — implied launch value for protocols that record no token.
//
// One sealed DefiLlama snapshot in, one ranked board out. Nothing here is hardcoded per protocol:
// every figure is derived from the snapshot's own fields (TVL, 7-day change, listed date, chains,
// category) plus one calibration the snapshot itself supplies — how the market already values the
// traded tokens in the same file.
//
//   implied FDV = TVL
//               x categoryMultiple   median mcap/TVL of traded comps in this category, shrunk
//                                    toward the global median, x FDV uplift (circulating -> fully
//                                    diluted), clamped to [0.04, 0.90]
//               x momentumFactor     1 + 0.45 x clamp(change_7d, -40, +60)/100
//               x enduranceFactor    0.72 + 0.28 x (1 - e^(-age_days/540)): years run with no
//                                    token recorded is evidence the launch, if it comes, is real
//               x breadthFactor      1 + 0.03 x log2(chains), capped at +12%
//               x scaleFactor        (TVL/$100M)^-0.06 clamped [0.78, 1.08]: giant TVL is partly
//                                    mercenary, so its multiple compresses
//
// Board = every watchlist slug (the floor) + the strongest early pre-token protocols below the
// floor that pass the same wrapped/staked/bridge exclusions the watchlist rule uses. Protocols
// whose token already trades are never ranked; they appear only as comparables.

export interface SnapshotProtocol {
  slug: string; name: string; category: string | null; chains: string[];
  tvl_usd: number; change_7d: number | null; mcap_usd: number | null;
  listed_at: string | null; gecko_id: string | null; symbol: string | null;
}
export interface Snapshot {
  as_of: string; source: string; floor_usd: number;
  protocols: SnapshotProtocol[]; watchlist: string[];
}

export const MODEL_VERSION = 'launch-radar-2';
export const EARLY_ROWS = 210;          // early finds below the floor; board = 40 + 210 = 250
export const COMP_ROWS = 40;            // traded comparables carried for the dashboard
const FDV_UPLIFT = 2.0;                 // circulating mcap -> fully diluted value at launch
const PRIOR_WEIGHT = 4;                 // shrinkage of a category median toward the global median
const COMP_MIN_TVL = 25_000_000;        // comps must be big enough for their ratio to mean something

/** Categories that are products of a token that already trades, never a launch of their own. */
const PRODUCT_CATEGORIES = new Set([
  'Bridge', 'Canonical Bridge', 'Cross Chain Bridge', 'Liquid Staking', 'Liquid Restaking',
  'Restaked BTC', 'CEX', 'Anchor BTC', 'Decentralized BTC',
]);
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const PRODUCT_WORDS = /\b(wrapped|staked|staking)\b/i;
const EXCHANGE_PREFIX = /^(Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)\b/;

export class SnapshotError extends Error {
  constructor(message: string) { super(message); this.name = 'SnapshotError'; }
}

const DAY_MS = 86_400_000;
const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));
const round = (n: number, d: number): number => Math.round(n * 10 ** d) / 10 ** d;

export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`), b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

/** Records no token at all in the snapshot (never proof it has none — the wording matters). */
export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** Rankable = pre-token and not a wrapped/staked/bridged product, versioned pool or exchange. */
export function isRankable(p: SnapshotProtocol): boolean {
  return isPreToken(p)
    && !(p.category !== null && PRODUCT_CATEGORIES.has(p.category))
    && !VERSIONED.test(p.name) && !PRODUCT_WORDS.test(p.name) && !EXCHANGE_PREFIX.test(p.name);
}

// ---------------------------------------------------------------- calibration from traded comps

export interface Comp { slug: string; name: string; category: string; chains: string[];
  tvl_usd: number; mcap_usd: number; ratio: number; change_7d: number | null; }
export interface Calibration {
  global_median: number; comp_count: number;
  by_category: Record<string, { n: number; median: number; multiple: number }>;
  comps: Comp[];
}

function median(xs: number[]): number {
  const a = [...xs].sort((x, y) => x - y);
  return a.length % 2 ? a[a.length >> 1]! : (a[a.length / 2 - 1]! + a[a.length / 2]!) / 2;
}

/** The market's own pricing, read out of the snapshot: mcap/TVL for every sizable traded token. */
export function calibrate(snapshot: Snapshot): Calibration {
  const comps: Comp[] = snapshot.protocols
    .filter((p) => p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd >= COMP_MIN_TVL
      && p.category !== null && !PRODUCT_CATEGORIES.has(p.category))
    .map((p) => ({ slug: p.slug, name: p.name, category: p.category!, chains: p.chains,
      tvl_usd: p.tvl_usd, mcap_usd: p.mcap_usd!, ratio: p.mcap_usd! / p.tvl_usd, change_7d: p.change_7d }))
    .filter((c) => c.ratio > 0.003 && c.ratio < 3);
  const globalMedian = comps.length ? median(comps.map((c) => c.ratio)) : 0.15;
  const groups = new Map<string, number[]>();
  for (const c of comps) groups.set(c.category, [...(groups.get(c.category) ?? []), c.ratio]);
  const byCategory: Calibration['by_category'] = {};
  for (const [cat, ratios] of [...groups.entries()].sort()) {
    const med = median(ratios);
    const shrunk = (ratios.length * med + PRIOR_WEIGHT * globalMedian) / (ratios.length + PRIOR_WEIGHT);
    byCategory[cat] = { n: ratios.length, median: round(med, 4),
      multiple: round(clamp(shrunk * FDV_UPLIFT, 0.04, 0.9), 4) };
  }
  const shown = [...comps].sort((a, b) => b.tvl_usd - a.tvl_usd).slice(0, COMP_ROWS)
    .map((c) => ({ ...c, ratio: round(c.ratio, 4) }));
  return { global_median: round(globalMedian, 4), comp_count: comps.length,
    by_category: byCategory, comps: shown };
}

/** Category multiple for a protocol; uncalibrated categories fall back to the global median. */
export function categoryMultiple(p: SnapshotProtocol, cal: Calibration): { multiple: number; comps: number } {
  const hit = p.category !== null ? cal.by_category[p.category] : undefined;
  if (hit) return { multiple: hit.multiple, comps: hit.n };
  return { multiple: round(clamp(cal.global_median * FDV_UPLIFT, 0.04, 0.9), 4), comps: 0 };
}

// ---------------------------------------------------------------- the value model

export interface Breakdown {
  category_multiple: number; category_comps: number;
  momentum: number; endurance: number; breadth: number; scale: number;
  age_days: number | null; growth_pct: number | null;
}
export interface Scored { implied: number; heat: number; confidence: number; tier: string; parts: Breakdown; }

export const momentumFactor = (change7d: number | null): number =>
  change7d === null ? 0.97 : 1 + 0.45 * clamp(change7d, -40, 60) / 100;
export const enduranceFactor = (age: number | null): number =>
  age === null ? 0.85 : 0.72 + 0.28 * (1 - Math.exp(-age / 540));
export const breadthFactor = (chains: number): number =>
  1 + Math.min(0.12, 0.03 * Math.log2(Math.max(1, chains)));
export const scaleFactor = (tvl: number): number =>
  clamp(Math.pow(Math.max(tvl, 1) / 1e8, -0.06), 0.78, 1.08);
export const tierOf = (implied: number): string =>
  implied >= 250e6 ? 'S' : implied >= 75e6 ? 'A' : implied >= 20e6 ? 'B' : 'C';

/** Heat 0-100: how hard to farm it now — size of prize, momentum, endurance, breadth. */
export function heatScore(p: SnapshotProtocol, implied: number, age: number | null): number {
  const prize = clamp((Math.log10(Math.max(implied, 1)) - 6) / 3, 0, 1) * 42;      // $1M..$1B
  const mom = clamp(((p.change_7d ?? 0) + 15) / 40, 0, 1) * 24;                      // -15%..+25%
  const end = clamp((age ?? 270) / 900, 0, 1) * 20;
  const brd = clamp(Math.log2(Math.max(1, p.chains.length)) / 4, 0, 1) * 14;
  return Math.round(prize + mom + end + brd);
}

/** Confidence 0-100: how much of the model rests on reported figures vs fallbacks. */
export function confidenceScore(p: SnapshotProtocol, comps: number, watchlist: boolean): number {
  let s = 46;
  if (p.change_7d !== null) s += 16;
  if (p.listed_at !== null) s += 14;
  if (p.category !== null) s += 8;
  s += Math.min(10, comps * 2);
  if (watchlist) s += 6;
  return Math.min(98, s);
}

export function scoreProtocol(p: SnapshotProtocol, asOf: string, cal: Calibration, watchlist: boolean): Scored {
  const age = ageDays(asOf, p.listed_at);
  const { multiple, comps } = categoryMultiple(p, cal);
  const parts: Breakdown = {
    category_multiple: multiple, category_comps: comps,
    momentum: round(momentumFactor(p.change_7d), 4),
    endurance: round(enduranceFactor(age), 4),
    breadth: round(breadthFactor(p.chains.length), 4),
    scale: round(scaleFactor(p.tvl_usd), 4),
    age_days: age, growth_pct: p.change_7d,
  };
  const implied = Math.max(1, Math.round(p.tvl_usd * multiple
    * parts.momentum * parts.endurance * parts.breadth * parts.scale));
  return { implied, heat: heatScore(p, implied, age),
    confidence: confidenceScore(p, comps, watchlist), tier: tierOf(implied), parts };
}

// ---------------------------------------------------------------- farm plans

/** Deterministic per-protocol variation: same slug, same plan, every run. */
function hashOf(slug: string): number {
  let h = 2166136261;
  for (const ch of slug) { h ^= ch.codePointAt(0)!; h = Math.imul(h, 16777619); }
  return (h >>> 0) / 4294967296;
}
const pick = <T,>(xs: T[], r: number): T => xs[Math.floor(r * xs.length) % xs.length]!;

/** Gas reality by chain class, so costs read like the chain the reader will actually pay on. */
function gasFor(chain: string): { token: string; tx: string; setup: string } {
  if (chain === 'Ethereum') return { token: 'ETH', tx: '$4-$15', setup: '$10-$30' };
  if (chain === 'Solana') return { token: 'SOL', tx: 'under $0.05', setup: 'under $1' };
  if (chain === 'Bitcoin') return { token: 'BTC', tx: '$2-$8', setup: '$5-$15' };
  if (chain === 'Tron') return { token: 'TRX', tx: '$1-$4', setup: '$3-$8' };
  return { token: 'the chain gas token', tx: '$0.05-$0.60', setup: '$1-$3' };
}

/** Capital sized to the protocol: big TVL, deeper qualifying position; small TVL, cheap option. */
function capitalFor(tvl: number): number {
  if (tvl >= 1e9) return 1000;
  if (tvl >= 3e8) return 500;
  if (tvl >= 1e8) return 250;
  if (tvl >= 5e7) return 150;
  if (tvl >= 2e7) return 100;
  return 50;
}

/** The category's core qualifying action, in verbs a farmer can execute today. */
function coreAction(p: SnapshotProtocol, capital: number, chain: string, r: number): string {
  const c = (p.category ?? '').toLowerCase(), n = p.name;
  if (c.includes('curator') || c.includes('allocator'))
    return `Deposit $${capital} of USDC into a ${n} curated vault on ${chain} — pick the vault with the deepest TVL, not the highest headline APY, and keep the vault shares in the farm wallet`;
  if (c.includes('lend') || c.includes('uncollateralized'))
    return `Supply $${capital} of USDC to ${n} on ${chain}, then borrow about 30% back against it and repay within a week, so the wallet shows both sides of the market`;
  if (c.includes('cdp') || c.includes('stablecoin') || c.includes('dual-token'))
    return `Mint roughly $${capital} of ${n}'s stable asset on ${chain} against over-collateralised backing (keep the ratio above 200%) and hold the minted balance instead of selling it`;
  if (c.includes('dex') || c.includes('liquidity manager'))
    return `Add $${capital} of liquidity to ${n}'s deepest stable or blue-chip pool on ${chain}; on a concentrated-liquidity pool use a wide range so the position stays in range without daily rebalancing`;
  if (c.includes('derivative') || c.includes('options') || c.includes('synthetic'))
    return `Deposit $${capital} of USDC margin on ${n} (${chain}) and open one small, fully hedged position — long and short legs that cancel — so volume accrues without directional risk`;
  if (c.includes('rwa'))
    return `Buy or mint $${capital} of ${n}'s tokenised yield asset on ${chain} and hold it in the farm wallet; complete any KYC the issuer requires once, early, before a snapshot window opens`;
  if (c.includes('restak') || c.includes('staking pool') || c.includes('collateral'))
    return `Stake $${capital} of the base asset through ${n} on ${chain} and keep the receipt token liquid in the wallet — do not re-deposit it elsewhere, so the stake stays attributable`;
  if (c.includes('yield') || c.includes('leveraged farm') || c.includes('farm'))
    return `Deposit $${capital} into ${n}'s flagship yield vault on ${chain} and switch on auto-compounding if offered, so the balance grows without extra transactions`;
  if (c.includes('basis'))
    return `Deposit $${capital} of USDC into ${n}'s basis vault on ${chain} and leave it through at least one full funding cycle rather than chasing the first yield print`;
  if (c.includes('prediction'))
    return `Fund the wallet with $${capital} and take two or three small positions in ${n}'s most liquid markets on ${chain}, sized so a total loss on one is a rounding error`;
  if (c.includes('insurance'))
    return `Buy $${capital} of cover through ${n} on ${chain} for a protocol you already use, and keep the policy active for its full term`;
  if (c.includes('launchpad') || c.includes('token locker'))
    return `Lock or stake $${capital} through ${n} on ${chain} for the longest tier you can afford to leave untouched, and join one launch or lock event end to end`;
  if (c.includes('privacy'))
    return `Shield $${capital} through ${n} on ${chain} and make one private transfer to a second wallet you control, keeping the compliance/viewing keys backed up offline`;
  if (c.includes('chain') || c.includes('payments'))
    return `Bridge $${capital} onto ${chain} and use ${n}'s native app for one real payment or transfer a week, keeping a small native balance for fees at all times`;
  if (c.includes('index') || c.includes('reserve'))
    return `Buy $${capital} of ${n}'s index or reserve asset on ${chain} and hold it rather than trading it, so the wallet reads as a holder, not a flipper`;
  if (c.includes('governance'))
    return `Deposit $${capital} into ${n} on ${chain} and delegate or vote with whatever governance weight the position carries, every time a vote opens`;
  return pick([
    `Deposit $${capital} of USDC into ${n} on ${chain} through its main app and keep the position open — the flagship product, not a side pool`,
    `Put $${capital} to work in ${n}'s core product on ${chain} and leave the receipt or share token sitting in the farm wallet`,
  ], r);
}

/** A second, different qualifying action so the wallet does not look like a one-transaction sybil. */
function secondAction(p: SnapshotProtocol, capital: number, chain: string, other: string | null, r: number): string {
  const c = (p.category ?? '').toLowerCase(), n = p.name, half = Math.max(25, Math.round(capital / 2));
  if (other !== null && p.chains.length >= 4)
    return `Repeat a smaller $${half} position on ${other}, ${n}'s second chain, so the wallet qualifies on two deployments instead of one`;
  if (c.includes('lend') || c.includes('cdp'))
    return `A week later, top the position up by $${half} and adjust the borrow once — a second, dated interaction beats one big deposit`;
  if (c.includes('dex'))
    return `Swap $${half} through ${n} on ${chain} in both directions across two different days, then leave the LP position untouched`;
  if (c.includes('curator') || c.includes('allocator') || c.includes('yield'))
    return `Split a second $${half} into a different ${n} vault or strategy on ${chain}, so the wallet is not concentrated in a single vault`;
  return pick([
    `Add a second, smaller $${half} interaction a week later — top up, claim yield, or use a second ${n} feature — so activity spans more than one snapshot`,
    `Use one adjacent ${n} feature with $${half} (a second pool, vault or market on ${chain}) rather than putting everything in a single position`,
  ], r);
}

/**
 * Seven concrete steps per protocol, generated from its category, chains, TVL, age and heat:
 * wallet hygiene, the core position, a second action, weekly cadence, hold window, claim safety,
 * and the log/exit rule. Every step states its cost and its time.
 */
export function farmSteps(p: SnapshotProtocol, age: number | null, heat: number): string[] {
  const r = hashOf(p.slug);
  const chain = p.chains[0] ?? 'its main chain';
  const other = p.chains.length > 1 ? p.chains[1]! : null;
  const gas = gasFor(chain);
  const capital = capitalFor(p.tvl_usd);
  const hold = heat >= 70 ? 90 : heat >= 50 ? 60 : age !== null && age < 180 ? 60 : 45;
  const weekly = pick(['one small top-up or claim', 'one swap, borrow adjustment or vote',
    'one deposit or withdrawal of a few dollars'], r);
  const steps = [
    `Start a fresh wallet used only for ${p.name}, fund it with ${gas.token} for gas plus the $${capital} position, and store the seed phrase offline — never reuse a wallet that farms everything. Cost: ${gas.setup} of gas to set up. Time: 10 minutes.`,
    `${coreAction(p, capital, chain, r)}. Cost: $${capital} of capital plus ${gas.tx} gas. Time: 15-20 minutes.`,
    `${secondAction(p, capital, chain, other, r)}. Cost: about ${gas.tx} gas. Time: 10 minutes.`,
    `Keep a weekly cadence for ${Math.round(hold / 7)} weeks: ${weekly} each week on ${chain}, varying the amount slightly, so the wallet shows a living user rather than a snapshot tourist. Cost: ${gas.tx} gas a week. Time: 5-10 minutes a week.`,
    `Hold the main position for at least ${hold} days${age !== null && age < 365 ? ` — ${p.name} has run under a year with no token recorded, so early, sustained activity is exactly what a launch snapshot rewards` : ''} and do not withdraw everything the moment a points page appears. Cost: the $${capital} stays deployed; budget for a 10-20% mark-to-market swing. Time: ${hold} days.`,
    `Check ${p.name}'s own app and official channels weekly for a points, season or claim announcement, and claim only from links the protocol itself publishes — a real claim never asks for a seed phrase or a payment to unlock. Cost: nothing to check; refuse any 'claim fee'. Time: 5 minutes a week.`,
    `Log the wallet, dates, amounts and transaction hashes, and set the exit rule now: unwind if TVL falls 40% from $${Math.round(p.tvl_usd / 1e6)}M, the app goes quiet for a month, or no launch signal appears within ${hold + 60} days. Cost: nothing but the log. Time: 5 minutes.`,
  ];
  return steps.map((s) => (s.length > 600 ? `${s.slice(0, 596)}...` : s));
}

// ---------------------------------------------------------------- board assembly

export interface BoardRow {
  rank: number; slug: string; name: string; category: string | null; chains: string[];
  tvl_usd: number; change_7d: number | null; listed_at: string | null; age_days: number | null;
  watchlist: boolean; tier: string; heat: number; confidence: number;
  implied_value_usd: number; multiple: number; breakdown: Breakdown; farm_steps: string[];
}
export interface RadarData {
  as_of: string; source: string; floor_usd: number; model_version: string;
  universe: number; watchlist_size: number; board_size: number; early_size: number;
  traded_size: number; calibration: Calibration; rows: BoardRow[];
}

export function buildRadar(snapshot: Snapshot): { board: BoardRow[]; radar: RadarData } {
  const cal = calibrate(snapshot);
  const watch = new Set(snapshot.watchlist);
  const bySlug = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const chosen = new Map<string, SnapshotProtocol>();
  for (const slug of snapshot.watchlist) {
    const p = bySlug.get(slug);
    if (p) chosen.set(slug, p);                       // the floor: every watchlist slug, always
  }
  // Early radar: strongest pre-token protocols below the floor, same exclusions as the watchlist
  // rule, ranked by the model's implied value rather than raw TVL.
  const early = snapshot.protocols
    .filter((p) => !chosen.has(p.slug) && isRankable(p) && p.tvl_usd < snapshot.floor_usd)
    .map((p) => ({ p, s: scoreProtocol(p, snapshot.as_of, cal, false) }))
    .sort((a, b) => b.s.implied - a.s.implied || (a.p.slug < b.p.slug ? -1 : 1))
    .slice(0, EARLY_ROWS);
  for (const { p } of early) chosen.set(p.slug, p);

  const scored = [...chosen.values()]
    .map((p) => ({ p, s: scoreProtocol(p, snapshot.as_of, cal, watch.has(p.slug)) }))
    .sort((a, b) => b.s.implied - a.s.implied || b.p.tvl_usd - a.p.tvl_usd
      || (a.p.slug < b.p.slug ? -1 : 1));
  const board: BoardRow[] = scored.map(({ p, s }, i) => ({
    rank: i + 1, slug: p.slug, name: p.name, category: p.category, chains: p.chains,
    tvl_usd: p.tvl_usd, change_7d: p.change_7d, listed_at: p.listed_at,
    age_days: s.parts.age_days, watchlist: watch.has(p.slug), tier: s.tier,
    heat: s.heat, confidence: s.confidence, implied_value_usd: s.implied,
    multiple: round(s.implied / Math.max(1, p.tvl_usd), 3), breakdown: s.parts,
    farm_steps: farmSteps(p, s.parts.age_days, s.heat),
  }));
  const radar: RadarData = {
    as_of: snapshot.as_of, source: snapshot.source, floor_usd: snapshot.floor_usd,
    model_version: MODEL_VERSION, universe: snapshot.protocols.length,
    watchlist_size: snapshot.watchlist.length, board_size: board.length,
    early_size: board.filter((r) => !r.watchlist).length,
    traded_size: snapshot.protocols.filter((p) => !isPreToken(p)).length,
    calibration: cal, rows: board,
  };
  return { board, radar };
}

/** Why the gate would refuse this board, or null. Mirrors the scorer's board checks. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  if (board.length < 100 || board.length > 4000) return `${board.length} rows, outside 100..4000`;
  const slugs = new Set(board.map((r) => r.slug));
  if (slugs.size !== board.length) return 'a slug appears twice';
  const known = new Set(snapshot.protocols.map((p) => p.slug));
  for (const r of board) if (!known.has(r.slug)) return `${r.slug} is not in the snapshot`;
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length) return `misses watchlist: ${missing.slice(0, 5).join(', ')}`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  for (let i = 1; i < board.length; i++)
    if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd)
      return `value rises at rank ${i + 1}`;
  if (board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd)
    return 'every row shares one implied value';
  for (const r of board) {
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0)
      return `${r.slug} implied value ${r.implied_value_usd}`;
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return `${r.slug} farm step count`;
    for (const s of r.farm_steps)
      if (s.trim().length < 20 || s.trim().length > 600) return `${r.slug} farm step ${s.trim().length} chars`;
  }
  return null;
}

export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new SnapshotError('snapshot.json is not JSON'); }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    throw new SnapshotError('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of))
    throw new SnapshotError('snapshot.json has no as_of date');
  if (!Array.isArray(o.protocols) || !Array.isArray(o.watchlist))
    throw new SnapshotError('snapshot.json lacks protocols/watchlist arrays');
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null) throw new SnapshotError(`protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string'
      || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd))
      throw new SnapshotError(`protocol ${i} lacks slug, name or TVL`);
    const num = (x: unknown): number | null =>
      typeof x === 'number' && Number.isFinite(x) ? x : null;
    const str = (x: unknown): string | null => (typeof x === 'string' ? x : null);
    return { slug: p.slug, name: p.name, category: str(p.category),
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd, change_7d: num(p.change_7d), mcap_usd: num(p.mcap_usd),
      listed_at: str(p.listed_at), gecko_id: str(p.gecko_id), symbol: str(p.symbol) };
  });
  return { as_of: o.as_of, source: typeof o.source === 'string' ? o.source : '',
    floor_usd: typeof o.floor_usd === 'number' && o.floor_usd > 0 ? o.floor_usd : 50_000_000,
    protocols, watchlist: o.watchlist.filter((s): s is string => typeof s === 'string') };
}

/** The dashboard's whole dataset as one script: no fetch, no network, deterministic bytes. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
