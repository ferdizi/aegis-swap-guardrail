import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateSwap, evaluateTokenRisk, DEFAULT_POLICY } from '../src/guardrail.js';
import { SNAPSHOT } from '../src/coingecko.js';

const SOL = { ...SNAPSHOT.tokens['So11111111111111111111111111111111111111112'], found: true };
const USDC = { ...SNAPSHOT.tokens['EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'], found: true };
const THIN = { ...SNAPSHOT.tokens['Csf6PHecYpxTfygvwzZyxk5Gg4x7sKXBXPSJS1xvAPkz'], found: true };
const fair = (amountIn, input, output) => (amountIn * input.priceUsd) / output.priceUsd;

test('deviation math is exact', () => {
  const quoted = fair(2, SOL, USDC) * 0.98;
  const r = evaluateSwap({ input: SOL, output: USDC, amountIn: 2, quotedAmountOut: quoted });
  assert.ok(Math.abs(r.evidence.math.deviationPct - -2) < 1e-6);
  assert.ok(Math.abs(r.evidence.math.valueInUsd - 2 * SOL.priceUsd) < 1e-3);
  assert.ok(Math.abs(r.evidence.math.estimatedLossUsd - 0.02 * 2 * SOL.priceUsd) < 1e-3);
});

test('fair quote ALLOWs', () => {
  const r = evaluateSwap({ input: SOL, output: USDC, amountIn: 2, quotedAmountOut: fair(2, SOL, USDC) * 0.998 });
  assert.equal(r.verdict, 'ALLOW');
});

test('boundary: exactly 1% adverse is ALLOW, just over is WARN', () => {
  const at = evaluateSwap({ input: SOL, output: USDC, amountIn: 1, quotedAmountOut: fair(1, SOL, USDC) * 0.99 });
  assert.equal(at.verdict, 'ALLOW');
  const over = evaluateSwap({ input: SOL, output: USDC, amountIn: 1, quotedAmountOut: fair(1, SOL, USDC) * 0.9899 });
  assert.equal(over.verdict, 'WARN');
});

test('boundary: exactly 3% adverse is WARN, just over is BLOCK', () => {
  const at = evaluateSwap({ input: SOL, output: USDC, amountIn: 1, quotedAmountOut: fair(1, SOL, USDC) * 0.97 });
  assert.equal(at.verdict, 'WARN');
  const over = evaluateSwap({ input: SOL, output: USDC, amountIn: 1, quotedAmountOut: fair(1, SOL, USDC) * 0.9699 });
  assert.equal(over.verdict, 'BLOCK');
  assert.ok(over.reasons.some((x) => x.code === 'price_deviation_block'));
});

test('8% adverse quote into thin token BLOCKs with both reasons', () => {
  const r = evaluateSwap({ input: SOL, output: THIN, amountIn: 1, quotedAmountOut: fair(1, SOL, THIN) * 0.92 });
  assert.equal(r.verdict, 'BLOCK');
  assert.ok(r.reasons.some((x) => x.code === 'price_deviation_block'));
  assert.ok(r.reasons.some((x) => x.code === 'thin_liquidity_block'));
  assert.ok(THIN.reserveUsd < DEFAULT_POLICY.blockReserveUsd);
});

test('thin liquidity alone BLOCKs even at a fair price', () => {
  const r = evaluateSwap({ input: SOL, output: THIN, amountIn: 0.1, quotedAmountOut: fair(0.1, SOL, THIN) });
  assert.equal(r.verdict, 'BLOCK');
});

test('unknown mint BLOCKs (404 signal)', () => {
  const unknown = { mint: '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin', found: false };
  const r = evaluateSwap({ input: SOL, output: unknown, amountIn: 0.1, quotedAmountOut: 1000 });
  assert.equal(r.verdict, 'BLOCK');
  assert.ok(r.reasons.some((x) => x.code === 'unknown_output_token'));
  const risk = evaluateTokenRisk(unknown);
  assert.equal(risk.verdict, 'BLOCK');
  assert.equal(risk.riskLevel, 'UNKNOWN');
});

test('too-good quote WARNs', () => {
  const r = evaluateSwap({ input: SOL, output: USDC, amountIn: 1, quotedAmountOut: fair(1, SOL, USDC) * 1.05 });
  assert.equal(r.verdict, 'WARN');
  assert.ok(r.reasons.some((x) => x.code === 'quote_too_good'));
});

test('trade huge vs reserve BLOCKs', () => {
  const mid = { mint: 'x', symbol: 'MID', priceUsd: 1, reserveUsd: 60_000, found: true };
  const r = evaluateSwap({ input: USDC, output: mid, amountIn: 10_000, quotedAmountOut: fair(10_000, USDC, mid) });
  assert.equal(r.verdict, 'BLOCK');
  assert.ok(r.reasons.some((x) => x.code === 'trade_too_large_for_liquidity'));
});

test('slippage thresholds', () => {
  const base = { input: SOL, output: USDC, amountIn: 1, quotedAmountOut: fair(1, SOL, USDC) };
  assert.equal(evaluateSwap({ ...base, slippageBps: 100 }).verdict, 'ALLOW');
  assert.equal(evaluateSwap({ ...base, slippageBps: 500 }).verdict, 'WARN');
  assert.equal(evaluateSwap({ ...base, slippageBps: 1500 }).verdict, 'BLOCK');
});

test('invalid amounts BLOCK', () => {
  assert.equal(evaluateSwap({ input: SOL, output: USDC, amountIn: 0, quotedAmountOut: 10 }).verdict, 'BLOCK');
  assert.equal(evaluateSwap({ input: SOL, output: USDC, amountIn: 1, quotedAmountOut: -5 }).verdict, 'BLOCK');
});

test('policy overrides are honored and echoed in evidence', () => {
  const r = evaluateSwap({
    input: SOL, output: USDC, amountIn: 1,
    quotedAmountOut: fair(1, SOL, USDC) * 0.98,
    policy: { blockDeviationPct: 1.5 },
  });
  assert.equal(r.verdict, 'BLOCK');
  assert.equal(r.evidence.thresholds.blockDeviationPct, 1.5);
});

test('token risk levels', () => {
  assert.equal(evaluateTokenRisk(USDC).riskLevel, 'LOW');
  assert.equal(evaluateTokenRisk(THIN).verdict, 'BLOCK');
  const mid = { mint: 'x', symbol: 'MID', priceUsd: 1, reserveUsd: 30_000, found: true };
  assert.equal(evaluateTokenRisk(mid).verdict, 'WARN');
});
