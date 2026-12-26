import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

test('live notice and non-loopback guard', () => {
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ['dist/cli.js', ...args], {
      env: {},
      encoding: 'utf8',
      timeout: 5000,
    });
  assert.match(run('--live', '--help').stderr, /SIEBLY referral.*0.1% builder/);
  const rejected = run('--transport', 'http', '--host', '0.0.0.0');
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /MCP_BEARER_TOKEN/);
});
for (const transport of ['stdio', 'http'])
  test(
    transport + ' MCP initialize, discovery and six JSON-RPC tool calls',
    { timeout: 20000 },
    async (ctx) => {
      const dir = mkdtempSync(join(tmpdir(), 'rpc-'));
      const env = {
        TWAP_JOURNAL_PATH: join(dir, 'journal.sqlite'),
        MCP_BEARER_TOKEN: randomUUID(),
      };
      const client = new Client({ name: 'scheduler-check', version: '1' });
      const args = ['dist/cli.js', '--fixture'];
      ctx.after(async () => {
        await client.close();
        rmSync(dir, { recursive: true, force: true });
      });
      if (transport === 'stdio') {
        await client.connect(
          new StdioClientTransport({ command: process.execPath, args, env }),
        );
      } else {
        const child = spawn(
          process.execPath,
          [...args, '--transport', 'http', '--port', '0'],
          { env },
        );
        ctx.after(() => {
          child.kill();
        });
        const port = await new Promise<string>((resolve, reject) => {
          child.stderr.on('data', (data) => {
            const m = String(data).match(/listening on port (\d+)/);
            if (m) resolve(m[1]);
          });
          child.on('exit', () => reject(Error('HTTP startup failed')));
        });
        const base = 'http://127.0.0.1:' + port;
        const headers = { Authorization: 'Bearer ' + env.MCP_BEARER_TOKEN };
        assert.equal(
          (await fetch(base + '/mcp', { method: 'POST' })).status,
          401,
        );
        assert.equal(
          (
            await fetch(base + '/health', {
              headers: { ...headers, Origin: 'https://example.invalid' },
            })
          ).status,
          403,
        );
        assert.deepEqual(
          await (await fetch(base + '/health', { headers })).json(),
          { ok: true },
        );
        await client.connect(
          new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
            requestInit: { headers },
          }),
        );
      }
      const { tools } = await client.listTools();
      assert.equal(tools.length, 6);
      const call = async (name: string, args: Record<string, unknown> = {}) => {
        const result = await client.callTool({ name, arguments: args });
        assert.ok(!result.isError, JSON.stringify(result.content));
        return result.structuredContent as Record<string, unknown>;
      };
      assert.equal(
        ((await call('list_exchanges')).exchanges as unknown[]).length,
        10,
      );
      const { scheduleId, arrivalMid } = await call('build_twap_schedule', {
        symbol: 'BTC',
        side: 'buy',
        totalNotionalUsd: 100,
        slices: 2,
        durationMinutes: 5,
        exchanges: ['gateio'],
      });
      assert.equal(arrivalMid, 100);
      const b = await call('benchmark_schedule', {
        scheduleId,
        fills: [{ quantity: 0.5, price: 101 }],
      });
      assert.equal(b.arrivalBps, 100);
      const { planId } = await call('plan_slice_order', {
        scheduleId,
        sliceIndex: 0,
        venue: 'gateio',
      });
      assert.equal(
        (await call('execute_slice_order', { planId })).dryRun,
        true,
      );
      assert.ok(
        (
          await client.callTool({
            name: 'execute_slice_order',
            arguments: { planId, confirmLive: true },
          })
        ).isError,
      );
      assert.deepEqual((await call('cancel_owned_orders')).orders, []);
    },
  );
