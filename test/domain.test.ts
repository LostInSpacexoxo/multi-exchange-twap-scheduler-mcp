import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSchedule, benchmark, fixture, venues } from '../src/domain.js';

const now = 1800000000000;
const input = {
  symbol: 'BTC-USD',
  side: 'buy',
  totalNotionalUsd: 1234.57,
  slices: 7,
  durationMinutes: 10,
  jitterPct: 30,
  seed: 123,
} as const;
const books = venues.map((v) => fixture(v, now));
test('conserves cents, deterministic bounded jitter, time and volume splits', () => {
  for (const split of ['equal', 'depth', 'volume'] as const)
    for (const strategy of ['twap', 'vwap'] as const) {
      const args = { ...input, split, strategy };
      const plan = buildSchedule(args, books, now);
      assert.deepEqual(buildSchedule(args, books, now), plan);
      assert.equal(plan.slices.length, 7);
      assert.equal(
        plan.slices
          .flatMap((s) => s.orders)
          .reduce((a, b) => a + Math.round(b.notionalUsd * 100), 0),
        123457,
      );
      plan.slices.forEach((s, i) =>
        assert.ok(
          Math.abs(s.dueAt - now - (i * 600000) / 7) <= (0.3 * 600000) / 7 + 1,
        ),
      );
      const amounts = plan.slices.map((s) => s.notionalUsd);
      assert.equal(
        Math.max(...amounts) - Math.min(...amounts) > 0.011,
        strategy === 'vwap',
      );
    }
});
test('walks depth and signs slippage by side for actual fills', () => {
  const snapshot = {
    ...books[0],
    asks: [
      [101, 1],
      [103, 2],
    ] as [number, number][],
    bids: [
      [99, 1],
      [97, 2],
    ] as [number, number][],
  };
  for (const side of ['buy', 'sell'] as const) {
    const p = buildSchedule(
      { ...input, side, slices: 2, totalNotionalUsd: 404 },
      [snapshot],
      now,
    );
    const o = p.slices[0].orders[0];
    assert.ok(o.impactBps > 0 && o.feeUsd > 0 && o.spreadUsd > 0);
    const b = benchmark(
      side,
      100,
      [{ price: 101, quantity: 2 }],
      [
        { time: now, price: 98, volume: 2 },
        { time: now + 60000, price: 102, volume: 6 },
      ],
    );
    assert.equal(b.arrivalBps, side === 'buy' ? 100 : -100);
    assert.equal(b.vwapBps, 0);
    assert.equal(b.participationPct, 25);
  }
});
test('invalid inputs and empty data fail closed', () => {
  for (const patch of [
    { slices: 1 },
    { slices: 41 },
    { symbol: '../../BTC' },
    { jitterPct: 51 },
    { totalNotionalUsd: 0.001 },
  ])
    assert.throws(() => buildSchedule({ ...input, ...patch }, books, now));
  assert.throws(() => buildSchedule(input, [], now));
});
test('isolates bad data and request errors without exposing SDK errors', async () => {
  const { readMarkets } = await import('../src/market.js');
  const markets = await readMarkets(
    ['binance', 'bybit', 'okx'],
    'BTC',
    async (v) => {
      if (v === 'binance') throw Error('private details');
      return { ...fixture(v, now), ticker: v === 'okx' ? NaN : 101 };
    },
  );
  assert.deepEqual(markets.failed, ['binance', 'okx']);
  assert.equal(markets.snapshots.length, 1);
  assert.equal(JSON.stringify(markets).includes('private details'), false);
});
test('rejects invalid quantities, unsorted books and zero market volume', () => {
  assert.throws(() =>
    benchmark(
      'buy',
      100,
      [
        { price: 100, quantity: -1 },
        { price: 100, quantity: 2 },
      ],
      books[0].candles,
    ),
  );
  assert.throws(() =>
    buildSchedule(input, [{ ...books[0], asks: [...books[0].asks].reverse() }]),
  );
  assert.throws(() =>
    buildSchedule(input, [
      { ...books[0], candles: [{ time: now, price: 100, volume: 0 }] },
    ]),
  );
});
