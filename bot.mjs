// Sundara Steady Options — live paper options bot for
// predicted-options-all-week-01.
//
// Race scoring is annualised MPPM (gamma = 10) over five NYSE
// trading-day splits. At-the-money options are leveraged lottery
// tickets (one SPY contract is ~40% of equity in delta), which gamma =
// 10 punishes hard, so this bot does the opposite:
//
//   * Universe: low-priced, diversified underlyings whose contracts are
//     small in delta terms — INTC, HYG, TLT, WMT, NVDA and IWM.
//     Options only; the single crypto order on the account is the
//     resting $1 bind receipt, which never fills and is excluded from
//     the class gate.
//   * Contracts: long calls only (defined risk, no margin spiral),
//     expiry the first listed on/after 2027-01-12 so theta bleed over
//     the race week is slow, strike nearest 90% of spot for the
//     low-priced names (deep in the money, delta ~0.9, behaves like
//     stock with a floor) and nearest spot for IWM.
//   * Trend gate: a name is bought only when its 20-day / 5-day
//     volatility-normalised trend score (Yahoo daily closes) is not
//     deeply negative; the strongest names get a second contract.
//   * Sizing: target delta exposure ~8% of equity per name, 1–2
//     contracts per name, at most one new contract per name per cycle
//     (so entries tranche across sessions and the >=10 fills gate is
//     met by entries plus the final exit, not churn). Total delta
//     stays near 40% of equity. Premium is estimated with
//     Black–Scholes from realised volatility purely as a sanity cap:
//     a name is skipped if one contract's estimated premium exceeds
//     6% of equity.
//   * Unit guard: after the first live buy of a cycle the position is
//     re-read and the cycle stops if market value is wildly larger
//     than the estimated premium.
//   * Session discipline: trades only 14:35–20:45 UTC on weekdays
//     (2027-01-01 excluded); flatten (sell to close every option
//     position) from 2027-01-04T19:30Z, deadline 21:30Z.
//
// Every race order is tagged client_order_id "mf1.<commit8>.<n>".
// The API key comes from CT_API_KEY only and is never committed.
//
// Usage:
//   CT_API_KEY=... RACE_COMMIT8=<8 hex> node bot.mjs     one cycle
//   CT_API_KEY=... DRY_RUN=1 node bot.mjs                plan only
//   CT_API_KEY=... RACE_COMMIT8=<8 hex> LOOP_MIN=1440 node bot.mjs

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
// [underlying, strike as fraction of spot]
const UNIVERSE = [
  ['INTC', 0.9],
  ['HYG', 0.9],
  ['TLT', 0.9],
  ['WMT', 0.9],
  ['NVDA', 0.9],
  ['IWM', 1.0],
];
const EXPIRY_NOT_BEFORE = '2027-01-12';
const DELTA_BUDGET = 0.08; // fraction of equity per name
const MAX_CONTRACTS = 2;
const PREMIUM_CAP = 0.06; // estimated premium per contract, fraction of equity
const FLATTEN_FROM = Date.parse('2027-01-04T19:30:00Z');
const DRY_RUN = process.env.DRY_RUN === '1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

function apiKey() {
  const key = (process.env.CT_API_KEY || '').trim();
  if (!key) throw new Error('CT_API_KEY is required (never commit it)');
  return key;
}

