import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import nock from 'nock';
import { venues, type Venue } from '../src/domain.js';
import { fetchMarket } from '../src/market.js';

nock.disableNetConnect();
after(() => {
  nock.cleanAll();
  nock.enableNetConnect();
});
const time = 1800000000000,
  sec = time / 1000;
const book = { bids: [['99', '2']], asks: [['101', '3']] };
const candle = [time, '98', '104', '97', '100', '5', '500'];
const fixtures: Record<Venue, [unknown, unknown, unknown]> = {
  gateio: [
    book,
    [{ last: '100' }],
    [[sec, '500', '100', '104', '97', '98', '5', true]],
  ],
  kucoin: [
    book,
    { price: '100' },
    [[sec, '98', '100', '104', '97', '5', '500']],
  ].map((data) => ({ code: '200000', data })) as [object, object, object],
  coinbase: [
    {
      pricebook: {
        bids: [{ price: '99', size: '2' }],
        asks: [{ price: '101', size: '3' }],
      },
    },
    { trades: [{ price: '100' }] },
    { candles: [{ start: sec, close: '100', volume: '5' }] },
  ],
  hyperliquid: [
    { levels: [[{ px: '99', sz: '2' }], [{ px: '101', sz: '3' }]] },
    { BTC: '100' },
    [{ t: time, c: '100', v: '5' }],
  ],
  kraken: [
    { XXBTZUSD: book },
    { XXBTZUSD: { c: ['100', '2'] } },
    { XXBTZUSD: [[sec, '98', '104', '97', '100', '100', '5', 1]], last: sec },
  ].map((result) => ({ error: [], result })) as [object, object, object],
  htx: [
    { status: 'ok', tick: book },
    { status: 'ok', tick: { close: 100 } },
    { status: 'ok', data: [{ id: sec, close: 100, amount: 5, vol: 500 }] },
  ],
  binance: [book, { price: '100' }, [candle]],
  bybit: [
    { a: book.asks, b: book.bids },
    { list: [{ lastPrice: '100' }] },
    { list: [candle] },
  ].map((result) => ({ retCode: 0, result })) as [object, object, object],
  okx: [[book], [{ last: '100' }], [candle]].map((data) => ({
    code: '0',
    msg: '',
    data,
  })) as [object, object, object],
  bitget: [book, [{ lastPr: '100' }], [candle]].map((data) => ({
    code: '00000',
    msg: 'success',
    data,
  })) as [object, object, object],
};
for (const v of venues)
  test(v + ' public SDK reads normalize OHLCV and L2', async (ctx) => {
    ctx.after(() => nock.cleanAll());
    const api = nock(/https?:\/\/.*/).persist();
    const seen: string[] = [];
    const interceptor = v === 'hyperliquid' ? api.post(/.*/) : api.get(/.*/);
    interceptor.reply(function (uri, data): [number, unknown] {
      const path =
        v === 'hyperliquid'
          ? (data as { type: string }).type
          : uri.split('?')[0];
      if (path === 'allPerpMetas')
        return [200, [{ universe: [{ name: 'BTC', szDecimals: 5 }] }]];
      if (path === 'spotMeta') return [200, { tokens: [], universe: [] }];
      if (path === 'perpDexs') return [200, [null]];
      seen.push(path);
      const i = path.includes('level1')
        ? 1
        : /book|depth/i.test(path)
          ? 0
          : /candle|kline|ohlc/i.test(path)
            ? 2
            : 1;
      return [200, fixtures[v][i]];
    });
    const m = await fetchMarket(v, 'BTC', time);
    assert.deepEqual(m, {
      venue: v,
      ticker: 100,
      bids: [[99, 2]],
      asks: [[101, 3]],
      candles: [{ price: 100, time, volume: 5 }],
    });
    assert.equal(seen.length, 3);
    if (v === 'coinbase')
      assert.ok(seen.every((path) => path.includes('/market/')));
  });
