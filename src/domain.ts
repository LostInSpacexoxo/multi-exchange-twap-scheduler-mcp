import { z } from 'zod';
export const venues = [
  'gateio',
  'kucoin',
  'coinbase',
  'hyperliquid',
  'kraken',
  'htx',
  'binance',
  'bybit',
  'okx',
  'bitget',
] as const;
export const venue = z.enum(venues);
export type Venue = (typeof venues)[number];
export const sideSchema = z.enum(['buy', 'sell']);
export type Side = z.infer<typeof sideSchema>;
export const scheduleSchema = z.strictObject({
  symbol: z.string().regex(/^[A-Z0-9]{2,12}([/-](USD|USDT|USDC))?$/),
  side: sideSchema,
  totalNotionalUsd: z.number().min(0.01).max(1e9).multipleOf(0.01),
  slices: z.int().min(2).max(40),
  durationMinutes: z.number().min(1).max(1440),
  strategy: z.enum(['twap', 'vwap']).default('twap'),
  split: z.enum(['equal', 'depth', 'volume']).default('equal'),
  jitterPct: z.number().min(0).max(49).default(0),
  seed: z.int().min(0).max(4294967295).default(1),
  feeBps: z.number().min(0).max(1000).default(10),
  startTime: z.int().nonnegative().max(8e15).optional(),
});
export type ScheduleInput = z.input<typeof scheduleSchema>;
export type Level = [number, number];
export interface Candle {
  time: number;
  price: number;
  volume: number;
}
export interface Snapshot {
  venue: Venue;
  bids: Level[];
  asks: Level[];
  ticker: number;
  candles: Candle[];
}
export const fillSchema = z.strictObject({
  price: z.number().positive(),
  quantity: z.number().positive(),
  feeUsd: z.number().nonnegative().optional(),
});
export type Fill = z.infer<typeof fillSchema>;
export function instrument(v: Venue, symbol: string) {
  const base = symbol.split(/[-/]/)[0];
  switch (v) {
    case 'kraken':
      return (base === 'BTC' ? 'XBT' : base) + 'USD';
    case 'coinbase':
      return base + '-USD';
    case 'hyperliquid':
      return base;
    case 'gateio':
      return base + '_USDT';
    case 'kucoin':
    case 'okx':
      return base + '-USDT';
    case 'htx':
      return base.toLowerCase() + 'usdt';
    default:
      return base + 'USDT';
  }
}
export function fixture(venue: Venue, now: number): Snapshot {
  const i = venues.indexOf(venue),
    mid = 100 + i * 0.1;
  return {
    venue,
    ticker: mid,
    bids: [
      [mid - 0.05, i + 1],
      [mid - 0.1, 100],
    ],
    asks: [
      [mid + 0.05, i + 1],
      [mid + 0.1, 100],
    ],
    candles: Array.from({ length: 60 }, (_, j) => ({
      time: now - (60 - j) * 60000,
      price: mid + j * 0.001,
      volume: (j + 1) * (i + 1),
    })),
  };
}
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
export function validateSnapshot(s: Snapshot) {
  if (
    !Number.isFinite(s.ticker) ||
    s.ticker <= 0 ||
    !s.bids.length ||
    !s.asks.length ||
    !s.candles.some((c) => c.volume > 0) ||
    [...s.bids, ...s.asks].some(
      ([p, q]) => !(p > 0 && q > 0 && Number.isFinite(p * q)),
    ) ||
    s.bids.some(([price], i) => i > 0 && price > s.bids[i - 1][0]) ||
    s.asks.some(([price], i) => i > 0 && price < s.asks[i - 1][0]) ||
    s.candles.some((c, i) => i > 0 && c.time <= s.candles[i - 1].time) ||
    s.bids[0][0] >= s.asks[0][0] ||
    s.candles.some(
      (c) =>
        !(
          c.time > 0 &&
          c.price > 0 &&
          c.volume >= 0 &&
          Number.isFinite(c.time + c.price + c.volume)
        ),
    )
  )
    throw new Error('Invalid public data');
  return s;
}
const slippage = (side: Side, price: number, ref: number) =>
  ((side === 'buy' ? 1 : -1) * (price - ref) * 10000) / ref || 0;