async function predicted(path, init = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey()}`,
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`predicted ${path} HTTP ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function yahooCloses(ticker) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?range=3mo&interval=1d`;
  const res = await fetch(url, {
    signal: AbortSignal.timeout(20_000),
    headers: { 'user-agent': 'Mozilla/5.0' },
  });
  if (!res.ok) throw new Error(`yahoo ${ticker} HTTP ${res.status}`);
  const body = await res.json();
  const closes = (body?.chart?.result?.[0]?.indicators?.quote?.[0]?.close || []).filter((v) => v > 0);
  if (closes.length < 25) throw new Error(`${ticker}: only ${closes.length} closes`);
  return closes;
}

// Standard normal CDF (Abramowitz–Stegun) for the premium estimate.
function normCdf(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const poly = t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  const p = 1 - Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI) * poly;
  return x >= 0 ? p : 1 - p;
}

function callEstimate(spot, strike, years, vol) {
  const d1 = (Math.log(spot / strike) + 0.5 * vol * vol * years) / (vol * Math.sqrt(years));
  const d2 = d1 - vol * Math.sqrt(years);
  return {
    premium: spot * normCdf(d1) - strike * normCdf(d2),
    delta: normCdf(d1),
  };
}

/** Page the option chain (venue-issued cursors only) and pick a contract. */
async function pickContract(underlying, strikeFrac, spot) {
  let cursor = null;
  const candidates = [];
  for (let page = 0; page < 40; page++) {
    const q = new URLSearchParams({ asset_class: 'option', underlying });
    if (cursor) q.set('cursor', cursor);
    const body = await predicted(`/v1/instruments?${q}`);
    const items = body.items || [];
    for (const it of items) {
      if (it.option_type !== 'call') continue;
      if (it.expiration < EXPIRY_NOT_BEFORE) continue;
      const strike = Number(it.strike);
      if (strike >= spot * 0.8 && strike <= spot * 1.05) candidates.push(it);
    }
    const lastExpiry = items.at(-1)?.expiration || '';
    if (!body.has_more || lastExpiry > '2027-01-22') break;
    cursor = body.next_cursor;
    if (!cursor) break;
  }
  if (!candidates.length) return null;
  const earliest = candidates.map((c) => c.expiration).sort()[0];
  const sameExpiry = candidates.filter((c) => c.expiration === earliest);
  const want = spot * strikeFrac;
  sameExpiry.sort((a, b) => Math.abs(Number(a.strike) - want) - Math.abs(Number(b.strike) - want));
  return sameExpiry[0];
}

function inSession(now = new Date()) {
  const day = now.getUTCDay();
  if (day === 0 || day === 6) return false;
  if (now.toISOString().slice(0, 10) === '2027-01-01') return false;
  const mins = now.getUTCHours() * 60 + now.getUTCMinutes();
  return mins >= 14 * 60 + 35 && mins <= 20 * 60 + 45;
}

async function cycle(seq) {
  const commit8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
  if (!DRY_RUN && !/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be the first 8 hex chars of the submitted commit');
  }
  const flatten = Date.now() >= FLATTEN_FROM;
  if (!DRY_RUN && !inSession()) {
    console.log('outside NYSE session window (14:35–20:45 UTC weekdays); no orders');
    return 0;
  }
  const [account, posList] = await Promise.all([
    predicted('/v1/account'),
    predicted('/v1/positions'),
  ]);
  const equity = Number(account.equity);
  if (!(equity > 0)) throw new Error('equity unavailable');
  const positions = posList.items || [];
  console.log(`equity $${equity.toFixed(2)}${flatten ? ' FLATTEN' : ''}${DRY_RUN ? ' DRY RUN' : ''} session=${inSession()}`);

  let orders = 0;
  const send = async (order, note) => {
    seq.n += 1;
    order.client_order_id = `mf1.${commit8 || 'dryrun00'}.${seq.n}`;
    if (DRY_RUN) {
      console.log(`  would ${order.side} qty ${order.qty} ${order.symbol} (${note}) id=${order.client_order_id}`);
      orders += 1;
      return null;
    }
    const accepted = await predicted('/v1/orders', { method: 'POST', body: JSON.stringify(order) });
    const o = accepted.order || {};
    console.log(`  ${order.side} qty ${order.qty} ${order.symbol} (${note}) id=${order.client_order_id} status=${o.status} filled_qty=${o.filled_qty} fees=${o.fees}`);
    orders += 1;
    return o;
  };

  if (flatten) {
    for (const p of positions) {
      if (p.asset_class !== 'option' || Number(p.qty) === 0) continue;
      const qty = Math.abs(Number(p.qty));
      try {
        await send({
          symbol: String(p.symbol),
          asset_class: 'option',
          side: Number(p.qty) > 0 ? 'sell' : 'buy',
          type: 'market',
          qty: String(qty),
          time_in_force: 'gtc',
          position_effect: 'close',
        }, 'flatten');
      } catch (err) {
        console.error(`  flatten ${p.symbol} refused: ${err.message}`);
      }
    }
    console.log(`cycle done: ${orders} order(s) ${DRY_RUN ? 'planned' : 'sent'}`);
    return orders;
  }

  const heldByUnderlying = new Map();
  for (const p of positions) {
    if (p.asset_class !== 'option') continue;
    const u = String(p.symbol).replace(/[0-9].*$/, '');
    heldByUnderlying.set(u, (heldByUnderlying.get(u) || 0) + Number(p.qty));
  }

  let guarded = false;
  for (const [underlying, strikeFrac] of UNIVERSE) {
    try {
      const closes = await yahooCloses(underlying);
      const spot = closes.at(-1);
      const daily = closes.slice(1).map((v, i) => Math.log(v / closes[i]));
      const tail = daily.slice(-20);
      const m = mean(tail);
      const dailyVol = Math.max(0.004, Math.sqrt(mean(tail.map((r) => (r - m) ** 2))));
      const mom20 = Math.log(spot / closes.at(-21));
      const mom5 = Math.log(spot / closes.at(-6));
      const score = clamp(
        0.65 * (mom20 / (dailyVol * Math.sqrt(20))) + 0.35 * (mom5 / (dailyVol * Math.sqrt(5))),
        -1.5, 1.5,
      );
      const contract = await pickContract(underlying, strikeFrac, spot);
      if (!contract) {
        console.log(`${underlying}: no contract on/after ${EXPIRY_NOT_BEFORE} near spot ${spot}`);
        continue;
      }
      const strike = Number(contract.strike);
      const years = Math.max(1 / 365, (Date.parse(contract.expiration) - Date.now()) / (365 * 86400_000));
      const { premium, delta } = callEstimate(spot, strike, years, dailyVol * Math.sqrt(252));
      const deltaPerContract = delta * 100 * spot;
      let target = Math.round((DELTA_BUDGET * equity) / deltaPerContract);
      target = clamp(target, 1, MAX_CONTRACTS);
      if (score < -0.8) target = 0;
      const held = heldByUnderlying.get(underlying) || 0;
      console.log(
        `${underlying.padEnd(5)} spot ${spot.toFixed(2)} score ${score.toFixed(3)} ` +
        `${contract.symbol} strike ${strike} exp ${contract.expiration} ` +
        `est premium $${premium.toFixed(2)} delta ${delta.toFixed(2)} ` +
        `target ${target} held ${held}`,
      );
      if (premium * 100 > PREMIUM_CAP * equity) {
        console.log(`  skip: estimated premium $${(premium * 100).toFixed(0)} over cap`);
        continue;
      }
      if (held >= target) continue;
      await send({
        symbol: contract.symbol,
        asset_class: 'option',
        side: 'buy',
        type: 'market',
        qty: '1',
        time_in_force: 'gtc',
        position_effect: 'open',
      }, `tranche to ${target}`);
      if (!DRY_RUN && !guarded) {
        guarded = true;
        await sleep(1500);
        const after = await predicted('/v1/positions');
        const pos = (after.items || []).find((p) => String(p.symbol) === contract.symbol);
        const mv = Math.abs(Number(pos?.market_value ?? 0));
        console.log(`  guard: ${contract.symbol} market_value $${mv.toFixed(0)} vs est premium $${(premium * 100).toFixed(0)}`);
        if (mv > premium * 100 * 3 + 1000) {
          throw new Error(`unit guard tripped on ${contract.symbol}: market_value $${mv.toFixed(0)} >> est premium; stopping cycle`);
        }
      }
    } catch (err) {
      console.error(`${underlying} failed: ${err.message}`);
      if (err.message.includes('unit guard')) throw err;
    }
    await sleep(300);
  }
  console.log(`cycle done: ${orders} order(s) ${DRY_RUN ? 'planned' : 'sent'}`);
  return orders;
}

async function main() {
  const seq = { n: Math.floor(Date.now() / 1000) };
  const loopMin = Number(process.env.LOOP_MIN || 0);
  for (;;) {
    try {
      await cycle(seq);
    } catch (err) {
      console.error(`cycle error: ${err.message}`);
      if (!loopMin) process.exitCode = 1;
    }
    if (!loopMin) break;
    await sleep(loopMin * 60_000);
  }
}

main();
