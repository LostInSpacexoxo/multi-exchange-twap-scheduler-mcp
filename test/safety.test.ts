import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import nock from 'nock';
import { Scheduler } from '../src/scheduler.js';
import { Journal } from '../src/journal.js';

function database(ctx: import('node:test').TestContext) {
  const path = mkdtempSync(join(tmpdir(), 'twap-'));
  ctx.after(() => rmSync(path, { recursive: true, force: true }));
  return join(path, 'orders.sqlite');
}
test('UTC daily cap survives restart, closed orders consume session budget', (ctx) => {
  const path = database(ctx);
  const r = {
    venue: 'binance' as const,
    symbol: 'BTCUSDT',
    cents: 10000,
    account: 'account',
  };
  for (let i = 0; i < 2; i++) {
    const j = new Journal(path);
    for (let k = 0; k < 5; k++) {
      const ref = randomUUID();
      j.reserve({ ...r, ref }, 0);
      j.acknowledge(ref, randomUUID(), true);
    }
    assert.throws(() => j.reserve({ ...r, ref: randomUUID() }, 0), /Session/);
    j.close();
  }
  const reopened = new Journal(path);
  assert.throws(
    () => reopened.reserve({ ...r, ref: randomUUID() }, 0),
    /Daily/,
  );
  reopened.reserve({ ...r, ref: randomUUID() }, 86400000);
  reopened.close();
});
test('concurrent connections count pending orders and reject duplicate slices', (ctx) => {
  const path = database(ctx),
    a = new Journal(path),
    b = new Journal(path);
  const r = {
    venue: 'binance' as const,
    symbol: 'BTCUSDT',
    cents: 100,
    account: 'account',
    ref: 'first',
  };
  assert.throws(() => a.reserve({ ...r, cents: 10001 }, 0), /Order limit/);
  a.reserve(r, 0);
  assert.throws(() => b.reserve(r, 0), /already/);
  for (let i = 0; i < 4; i++) b.reserve({ ...r, ref: randomUUID() }, 0);
  assert.throws(() => a.reserve({ ...r, ref: randomUUID() }, 0), /Open/);
  assert.deepEqual(b.owned(), []);
  a.acknowledge(r.ref, '123', false);
  assert.ok(b.claim(r.ref));
  assert.equal(a.claim(r.ref), false);
  b.finish(r.ref, false);
  assert.equal(a.owned()[0].orderId, '123');
  a.close();
  b.close();
});
const args = {
  symbol: 'BTC',
  side: 'buy',
  totalNotionalUsd: 100,
  slices: 2,
  durationMinutes: 5,
  exchanges: ['binance'],
} as const;
const input = { ...args, exchanges: [...args.exchanges] };
const slice = { venue: 'binance' as const, sliceIndex: 0 };
test('fixtures never trade and only active slots can be planned', async () => {
  const app = new Scheduler({ live: true });
  const { scheduleId } = await app.build({ ...input, fixture: true });
  const plan = app.plan({ scheduleId, ...slice });
  assert.throws(
    () => app.plan({ scheduleId, ...slice, sliceIndex: 1 }),
    /not due/,
  );
  assert.equal((await app.execute(planInput(plan))).dryRun, true);
  await assert.rejects(
    app.execute({ ...planInput(plan), confirmLive: true }),
    /Fixture/,
  );
  assert.throws(() => new Scheduler({ fixture: true, live: true }));
  const b = await app.benchmark({
    scheduleId,
    fills: [{ price: 100, quantity: 0.1, feeUsd: 0.02 }],
  });
  assert.equal(b.kind, 'realized');
  assert.equal(b.feeUsd, 0.02);
});
function planInput({ planId }: { planId: string }) {
  return { planId };
}
test('gates, immutable payloads, durable ownership and confirmed cancellation', async (ctx) => {
  nock.disableNetConnect();
  ctx.after(() => {
    nock.cleanAll();
    nock.enableNetConnect();
  });
  const path = database(ctx);
  const env = { ...process.env };
  ctx.after(() => {
    process.env = env;
  });
  delete process.env.BINANCE_API_KEY;
  const api = nock(/https?:\/\/.*/).persist();
  api.get(/depth/).reply(200, { bids: [[99.9, 10]], asks: [[100.1, 10]] });
  api.get(/ticker/).reply(200, { price: '100' });
  api.get(/klines/).reply(200, [[Date.now(), 0, 0, 0, '100', '10']]);
  const app = new Scheduler({ live: true, journalPath: path });
  const safe = new Scheduler({ journalPath: path });
  const make = async (s: Scheduler, totalNotionalUsd = 100) => {
    const { scheduleId } = await s.build({ ...input, totalNotionalUsd });
    return s.plan({ scheduleId, ...slice });
  };
  const live = (plan: { planId: string }) => ({
    ...planInput(plan),
    confirmLive: true,
  });
  await assert.rejects(safe.execute(live(await make(safe))), /disabled/);
  const plan = await make(app);
  await assert.rejects(app.execute(live(plan)), /credentials/);
  process.env.BINANCE_API_KEY = randomUUID();
  process.env.BINANCE_API_SECRET = randomUUID();
  await assert.rejects(app.execute(live(await make(app, 202))), /Order limit/);
  assert.ok((await app.execute(planInput(plan))).dryRun);
  Object.assign(plan.request.payload, { quantity: '999' });
  let submitted = false;
  api.post(/order/).reply(function (uri, body) {
    submitted = !(uri + JSON.stringify(body)).includes('quantity=999');
    return [200, { orderId: 123, status: 'NEW' }];
  });
  const result = await app.execute(live(plan));
  assert.equal(result.dryRun, false);
  assert.ok(submitted);
  await assert.rejects(app.execute(live(plan)), /consumed/);
  app.close();
  const resumed = new Scheduler({ live: true, journalPath: path });
  await assert.rejects(
    resumed.cancel({ refs: ['foreign'], confirmLive: true }),
    /Unknown/,
  );
  const preview = await resumed.cancel();
  const isolated = new Scheduler({ fixture: true, journalPath: path });
  assert.deepEqual((await isolated.cancel()).orders, []);
  assert.equal(preview.orders?.[0].orderId, '123');
  const confirm = { refs: [plan.ref], confirmLive: true };
  const previous = process.env.BINANCE_API_KEY;
  process.env.BINANCE_API_KEY = randomUUID();
  await assert.rejects(resumed.cancel(confirm), /Account/);
  process.env.BINANCE_API_KEY = previous;
  api.delete(/order/).reply(200, { orderId: 123, status: 'CANCELED' });
  assert.ok((await resumed.cancel(confirm)).results?.[0].closed);
  assert.deepEqual((await resumed.cancel()).orders, []);
  resumed.close();
});
test('benchmarks individual slices and the full day with appropriate candle widths', async () => {
  const app = new Scheduler({ fixture: true });
  const { scheduleId } = await app.build({
    ...input,
    durationMinutes: 1440,
    slices: 24,
  });
  const whole = await app.benchmark({ scheduleId });
  assert.equal(whole.candleMinutes, 60);
  assert.equal(whole.firstCandle, whole.intervalStart);
  const slice = await app.benchmark({ scheduleId, sliceIndex: 7 });
  assert.equal(slice.intervalEnd - slice.intervalStart, 3600000);
  assert.ok(slice.quantity < whole.quantity);
  assert.ok(slice.estimatedSpreadUsd > 0);
  await assert.rejects(
    app.benchmark({ scheduleId, sliceIndex: 24 }),
    /Unknown slice/,
  );
});

