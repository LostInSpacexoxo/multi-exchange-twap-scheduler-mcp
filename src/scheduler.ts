import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Decimal } from 'decimal.js';
import { z } from 'zod';
import {
  benchmark,
  buildSchedule,
  fillSchema,
  fixture,
  instrument,
  scheduleSchema,
  venue,
  venues,
  type Schedule,
  type Venue,
} from './domain.js';
import { GuardError, Journal, limits } from './journal.js';
import { fetchMarket, readMarkets } from './market.js';
import {
  cancel,
  confirmedClosed,
  credentials,
  notice,
  request,
  submit,
  type Request,
} from './orders.js';

const id = z.uuid();
const confirmLive = z.boolean().default(false);
export const buildSchema = scheduleSchema.extend({
  exchanges: z
    .array(venue)
    .min(1)
    .max(10)
    .refine((v) => new Set(v).size === v.length)
    .default([...venues]),
  fixture: z.boolean().default(false),
});
export const benchmarkSchema = z.strictObject({
  scheduleId: id,
  sliceIndex: z.int().min(0).max(39).optional(),
  fills: z.array(fillSchema).min(1).max(2000).optional(),
});
export const planSchema = z.strictObject({
  scheduleId: id,
  sliceIndex: z.int().min(0).max(39),
  venue,
  quantityStep: z.number().min(1e-12).max(1e6).default(1e-8),
  priceTick: z.number().min(1e-12).max(1e6).default(0.01),
});
export const executeSchema = z.strictObject({ planId: id, confirmLive });
export const cancelSchema = z.strictObject({
  refs: z.array(z.string().max(80)).min(1).max(5).optional(),
  confirmLive,
});
interface RecordEntry {
  schedule: Schedule;
  fixture: boolean;
}
interface Plan {
  planId: string;
  ref: string;
  fixture: boolean;
  symbolBase: string;
  limitPrice: number;
  symbol: string;
  expiresAt: number;
  notionalUsd: number;
  request: Request;
}
export interface Options {
  live?: boolean;
  fixture?: boolean;
  journalPath?: string;
}

