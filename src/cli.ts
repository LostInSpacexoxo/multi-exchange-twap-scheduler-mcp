#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Scheduler } from './scheduler.js';
import { GuardError } from './journal.js';
import { notice } from './orders.js';
import { createServer, httpApp } from './server.js';

async function main() {
  const { values } = parseArgs({
    options: {
      help: { type: 'boolean', short: 'h' },
      live: { type: 'boolean' },
      fixture: { type: 'boolean' },
      transport: { type: 'string', default: 'stdio' },
      host: { type: 'string', default: '127.0.0.1' },
      port: { type: 'string', default: '3000' },
    },
  });
  if (values.live) console.error('LIVE mode requested. ' + notice);
  if (values.help) {
    console.log(`multi-exchange-twap-scheduler-mcp 0.1.0
Usage: multi-exchange-twap-scheduler-mcp [--fixture | --live] [--transport stdio|http] [--host 127.0.0.1] [--port 3000]
Default: stdio, public data, dry run. HTTP provides /mcp and /health.
Set MCP_BEARER_TOKEN for HTTP authentication (required off loopback).
--fixture uses synthetic markets. --live permits explicitly confirmed orders.
${notice}`);
    return;
  }
  const app = new Scheduler({
    live: values.live,
    fixture: values.fixture,
    journalPath: process.env.TWAP_JOURNAL_PATH || undefined,
  });
  if (values.transport === 'stdio') {
    await createServer(app).connect(new StdioServerTransport());
    return;
  }
  const port = Number(values.port);
  if (
    values.transport !== 'http' ||
    !values.host ||
    !Number.isInteger(port) ||
    port < 0 ||
    port > 65535
  )
    throw new GuardError('Invalid transport, host or port');
  const http = httpApp(app, values.host, process.env.MCP_BEARER_TOKEN);
  const listener = http.listen(port, values.host, () => {
    const address = listener.address();
    if (address && typeof address === 'object')
      console.error('MCP listening on port ' + address.port);
  });
  listener.on('error', () => {
    console.error('HTTP listen failed');
    process.exitCode = 1;
  });
  for (const signal of ['SIGINT', 'SIGTERM'])
    process.once(signal, () => listener.close(() => app.close()));
}
main().catch((e) => {
  console.error(
    e instanceof GuardError ? e.message : 'Startup failed. See --help.',
  );
  process.exitCode = 1;
});
