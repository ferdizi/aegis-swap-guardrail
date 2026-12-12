# Aegis — Swap Guardrail for AI Agents on Solana

**An AI agent should never swap blind.** Before an agent executes a swap on
Solana, it asks Aegis: *is this quote fair against the market, and is there
real liquidity behind the token?* Aegis compares the quote's implied price to
the **CoinGecko** market price, checks output-token liquidity, and returns
**ALLOW / WARN / BLOCK** — every verdict grounded in data, with the prices,
deviation math, and thresholds attached as evidence.

Two ways to use it:

1. **MCP server** — any MCP-capable agent (Claude Code, etc.) calls
   `check_swap` / `get_token_risk` as tools before trading.
2. **Demo agent** — `node demo.js` runs an autonomous paper-trading agent
   through five proposals: two fair swaps execute, one suspicious quote
   pauses, a manipulated/thin-liquidity quote and an unknown token are
   refused. No wallet, no keys, no real funds — Aegis never signs anything.

![Demo page](docs/screenshots/demo-page.png)

Live demo page: https://ferdizi.github.io/aegis-swap-guardrail/
(interactive: click the proposals, drag the deviation slider, watch the
verdict flip at the policy thresholds.)

Built for the Superteam × CoinGecko **Long Tail** hackathon, AI Agents track.
Data by [CoinGecko](https://www.coingecko.com).

## Quick start (zero dependencies, Node ≥ 20)

```bash
git clone https://github.com/ferdizi/aegis-swap-guardrail
cd aegis-swap-guardrail

npm run demo:snapshot   # demo agent on the labeled real snapshot — no key needed
npm test                # 18 tests: policy boundaries, MCP round-trip, data modes
npm run serve           # demo page at http://localhost:4173
```

For **live** CoinGecko data, set one of (see `.env.example`):

```bash
COINGECKO_API_KEY=your-own-key node demo.js     # direct to pro-api
PROXY_BASE=https://long-tail-coingecko-proxy.vercel.app node demo.js  # via a key-holding proxy
```

With neither set, everything runs offline on `src/snapshot.json` — real
CoinGecko data captured 2026-12-12T15:01:49Z and labeled as a snapshot
wherever it is shown. Quotes in the demo are simulated inputs derived from
that market price (a production agent takes quotes from a DEX aggregator);
market numbers are never fabricated.

## MCP server

```bash
npm run mcp   # stdio JSON-RPC; logs to stderr, protocol on stdout
```

Client config (Claude Code / generic MCP host):

```json
{
  "mcpServers": {
    "aegis-swap-guardrail": {
      "command": "node",
      "args": ["/path/to/aegis-swap-guardrail/src/mcp-server.js"],
      "env": { "COINGECKO_API_KEY": "your-own-key" }
    }
  }
}
```

### Tools

**`check_swap`** — call before executing any swap. Amounts are whole-token
units (2 = 2 SOL), not lamports.

| Input | Type | Notes |
|---|---|---|
| `input_mint` | string | mint being sold |
| `output_mint` | string | mint being bought |
| `amount_in` | number | > 0 |
| `quoted_amount_out` | number | what the quote/DEX promises |
| `slippage_bps` | number | optional |
| `policy` | object | optional threshold overrides (see policy table) |

Returns `{ verdict, action, reasons[], evidence }` where evidence contains
the CoinGecko prices used, data timestamp/source, fair output, deviation %,
estimated loss in USD, trade-to-reserve ratio, and the thresholds applied.

**`get_token_risk`** — `{ mint, policy? }` → price, pool reserve, market cap,
24h volume, ALLOW/WARN/BLOCK verdict for swapping into that token, plus a
`simple/price` cross-check for listed coins (SOL/USDC/BONK) in live mode.

The MCP implementation is hand-rolled JSON-RPC over stdio
(`initialize`, `ping`, `tools/list`, `tools/call`) — zero dependencies, so
there is nothing to install and nothing to supply-chain-audit.

## Policy (defaults, all overridable per call)

| Check | WARN | BLOCK |
|---|---|---|
| Quote worse than CoinGecko market price | > 1% | > 3% |
| Quote *better* than market (stale/manipulated) | > 3% | — |
| Output-token pool reserve | < $50,000 | < $10,000 |
| Trade value vs output reserve | > 1% | > 10% |
| Slippage tolerance | > 300 bps | > 1000 bps |
| Unknown mint (CoinGecko 404) / no price | — | always |
| Invalid amounts | — | always |

Agent contract: execute only on **ALLOW**, pause/re-quote/ask a human on
**WARN**, refuse on **BLOCK**. The demo agent follows exactly this.

## How CoinGecko API is used

All endpoints verified live on the Analyst plan during the hackathon:

| Endpoint | Used for |
|---|---|
| `onchain/simple/networks/solana/token_price/{mint1},{mint2}?include_market_cap=true&include_24hr_vol=true` | Batch market price (+ mcap, 24h volume) for both sides of a swap in **one call** — the reference price the quote is judged against |
| `onchain/networks/solana/tokens/multi/{mints}` | Symbol, decimals, `total_reserve_in_usd` (liquidity) for both mints in one call |
| `onchain/networks/solana/tokens/{mint}/pools?page=1` | Fallback liquidity: minutes-old tokens often have `total_reserve_in_usd: null` while their pools already report `reserve_in_usd`; Aegis sums the pools and labels the source |
| `simple/price?ids=solana,usd-coin,bonk&vs_currencies=usd&include_24hr_change=true` | Independent cross-check for listed coins in `get_token_risk` |
| any token path with an unknown mint → clean `404` | Hard BLOCK signal: no verifiable market, no swap |
| `onchain/networks/solana/new_pools` | Used at build time to find a real thin-liquidity token for the demo (DONUT, ~$1.5k reserve, minutes old) |

A `check_swap` call costs 2 CoinGecko requests (batch price + batch detail),
plus one pools call only when a reserve is null. Reserve figures are shown
as reported by CoinGecko (aggregated across pools) with their source labeled.

## How Solana is used

Aegis is Solana-native by design: it speaks in **mint addresses**, prices
tokens through CoinGecko's Solana onchain endpoints (DEX pool data from
Raydium/Orca/pump.fun etc.), and judges liquidity by real Solana pool
reserves. It deliberately does **not** hold keys, sign, or submit
transactions — it is the pre-trade safety layer an autonomous Solana agent
consults, so a compromised or manipulated quote source cannot drain it.
Wiring the ALLOW path to a real executor (e.g. Jupiter swap + wallet
signing) is the integrator's step; the demo proves the decision loop with
paper trades.

