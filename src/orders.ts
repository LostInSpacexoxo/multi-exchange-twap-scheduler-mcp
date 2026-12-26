import { network } from './market.js';
import { randomUUID } from 'node:crypto';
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
import type { Venue, Side } from './domain.js';

export const notice =
  'Hyperliquid uses the SIEBLY referral and a 0.1% builder fee when approved. The SDK may attempt automatic approval with a main wallet.';
export function credentials(v: Venue, env: NodeJS.ProcessEnv) {
  const prefix = v.toUpperCase();
  const apiKey = env[prefix + '_API_KEY'],
    apiSecret = env[prefix + '_API_SECRET'],
    apiPass = env[prefix + '_PASSPHRASE'];
  if (v === 'hyperliquid') {
    const privateKey = env.HYPERLIQUID_PRIVATE_KEY;
    if (!privateKey) return;
    return { apiKey: privateKey, apiSecret: privateKey };
  }
  if (
    !apiKey ||
    !apiSecret ||
    (['bitget', 'kucoin', 'okx'].includes(v) && !apiPass) ||
    (v === 'htx' && !env.HTX_ACCOUNT_ID)
  )
    return;
  return { apiKey, apiSecret, apiPass };
}
type Auth = NonNullable<ReturnType<typeof credentials>>;