test('fixture mode ignores the live journal and account identifiers', async () => {
  const app = new Scheduler({
    fixture: true,
    journalPath: ':memory:',
  });
  assert.deepEqual((await app.cancel()).orders, []);
  const { scheduleId } = await app.build({ ...input, exchanges: ['htx'] });
  const { request } = app.plan({ ...slice, venue: 'htx', scheduleId });
  assert.equal(request.payload['account-id'], '<HTX_ACCOUNT_ID>');
  assert.throws(
    () => new Scheduler({ live: 'false' as unknown as boolean }),
    /boolean/,
  );
  assert.throws(
    () => new Scheduler({ live: true, journalPath: ':memory:' }),
    /persistent/,
  );
});
test('unconfirmed submission blocks another plan for the same slice', async (ctx) => {
  const app = new Scheduler({ live: true, journalPath: database(ctx) });
  nock.disableNetConnect();
  const env = { ...process.env };
  ctx.after(() => {
    app.close();
    process.env = env;
    nock.cleanAll();
    nock.enableNetConnect();
  });
  process.env.BINANCE_API_KEY = randomUUID();
  process.env.BINANCE_API_SECRET = randomUUID();
  const api = nock(/https?:\/\/.*/).persist();
  api.get(/depth/).reply(200, { bids: [[99.9, 10]], asks: [[100.1, 10]] });
  api.get(/ticker/).reply(200, { price: '100' });
  api.get(/klines/).reply(200, [[Date.now(), 0, 0, 0, '100', '10']]);
  let sends = 0;
  api.post(/order/).reply(() => {
    sends++;
    return [200, {}];
  });
  const { scheduleId } = await app.build(input);
  const send = () =>
    app.execute({
      planId: app.plan({ scheduleId, ...slice }).planId,
      confirmLive: true,
    });
  await assert.rejects(send(), /Reservation retained/);
  await assert.rejects(send(), /already reserved/);
  assert.equal(sends, 1);
  assert.deepEqual((await app.cancel()).orders, []);
});
