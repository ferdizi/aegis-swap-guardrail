// Aegis swap guardrail — pure policy logic. No I/O, no network, no keys.
// Every verdict carries the evidence and the math so an agent (or a human
// auditor) can trace exactly why a swap was allowed, warned, or blocked.

export const DEFAULT_POLICY = Object.freeze({
  // Adverse price deviation of the quote vs CoinGecko market price.
  warnDeviationPct: 1, // quote >1% worse than market  -> WARN
  blockDeviationPct: 3, // quote >3% worse than market -> BLOCK
  // A quote far BETTER than market is also suspicious (stale/manipulated).
  warnFavorableDeviationPct: 3,
  // Output-token liquidity (total pool reserve, USD, as reported by CoinGecko).
  blockReserveUsd: 10_000, // reserve below this -> BLOCK
  warnReserveUsd: 50_000, // reserve below this -> WARN
  // Trade size relative to output-token reserve.
  warnTradeReserveRatio: 0.01, // trade >1% of reserve  -> WARN
  blockTradeReserveRatio: 0.1, // trade >10% of reserve -> BLOCK
  // Optional caller-supplied slippage tolerance.
  warnSlippageBps: 300,
  blockSlippageBps: 1000,
});

const SEVERITY = { ALLOW: 0, WARN: 1, BLOCK: 2 };
const worse = (a, b) => (SEVERITY[a] >= SEVERITY[b] ? a : b);
const EPS = 1e-9; // float guard so an exactly-at-threshold quote lands in the lower band
const isPos = (n) => typeof n === 'number' && Number.isFinite(n) && n > 0;
const round = (n, dp = 6) =>
  n === null || n === undefined || !Number.isFinite(n) ? null : Number(n.toFixed(dp));

export function mergePolicy(overrides = {}) {
  const policy = { ...DEFAULT_POLICY };
  for (const [k, v] of Object.entries(overrides || {})) {
    if (k in DEFAULT_POLICY && isPos(v)) policy[k] = v;
  }
  return policy;
}

// token: { mint, symbol, name, priceUsd, reserveUsd, reserveSource,
//          marketCapUsd, volume24hUsd, found } — found=false means CoinGecko
// returned 404 / no data for the mint (a hard block signal).
export function evaluateTokenRisk(token, policyOverrides = {}) {
  const policy = mergePolicy(policyOverrides);
  const reasons = [];
  let verdict = 'ALLOW';

  if (!token || token.found === false || !isPos(token.priceUsd)) {
    return {
      verdict: 'BLOCK',
      riskLevel: 'UNKNOWN',
      mint: token?.mint ?? null,
      reasons: [
        {
          code: 'unknown_token',
          severity: 'BLOCK',
          message:
            'CoinGecko has no market data for this mint (404 / not found). An agent must not swap into a token with no verifiable market.',
        },
      ],
      evidence: { token: token ?? null, policy },
    };
  }

  if (!isPos(token.reserveUsd)) {
    verdict = worse(verdict, 'BLOCK');
    reasons.push({
      code: 'no_liquidity_data',
      severity: 'BLOCK',
      message: `No pool reserve reported for ${token.symbol ?? token.mint}; liquidity cannot be verified.`,
    });
  } else if (token.reserveUsd < policy.blockReserveUsd) {
    verdict = worse(verdict, 'BLOCK');
    reasons.push({
      code: 'thin_liquidity_block',
      severity: 'BLOCK',
      message: `Output-token reserve $${token.reserveUsd.toLocaleString('en-US')} is below the $${policy.blockReserveUsd.toLocaleString('en-US')} block threshold.`,
    });
  } else if (token.reserveUsd < policy.warnReserveUsd) {
    verdict = worse(verdict, 'WARN');
    reasons.push({
      code: 'thin_liquidity_warn',
      severity: 'WARN',
      message: `Output-token reserve $${token.reserveUsd.toLocaleString('en-US')} is below the $${policy.warnReserveUsd.toLocaleString('en-US')} warn threshold.`,
    });
  }

  if (reasons.length === 0) {
    reasons.push({
      code: 'liquidity_ok',
      severity: 'ALLOW',
      message: `Reserve $${token.reserveUsd.toLocaleString('en-US')} clears the $${policy.warnReserveUsd.toLocaleString('en-US')} warn threshold and a market price is available.`,
    });
  }

  return {
    verdict,
    riskLevel: verdict === 'ALLOW' ? 'LOW' : verdict === 'WARN' ? 'MEDIUM' : 'HIGH',
    mint: token.mint,
    symbol: token.symbol ?? null,
    reasons,
    evidence: {
      priceUsd: token.priceUsd,
      reserveUsd: token.reserveUsd ?? null,
      reserveSource: token.reserveSource ?? null,
      marketCapUsd: token.marketCapUsd ?? null,
      volume24hUsd: token.volume24hUsd ?? null,
      thresholds: {
        blockReserveUsd: policy.blockReserveUsd,
        warnReserveUsd: policy.warnReserveUsd,
      },
    },
  };
}

