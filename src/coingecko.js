// CoinGecko data access for the guardrail. Three modes, in priority order:
//   1. PROXY_BASE env        -> GET {PROXY_BASE}/cg/<path>   (key stays server-side)
//   2. COINGECKO_API_KEY env -> direct to pro-api with the user's own key
//   3. offline snapshot      -> labeled real data in snapshot.json (no key needed)
// GUARDRAIL_SNAPSHOT=1 forces snapshot mode (used by tests and the demo).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
export const SNAPSHOT = JSON.parse(readFileSync(join(here, 'snapshot.json'), 'utf8'));

// Well-known listed coins, for the simple/price cross-check in get_token_risk.
export const LISTED_IDS = {
  So11111111111111111111111111111111111111112: 'solana',
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: 'usd-coin',
  DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263: 'bonk',
};

const num = (v) => {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
};

export function resolveMode(env = process.env) {
  if (env.GUARDRAIL_SNAPSHOT === '1') return 'snapshot';
  if (env.PROXY_BASE) return 'proxy';
  if (env.COINGECKO_API_KEY) return 'direct';
  return 'snapshot';
}

export function createClient({ env = process.env, fetchImpl = fetch } = {}) {
  const mode = resolveMode(env);

  async function cgGet(path) {
    let url;
    const headers = { accept: 'application/json' };
    if (mode === 'proxy') {
      url = `${env.PROXY_BASE.replace(/\/$/, '')}/cg/${path}`;
    } else {
      url = `https://pro-api.coingecko.com/api/v3/${path}`;
      headers['x-cg-pro-api-key'] = env.COINGECKO_API_KEY;
    }
    const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(20_000) });
    const body = await res.json().catch(() => null);
    return { status: res.status, body };
  }

  // Returns Map mint -> token object (found:false for unknown mints).
  async function getTokens(mints) {
    const unique = [...new Set(mints)];
    if (mode === 'snapshot') {
      const map = new Map();
      for (const mint of unique) {
        const t = SNAPSHOT.tokens[mint];
        map.set(mint, t ? { ...t, found: true } : { mint, found: false });
      }
      return { tokens: map, dataAsOf: SNAPSHOT.capturedAt, dataSource: `offline snapshot of CoinGecko data captured ${SNAPSHOT.capturedAt}` };
    }

    // One batch call for prices (+ mcap / 24h volume), one for token detail
    // (symbol, decimals, total reserve). Both verified on the Analyst plan.
    const list = unique.join(',');
    const [priceRes, detailRes] = await Promise.all([
      cgGet(`onchain/simple/networks/solana/token_price/${list}?include_market_cap=true&include_24hr_vol=true`),
      cgGet(`onchain/networks/solana/tokens/multi/${list}`),
    ]);
    if (priceRes.status >= 500 || detailRes.status >= 500) {
      throw new Error(`CoinGecko upstream error (price ${priceRes.status}, detail ${detailRes.status})`);
    }
    const attrs = priceRes.body?.data?.attributes ?? {};
    const prices = attrs.token_prices ?? {};
    const details = new Map();
    for (const item of Array.isArray(detailRes.body?.data) ? detailRes.body.data : []) {
      const mint = String(item.id).replace(/^solana_/, '');
      details.set(mint, item.attributes ?? {});
    }

    const map = new Map();
    for (const mint of unique) {
      const priceUsd = num(prices[mint]);
      const d = details.get(mint);
      if (!d && priceUsd === null) {
        map.set(mint, { mint, found: false }); // clean 404 signal -> block
        continue;
      }
      let reserveUsd = num(d?.total_reserve_in_usd);
      let reserveSource = reserveUsd !== null ? 'tokens/multi total_reserve_in_usd' : null;
      if (reserveUsd === null) {
        // Minutes-old tokens often have total_reserve_in_usd = null while
        // their pools already report reserves. Fall back to the pool sum.
        const pools = await cgGet(`onchain/networks/solana/tokens/${mint}/pools?page=1`);
        const rows = Array.isArray(pools.body?.data) ? pools.body.data : [];
        if (rows.length) {
          reserveUsd = rows.reduce((s, p) => s + (num(p.attributes?.reserve_in_usd) ?? 0), 0);
          reserveSource = 'tokens/{mint}/pools reserve_in_usd sum (total_reserve_in_usd was null)';
        }
      }
      map.set(mint, {
        mint,
        found: true,
        symbol: d?.symbol ?? null,
        name: d?.name ?? null,
        decimals: d?.decimals ?? null,
        priceUsd: priceUsd ?? num(d?.price_usd),
        reserveUsd,
        reserveSource,
        marketCapUsd: num(attrs.market_cap_usd?.[mint]) ?? num(d?.market_cap_usd),
        volume24hUsd: num(attrs.h24_volume_usd?.[mint]) ?? num(d?.volume_usd?.h24),
      });
    }
    return {
      tokens: map,
      dataAsOf: new Date().toISOString(),
      dataSource: mode === 'proxy' ? 'CoinGecko via proxy (live)' : 'CoinGecko pro-api (live, user key)',
    };
  }

  // Cross-check a listed coin against simple/price (independent endpoint).
  async function listedPrice(mint) {
    const id = LISTED_IDS[mint];
    if (!id || mode === 'snapshot') return null;
    const { status, body } = await cgGet(
      `simple/price?ids=${id}&vs_currencies=usd&include_24hr_change=true&include_market_cap=true`,
    );
    if (status !== 200 || !body?.[id]) return null;
    return {
      coingeckoId: id,
      usd: body[id].usd ?? null,
      usd24hChangePct: body[id].usd_24h_change ?? null,
      endpoint: 'simple/price',
    };
  }

  return { mode, getTokens, listedPrice };
}