export function request(
  venue: Venue,
  symbol: string,
  side: Side,
  price: string,
  size: string,
  accountId?: string,
) {
  const upper = side === 'buy' ? ('BUY' as const) : ('SELL' as const);
  switch (venue) {
    case 'gateio':
      return {
        venue,
        method: 'submitSpotOrder',
        payload: {
          currency_pair: symbol,
          side,
          type: 'limit',
          account: 'spot',
          amount: size,
          price,
        },
      } as const;
    case 'kucoin':
      return {
        venue,
        method: 'submitHFOrder',
        payload: {
          symbol,
          clientOid: randomUUID(),
          side,
          type: 'limit',
          size,
          price,
        },
      } as const;
    case 'coinbase':
      return {
        venue,
        method: 'submitOrder',
        payload: {
          product_id: symbol,
          client_order_id: new Coinbase().generateNewOrderId(),
          side: upper,
          order_configuration: {
            limit_limit_gtc: {
              base_size: size,
              limit_price: price,
              post_only: false,
            },
          },
        },
      } as const;
    case 'hyperliquid':
      return {
        venue,
        method: 'submitLimitOrder',
        payload: { symbol, side, size, price, timeInForce: 'Gtc' },
      } as const;
    case 'kraken':
      return {
        venue,
        method: 'submitOrder',
        payload: {
          pair: symbol,
          type: side,
          ordertype: 'limit',
          volume: size,
          price,
        },
      } as const;
    case 'htx':
      return {
        venue,
        method: 'submitOrder',
        payload: {
          symbol,
          'account-id': accountId ?? '<HTX_ACCOUNT_ID>',
          'client-order-id': new Htx().generateNewOrderID(),
          type: `${side}-limit`,
          amount: size,
          price,
        },
      } as const;
    case 'binance':
      return {
        venue,
        method: 'submitNewOrder',
        payload: {
          symbol,
          side: upper,
          type: 'LIMIT',
          timeInForce: 'GTC',
          quantity: size,
          price,
          newClientOrderId: new Binance({
            disableTimeSync: true,
          }).generateNewOrderId(),
        },
      } as const;
    case 'bybit':
      return {
        venue,
        method: 'submitOrder',
        payload: {
          symbol,
          category: 'spot',
          side: side === 'buy' ? 'Buy' : 'Sell',
          orderType: 'Limit',
          qty: size,
          price,
        },
      } as const;
    case 'okx':
      return {
        venue,
        method: 'submitOrder',
        payload: {
          instId: symbol,
          tdMode: 'cash',
          side,
          ordType: 'limit',
          sz: size,
          px: price,
        },
      } as const;
    case 'bitget':
      return {
        venue,
        method: 'spotSubmitOrder',
        payload: {
          symbol,
          side,
          orderType: 'limit',
          force: 'gtc',
          size,
          price,
        },
      } as const;
  }
}
export type Request = ReturnType<typeof request>;
function coinbase(a: Auth) {
  return new Coinbase(
    {
      cdpApiKey: {
        name: a.apiKey,
        privateKey: a.apiSecret.replaceAll('\\n', '\n'),
      },
    },
    network,
  );
}
function binance(a: Auth) {
  return new Binance(
    {
      api_key: a.apiKey,
      api_secret: a.apiSecret,
      disableTimeSync: true,
    },
    network,
  );
}
function bybit(a: Auth) {
  return new Bybit({ key: a.apiKey, secret: a.apiSecret }, network);
}
function kucoin(a: Auth) {
  return new Kucoin(
    {
      apiKey: a.apiKey,
      apiSecret: a.apiSecret,
      apiPassphrase: a.apiPass,
    },
    network,
  );
}
function accepted(id: unknown, closed = false) {
  if (
    (typeof id === 'number' && !Number.isSafeInteger(id)) ||
    !['number', 'string'].includes(typeof id) ||
    !/^[-_A-Za-z0-9]{1,128}$/.test(String(id))
  )
    throw Error('Missing order ID');
  return { orderId: String(id), closed };
}
export async function submit(r: Request, a: Auth) {
  switch (r.venue) {
    case 'gateio': {
      const o = await new Gate(a, network).submitSpotOrder(r.payload);
      return accepted(o.id, o.status === 'closed');
    }
    case 'kucoin': {
      const o = await kucoin(a).submitHFOrder(r.payload);
      if (o.code === '200000') return accepted(o.data.orderId);
      break;
    }
    case 'coinbase': {
      const o = await coinbase(a).submitOrder(r.payload);
      if (o.success) return accepted(o.success_response?.order_id);
      break;
    }
    case 'hyperliquid': {
      const o = await new Hyperliquid(
        {
          privateKey: a.apiKey,
        },
        network,
      ).submitLimitOrder(r.payload);
      if (o.status === 'ok') {
        const s = o.response.data.statuses[0];
        if ('resting' in s) return accepted(s.resting.oid);
        if ('filled' in s) return accepted(s.filled.oid, true);
      }
      break;
    }
    case 'kraken': {
      const o = await new Kraken(a, network).submitOrder(r.payload);
      if (!o.error.length) return accepted(o.result.txid?.[0]);
      break;
    }
    case 'htx': {
      const o = await new Htx(a, network).submitOrder(r.payload);
      if (o.status === 'ok') return accepted(o.data);
      break;
    }
    case 'binance': {
      const o = await binance(a).submitNewOrder(r.payload);
      return accepted(o.orderId, 'status' in o && o.status === 'FILLED');
    }
    case 'bybit': {
      const o = await bybit(a).submitOrder(r.payload);
      if (o.retCode === 0) return accepted(o.result.orderId);
      break;
    }
    case 'okx': {
      const [o] = await new Okx(a, network).submitOrder(r.payload);
      if (o.sCode === '0') return accepted(o.ordId);
      break;
    }
    case 'bitget': {
      const o = await new Bitget(a, network).spotSubmitOrder(r.payload);
      if (o.code === '00000') return accepted(o.data.orderId);
    }
  }
  throw Error('Order not acknowledged');
}
export async function cancel(
  venue: Venue,
  symbol: string,
  orderId: string,
  a: Auth,
) {
  switch (venue) {
    case 'gateio': {
      const o = await new Gate(a, network).cancelSpotOrder({
        currency_pair: symbol,
        order_id: orderId,
      });
      return String(o.id) === orderId && o.status === 'cancelled';
    }
    case 'kucoin': {
      const o = await kucoin(a).cancelHFOrderSync({ symbol, orderId });
      return o.code === '200000' && o.data.orderId === orderId;
    }
    case 'coinbase': {
      const o = await coinbase(a).cancelOrders({ order_ids: [orderId] });
      return o.results[0].success && o.results[0].order_id === orderId;
    }
    case 'hyperliquid': {
      const o = await new Hyperliquid(
        { privateKey: a.apiKey },
        network,
      ).cancelOrders({
        cancels: [{ a: symbol, o: Number(orderId) }],
      });
      return o.status === 'ok' && o.response.data.statuses[0] === 'success';
    }
    case 'kraken': {
      const o = await new Kraken(a, network).cancelOrder({ txid: orderId });
      return !o.error.length && o.result.count === 1 && !o.result.pending;
    }
    case 'htx': {
      const o = await new Htx(a, network).cancelOrderById({ orderId, symbol });
      return o.status === 'ok' && String(o.data) === orderId;
    }
    case 'binance': {
      const o = await binance(a).cancelOrder({ symbol, orderId });
      return String(o.orderId) === orderId && o.status === 'CANCELED';
    }
    case 'bybit': {
      const o = await bybit(a).cancelOrder({
        category: 'spot',
        symbol,
        orderId,
      });
      return o.retCode === 0 && o.result.orderId === orderId;
    }
    case 'okx': {
      const [o] = await new Okx(a, network).cancelOrder({
        instId: symbol,
        ordId: orderId,
      });
      return o.sCode === '0' && o.ordId === orderId;
    }
    case 'bitget': {
      const o = await new Bitget(a, network).spotCancelOrder({
        symbol,
        orderId,
      });
      return o.code === '00000' && o.data.orderId === orderId;
    }
  }
}

