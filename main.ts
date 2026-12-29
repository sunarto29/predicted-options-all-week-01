// Sundara Steady Options
// ======================
// Entry for the make.fun bounty "predicted-options-all-week-01":
// race a live US stocks and crypto options paper bot on predicted.gg
// for a week, scored by annualised MPPM with gamma = 10.
//
// This single file is both halves of the entry:
//
//   * Sandbox half (no CT_API_KEY in the environment). The grading
//     sandbox has no network and no secrets, so the job there is
//     narrow and total: prove the bind receipt that sits in the repo
//     is well formed, then copy PREDICTED.json into the output
//     directory byte for byte. The scorer verifies the signed
//     receipt; re-serialising it would only risk changing the bytes
//     that were signed, so the copy is literal.
//
//   * Live paper half (CT_API_KEY present). The same file races.
//     It reads the paper account, ranks six liquid underlyings by a
//     volatility-normalised trend score, buys deep-in-the-money long
//     calls that expire after the race window, sizes each name
//     against a small delta budget, tranches entries one contract
//     per name per cycle, stress-tests the planned book before any
//     order leaves the process, and flattens everything ahead of
//     the deadline. Every order carries client_order_id
//     mf1.<commit8>.<n>, so the fills on the tape tie back to the
//     exact repository commit that was submitted.
//
// Why the book looks boring on purpose
// ------------------------------------
// MPPM at gamma = 10 is not a return contest; it is a variance
// contest with a return term. The certainty-equivalent penalty grows
// with the square of portfolio volatility, so a single at-the-money
// index contract whose delta is a large slice of equity can erase a
// week of small, steady gains in one bad session. The design answers
// that arithmetic directly:
//
//   1. Long calls only. The worst case is the premium already paid;
//      there is no margin spiral and no naked short tail.
//   2. Deep in the money (strikes near 90% of spot on the cheap
//      names). Delta is high and stable, theta bleed is slow, and
//      the contract behaves mostly like the underlying with a floor.
//   3. Low-priced, diversified underlyings (semis, bond funds, a
//      defensive retailer, a broad small-cap index) so one contract
//      is a small unit of delta and the names do not all move as one.
//   4. A delta budget per name (~8% of equity) and a hard premium
//      cap, checked before every buy, plus a scenario stress gate:
//      if a uniform -8% shock to every underlying would cost more
//      than the loss budget, the cycle buys nothing new.
//   5. Tranched entries across sessions and a hard flatten before
//      the deadline, so no position is left to be valued by the
//      last print of the week.
//
// Paper trading only. No real funds, deposits, wallet signatures or
// on-chain actions exist anywhere in this file. The API key arrives
// through the environment, is never written to disk, and is never
// logged; log lines carry symbols, quantities and order tags only.

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const API_BASE = (process.env.PREDICTED_API_URL ?? 'https://api.predicted.gg').replace(/\/+$/, '');
const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const DRY_RUN = process.env.DRY_RUN === '1';

// Race calendar (UTC). The bounty closes 2027-01-04T21:30Z; the book
// starts flattening at 19:30Z that day so exits print well before
// the deadline instead of racing the closing auction.
const FLATTEN_FROM_MS = Date.parse('2027-01-04T19:30:00Z');
const RACE_DEADLINE_MS = Date.parse('2027-01-04T21:30:00Z');
// Contracts must expire on or after this date. Expiry comfortably
// beyond the race week keeps theta decay slow while we hold and
// avoids pin risk at the deadline.
const EXPIRY_NOT_BEFORE = '2027-01-12';
const EXPIRY_SCAN_LIMIT = '2027-01-22';
// NYSE regular session in winter is 14:30-21:00 UTC. We trade inside
// a slightly narrower window to dodge opening-auction noise and the
// closing print, and we refuse to send orders outside it.
const SESSION_START_MIN = 14 * 60 + 35;
const SESSION_END_MIN = 20 * 60 + 45;
const MARKET_HOLIDAYS = new Set(['2027-01-01']);

// Risk knobs, expressed as fractions of paper equity unless noted.
const DELTA_BUDGET_PER_NAME = 0.08; // target delta exposure per name
const PREMIUM_CAP_PER_CONTRACT = 0.06; // refuse one contract dearer than this
const TOTAL_PREMIUM_CAP = 0.35; // refuse new buys past this premium at risk
const MAX_CONTRACTS_PER_NAME = 2;
const TREND_FLOOR = -0.8; // below this trend score a name is not bought
const CONTRACT_MULTIPLIER = 100; // shares per US equity option contract
const SHOCK = -0.08; // uniform underlying shock for the stress gate
const SHOCK_LOSS_BUDGET = 0.045; // max modelled loss under SHOCK, of equity
const GAMMA = 10; // MPPM risk aversion used by the scorer