// input/output: token objects as above. amountIn / quotedAmountOut are in
// whole-token units (e.g. 2 = 2 SOL), not lamports.
export function evaluateSwap({
  input,
  output,
  amountIn,
  quotedAmountOut,
  slippageBps = null,
  policy: policyOverrides = {},
  dataAsOf = null,
  dataSource = null,
} = {}) {
  const policy = mergePolicy(policyOverrides);
  const reasons = [];
  let verdict = 'ALLOW';
  const add = (severity, code, message) => {
    verdict = worse(verdict, severity);
    reasons.push({ code, severity, message });
  };

  if (!isPos(amountIn) || !isPos(quotedAmountOut)) {
    add('BLOCK', 'invalid_amount', 'amountIn and quotedAmountOut must be positive numbers.');
  }

  for (const [role, token] of [
    ['input', input],
    ['output', output],
  ]) {
    if (!token || token.found === false || !isPos(token.priceUsd)) {
      add(
        'BLOCK',
        `unknown_${role}_token`,
        `CoinGecko has no market data for the ${role} mint ${token?.mint ?? '(missing)'} (404 / not found). Blocking: price cannot be verified.`,
      );
    }
  }

  const evidence = {
    dataAsOf,
    dataSource,
    input: input
      ? { mint: input.mint, symbol: input.symbol ?? null, priceUsd: input.priceUsd ?? null }
      : null,
    output: output
      ? {
          mint: output.mint,
          symbol: output.symbol ?? null,
          priceUsd: output.priceUsd ?? null,
          reserveUsd: output.reserveUsd ?? null,
          reserveSource: output.reserveSource ?? null,
        }
      : null,
    amountIn: amountIn ?? null,
    quotedAmountOut: quotedAmountOut ?? null,
    slippageBps,
    thresholds: { ...policy },
    math: null,
  };

  if (isPos(amountIn) && isPos(quotedAmountOut) && isPos(input?.priceUsd) && isPos(output?.priceUsd)) {
    const valueInUsd = amountIn * input.priceUsd;
    const fairAmountOut = valueInUsd / output.priceUsd;
    const quotedValueUsd = quotedAmountOut * output.priceUsd;
    // Negative deviation = quote gives less than market value (adverse).
    const deviationPct = ((quotedAmountOut - fairAmountOut) / fairAmountOut) * 100;
    const adversePct = -deviationPct;
    const tradeReserveRatio = isPos(output.reserveUsd) ? valueInUsd / output.reserveUsd : null;

    evidence.math = {
      valueInUsd: round(valueInUsd, 4),
      fairAmountOut: round(fairAmountOut, 10),
      quotedValueUsd: round(quotedValueUsd, 4),
      deviationPct: round(deviationPct, 4),
      adverseDeviationPct: round(adversePct, 4),
      estimatedLossUsd: round(valueInUsd - quotedValueUsd, 4),
      tradeToReserveRatio: round(tradeReserveRatio, 8),
      formula:
        'fairAmountOut = amountIn * priceInUsd / priceOutUsd; deviationPct = (quoted - fair) / fair * 100',
    };

    if (adversePct > policy.blockDeviationPct + EPS) {
      add(
        'BLOCK',
        'price_deviation_block',
        `Quote is ${adversePct.toFixed(2)}% worse than the CoinGecko market price (block threshold ${policy.blockDeviationPct}%). Fair output ≈ ${fairAmountOut.toPrecision(6)} ${output.symbol ?? ''}, quoted ${quotedAmountOut}. Estimated loss $${(valueInUsd - quotedValueUsd).toFixed(2)} on a $${valueInUsd.toFixed(2)} trade.`,
      );
    } else if (adversePct > policy.warnDeviationPct + EPS) {
      add(
        'WARN',
        'price_deviation_warn',
        `Quote is ${adversePct.toFixed(2)}% worse than the CoinGecko market price (warn threshold ${policy.warnDeviationPct}%, block at ${policy.blockDeviationPct}%).`,
      );
    } else if (deviationPct > policy.warnFavorableDeviationPct + EPS) {
      add(
        'WARN',
        'quote_too_good',
        `Quote is ${deviationPct.toFixed(2)}% BETTER than the CoinGecko market price. A quote that good is usually stale or manipulated; verify before executing.`,
      );
    } else {
      add(
        'ALLOW',
        'price_ok',
        `Quote deviation vs CoinGecko market price is ${deviationPct.toFixed(2)}% (within the ${policy.warnDeviationPct}% warn threshold).`,
      );
    }

    // Liquidity of the output token.
    const risk = evaluateTokenRisk(output, policy);
    for (const r of risk.reasons) {
      if (r.code !== 'liquidity_ok' && r.code !== 'unknown_token') add(r.severity, r.code, r.message);
    }
    if (risk.verdict === 'ALLOW') {
      add('ALLOW', 'liquidity_ok', risk.reasons[0].message);
    }

    if (tradeReserveRatio !== null && tradeReserveRatio > policy.blockTradeReserveRatio + EPS) {
      add(
        'BLOCK',
        'trade_too_large_for_liquidity',
        `Trade value $${valueInUsd.toFixed(2)} is ${(tradeReserveRatio * 100).toFixed(2)}% of the output token's $${output.reserveUsd.toLocaleString('en-US')} reserve (block above ${policy.blockTradeReserveRatio * 100}%). Price impact / exit risk is extreme.`,
      );
    } else if (tradeReserveRatio !== null && tradeReserveRatio > policy.warnTradeReserveRatio + EPS) {
      add(
        'WARN',
        'trade_large_for_liquidity',
        `Trade value $${valueInUsd.toFixed(2)} is ${(tradeReserveRatio * 100).toFixed(2)}% of the output token's reserve (warn above ${policy.warnTradeReserveRatio * 100}%). Expect meaningful price impact.`,
      );
    }
  }

  if (slippageBps !== null && slippageBps !== undefined) {
    if (!Number.isFinite(slippageBps) || slippageBps < 0) {
      add('BLOCK', 'invalid_slippage', 'slippageBps must be a non-negative number.');
    } else if (slippageBps > policy.blockSlippageBps) {
      add('BLOCK', 'slippage_block', `Slippage tolerance ${slippageBps} bps exceeds the ${policy.blockSlippageBps} bps block threshold.`);
    } else if (slippageBps > policy.warnSlippageBps) {
      add('WARN', 'slippage_warn', `Slippage tolerance ${slippageBps} bps exceeds the ${policy.warnSlippageBps} bps warn threshold.`);
    }
  }

  return {
    verdict,
    action:
      verdict === 'ALLOW'
        ? 'Agent may execute.'
        : verdict === 'WARN'
          ? 'Agent should pause and ask a human / re-quote before executing.'
          : 'Agent must NOT execute this swap.',
    reasons,
    evidence,
  };
}
