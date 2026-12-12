import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { SNAPSHOT } from '../src/coingecko.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const THIN = 'Csf6PHecYpxTfygvwzZyxk5Gg4x7sKXBXPSJS1xvAPkz';

function runServer(messages) {
  return new Promise((resolve, reject) => {
    const child = spawn('node', ['src/mcp-server.js'], {
      cwd: root,
      env: { ...process.env, GUARDRAIL_SNAPSHOT: '1' },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', reject);
    child.on('close', () => {
      try {
        resolve(out.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)));
      } catch (e) {
        reject(new Error(`Bad server output: ${out} / stderr: ${err}`));
      }
    });
    for (const m of messages) child.stdin.write(JSON.stringify(m) + '\n');
    child.stdin.end();
  });
}

test('MCP initialize + tools/list + tools/call round-trip (snapshot mode)', async () => {
  const sol = SNAPSHOT.tokens[SOL];
  const usdc = SNAPSHOT.tokens[USDC];
  const thin = SNAPSHOT.tokens[THIN];
  const fairUsdc = (2 * sol.priceUsd) / usdc.priceUsd;
  const badThin = ((1 * sol.priceUsd) / thin.priceUsd) * 0.92;

  const replies = await runServer([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'check_swap', arguments: { input_mint: SOL, output_mint: USDC, amount_in: 2, quoted_amount_out: fairUsdc * 0.998 } } },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'check_swap', arguments: { input_mint: SOL, output_mint: THIN, amount_in: 1, quoted_amount_out: badThin } } },
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'get_token_risk', arguments: { mint: THIN } } },
    { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'get_token_risk', arguments: { mint: '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin' } } },
    { jsonrpc: '2.0', id: 7, method: 'nope/nope' },
  ]);

  const byId = Object.fromEntries(replies.map((r) => [r.id, r]));
  assert.equal(byId[1].result.serverInfo.name, 'aegis-swap-guardrail');
  assert.deepEqual(byId[2].result.tools.map((t) => t.name), ['check_swap', 'get_token_risk']);
  assert.equal(byId[3].result.structuredContent.verdict, 'ALLOW');
  assert.equal(byId[4].result.structuredContent.verdict, 'BLOCK');
  assert.equal(byId[5].result.structuredContent.verdict, 'BLOCK');
  assert.equal(byId[6].result.structuredContent.verdict, 'BLOCK');
  assert.equal(byId[6].result.structuredContent.riskLevel, 'UNKNOWN');
  assert.equal(byId[7].error.code, -32601);
  // Evidence is traceable: snapshot timestamp travels with the verdict.
  assert.equal(byId[3].result.structuredContent.evidence.dataAsOf, SNAPSHOT.capturedAt);
});