function remember<T>(map: Map<string, T>, key: string, value: T) {
  if (map.size >= 256) map.delete(map.keys().next().value!);
  map.set(key, value);
}
function account(v: Venue, key: string) {
  return createHash('sha256')
    .update(
      JSON.stringify([v, key, v === 'htx' ? process.env.HTX_ACCOUNT_ID : null]),
    )
    .digest('hex');
}
export class Scheduler {
  readonly #schedules = new Map<string, RecordEntry>();
  readonly #plans = new Map<string, Plan>();
  readonly #options: Options;
  #db?: Journal;
  constructor(options: Options = {}) {
    if (options.live !== undefined && typeof options.live !== 'boolean')
      throw new GuardError('Live opt-in must be a boolean');
    if (options.live && options.fixture)
      throw new GuardError('Fixture mode cannot enable live orders');
    if (
      options.live &&
      (options.journalPath === '' ||
        options.journalPath === ':memory:' ||
        options.journalPath?.startsWith('file:'))
    )
      throw new GuardError('Live mode requires a persistent journal path');
    this.#options = { ...options };
  }
  get #journal() {
    return (this.#db ??= new Journal(
      this.#options.journalPath ??
        join(homedir(), '.twap-scheduler', 'orders.sqlite'),
    ));
  }
  close() {
    this.#db?.close();
  }
  list() {
    return {
      live: !!this.#options.live,
      fixture: !!this.#options.fixture,
      limits: { ...limits },
      notice,
      exchanges: venues.map((venue) => ({
        venue,
        market: venue === 'hyperliquid' ? 'perpetual' : 'spot',
        public: 'keyless',
        credentialsPresent: !!credentials(venue, process.env),
        capabilities: ['l2', 'ticker', 'candles', 'limit', 'cancel'],
      })),
    };
  }
  async build(input: z.input<typeof buildSchema>) {
    const {
      exchanges,
      fixture: useFixture,
      ...args
    } = buildSchema.parse(input);
    const simulated = !!this.#options.fixture || useFixture;
    const { snapshots, failed } = await readMarkets(
      exchanges,
      args.symbol,
      simulated ? async (v) => fixture(v, Date.now()) : fetchMarket,
    );
    if (!snapshots.length)
      throw new GuardError('Market data unavailable for ' + failed.join(', '));
    const schedule = buildSchedule(args, snapshots);
    const scheduleId = randomUUID();
    remember(this.#schedules, scheduleId, { schedule, fixture: simulated });
    return {
      scheduleId,
      fixture: simulated,
      failed,
      ...structuredClone(schedule),
    };
  }
  #get(key: string) {
    const entry = this.#schedules.get(key);
    if (!entry) throw new GuardError('Unknown or evicted schedule');
    return entry;
  }
  async benchmark(input: z.input<typeof benchmarkSchema>) {
    const { scheduleId, fills, sliceIndex } = benchmarkSchema.parse(input);
    const { schedule: s, fixture: simulated } = this.#get(scheduleId);
    if (sliceIndex !== undefined && !s.slices[sliceIndex])
      throw new GuardError('Unknown slice');
    const slices = sliceIndex === undefined ? s.slices : [s.slices[sliceIndex]];
    const start = slices[0].dueAt;
    const stop =
      sliceIndex === undefined
        ? s.endTime
        : (s.slices[sliceIndex + 1]?.dueAt ?? s.endTime);
    const now = simulated ? stop : Date.now();
    const end = Math.min(now, stop);
    if (end <= start)
      throw new GuardError('Benchmark interval has not started');
    // Keep the entire interval within the trailing 60 bars, including the
    // partially overlapping bars on either side.
    const minutes = ([1, 5, 15, 60] as const).find(
      (m) => now - start <= 59 * m * 60000,
    );
    if (!minutes) throw new GuardError('Interval outside candle history');
    const width = minutes * 60000;
    const { snapshots, failed } = await readMarkets(
      s.markets.map((m) => m.venue),
      s.symbol,
      async (v) => {
        if (!simulated) return fetchMarket(v, s.symbol, now, minutes);
        const market = fixture(v, now);
        market.candles = market.candles.map((c) => ({
          ...c,
          time: now - (now - c.time) * minutes,
          volume: c.volume * minutes,
        }));
        return market;
      },
    );
    const candles = snapshots.flatMap((m) =>
      m.candles.filter((c) => c.time + width > start && c.time < end),
    );
    if (!candles.length) throw new GuardError('No interval candles available');
    const metrics = benchmark(
      s.side,
      s.arrivalMid,
      fills ?? slices.flatMap((slice) => slice.orders),
      candles,
    );
    return {
      fixture: simulated,
      failed,
      kind: fills ? 'realized' : 'expected',
      candleMinutes: minutes,
      intervalStart: start,
      intervalEnd: end,
      estimatedSpreadUsd: slices
        .flatMap((slice) => slice.orders)
        .reduce((sum, o) => sum + o.spreadUsd, 0),
      firstCandle: Math.min(...candles.map((c) => c.time)),
      lastCandle: Math.max(...candles.map((c) => c.time)),
      ...metrics,
    };
  }
  plan(input: z.input<typeof planSchema>) {
    const { scheduleId, sliceIndex, venue, quantityStep, priceTick } =
      planSchema.parse(input);
    const { schedule: s, fixture } = this.#get(scheduleId);
    const slice = s.slices[sliceIndex],
      order = slice?.orders.find((o) => o.venue === venue);
    if (!order || order.unfilledUsd > 0)
      throw new GuardError('Missing order or insufficient depth');
    const now = Date.now(),
      expiresAt = Math.min(
        now + 30000,
        s.slices[sliceIndex + 1]?.dueAt ?? s.endTime,
      );
    if (now < slice.dueAt || now >= expiresAt)
      throw new GuardError('Slice is not due');
    const ticks = new Decimal(order.limitPrice).div(priceTick);
    const price = (s.side === 'buy' ? ticks.floor() : ticks.ceil()).mul(
      priceTick,
    );
    if (price.lte(0) || price.div(order.limitPrice).minus(1).abs().gt(0.01))
      throw new GuardError('Invalid price tick');
    const size = new Decimal(order.notionalUsd)
      .div(price)
      .div(quantityStep)
      .floor()
      .mul(quantityStep);
    if (size.lte(0) || size.mul(price).gt(order.notionalUsd))
      throw new GuardError('Invalid quantity step');
    const symbol = instrument(venue, s.symbol);
    const plan = {
      planId: randomUUID(),
      ref: [scheduleId, sliceIndex, venue].join('/'),
      fixture,
      symbolBase: s.symbol,
      limitPrice: price.toNumber(),
      symbol,
      expiresAt,
      notionalUsd: order.notionalUsd,
      request: request(
        venue,
        symbol,
        s.side,
        price.toFixed(),
        size.toFixed(),
        fixture ? undefined : process.env.HTX_ACCOUNT_ID,
      ),
    };
    remember(this.#plans, plan.planId, plan);
    return { ...structuredClone(plan), dryRun: true, notice };
  }
  #auth(venue: Venue) {
    if (!this.#options.live) throw new GuardError('Live mode is disabled');
    const auth = credentials(venue, process.env);
    if (!auth) throw new GuardError('Missing credentials');
    return auth;
  }
  async execute(input: z.input<typeof executeSchema>) {
    const { planId, confirmLive } = executeSchema.parse(input);
    const plan = this.#plans.get(planId);
    if (!plan) throw new GuardError('Unknown or consumed plan');
    if (!confirmLive) return { ...structuredClone(plan), dryRun: true };
    if (plan.fixture) throw new GuardError('Fixture orders cannot execute');
    const { venue } = plan.request;
    const auth = this.#auth(venue);
    if (
      plan.request.venue === 'htx' &&
      plan.request.payload['account-id'] !== process.env.HTX_ACCOUNT_ID
    )
      throw new GuardError('Account changed');
    if (plan.notionalUsd > limits.orderUsd)
      throw new GuardError('Order limit exceeded');
    const checkExpiry = () => {
      if (Date.now() >= plan.expiresAt) throw new GuardError('Expired plan');
    };
    checkExpiry();
    // Re-read before reserving. Scheduled depth can be hours old.
    const {
      snapshots: [market],
    } = await readMarkets([venue], plan.symbolBase);
    if (!market) throw new GuardError('Cannot refresh book');
    const mid = (market.asks[0][0] + market.bids[0][0]) / 2;
    if (Math.abs(plan.limitPrice / mid - 1) > 0.01)
      throw new GuardError('Limit price outside 1% of current mid');
    checkExpiry();
    this.#journal.reserve(
      {
        ref: plan.ref,
        venue,
        symbol: plan.symbol,
        account: account(venue, auth.apiKey),
        cents: Math.round(plan.notionalUsd * 100),
      },
      Date.now(),
    );
    this.#plans.delete(planId);
    try {
      const { orderId, closed } = await submit(plan.request, auth);
      this.#journal.acknowledge(plan.ref, orderId, closed);
      return { dryRun: false, ref: plan.ref, orderId, closed };
    } catch {
      throw new GuardError(
        'Submission unconfirmed. Reservation retained. Reconcile before retrying.',
      );
    }
  }
  async cancel(input: z.input<typeof cancelSchema> = {}) {
    const { refs, confirmLive } = cancelSchema.parse(input);
    if (confirmLive && !this.#options.live)
      throw new GuardError('Live mode is disabled');
    if (confirmLive && !refs)
      throw new GuardError('Confirm specific journal references');
    const owned = this.#options.fixture
      ? []
      : this.#journal.owned().filter((o) => !refs || refs.includes(o.ref));
    if (refs && new Set(refs).size !== owned.length)
      throw new GuardError('Unknown owned order');
    if (!confirmLive)
      return {
        dryRun: true,
        orders: owned.map(({ ref, venue, symbol, orderId }) => ({
          ref,
          venue,
          symbol,
          orderId,
        })),
      };
    const checked = owned.map((o) => {
      const auth = this.#auth(o.venue);
      if (o.account !== account(o.venue, auth.apiKey))
        throw new GuardError('Account changed');
      return { o, auth };
    });
    const results = [];
    for (const { o, auth } of checked) {
      if (!this.#journal.claim(o.ref))
        throw new GuardError('Order already claimed');
      let acknowledged = false;
      try {
        acknowledged = await cancel(o.venue, o.symbol, o.orderId, auth);
      } catch {
        /* Keep the order open on transport failure. */
      }
      // Some venues acknowledge only receipt of the cancellation.
      let closed =
        acknowledged &&
        !['bybit', 'htx', 'okx', 'bitget', 'coinbase'].includes(o.venue);
      if (!closed)
        closed = await confirmedClosed(
          o.venue,
          o.symbol,
          o.orderId,
          auth,
        ).catch(() => false);
      this.#journal.finish(o.ref, closed);
      results.push({ ref: o.ref, acknowledged, closed });
    }
    return { dryRun: false, results };
  }
}
