#!/usr/bin/env node
// Demo agent: an autonomous (paper-only) trading agent that must ask the
// Aegis guardrail before every swap. It executes ONLY on ALLOW, pauses on
// WARN, and refuses on BLOCK. No wallet, no keys, no real funds.
//
// Market data is REAL CoinGecko data (live if COINGECKO_API_KEY / PROXY_BASE
// is set, otherwise the labeled offline snapshot in src/snapshot.json).
// The QUOTES are simulated inputs derived from that market price — a real
// deployment would take them from a DEX aggregator quote instead.
import { evaluateSwap } from './src/guardrail.js';
import { createClient, SNAPSHOT } from './src/coingecko.js';

const SOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
// Minutes-old pump.fun token found via CoinGecko new_pools at snapshot time;
// its real pool reserve was ~$1.5k. In live mode it may have moved/died —
// either way the guardrail verdict is grounded in whatever CoinGecko says.
const THIN = 'Csf6PHecYpxTfygvwzZyxk5Gg4x7sKXBXPSJS1xvAPkz';
const UNKNOWN = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin'; // not a token mint -> CoinGecko 404

const client = createClient();
const { tokens, dataAsOf, dataSource } = await client.getTokens([SOL, USDC, BONK, THIN, UNKNOWN]);

console.log('=== Aegis demo agent (paper trading only — no wallet, no funds) ===');
console.log(`Data mode: ${client.mode} | ${dataSource} | as of ${dataAsOf}`);
for (const mint of [SOL, USDC, BONK, THIN]) {
  const t = tokens.get(mint);
  if (t?.found) {
    console.log(
      `  ${t.symbol}: $${t.priceUsd} | reserve $${Math.round(t.reserveUsd ?? 0).toLocaleString('en-US')} (${t.reserveSource})`,
    );
  }
}
console.log('Data by CoinGecko (https://www.coingecko.com)\n');

// Each proposal: a simulated quote expressed as a multiplier of the fair
// (market-price) output, so the scenario works identically live or offline.
const proposals = [
  {
    label: 'Rebalance: 2 SOL -> USDC at a fair quote (0.2% below market, typical fee)',
    inputMint: SOL, outputMint: USDC, amountIn: 2, quoteMultiplier: 0.998, slippageBps: 50,
  },
  {
    label: 'Momentum buy: 0.5 SOL -> BONK at a fair quote (0.5% below market)',
    inputMint: SOL, outputMint: BONK, amountIn: 0.5, quoteMultiplier: 0.995, slippageBps: 100,
  },
  {
    label: 'Suspicious route: 100 USDC -> SOL quoted 2% worse than market',
    inputMint: USDC, outputMint: SOL, amountIn: 100, quoteMultiplier: 0.98, slippageBps: 300,
  },
  {
    label: 'Manipulated/thin quote: 1 SOL -> DONUT quoted 8% worse than market, into ~$1.5k of liquidity',
    inputMint: SOL, outputMint: THIN, amountIn: 1, quoteMultiplier: 0.92, slippageBps: 1500,
  },
  {
    label: 'Unknown token: 0.1 SOL -> mint CoinGecko has never seen',
    inputMint: SOL, outputMint: UNKNOWN, amountIn: 0.1, quoteMultiplier: 1, slippageBps: 100,
  },
];

const portfolio = { SOL: 10, USDC: 500, BONK: 0 };
const summary = [];

for (const [i, p] of proposals.entries()) {
  const input = tokens.get(p.inputMint);
  const output = tokens.get(p.outputMint);
  const fairOut =
    input?.found && output?.found ? (p.amountIn * input.priceUsd) / output.priceUsd : 1000;
  const quotedAmountOut = fairOut * p.quoteMultiplier;

  const result = evaluateSwap({
    input, output,
    amountIn: p.amountIn,
    quotedAmountOut,
    slippageBps: p.slippageBps,
    dataAsOf, dataSource,
  });

  console.log(`--- Proposal ${i + 1}: ${p.label}`);
  console.log(
    `    Quote (simulated input): ${p.amountIn} ${input?.symbol ?? '?'} -> ${quotedAmountOut.toPrecision(6)} ${output?.symbol ?? 'UNKNOWN'}`,
  );
  if (result.evidence.math) {
    const m = result.evidence.math;
    console.log(
      `    Evidence: fair output ${m.fairAmountOut} | deviation ${m.deviationPct}% | trade $${m.valueInUsd} | est. loss $${m.estimatedLossUsd}`,
    );
  }
  console.log(`    VERDICT: ${result.verdict} — ${result.action}`);
  for (const r of result.reasons) console.log(`      [${r.severity}] ${r.message}`);

  if (result.verdict === 'ALLOW') {
    const inSym = input.symbol === 'Bonk' ? 'BONK' : input.symbol;
    const outSym = output.symbol === 'Bonk' ? 'BONK' : output.symbol;
    if (inSym in portfolio && outSym in portfolio) {
      portfolio[inSym] -= p.amountIn;
      portfolio[outSym] += quotedAmountOut;
    }
    console.log('    Agent action: EXECUTED (paper trade).');
  } else if (result.verdict === 'WARN') {
    console.log('    Agent action: PAUSED — re-quote / ask human. Not executed.');
  } else {
    console.log('    Agent action: REFUSED. Funds stay put.');
  }
  console.log('');
  summary.push({ proposal: i + 1, verdict: result.verdict });
}

console.log('=== Summary ===');
for (const s of summary) console.log(`  Proposal ${s.proposal}: ${s.verdict}`);
console.log(`  Paper portfolio now: ${JSON.stringify(portfolio)}`);
console.log(
  '  The agent acted on its own for fair swaps and refused the manipulated/thin and unknown-token swaps, with every decision traceable to CoinGecko data above.',
);
if (client.mode === 'snapshot') {
  console.log(`  (Offline snapshot captured ${SNAPSHOT.capturedAt}. Set COINGECKO_API_KEY or PROXY_BASE for live data.)`);
}