## Architecture

```
src/guardrail.js   pure policy logic (no I/O) — evaluateSwap / evaluateTokenRisk
src/coingecko.js   data layer: proxy | direct key | labeled offline snapshot
src/snapshot.json  real CoinGecko data captured at build time (timestamped)
src/mcp-server.js  zero-dep MCP server over stdio (check_swap, get_token_risk)
demo.js            autonomous paper agent: ALLOW executes, WARN pauses, BLOCK refuses
index.html         static interactive demo page (GitHub Pages)
serve.js           zero-dep static server for local demo
test/              node --test: deviation math, thresholds, unknown mint, MCP round-trip
```

## Demo evidence (snapshot mode, actual output)

```
Proposal 1: 2 SOL -> USDC, quote -0.2%   -> ALLOW  (executed, paper)
Proposal 2: 0.5 SOL -> BONK, quote -0.5% -> ALLOW  (executed, paper)
Proposal 3: 100 USDC -> SOL, quote -2%   -> WARN   (paused)
Proposal 4: 1 SOL -> DONUT, quote -8%, reserve $1,492 -> BLOCK (refused)
Proposal 5: 0.1 SOL -> unknown mint      -> BLOCK  (refused, CoinGecko 404)
```

## Security notes

- No API key is committed or shipped. Live mode uses **your** key from the
  environment, or a proxy that holds it server-side. The static demo page
  contains no key and calls no API — it renders the labeled snapshot.
- Aegis never receives wallet keys and cannot move funds.
- A guardrail is one layer, not a guarantee: pair it with slippage limits,
  allowlists, and human approval for large trades.

## License

MIT. Data by [CoinGecko](https://www.coingecko.com).