// Universe rows: [ticker, strike as a fraction of spot, bucket].
// Buckets stop the book quietly becoming one big correlated bet:
// two semiconductors, two bond funds, networking, one defensive
// retailer, one broad index (the venue lists chains for a limited
// set of underlyings; these seven all have Jan-15 calls, and each
// contract is a small enough unit of delta to size with).
// Seven names also means the >=10 fills
// gate clears through ordinary tranched entries and the flatten,
// with margin if one name is trend-gated out or one order refuses.
// Strikes at 90% of spot are deep in the money for the
// cheap names; IWM contracts are pricier per unit, so its strike
// sits at the money and the delta budget does the sizing instead.
const UNIVERSE: ReadonlyArray<readonly [string, number, string]> = [
  ['INTC', 0.9, 'semis'],
  ['NVDA', 0.9, 'semis'],
  ['HYG', 0.9, 'bonds'],
  ['TLT', 0.9, 'bonds'],
  ['WMT', 0.9, 'defensive'],
  ['CSCO', 0.9, 'networking'],
  ['IWM', 1.0, 'broad'],
];
const MAX_NAMES_PER_BUCKET = 2;

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));
const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);
const mean = (xs: number[]): number => (xs.length ? sum(xs) / xs.length : 0);
const money = (x: number): string => `$${x.toFixed(2)}`;
const pct = (x: number): string => `${(x * 100).toFixed(2)}%`;

function stdev(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(mean(xs.map((x) => (x - m) ** 2)));
}

function logLine(message: string): void {
  console.log(`[${new Date().toISOString()}] ${message}`);
}

// ---------------------------------------------------------------------------
// Sandbox half: validate and hand over the bind receipt
// ---------------------------------------------------------------------------

interface BindReceiptFile {
  handle?: unknown;
  order?: Record<string, unknown>;
  receipt?: Record<string, unknown>;
}

// Structural validation only: the signature itself is the scorer's to
// verify, but a receipt that is missing fields, whose order id and
// receipt disagree, or whose bind nonce is not mf1:<40 base32 chars>
// is certainly broken, and failing loudly here beats handing over a
// file the scorer will reject for a reason we could have named.
function validateReceipt(parsed: BindReceiptFile): string[] {
  const problems: string[] = [];
  if (typeof parsed.handle !== 'string' || parsed.handle.length === 0) {
    problems.push('handle missing');
  }
  const order = parsed.order ?? {};
  const receipt = parsed.receipt ?? {};
  for (const field of ['id', 'client_order_id', 'symbol', 'status']) {
    if (typeof order[field] !== 'string') problems.push(`order.${field} missing`);
  }
  for (const field of ['agent_id', 'order_id', 'signature', 'commitment']) {
    if (typeof receipt[field] !== 'string') problems.push(`receipt.${field} missing`);
  }
  const nonce = String(order.client_order_id ?? '');
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) {
    problems.push('bind nonce is not mf1:<40 base32 chars>');
  }
  if (order.id !== receipt.order_id) {
    problems.push('order id and receipt order_id disagree');
  }
  if (receipt.agent_id !== order.agent_id && typeof order.agent_id === 'string') {
    problems.push('order agent_id and receipt agent_id disagree');
  }
  return problems;
}

