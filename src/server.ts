import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express from 'express';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import {
  Scheduler,
  buildSchema,
  benchmarkSchema,
  planSchema,
  executeSchema,
  cancelSchema,
} from './scheduler.js';
import { GuardError } from './journal.js';

async function respond(action: () => unknown) {
  try {
    const result = (await action()) as Record<string, unknown>;
    return {
      content: [{ type: 'text' as const, text: JSON.stringify(result) }],
      structuredContent: result,
    };
  } catch (e) {
    const text =
      e instanceof GuardError
        ? e.message
        : 'Operation failed. Check inputs, market liquidity and journal availability.';
    return { isError: true, content: [{ type: 'text' as const, text }] };
  }
}
export function createServer(app = new Scheduler()) {
  const server = new McpServer({
    name: 'multi-exchange-twap-scheduler-mcp',
    version: '0.1.0',
  });
  server.registerTool(
    'list_exchanges',
    {
      description:
        'Show markets, public capabilities, credential presence, fees and hard limits.',
      inputSchema: z.strictObject({}),
    },
    () => respond(() => app.list()),
  );
  server.registerTool(
    'build_twap_schedule',
    {
      description:
        'Schedule USD-sized TWAP or VWAP slices. Use a base symbol such as BTC. Times are Unix milliseconds. No orders submitted.',
      inputSchema: buildSchema,
    },
    (args) => respond(() => app.build(args)),
  );
  server.registerTool(
    'benchmark_schedule',
    {
      description:
        'Compare expected orders or realized fills (price and base quantity) to arrival and available interval candles.',
      inputSchema: benchmarkSchema,
    },
    (args) => respond(() => app.benchmark(args)),
  );
  server.registerTool(
    'plan_slice_order',
    {
      description:
        'Preview one due limit order by zero-based slice index. Supply the venue tick and quantity step. Plan expires within 30 seconds.',
      inputSchema: planSchema,
    },
    (args) => respond(() => app.plan(args)),
  );
  server.registerTool(
    'execute_slice_order',
    {
      description:
        'Preview by plan ID. confirmLive=true with --live submits the reviewed order.',
      inputSchema: executeSchema,
      annotations: { destructiveHint: true },
    },
    (args) => respond(() => app.execute(args)),
  );
  server.registerTool(
    'cancel_owned_orders',
    {
      description:
        'Preview journal orders. Provide refs and confirmLive=true with --live to request cancellation.',
      inputSchema: cancelSchema,
      annotations: { destructiveHint: true },
    },
    (args) => respond(() => app.cancel(args)),
  );
  return server;
}
export function httpApp(app: Scheduler, host: string, token?: string) {
  const local = ['127.0.0.1', '::1', 'localhost'].includes(host);
  if (!local && !token?.trim())
    throw new GuardError('Set MCP_BEARER_TOKEN before binding off loopback');
  const http = express();
  http.disable('x-powered-by');
  http.use((req, res, next) => {
    if (
      req.headers.origin ||
      (local && !['127.0.0.1', 'localhost', '[::1]'].includes(req.hostname))
    ) {
      res.sendStatus(403);
      return;
    }
    if (token) {
      const actual = Buffer.from(req.headers.authorization ?? ''),
        expected = Buffer.from('Bearer ' + token);
      if (
        actual.length !== expected.length ||
        !timingSafeEqual(actual, expected)
      ) {
        res.setHeader('WWW-Authenticate', 'Bearer');
        res.sendStatus(401);
        return;
      }
    }
    next();
  });
  http.get('/health', (_req, res) => {
    res.json({ ok: true });
  });
  http.post('/mcp', express.json({ limit: '512kb' }), async (req, res) => {
    const server = createServer(app);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on('close', () => {
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  http.all('/mcp', (_req, res) => {
    res.setHeader('Allow', 'POST');
    res.sendStatus(405);
  });
  const errors: express.ErrorRequestHandler = (_err, _req, res, _next) => {
    if (res.headersSent) _next(_err);
    else res.sendStatus(400);
  };
  http.use(errors);
  return http;
}