export function benchmark(
  side: Side,
  arrival: number,
  fills: Fill[],
  candles: Candle[],
) {
  sideSchema.parse(side);
  z.array(fillSchema.strip()).parse(fills);
  if (
    !Number.isFinite(arrival) ||
    candles.some(
      (c) =>
        !(c.price > 0 && c.volume >= 0 && Number.isFinite(c.price * c.volume)),
    )
  )
    throw new Error('Invalid benchmark data');
  const volume = sum(candles.map((c) => c.volume)),
    quantity = sum(fills.map((f) => f.quantity));
  if (!(quantity > 0 && arrival > 0 && volume > 0))
    throw new Error('Positive fills, arrival and market volume required');
  const intervalVwap = sum(candles.map((c) => c.volume * c.price)) / volume;
  const price = sum(fills.map((f) => f.quantity * f.price)) / quantity;
  return {
    price,
    quantity,
    arrivalMid: arrival,
    intervalVwap,
    arrivalBps: slippage(side, price, arrival),
    vwapBps: slippage(side, price, intervalVwap),
    participationPct: (100 * quantity) / volume,
    feeUsd: fills.every((f) => f.feeUsd !== undefined)
      ? sum(fills.map((f) => f.feeUsd!))
      : null,
  };
}
// Round cumulative boundaries so pennies cannot be lost in nested splits.
function allocate(cents: number, weights: number[]) {
  const total = sum(weights);
  if (!(total > 0)) throw new Error('No volume for weighting');
  let used = 0,
    cumulative = 0;
  return weights.map((w) => {
    cumulative += w;
    const end = Math.round((cents * cumulative) / total),
      amount = end - used;
    used = end;
    return amount;
  });
}
const midpoint = (s: Snapshot) => (s.asks[0][0] + s.bids[0][0]) / 2;
const levels = (s: Snapshot, side: Side) => (side === 'buy' ? s.asks : s.bids);
function estimate(
  s: Snapshot,
  side: Side,
  notionalUsd: number,
  arrival: number,
  feeBps: number,
) {
  const book = levels(s, side);
  let remaining = notionalUsd,
    quantity = 0,
    limitPrice = 0;
  for (const [p, q] of book) {
    const cost = Math.min(remaining, p * q);
    quantity += cost / p;
    remaining -= cost;
    limitPrice = p;
    if (remaining <= 0) break;
  }
  const price = (notionalUsd - remaining) / quantity;
  return {
    venue: s.venue,
    notionalUsd,
    price,
    quantity,
    limitPrice,
    unfilledUsd: remaining,
    arrivalBps: slippage(side, price, arrival),
    impactBps: slippage(side, price, book[0][0]),
    spreadUsd: Math.abs(book[0][0] - midpoint(s)) * quantity,
    feeUsd:
      (quantity * price * (feeBps + (s.venue === 'hyperliquid' ? 10 : 0))) /
      10000,
  };
}
export function buildSchedule(
  input: ScheduleInput,
  snapshots: Snapshot[],
  now = Date.now(),
) {
  const args = scheduleSchema.parse(input);
  const {
    side,
    slices: n,
    strategy,
    split,
    jitterPct,
    feeBps,
    startTime = now,
  } = args;
  if (
    !snapshots.length ||
    new Set(snapshots.map((s) => s.venue)).size !== snapshots.length
  )
    throw new Error('Expected distinct available venues');
  snapshots.forEach(validateSnapshot);
  const arrivalMid = sum(snapshots.map(midpoint)) / snapshots.length;
  const weights = snapshots.map((s) =>
    split === 'equal'
      ? 1
      : split === 'volume'
        ? sum(s.candles.map((c) => c.volume * c.price))
        : sum(levels(s, side).map(([p, q]) => p * q)),
  );
  const profile = Array<number>(n).fill(strategy === 'twap' ? 1 : 0);
  if (strategy === 'vwap') {
    for (const { candles } of snapshots) {
      // Project each time bin onto the trailing candles, including fractional overlaps.
      for (let i = 0; i < n; i++) {
        const lo = (i * candles.length) / n,
          hi = ((i + 1) * candles.length) / n;
        for (let j = Math.floor(lo); j < hi; j++)
          profile[i] +=
            candles[j].volume * (Math.min(hi, j + 1) - Math.max(lo, j));
      }
    }
  }
  const step = (args.durationMinutes * 60000) / n;
  let state = args.seed;
  const slices = allocate(Math.round(args.totalNotionalUsd * 100), profile).map(
    (cents, i) => {
      if (!cents)
        throw new Error(
          'Empty slice. Increase notional or use fewer slices or TWAP.',
        );
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      const offset = i ? ((state / 2 ** 31 - 1) * jitterPct) / 100 : 0;
      const orders = allocate(cents, weights).flatMap((amount, j) =>
        amount
          ? [estimate(snapshots[j], side, amount / 100, arrivalMid, feeBps)]
          : [],
      );
      return {
        dueAt: Math.round(startTime + (i + offset) * step),
        notionalUsd: cents / 100,
        orders,
      };
    },
  );
  const candles = snapshots.flatMap((s) => s.candles);
  return {
    symbol: args.symbol,
    side,
    strategy,
    split,
    arrivalMid,
    startTime,
    endTime: Math.round(startTime + n * step),
    slices,
    markets: snapshots.map((s) => ({
      venue: s.venue,
      symbol: instrument(s.venue, args.symbol),
      mid: midpoint(s),
      ticker: s.ticker,
    })),
    expected: benchmark(
      side,
      arrivalMid,
      slices.flatMap((s) => s.orders),
      candles,
    ),
  };
}
export type Schedule = ReturnType<typeof buildSchedule>;