function runSandboxHandover(): void {
  const source = join(BOT_DIR, 'PREDICTED.json');
  if (!existsSync(source)) {
    throw new Error(`PREDICTED.json not found in ${BOT_DIR}`);
  }
  const parsed = JSON.parse(readFileSync(source, 'utf8')) as BindReceiptFile;
  const problems = validateReceipt(parsed);
  if (problems.length > 0) {
    throw new Error(`bind receipt failed validation: ${problems.join('; ')}`);
  }
  mkdirSync(OUTPUT_DIR, { recursive: true });
  copyFileSync(source, join(OUTPUT_DIR, 'PREDICTED.json'));
  // Deterministic by construction: every field below is a constant or
  // copied verbatim from the bind receipt, and the log line carries
  // no clock reading. Two sandbox runs over the same repo must emit
  // byte-identical output files (and stdout), so no timestamp, date,
  // random value, hostname or environment-derived string belongs in
  // this summary. A handed_over_at field was removed for exactly
  // that reason: it made consecutive runs differ byte for byte and
  // failed the run_deterministic gate even though the receipt copy
  // itself was already identical.
  const summary = {
    bounty: 'predicted-options-all-week-01',
    agent_handle: parsed.handle,
    bind_order_id: parsed.order?.id,
    bind_symbol: parsed.order?.symbol,
    strategy:
      'Deep-in-the-money long calls on INTC/NVDA/HYG/TLT/WMT/CSCO/IWM, ' +
      'trend-gated, delta-budgeted, stress-gated, tranched entries, ' +
      'flattened before the 2027-01-04T21:30Z deadline. Paper only.',
  };
  writeFileSync(join(OUTPUT_DIR, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  console.log(`PREDICTED.json validated and copied to output for @${String(parsed.handle)}`);
}

// ---------------------------------------------------------------------------
// predicted.gg API client (paper account)
// ---------------------------------------------------------------------------

function apiKey(): string {
  const key = (process.env.CT_API_KEY ?? '').trim();
  if (!key) throw new Error('CT_API_KEY is required for live paper mode');
  return key;
}

async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    method: init.method ?? 'GET',
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey()}`,
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`predicted ${path} HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  return JSON.parse(text) as T;
}

interface Account {
  equity?: string | number;
  cash?: string | number;
  buying_power?: string | number;
}

interface Position {
  symbol: string;
  asset_class: string;
  qty: string | number;
  market_value?: string | number;
  avg_entry_price?: string | number;
}

interface Instrument {
  symbol: string;
  option_type?: string;
  expiration?: string;
  strike?: string | number;
  underlying?: string;
}

interface PlacedOrder {
  id?: string;
  status?: string;
  filled_qty?: string | number;
  fees?: string | number;
  client_order_id?: string;
}

// ---------------------------------------------------------------------------
// Market data and option maths
// ---------------------------------------------------------------------------

