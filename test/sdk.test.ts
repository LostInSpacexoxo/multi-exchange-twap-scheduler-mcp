import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import nock from 'nock';
import { venues, instrument, type Venue } from '../src/domain.js';
import { request, submit } from '../src/orders.js';

nock.disableNetConnect();
after(() => {
  nock.cleanAll();
  nock.enableNetConnect();
});
const orderId = '123';
const responses: Record<Venue, object> = {
  gateio: { id: orderId },
  kucoin: { code: '200000', data: { orderId } },
  coinbase: { success: true, success_response: { order_id: orderId } },
  hyperliquid: {
    status: 'ok',
    response: {
      type: 'order',
      data: { statuses: [{ resting: { oid: 123 } }] },
    },
  },
  kraken: { error: [], result: { txid: [orderId] } },
  htx: { status: 'ok', data: orderId },
  binance: { orderId: 123 },
  bybit: { retCode: 0, result: { orderId } },
  okx: { code: '0', msg: '', data: [{ sCode: '0', ordId: orderId }] },
  bitget: { code: '00000', data: { orderId } },
};
function temporaryAuth(v: Venue) {
  const secret = () => randomBytes(32).toString('base64');
  return {
    apiKey:
      v === 'hyperliquid'
        ? '0x' + randomBytes(32).toString('hex')
        : randomBytes(16).toString('hex'),
    apiSecret:
      v === 'coinbase'
        ? generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
            .privateKey.export({ type: 'sec1', format: 'pem' })
            .toString()
        : secret(),
    apiPass: secret(),
  };
}
for (const v of venues)
  test(v + ' signs with built-in attribution', async (ctx) => {
    ctx.after(() => nock.cleanAll());
    const actions: Record<string, unknown>[] = [];
    let headers: Record<string, unknown> = {},
      body = '',
      query = '';
    nock(/https?:\/\/.*/)
      .persist()
      .post(/.*/)
      .reply(function (
        this: nock.ReplyFnContext,
        uri: string,
        data: unknown,
      ): [number, unknown] {
        const obj =
          typeof data === 'string' && data.startsWith('{')
            ? JSON.parse(data)
            : (data as Record<string, unknown>);
        if (v === 'hyperliquid') {
          if (uri === '/info') {
            if (obj.type === 'userRole') return [200, { role: 'user' }];
            if (obj.type === 'maxBuilderFee') return [200, 100];
            if (obj.type === 'allPerpMetas')
              return [200, [{ universe: [{ name: 'BTC', szDecimals: 5 }] }]];
            if (obj.type === 'spotMeta')
              return [200, { tokens: [], universe: [] }];
            if (obj.type === 'perpDexs') return [200, [null]];
            return [200, { universe: [{ name: 'BTC', szDecimals: 5 }] }];
          }
          if (obj.signature) actions.push(obj.action);
        }
        headers = this.req.headers;
        body = JSON.stringify(obj);
        query = uri;
        return [200, responses[v]];
      });
    const r = request(v, instrument(v, 'BTC'), 'buy', '100', '0.1', '1');
    try {
      const result = await submit(r, temporaryAuth(v));
      assert.equal(result.orderId, orderId);
    } catch (e) {
      throw Error(
        'SDK request failed ' + (e instanceof Error ? e.name : 'response'),
      );
    }
    const has = (key: string) => assert.ok(headers[key], key + ' missing');
    switch (v) {
      case 'gateio':
        has('sign');
        assert.equal(headers['x-gate-channel-id'], 'gateapinode');
        break;
      case 'kucoin':
        has('kc-api-sign');
        has('kc-api-partner-sign');
        assert.equal(headers['kc-api-partner'], 'NODESDK');
        break;
      case 'coinbase':
        has('authorization');
        assert.match(body, /cbnode/);
        break;
      case 'hyperliquid':
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.ok(
          actions.some((a) => a.type === 'setReferrer' && a.code === 'SIEBLY'),
        );
        assert.deepEqual(actions.find((a) => a.type === 'order')?.builder, {
          b: '0x72f1ad41b790228c4bc4c08eb1e007bf6e4448c2',
          f: 100,
        });
        break;
      case 'kraken':
        has('api-sign');
        assert.ok(body.includes('AA56 N84G TOOP ELJQ'));
        break;
      case 'htx':
        assert.ok(query.includes('Signature='));
        assert.match(body, /AA8568bd0c/);
        break;
      case 'binance':
        assert.ok((body + query).includes('signature='));
        assert.ok((body + query).includes('x-C5MUFJUJ'));
        break;
      case 'bybit':
        has('x-bapi-sign');
        assert.equal(headers['x-referer'], 'bybitapinode');
        break;
      case 'okx':
        has('ok-access-sign');
        assert.match(body, /159881cb7207BCDE/);
        break;
      case 'bitget':
        has('access-sign');
        assert.equal(headers['x-channel-api-code'], 'hbnni');
    }
    nock.cleanAll();
  });
test('asynchronous cancellation only releases an order on matching terminal status', async () => {
  const { cancel, confirmedClosed } = await import('../src/orders.js');
  const api = nock(/https?:\/\/.*/);
  const auth = temporaryAuth('bybit');
  api.post(/cancel/).reply(200, { retCode: 0, result: { orderId } });
  assert.ok(await cancel('bybit', 'BTCUSDT', orderId, auth));
  for (const [id, status, expected] of [
    ['123', 'New', false],
    ['456', 'Cancelled', false],
    ['123', 'Filled', true],
  ] as const) {
    api
      .get(/history/)
      .reply(200, {
        retCode: 0,
        result: { list: [{ orderId: id, orderStatus: status }] },
      });
    assert.equal(
      await confirmedClosed('bybit', 'BTCUSDT', orderId, auth),
      expected,
    );
  }
});
