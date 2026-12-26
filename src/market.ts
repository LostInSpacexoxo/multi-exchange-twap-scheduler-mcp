import { RestClient as Gate } from 'gateio-api';
import { SpotClient as Kucoin } from 'kucoin-api';
import { CBAdvancedTradeClient as Coinbase } from 'coinbase-api';
import { RestClient as Hyperliquid } from '@siebly/hyperliquid-api';
import { SpotClient as Kraken } from '@siebly/kraken-api';
import { SpotClient as Htx } from '@siebly/htx-api';
import { MainClient as Binance } from 'binance';
import { RestClientV5 as Bybit } from 'bybit-api';
import { RestClient as Okx } from 'okx-api';
import { RestClientV2 as Bitget } from 'bitget-api';
import {
  instrument,
  validateSnapshot,
  type Venue,
  type Level,
  type Candle,
  type Snapshot,
} from './domain.js';

export const network = { timeout: 10000, maxRedirects: 0 };
type Numeric = number | string;
function candle(time: Numeric, price: Numeric, volume: Numeric): Candle {
  return { time: Number(time), price: Number(price), volume: Number(volume) };
}
const standard = (row: Numeric[]) => candle(row[0], row[4], row[5]);
function levels(rows: Numeric[][]): Level[] {
  return rows.map(([p, q]) => [Number(p), Number(q)]);
}
export async function fetchMarket(
  venue: Venue,
  asset: string,
  now = Date.now(),
  minutes: 1 | 5 | 15 | 60 = 1,
): Promise<Snapshot> {
  const symbol = instrument(venue, asset);
  const end = Math.floor(now / 1000),
    start = end - 3600 * minutes;
  const interval = minutes === 60 ? ('1h' as const) : (`${minutes}m` as const);
  const granularity =
    minutes === 60 ? ('1h' as const) : (`${minutes}min` as const);
  const bars = {
    1: 'ONE_MINUTE',
    5: 'FIVE_MINUTE',
    15: 'FIFTEEN_MINUTE',
    60: 'ONE_HOUR',
  } as const;
  function result(
    bids: Numeric[][],
    asks: Numeric[][],
    ticker: Numeric,
    candles: Candle[],
  ) {
    return validateSnapshot({
      venue,
      bids: levels(bids)
        .sort((a, b) => b[0] - a[0])
        .slice(0, 20),
      asks: levels(asks)
        .sort((a, b) => a[0] - b[0])
        .slice(0, 20),
      ticker: Number(ticker),
      candles: candles.sort((a, b) => a.time - b.time).slice(-60),
    });
  }
  switch (venue) {
    case 'gateio': {
      const c = new Gate({}, network),
        currency_pair = symbol;
      const [b, t, k] = await Promise.all([
        c.getSpotOrderBook({ currency_pair, limit: 20 }),
        c.getSpotTicker({ currency_pair }),
        c.getSpotCandles({ currency_pair, interval, limit: 60 }),
      ]);
      return result(
        b.bids,
        b.asks,
        t[0].last,
        k.map((r) => candle(+r[0] * 1000, r[2], r[6])),
      );
    }
    case 'kucoin': {
      const c = new Kucoin({}, network);
      const [b, t, k] = await Promise.all([
        c.getOrderBookLevel20({ symbol }),
        c.getTicker({ symbol }),
        c.getKlines({
          symbol,
          type: minutes === 60 ? '1hour' : `${minutes}min`,
          startAt: start,
          endAt: end,
        }),
      ]);
      return result(
        b.data.bids,
        b.data.asks,
        t.data.price,
        k.data.map((r) => candle(+r[0] * 1000, r[2], r[5])),
      );
    }
    case 'coinbase': {
      const c = new Coinbase({}, network),
        product_id = symbol;
      const [b, t, k] = await Promise.all([
        c.getPublicProductBook({ product_id, limit: 20 }),
        c.getPublicMarketTrades({ product_id, limit: 1 }),
        c.getPublicProductCandles({
          product_id,
          start: String(start),
          end: String(end),
          granularity: bars[minutes],
        }),
      ]);
      const pair = ({ price, size }: { price: string; size: string }) => [
        price,
        size,
      ];
      return result(
        b.pricebook.bids.map(pair),
        b.pricebook.asks.map(pair),
        t.trades[0].price,
        k.candles.map((r) => candle(+r.start * 1000, r.close, r.volume)),
      );
    }
    case 'hyperliquid': {
      const c = new Hyperliquid({}, network),
        coin = symbol;
      const [b, t, k] = await Promise.all([
        c.getOrderBook({ coin }),
        c.getAllMids(),
        c.getCandles({
          coin,
          interval,
          startTime: start * 1000,
          endTime: now,
        }),
      ]);
      const pair = ({ px, sz }: { px: string; sz: string }) => [px, sz];
      return result(
        b.levels[0].map(pair),
        b.levels[1].map(pair),
        t[coin],
        k.map((r) => candle(r.t, r.c, r.v)),
      );
    }
    case 'kraken': {
      const c = new Kraken({}, network),
        pair = symbol;
      const [b, t, k] = await Promise.all([
        c.getOrderBook({ pair, count: 20 }),
        c.getTicker({ pair }),
        c.getCandles({ pair, interval: minutes, since: start }),
      ]);
      const book = Object.values(b.result)[0],
        rows = Object.values(k.result).find(Array.isArray)!;
      return result(
        book.bids,
        book.asks,
        Object.values(t.result)[0].c[0],
        rows.map((r) => candle(r[0] * 1000, r[5], r[6])),
      );
    }
    case 'htx': {
      const c = new Htx({}, network);
      const [b, t, k] = await Promise.all([
        c.getMarketDepth({ symbol, type: 'step0', depth: 20 }),
        c.getTicker({ symbol }),
        c.getKlines({ symbol, period: `${minutes}min`, size: 60 }),
      ]);
      return result(
        b.tick.bids,
        b.tick.asks,
        t.tick.close,
        k.data.map((r) => candle(r.id * 1000, r.close, r.amount)),
      );
    }
    case 'binance': {
      const c = new Binance({ disableTimeSync: true }, network);
      const [b, t, k] = await Promise.all([
        c.getOrderBook({ symbol, limit: 20 }),
        c.getSymbolPriceTicker({ symbol }),
        c.getKlines({ symbol, interval, limit: 60 }),
      ]);
      return result(
        b.bids,
        b.asks,
        (Array.isArray(t) ? t[0] : t).price,
        k.map(standard),
      );
    }
    case 'bybit': {
      const c = new Bybit({}, network),
        category = 'spot';
      const [b, t, k] = await Promise.all([
        c.getOrderbook({ category, symbol, limit: 20 }),
        c.getTickers({ category, symbol }),
        c.getKline({ category, symbol, interval: `${minutes}`, limit: 60 }),
      ]);
      return result(
        b.result.b,
        b.result.a,
        t.result.list[0].lastPrice,
        k.result.list.map(standard),
      );
    }
    case 'okx': {
      const c = new Okx({}, network),
        instId = symbol;
      const [b, t, k] = await Promise.all([
        c.getOrderBook({ instId, sz: '20' }),
        c.getTicker({ instId }),
        c.getCandles({
          instId,
          bar: minutes === 60 ? '1H' : interval,
          limit: '60',
        }),
      ]);
      return result(b[0].bids, b[0].asks, t[0].last, k.map(standard));
    }
    case 'bitget': {
      const c = new Bitget({}, network);
      const [b, t, k] = await Promise.all([
        c.getSpotOrderBookDepth({ symbol, limit: '20' }),
        c.getSpotTicker({ symbol }),
        c.getSpotCandles({ symbol, granularity, limit: '60' }),
      ]);
      return result(
        b.data.bids,
        b.data.asks,
        t.data[0].lastPr,
        k.data.map(standard),
      );
    }
  }
}

export async function readMarkets(
  exchanges: readonly Venue[],
  symbol: string,
  read = fetchMarket,
  now = Date.now(),
) {
  const results = await Promise.allSettled(
    exchanges.map(async (v) => validateSnapshot(await read(v, symbol, now))),
  );
  const snapshots: Snapshot[] = [],
    failed: Venue[] = [];
  results.forEach((result, i) => {
    if (result.status === 'fulfilled') snapshots.push(result.value);
    else failed.push(exchanges[i]);
  });
  return { snapshots, failed };
}
