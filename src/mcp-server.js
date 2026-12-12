#!/usr/bin/env node
// Aegis swap guardrail — MCP server over stdio, zero dependencies.
// Implements the MCP JSON-RPC surface an agent host needs:
//   initialize, ping, tools/list, tools/call (newline-delimited JSON).
// Tools: check_swap, get_token_risk. The server never signs or moves funds;
// it only answers "should this swap happen?" with evidence.
import { createInterface } from 'node:readline';
import { evaluateSwap, evaluateTokenRisk, DEFAULT_POLICY } from './guardrail.js';
import { createClient } from './coingecko.js';

const client = createClient();
const PROTOCOL_VERSION = '2024-11-05';

const policyProps = Object.fromEntries(
  Object.entries(DEFAULT_POLICY).map(([k, v]) => [k, { type: 'number', default: v }]),
);

export const TOOLS = [
  {
    name: 'check_swap',
    description:
      'Check a proposed Solana swap BEFORE executing it. Compares the quote\'s implied price against the CoinGecko market price and checks output-token liquidity. Returns ALLOW / WARN / BLOCK with reasons and full evidence (prices used, deviation math, thresholds). Amounts are in whole-token units (2 = 2 SOL), not lamports.',
    inputSchema: {
      type: 'object',
      required: ['input_mint', 'output_mint', 'amount_in', 'quoted_amount_out'],
      properties: {
        input_mint: { type: 'string', description: 'Solana mint address being sold' },
        output_mint: { type: 'string', description: 'Solana mint address being bought' },
        amount_in: { type: 'number', exclusiveMinimum: 0 },
        quoted_amount_out: { type: 'number', exclusiveMinimum: 0, description: 'Output amount the quote/DEX promises' },
        slippage_bps: { type: 'number', minimum: 0, description: 'Optional slippage tolerance in basis points' },
        policy: { type: 'object', description: 'Optional threshold overrides', properties: policyProps },
      },
    },
  },
  {
    name: 'get_token_risk',
    description:
      'Risk profile for one Solana mint: CoinGecko price, pool reserve (liquidity), market cap, 24h volume, and an ALLOW / WARN / BLOCK verdict for swapping into it. Unknown mints (CoinGecko 404) return BLOCK.',
    inputSchema: {
      type: 'object',
      required: ['mint'],
      properties: {
        mint: { type: 'string', description: 'Solana mint address' },
        policy: { type: 'object', description: 'Optional threshold overrides', properties: policyProps },
      },
    },
  },
];

async function callTool(name, args = {}) {
  if (name === 'check_swap') {
    const { input_mint, output_mint, amount_in, quoted_amount_out, slippage_bps, policy } = args;
    if (!input_mint || !output_mint) throw new Error('input_mint and output_mint are required');
    const { tokens, dataAsOf, dataSource } = await client.getTokens([input_mint, output_mint]);
    return evaluateSwap({
      input: tokens.get(input_mint),
      output: tokens.get(output_mint),
      amountIn: amount_in,
      quotedAmountOut: quoted_amount_out,
      slippageBps: slippage_bps ?? null,
      policy,
      dataAsOf,
      dataSource,
    });
  }
  if (name === 'get_token_risk') {
    if (!args.mint) throw new Error('mint is required');
    const { tokens, dataAsOf, dataSource } = await client.getTokens([args.mint]);
    const token = tokens.get(args.mint);
    const result = evaluateTokenRisk(token, args.policy);
    result.evidence.dataAsOf = dataAsOf;
    result.evidence.dataSource = dataSource;
    const crossCheck = await client.listedPrice(args.mint).catch(() => null);
    if (crossCheck) result.evidence.simplePriceCrossCheck = crossCheck;
    return result;
  }
  throw new Error(`Unknown tool: ${name}`);
}

export async function handleMessage(msg) {
  const { id, method, params } = msg ?? {};
  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

  switch (method) {
    case 'initialize':
      return reply({
        protocolVersion: params?.protocolVersion ?? PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'aegis-swap-guardrail', version: '1.0.0' },
      });
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: TOOLS });
    case 'tools/call': {
      try {
        const result = await callTool(params?.name, params?.arguments ?? {});
        return reply({
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          structuredContent: result,
          isError: false,
        });
      } catch (err) {
        return reply({
          content: [{ type: 'text', text: `Error: ${err.message}` }],
          isError: true,
        });
      }
    }
    default:
      if (id === undefined || id === null) return null; // notification, e.g. notifications/initialized
      return fail(-32601, `Method not found: ${method}`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const rl = createInterface({ input: process.stdin, terminal: false });
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n');
      return;
    }
    const response = await handleMessage(msg);
    if (response) process.stdout.write(JSON.stringify(response) + '\n');
  });
  process.stderr.write(`aegis-swap-guardrail MCP server ready (data mode: ${client.mode})\n`);
}