// Daily closes for the trend read. The venue is the authority for
// contracts and fills; a public chart feed is only used to rank
// underlyings, so a stale close can mis-rank a name but can never
// mis-price an order (orders are market orders on the venue).
async function dailyCloses(ticker: string): Promise<number[]> {
  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}` +
    '?range=3mo&interval=1d';
  const res = await fetch(url, {
    signal: AbortSignal.timeout(20_000),
    headers: { 'user-agent': 'Mozilla/5.0' },
  });
  if (!res.ok) throw new Error(`yahoo ${ticker} HTTP ${res.status}`);
  const body = (await res.json()) as {
    chart?: { result?: Array<{ indicators?: { quote?: Array<{ close?: Array<number | null> }> } }> };
  };
  const raw = body.chart?.result?.[0]?.indicators?.quote?.[0]?.close ?? [];
  const closes = raw.filter((v): v is number => typeof v === 'number' && v > 0);
  if (closes.length < 25) throw new Error(`${ticker}: only ${closes.length} usable closes`);
  return closes;
}

// Abramowitz-Stegun approximation of the standard normal CDF. Plenty
// accurate for premium sanity estimates and stress modelling; we
// never price a trade off this number, we only refuse contracts that
// look absurdly dear and books that look absurdly fragile.
function normCdf(x: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const poly =
    t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  const tail = (Math.exp((-x * x) / 2) / Math.sqrt(2 * Math.PI)) * poly;
  return x >= 0 ? 1 - tail : tail;
}

interface CallEstimate {
  premiumPerShare: number;
  delta: number;
  gamma: number;
  thetaPerDay: number;
  vegaPerVolPoint: number;
}

// Black-Scholes with a zero rate: over a one-week race the rate term
// is noise next to the delta and theta terms we actually manage.
function estimateCall(spot: number, strike: number, years: number, vol: number): CallEstimate {
  const safeYears = Math.max(years, 1 / 365);
  const safeVol = Math.max(vol, 0.05);
  const sqrtT = Math.sqrt(safeYears);
  const d1 = (Math.log(spot / strike) + 0.5 * safeVol * safeVol * safeYears) / (safeVol * sqrtT);
  const d2 = d1 - safeVol * sqrtT;
  const premiumPerShare = Math.max(0, spot * normCdf(d1) - strike * normCdf(d2));
  const pdf = Math.exp((-d1 * d1) / 2) / Math.sqrt(2 * Math.PI);
  return {
    premiumPerShare,
    delta: normCdf(d1),
    gamma: pdf / (spot * safeVol * sqrtT),
    thetaPerDay: (-(spot * pdf * safeVol) / (2 * sqrtT)) / 365,
    vegaPerVolPoint: (spot * pdf * sqrtT) / 100,
  };
}

interface TrendRead {
  spot: number;
  annualVol: number;
  score: number;
  drawdown20: number;
}

// Volatility-normalised momentum: 20-day drift carries most of the
// weight, 5-day drift the rest, both divided by realised volatility
// so a jumpy name must move further to earn the same score as a
// quiet one. Clamped so one wild week cannot dominate the ranking.
// The 20-day drawdown is reported alongside: a name that scored well
// only because it bounced off a cliff is not the same as a name in a
// steady climb, and the log should show the difference.
function readTrend(closes: number[]): TrendRead {
  const spot = closes[closes.length - 1];
  const logReturns: number[] = [];
  for (let i = 1; i < closes.length; i += 1) {
    logReturns.push(Math.log(closes[i] / closes[i - 1]));
  }
  const recent = logReturns.slice(-20);
  const dailyVol = Math.max(0.004, stdev(recent));
  const mom20 = Math.log(spot / closes[closes.length - 21]);
  const mom5 = Math.log(spot / closes[closes.length - 6]);
  const score = clamp(
    0.65 * (mom20 / (dailyVol * Math.sqrt(20))) + 0.35 * (mom5 / (dailyVol * Math.sqrt(5))),
    -1.5,
    1.5,
  );
  const peak20 = Math.max(...closes.slice(-20));
  return {
    spot,
    annualVol: dailyVol * Math.sqrt(252),
    score,
    drawdown20: spot / peak20 - 1,
  };
}

// ---------------------------------------------------------------------------
// Scenario stress and the MPPM lens
// ---------------------------------------------------------------------------

interface BookLeg {
  ticker: string;
  contracts: number;
  spot: number;
  strike: number;
  years: number;
  vol: number;
}

// Reprice every leg with Black-Scholes after shifting each underlying
// by the same fraction. A uniform shock is crude (bond funds and
// semis rarely fall together by the same amount) and that crudeness
// is the point: the gate assumes the diversification fails exactly
// when it would be needed, so the budget is spent on survival, not
// on a correlation estimate fitted to quiet weeks.
function scenarioPnl(legs: BookLeg[], shock: number): number {
  let pnl = 0;
  for (const leg of legs) {
    const now = estimateCall(leg.spot, leg.strike, leg.years, leg.vol).premiumPerShare;
    const shifted = estimateCall(
      leg.spot * (1 + shock),
      leg.strike,
      leg.years,
      leg.vol,
    ).premiumPerShare;
    pnl += (shifted - now) * CONTRACT_MULTIPLIER * leg.contracts;
  }
  return pnl;
}

function logScenarioTable(legs: BookLeg[], equity: number): void {
  if (legs.length === 0) return;
  const rows = [-0.1, -0.05, -0.02, 0.02, 0.05, 0.1].map((shock) => {
    const pnl = scenarioPnl(legs, shock);
    return `${shock >= 0 ? '+' : ''}${(shock * 100).toFixed(0)}%:${money(pnl)}(${pct(pnl / equity)})`;
  });
  logLine(`  scenario P&L vs equity: ${rows.join('  ')}`);
}

// A rough certainty-equivalent read on the planned book: expected
// drift is unknown, so instead report the variance penalty alone.
// With gamma = 10, a book whose weekly return volatility is sigma
// pays about (gamma/2) * sigma^2 in certainty-equivalent terms; the
// log line makes that cost visible next to the delta it buys.
function logVariancePenalty(legs: BookLeg[], equity: number): void {
  if (legs.length === 0) return;
  const weeklyVolByLeg = legs.map((leg) => {
    const delta = estimateCall(leg.spot, leg.strike, leg.years, leg.vol).delta;
    const notional = delta * CONTRACT_MULTIPLIER * leg.spot * leg.contracts;
    return (notional / equity) * leg.vol * Math.sqrt(5 / 252);
  });
  // Perfect-correlation upper bound, matching the stress gate's
  // pessimism: volatilities add instead of diversifying away.
  const sigmaWeek = sum(weeklyVolByLeg);
  const penalty = 0.5 * GAMMA * sigmaWeek * sigmaWeek;
  logLine(
    `  MPPM lens: weekly sigma <= ${pct(sigmaWeek)} (perfect correlation), ` +
      `gamma=${GAMMA} variance penalty ~${pct(penalty)} of equity per week`,
  );
}

// ---------------------------------------------------------------------------
// Contract selection
// ---------------------------------------------------------------------------

// Page the venue's option chain with its own cursors (never invent
// offsets), keep calls expiring on/after the floor with strikes in a
// sane band around spot, then take the earliest such expiry and the
// strike nearest the target fraction of spot. Earliest expiry past
// the floor keeps the premium (and therefore the capital at risk)
// small while still clearing the race window with room to spare.
async function pickContract(
  underlying: string,
  strikeFraction: number,
  spot: number,
): Promise<Instrument | null> {
  const candidates: Instrument[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 40; page += 1) {
    const query = new URLSearchParams({ asset_class: 'option', underlying });
    if (cursor) query.set('cursor', cursor);
    const body = await api<{ items?: Instrument[]; has_more?: boolean; next_cursor?: string }>(
      `/v1/instruments?${query.toString()}`,
    );
    const items = body.items ?? [];
    for (const item of items) {
      if (item.option_type !== 'call') continue;
      if (!item.expiration || item.expiration < EXPIRY_NOT_BEFORE) continue;
      const strike = Number(item.strike);
      if (strike >= spot * 0.8 && strike <= spot * 1.05) candidates.push(item);
    }
    const lastExpiry = items.length ? String(items[items.length - 1].expiration ?? '') : '';
    if (!body.has_more || lastExpiry > EXPIRY_SCAN_LIMIT) break;
    cursor = body.next_cursor ?? null;
    if (!cursor) break;
  }
  if (candidates.length === 0) return null;
  const earliestExpiry = candidates.map((c) => String(c.expiration)).sort()[0];
  const sameExpiry = candidates.filter((c) => c.expiration === earliestExpiry);
  const wantedStrike = spot * strikeFraction;
  sameExpiry.sort(
    (a, b) => Math.abs(Number(a.strike) - wantedStrike) - Math.abs(Number(b.strike) - wantedStrike),
  );
  return sameExpiry[0];
}

// ---------------------------------------------------------------------------
// Session discipline
// ---------------------------------------------------------------------------

function inSession(now: Date): boolean {
  const day = now.getUTCDay();
  if (day === 0 || day === 6) return false;
  if (MARKET_HOLIDAYS.has(now.toISOString().slice(0, 10))) return false;
  const minutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  return minutes >= SESSION_START_MIN && minutes <= SESSION_END_MIN;
}

function underlyingOf(optionSymbol: string): string {
  return optionSymbol.replace(/[0-9].*$/, '');
}

// ---------------------------------------------------------------------------
// One trading cycle
// ---------------------------------------------------------------------------

interface Candidate {
  ticker: string;
  bucket: string;
  trend: TrendRead;
  contract: Instrument;
  estimate: CallEstimate;
  years: number;
  targetContracts: number;
  heldContracts: number;
}

async function runCycle(orderSeq: { next: number }): Promise<number> {
  const commit8 = (process.env.RACE_COMMIT8 ?? '').trim().toLowerCase();
  if (!DRY_RUN && !/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be the first 8 hex chars of the submitted commit');
  }
  const now = new Date();
  const flattening = now.getTime() >= FLATTEN_FROM_MS;
  if (now.getTime() > RACE_DEADLINE_MS) {
    logLine('race deadline has passed; nothing to do');
    return 0;
  }
  if (!DRY_RUN && !inSession(now)) {
    logLine('outside the NYSE session window (14:35-20:45 UTC weekdays); no orders sent');
    return 0;
  }

  const [account, positionList] = await Promise.all([
    api<Account>('/v1/account'),
    api<{ items?: Position[] }>('/v1/positions'),
  ]);
  const equity = Number(account.equity);
  if (!(equity > 0)) throw new Error('paper account equity unavailable');
  const positions = positionList.items ?? [];
  const optionPositions = positions.filter(
    (p) => p.asset_class === 'option' && Number(p.qty) !== 0,
  );
  logLine(
    `equity ${money(equity)} cash ${money(Number(account.cash ?? 0))} ` +
      `open option positions ${optionPositions.length}` +
      `${flattening ? ' FLATTENING' : ''}${DRY_RUN ? ' DRY RUN' : ''} session=${inSession(now)}`,
  );

  let sent = 0;
  const sendOrder = async (
    order: Record<string, string>,
    note: string,
  ): Promise<PlacedOrder | null> => {
    orderSeq.next += 1;
    const tagged = { ...order, client_order_id: `mf1.${commit8 || 'dryrun00'}.${orderSeq.next}` };
    if (DRY_RUN) {
      logLine(
        `  would ${tagged.side} qty ${tagged.qty} ${tagged.symbol} (${note}) id=${tagged.client_order_id}`,
      );
      sent += 1;
      return null;
    }
    const reply = await api<{ order?: PlacedOrder }>('/v1/orders', {
      method: 'POST',
      body: tagged,
    });
    const placed = reply.order ?? {};
    logLine(
      `  ${tagged.side} qty ${tagged.qty} ${tagged.symbol} (${note}) ` +
        `id=${tagged.client_order_id} status=${placed.status ?? '?'} ` +
        `filled_qty=${placed.filled_qty ?? '?'} fees=${placed.fees ?? '?'}`,
    );
    sent += 1;
    return placed;
  };

  // Flatten phase: close every option position, whatever the trend
  // read says. The resting crypto bind order is deliberately not an
  // option and is left alone; it never fills and carries no exposure,
  // and cancelling it would only muddy the bind receipt's story.
  if (flattening) {
    for (const position of optionPositions) {
      const qty = Math.abs(Number(position.qty));
      try {
        await sendOrder(
          {
            symbol: String(position.symbol),
            asset_class: 'option',
            side: Number(position.qty) > 0 ? 'sell' : 'buy',
            type: 'market',
            qty: String(qty),
            time_in_force: 'gtc',
            position_effect: 'close',
          },
          'flatten before deadline',
        );
      } catch (err) {
        logLine(`  flatten ${position.symbol} refused: ${(err as Error).message}`);
      }
    }
    logLine(`cycle done: ${sent} order(s) ${DRY_RUN ? 'planned' : 'sent'}`);
    return sent;
  }

  const heldByUnderlying = new Map<string, number>();
  let premiumAtRisk = 0;
  for (const position of optionPositions) {
    const underlying = underlyingOf(String(position.symbol));
    heldByUnderlying.set(underlying, (heldByUnderlying.get(underlying) ?? 0) + Number(position.qty));
    premiumAtRisk += Math.abs(Number(position.market_value ?? 0));
  }
  logLine(
    `premium at risk ${money(premiumAtRisk)} (${pct(premiumAtRisk / equity)} of equity, ` +
      `cap ${pct(TOTAL_PREMIUM_CAP)})`,
  );

  // First pass: read every name, pick its contract, size it. No
  // orders yet. Ranking before sending means the strongest names get
  // their tranche even if a later name in the list errors out, and
  // the stress gate below can judge the whole planned book at once.
  const candidates: Candidate[] = [];
  for (const [ticker, strikeFraction, bucket] of UNIVERSE) {
    try {
      const closes = await dailyCloses(ticker);
      const trend = readTrend(closes);
      const contract = await pickContract(ticker, strikeFraction, trend.spot);
      if (!contract) {
        logLine(`${ticker}: no call on/after ${EXPIRY_NOT_BEFORE} near spot ${trend.spot.toFixed(2)}`);
        continue;
      }
      const strike = Number(contract.strike);
      const years = (Date.parse(String(contract.expiration)) - Date.now()) / (365 * 86_400_000);
      const estimate = estimateCall(trend.spot, strike, years, trend.annualVol);
      const deltaPerContract = estimate.delta * CONTRACT_MULTIPLIER * trend.spot;
      let target = Math.round((DELTA_BUDGET_PER_NAME * equity) / Math.max(deltaPerContract, 1));
      target = clamp(target, 1, MAX_CONTRACTS_PER_NAME);
      // One contract is the smallest unit the venue sells; if even
      // that unit carries more than two and a half times the delta
      // budget, the name is simply too big to size with and is
      // skipped rather than rounded up into an oversized bet.
      if (deltaPerContract > 2.5 * DELTA_BUDGET_PER_NAME * equity) target = 0;
      if (trend.score < TREND_FLOOR) target = 0;
      const held = heldByUnderlying.get(ticker) ?? 0;
      logLine(
        `${ticker.padEnd(5)} spot ${trend.spot.toFixed(2)} score ${trend.score.toFixed(3)} ` +
          `vol ${(trend.annualVol * 100).toFixed(1)}% dd20 ${pct(trend.drawdown20)} ` +
          `${contract.symbol} strike ${strike} exp ${contract.expiration} ` +
          `est premium ${money(estimate.premiumPerShare)} delta ${estimate.delta.toFixed(2)} ` +
          `gamma ${estimate.gamma.toFixed(4)} theta/day ${estimate.thetaPerDay.toFixed(3)} ` +
          `target ${target} held ${held}`,
      );
      candidates.push({
        ticker,
        bucket,
        trend,
        contract,
        estimate,
        years,
        targetContracts: target,
        heldContracts: held,
      });
    } catch (err) {
      logLine(`${ticker} skipped this cycle: ${(err as Error).message}`);
    }
    await sleep(250);
  }

  // Stress gate on the book as it would stand after this cycle's
  // tranches: held contracts plus one new contract for every name
  // still below target. If the modelled loss under a uniform shock
  // breaks the budget, buy nothing this cycle; holding what we have
  // and re-reading next session is the steady answer, not doubling
  // into a book that already fails its own stress test.
  const legOf = (c: Candidate, contracts: number): BookLeg => ({
    ticker: c.ticker,
    contracts,
    spot: c.trend.spot,
    strike: Number(c.contract.strike),
    years: c.years,
    vol: c.trend.annualVol,
  });
  const plannedContracts = new Map<string, number>();
  for (const c of candidates) {
    plannedContracts.set(
      c.ticker,
      Math.max(c.heldContracts, Math.min(c.targetContracts, c.heldContracts + 1)),
    );
  }
  const plannedLegs = (): BookLeg[] =>
    candidates
      .map((c) => legOf(c, plannedContracts.get(c.ticker) ?? 0))
      .filter((leg) => leg.contracts > 0);
  logScenarioTable(plannedLegs(), equity);
  logVariancePenalty(plannedLegs(), equity);
  // If the planned book breaks the shock budget, shed the weakest
  // planned new tranche first and re-test, rather than buying
  // nothing: the strongest names still earn their exposure, and the
  // book that does get bought is one that passes its own stress
  // test. Held contracts are never shed here; exits belong to the
  // flatten phase, not to a model.
  const stressDropped = new Set<string>();
  let shockLoss = -scenarioPnl(plannedLegs(), SHOCK);
  while (shockLoss > SHOCK_LOSS_BUDGET * equity) {
    const sheddable = candidates
      .filter((c) => (plannedContracts.get(c.ticker) ?? 0) > c.heldContracts)
      .sort((a, b) => a.trend.score - b.trend.score);
    if (sheddable.length === 0) break;
    const weakest = sheddable[0];
    plannedContracts.set(weakest.ticker, weakest.heldContracts);
    stressDropped.add(weakest.ticker);
    shockLoss = -scenarioPnl(plannedLegs(), SHOCK);
    logLine(
      `stress gate: shed planned ${weakest.ticker} tranche (score ` +
        `${weakest.trend.score.toFixed(3)}); shock loss now ${money(shockLoss)} ` +
        `(${pct(shockLoss / equity)} of equity, budget ${pct(SHOCK_LOSS_BUDGET)})`,
    );
  }
  if (shockLoss > SHOCK_LOSS_BUDGET * equity) {
    logLine(
      `stress gate: held book alone breaks the shock budget ` +
        `(${money(shockLoss)}); buying nothing this cycle`,
    );
    logLine(`cycle done: ${sent} order(s) ${DRY_RUN ? 'planned' : 'sent'}`);
    return sent;
  }
  logLine(
    `stress gate passed: ${pct(SHOCK)} shock costs ${money(shockLoss)} ` +
      `(${pct(shockLoss / equity)} of equity, budget ${pct(SHOCK_LOSS_BUDGET)})` +
      `${stressDropped.size ? ` after shedding ${[...stressDropped].join(', ')}` : ''}`,
  );

  // Second pass: strongest trend first, one new contract per name,
  // respecting the per-contract premium cap, the total premium cap
  // and the per-bucket name limit.
  candidates.sort((a, b) => b.trend.score - a.trend.score);
  const namesBoughtPerBucket = new Map<string, number>();
  let unitGuardChecked = false;
  for (const candidate of candidates) {
    if (stressDropped.has(candidate.ticker)) continue;
    if (candidate.heldContracts >= candidate.targetContracts) continue;
    const premiumPerContract = candidate.estimate.premiumPerShare * CONTRACT_MULTIPLIER;
    if (premiumPerContract > PREMIUM_CAP_PER_CONTRACT * equity) {
      logLine(
        `  skip ${candidate.ticker}: estimated premium ${money(premiumPerContract)} ` +
          `over the per-contract cap`,
      );
      continue;
    }
    if (premiumAtRisk + premiumPerContract > TOTAL_PREMIUM_CAP * equity) {
      logLine(`  skip ${candidate.ticker}: total premium cap would be exceeded`);
      continue;
    }
    const bucketCount = namesBoughtPerBucket.get(candidate.bucket) ?? 0;
    if (bucketCount >= MAX_NAMES_PER_BUCKET) {
      logLine(`  skip ${candidate.ticker}: bucket ${candidate.bucket} already full this cycle`);
      continue;
    }
    try {
      await sendOrder(
        {
          symbol: candidate.contract.symbol,
          asset_class: 'option',
          side: 'buy',
          type: 'market',
          qty: '1',
          time_in_force: 'gtc',
          position_effect: 'open',
        },
        `${candidate.ticker} tranche toward ${candidate.targetContracts}`,
      );
    } catch (err) {
      logLine(`  buy ${candidate.contract.symbol} refused: ${(err as Error).message}`);
      continue;
    }
    namesBoughtPerBucket.set(candidate.bucket, bucketCount + 1);
    premiumAtRisk += premiumPerContract;

    // Unit guard: after the first live buy, re-read the position and
    // stop the whole cycle if its market value is wildly larger than
    // the premium we estimated. That pattern would mean the venue
    // counts contracts differently than we assume, and continuing
    // could lever the book far beyond the delta budget.
    if (!DRY_RUN && !unitGuardChecked) {
      unitGuardChecked = true;
      await sleep(1500);
      const after = await api<{ items?: Position[] }>('/v1/positions');
      const position = (after.items ?? []).find(
        (p) => String(p.symbol) === candidate.contract.symbol,
      );
      const marketValue = Math.abs(Number(position?.market_value ?? 0));
      logLine(
        `  unit guard: ${candidate.contract.symbol} market value ${money(marketValue)} ` +
          `vs estimated premium ${money(premiumPerContract)}`,
      );
      if (marketValue > premiumPerContract * 3 + 1000) {
        throw new Error(
          `unit guard tripped on ${candidate.contract.symbol}: market value ` +
            `${money(marketValue)} is far above the estimated premium; stopping cycle`,
        );
      }
    }
    await sleep(300);
  }

  logLine(`cycle done: ${sent} order(s) ${DRY_RUN ? 'planned' : 'sent'}`);
  return sent;
}

// ---------------------------------------------------------------------------
// Fill audit: how much of the tape carries this commit's tag?
// ---------------------------------------------------------------------------

// The bounty gates on at least 10 fills with at least 80% of fills
// tagged mf1.<commit8>.*. Auditing after every live cycle means a
// tagging mistake surfaces in the first session's log, while there
// is still time to fix it, instead of at the deadline.
async function auditTaggedFills(commit8: string): Promise<void> {
  try {
    const body = await api<{ items?: PlacedOrder[] }>('/v1/orders');
    const orders = body.items ?? [];
    const filled = orders.filter((o) => Number(o.filled_qty ?? 0) > 0);
    const tagged = filled.filter((o) =>
      String(o.client_order_id ?? '').startsWith(`mf1.${commit8}.`),
    );
    const share = filled.length ? tagged.length / filled.length : 0;
    logLine(
      `fill audit: ${tagged.length}/${filled.length} filled orders tagged ` +
        `mf1.${commit8}.* (${pct(share)}); gates need >=10 fills and >=80% tagged`,
    );
  } catch (err) {
    logLine(`fill audit unavailable: ${(err as Error).message}`);
  }
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  if (!process.env.CT_API_KEY) {
    runSandboxHandover();
    return;
  }
  // Order sequence starts at the current epoch second so tags stay
  // unique across separate process runs without any state file.
  const orderSeq = { next: Math.floor(Date.now() / 1000) };
  const loopMinutes = Number(process.env.LOOP_MIN ?? 0);
  for (;;) {
    try {
      await runCycle(orderSeq);
      const commit8 = (process.env.RACE_COMMIT8 ?? '').trim().toLowerCase();
      if (!DRY_RUN && /^[0-9a-f]{8}$/.test(commit8)) {
        await auditTaggedFills(commit8);
      }
    } catch (err) {
      logLine(`cycle error: ${(err as Error).message}`);
      if (!loopMinutes) process.exitCode = 1;
    }
    if (!loopMinutes) break;
    await sleep(loopMinutes * 60_000);
  }
}

main().catch((err: Error) => {
  console.error(err.message);
  process.exit(1);
});