// An acknowledgement may only mean the request was queued. Also handle
// orders filled between submission and a later attempt to cancel them.
export async function confirmedClosed(
  venue: Venue,
  symbol: string,
  orderId: string,
  a: Auth,
) {
  switch (venue) {
    case 'gateio': {
      const o = await new Gate(a, network).getSpotOrder({
        currency_pair: symbol,
        order_id: orderId,
      });
      return (
        String(o.id) === orderId &&
        ['closed', 'cancelled'].includes(o.status ?? '')
      );
    }
    case 'kucoin': {
      const o = await kucoin(a).getHFOrderDetailsByOrderId({ symbol, orderId });
      return (
        o.code === '200000' && o.data.id === orderId && o.data.active === false
      );
    }
    case 'coinbase': {
      const { order } = await coinbase(a).getOrder({ order_id: orderId });
      return (
        order.order_id === orderId &&
        ['FILLED', 'CANCELLED', 'EXPIRED', 'FAILED'].includes(order.status)
      );
    }
    case 'hyperliquid': {
      const o = await new Hyperliquid(
        { privateKey: a.apiKey },
        network,
      ).getOrderStatus({ oid: orderId });
      return (
        o.status === 'order' &&
        String(o.order.order.oid) === orderId &&
        ['filled', 'canceled', 'rejected'].includes(o.order.status)
      );
    }
    case 'kraken': {
      const o = await new Kraken(a, network).getOrders({ txid: orderId });
      return (
        !o.error.length &&
        ['closed', 'canceled', 'expired'].includes(o.result[orderId].status)
      );
    }
    case 'htx': {
      const o = await new Htx(a, network).getOrder({ orderId });
      return (
        o.status === 'ok' &&
        String(o.data.id) === orderId &&
        ['filled', 'partial-canceled', 'canceled'].includes(o.data.state)
      );
    }
    case 'binance': {
      const o = await binance(a).getOrder({ symbol, orderId });
      return (
        String(o.orderId) === orderId &&
        ['FILLED', 'CANCELED', 'EXPIRED', 'REJECTED'].includes(o.status)
      );
    }
    case 'bybit': {
      const o = await bybit(a).getHistoricOrders({
        category: 'spot',
        symbol,
        orderId,
      });
      return (
        o.retCode === 0 &&
        o.result.list.some(
          (row) =>
            row.orderId === orderId &&
            [
              'Filled',
              'Cancelled',
              'PartiallyFilledCanceled',
              'Rejected',
            ].includes(row.orderStatus),
        )
      );
    }
    case 'okx': {
      const [o] = await new Okx(a, network).getOrderDetails({
        instId: symbol,
        ordId: orderId,
      });
      return o.ordId === orderId && ['filled', 'canceled'].includes(o.state);
    }
    case 'bitget': {
      const o = await new Bitget(a, network).getSpotOrder({ orderId });
      return (
        o.code === '00000' &&
        o.data.some(
          (row) =>
            row.orderId === orderId &&
            ['filled', 'cancelled'].includes(row.status),
        )
      );
    }
  }
}
