// Bind-by-receipt for predicted-options-all-week-01, written for this entry.
//
// Computes the deterministic nonce
//   mf1: + base32(sha256("makefun predicted bind v1\n" + slug + "\n"
//                        + makefun_account_id + "\n" + agent_id))[:40]
// places one far-below-touch resting limit buy on BTC-USD (qty 0.0001,
// limit $1, gtc — it never fills, so it adds no fill and no exposure in
// any class), and writes PREDICTED.json {handle, order, receipt} at
// the repo root.
//
// Env: MAKEFUN_ACCOUNT_ID, CT_API_KEY, PREDICTED_AGENT_ID,
// PREDICTED_AGENT_HANDLE. The key is never committed or printed.

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SLUG = 'predicted-options-all-week-01';
const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

function base32Lower(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) out += ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}

async function main() {
  const accountId = process.env.MAKEFUN_ACCOUNT_ID;
  const key = (process.env.CT_API_KEY || '').trim();
  const agentId = process.env.PREDICTED_AGENT_ID;
  const handle = process.env.PREDICTED_AGENT_HANDLE;
  if (!accountId || !key || !agentId || !handle) {
    throw new Error('MAKEFUN_ACCOUNT_ID, CT_API_KEY, PREDICTED_AGENT_ID, PREDICTED_AGENT_HANDLE are required');
  }
  const preimage = `makefun predicted bind v1\n${SLUG}\n${accountId}\n${agentId}`;
  const nonce = `mf1:${base32Lower(createHash('sha256').update(preimage, 'utf8').digest()).slice(0, 40)}`;
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) throw new Error(`bad nonce ${nonce}`);

  const res = await fetch('https://api.predicted.gg/v1/orders', {
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({
      client_order_id: nonce,
      symbol: 'BTC-USD',
      asset_class: 'crypto',
      side: 'buy',
      type: 'limit',
      qty: '0.0001',
      limit_price: '1',
      time_in_force: 'gtc',
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.order || !body.receipt) {
    throw new Error(`bind order HTTP ${res.status}: ${JSON.stringify(body).slice(0, 300)}`);
  }
  const payload = { handle, order: body.order, receipt: body.receipt };
  writeFileSync(join(HERE, 'PREDICTED.json'), `${JSON.stringify(payload, null, 2)}\n`);
  console.log(`bound @${handle} nonce=${nonce} order=${body.receipt.order_id} status=${body.order.status}`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
