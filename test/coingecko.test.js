import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClient, resolveMode } from '../src/coingecko.js';

const SOL = 'So11111111111111111111111111111111111111112';
const UNKNOWN = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';

test('mode resolution: snapshot forced > proxy > direct > snapshot fallback', () => {
  assert.equal(resolveMode({ GUARDRAIL_SNAPSHOT: '1', PROXY_BASE: 'x' }), 'snapshot');
  assert.equal(resolveMode({ PROXY_BASE: 'x', COINGECKO_API_KEY: 'k' }), 'proxy');
  assert.equal(resolveMode({ COINGECKO_API_KEY: 'k' }), 'direct');
  assert.equal(resolveMode({}), 'snapshot');
});

test('snapshot mode returns labeled real data and unknown-mint block signal', async () => {
  const client = createClient({ env: { GUARDRAIL_SNAPSHOT: '1' } });
  const { tokens, dataAsOf } = await client.getTokens([SOL, UNKNOWN]);
  assert.equal(tokens.get(SOL).found, true);
  assert.ok(tokens.get(SOL).priceUsd > 0);
  assert.equal(tokens.get(UNKNOWN).found, false);
  assert.match(dataAsOf, /^2026-12-12T/);
});

test('live mode batches price+detail and maps 404 mints to found:false (mock fetch)', async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, headers: opts.headers });
    if (url.includes('token_price')) {
      return { status: 200, json: async () => ({ data: { attributes: { token_prices: { [SOL]: '58.01' }, market_cap_usd: {}, h24_volume_usd: {} } } }) };
    }
    return {
      status: 200,
      json: async () => ({
        data: [{ id: `solana_${SOL}`, attributes: { symbol: 'SOL', name: 'Wrapped SOL', decimals: 9, price_usd: '58.01', total_reserve_in_usd: '123456789' } }],
      }),
    };
  };
  const client = createClient({ env: { COINGECKO_API_KEY: 'test-key-not-real' }, fetchImpl });
  const { tokens } = await client.getTokens([SOL, UNKNOWN]);
  assert.equal(tokens.get(SOL).priceUsd, 58.01);
  assert.equal(tokens.get(SOL).reserveUsd, 123456789);
  assert.equal(tokens.get(UNKNOWN).found, false);
  assert.equal(calls.length, 2); // one batch price call + one batch detail call
  assert.ok(calls.every((c) => c.headers['x-cg-pro-api-key'] === 'test-key-not-real'));
});

test('proxy mode calls {PROXY_BASE}/cg/... without a key header', async () => {
  const urls = [];
  const fetchImpl = async (url, opts) => {
    urls.push(url);
    assert.equal(opts.headers['x-cg-pro-api-key'], undefined);
    return { status: 200, json: async () => ({ data: { attributes: { token_prices: {} } } }) };
  };
  const client = createClient({ env: { PROXY_BASE: 'https://proxy.example/' }, fetchImpl });
  await client.getTokens([SOL]);
  assert.ok(urls[0].startsWith('https://proxy.example/cg/onchain/simple/networks/solana/token_price/'));
});
