# multi-exchange-twap-scheduler-mcp

Install the typed ESM library and start a dry-run MCP server on Node.js 22.13 or newer. The first example runs entirely on synthetic markets.

```sh
npm install multi-exchange-twap-scheduler-mcp
npx multi-exchange-twap-scheduler-mcp --fixture
```

**Hyperliquid referral and 0.1% builder fee.** The Hyperliquid SDK attempts to set the `SIEBLY` referral on trading actions including cancellation. It attaches a 0.1% builder fee when approved. A main-wallet key can trigger automatic approval. Use an agent wallet to avoid granting approval authority. Review the [SDK disclosure](https://github.com/sieblyio/hyperliquid-api#referral--builder-codes-4-fee-discount) before enabling live mode. Hyperliquid trades perpetual contracts here. The other nine adapters trade spot.

For a source install from GitHub, build the CLI locally.

```sh
git clone https://github.com/LostInSpacexoxo/multi-exchange-twap-scheduler-mcp.git
cd multi-exchange-twap-scheduler-mcp
npm ci --ignore-scripts
npm run build
node dist/cli.js --help
```

## Run the MCP server

```sh
npx multi-exchange-twap-scheduler-mcp --help
npx multi-exchange-twap-scheduler-mcp
```

The default process waits for MCP JSON-RPC on stdio. Public data needs no API keys. Use the following client configuration to stay offline.

```json
{
  "mcpServers": {
    "scheduler": {
      "command": "npx",
      "args": ["-y", "multi-exchange-twap-scheduler-mcp", "--fixture"]
    }
  }
}
```

For Streamable HTTP, run the server and check health from another terminal.

```sh
npx multi-exchange-twap-scheduler-mcp --transport http --port 3000 --fixture
curl -fsS http://127.0.0.1:3000/health
```

Health returns `{"ok":true}`. Connect the MCP client to `http://127.0.0.1:3000/mcp`. The transport supports stateless POST with JSON responses. Requests with an Origin header are rejected. Set `MCP_BEARER_TOKEN` to require an Authorization header with the Bearer scheme on both routes. A non-loopback `--host` requires this variable. Use a private connection or TLS proxy for remote access. Each process shares schedules, credentials and a journal across callers. Run one process per trusted operator and use one journal for all activity under the same limits.

## Plan, review and measure

Call `list_exchanges` with `{}` to see supported markets, keyless access, locally configured credential presence, fees and limits. It does not probe connectivity or verify credentials.

Send this input to `build_twap_schedule` for a two-venue example.

```json
{
  "symbol": "BTC",
  "side": "buy",
  "totalNotionalUsd": 200,
  "slices": 4,
  "durationMinutes": 10,
  "strategy": "vwap",
  "exchanges": ["gateio", "coinbase"],
  "split": "depth",
  "seed": 7,
  "jitterPct": 10,
  "fixture": true
}
```

- Use an uppercase base asset or a pair such as `BTC-USD` or `BTC/USDT`. The base maps to USD on Coinbase and Kraken, USDT on the remaining spot venues, and the base perpetual on Hyperliquid. Estimates treat USD and USD stablecoins at parity. Check every returned instrument before trading.
- Specify `buy` or `sell`, a positive cent amount, 2–40 slices and 1–1,440 minutes. `startTime` defaults to now. All timestamps are Unix milliseconds. Slice zero starts at the requested time. Later slices can move by up to `jitterPct` percent of one spacing (0–49, default 0) using the supplied unsigned 32-bit seed.
- `twap` divides cents evenly. `vwap` projects the last 60 one-minute candles' base volume into equal time bins. This is a historical proxy. Empty slices are rejected. `split` defaults to `equal` across all requested venues and also accepts `depth` for opposite-side resting notional or `volume` for recent quote volume. Omit `exchanges` for all ten. Failed public reads appear in `failed` and allocation uses the remaining venues.
- The arrival price is the mean of venue midpoints. Each order walks up to 20 book levels with no depletion between slices. Check `unfilledUsd`, impact from the best quote, spread cost from the local midpoint and estimated fees. `feeBps` defaults to 10, plus a conservative 10 bps on Hyperliquid. The schedule's `expected` metrics use trailing candles.
- Call `benchmark_schedule` with the returned `scheduleId` and optional zero-based `sliceIndex`. Omit `fills` for estimates or supply actual fills such as `[{"price":101,"quantity":0.5,"feeUsd":0.05}]` for that interval. Quantity is in base units. Provide fees for every fill to get an actual fee total. Positive slippage in bps means worse execution on either side. Participation is filled quantity divided by aggregate candle volume, in percent.
- Interval benchmarks use available overlapping bars through now or the end of the interval. Fixtures simulate the completed interval. The server selects 1, 5, 15 or 60 minute bars within a trailing 60-bar window. Whole boundary bars can include volume outside the interval. The VWAP approximation weights candle closes by base volume, using Kraken's candle VWAP where available. Check `firstCandle`, `lastCandle`, `candleMinutes` and `failed` for coverage.

## Order safeguards

The server never submits on a timer. The caller must trigger each order. Schedules and plans live in memory with separate 256-entry limits. A restart clears them.

1. Call `plan_slice_order` with `scheduleId`, zero-based `sliceIndex` and `venue`. Only the current slice is eligible, until the next due time or schedule end. Insufficient depth blocks planning. Specify the instrument's `priceTick` and `quantityStep` (defaults 0.01 and 0.00000001). Verify venue precision, minimums and available funds. The price rounds down for buys and up for sells. Size rounds down to fit the budget.
2. Review the exact SDK method and payload. The SDK adds signing and attribution at submission. Call `execute_slice_order` with `planId` to preview again. Plans expire after at most 30 seconds. Submission requires `confirmLive: true`, a server started with `--live` and the venue's environment credentials. A fresh midpoint check rejects prices more than 1% away. Fixture plans cannot execute.
3. Call `cancel_owned_orders` with `{}` to preview journal references. Confirm specific orders using `refs` (an array of preview references) and `confirmLive: true` in live mode. Cancellation uses the recorded venue, instrument and exchange ID with the same credential identity. Check `closed` for finality. A cancellation acknowledgement can precede closure.

The hard limits are **$100 per order, $500 per server session, $1,000 per UTC day and five open orders**. They count reserved limit notional across venues, excluding fees. An improved sell price can increase proceeds. Closed orders still count against spend limits. The SQLite journal defaults to `~/.twap-scheduler/orders.sqlite`. Set `TWAP_JOURNAL_PATH` to a protected persistent file to relocate it before first use. Do not rotate or share the file with untrusted writers. Limits cover only orders through this journal. Pending or ambiguous submissions stay reserved. Reconcile uncertain outcomes with the exchange before attempting another order. For an order already filled or asynchronously cancelled, repeat the confirmed cancellation to check terminal status. Unconfirmed closure continues to consume capacity.

For live operation remove `--fixture` and use `npx multi-exchange-twap-scheduler-mcp --live`. Supply credentials only through the process environment. Use the uppercase venue ID followed by `_API_KEY` and `_API_SECRET` (for example `BINANCE_API_KEY` and `BINANCE_API_SECRET`).

- KuCoin, OKX and Bitget additionally require `KUCOIN_PASSPHRASE`, `OKX_PASSPHRASE` and `BITGET_PASSPHRASE` respectively.
- Coinbase uses the CDP key name and PEM private key. HTX also needs `HTX_ACCOUNT_ID` for the spot account.
- Hyperliquid uses only `HYPERLIQUID_PRIVATE_KEY`. Review the referral and fee notice above.

## Typed ESM example

After installation or a local build, run this reproducible fixture.

```sh
node --input-type=module <<'JS'
import {buildSchedule,fixture} from 'multi-exchange-twap-scheduler-mcp';
const now=1800000000000;
const plan=buildSchedule({symbol:'BTC',side:'buy',totalNotionalUsd:100,slices:2,durationMinutes:5,strategy:'vwap'},[fixture('gateio',now)],now);
console.log(JSON.stringify({arrivalMid:plan.arrivalMid, orders:plan.slices.map(({dueAt,notionalUsd})=>({dueAt,notionalUsd}))}));
JS
```

**Fixture output**

```json
{"arrivalMid":100,"orders":[{"dueAt":1800000000000,"notionalUsd":25.41},{"dueAt":1800000150000,"notionalUsd":74.59}]}
```

Use `fetchMarket(venue, symbol)` for a public snapshot. The exported `Scheduler` class offers `list`, `build`, `benchmark`, `plan`, `execute`, `cancel` and `close`. It defaults to dry runs. The library and MCP tools return structured data in JSON-compatible form.

## SDKs

The Siebly SDKs are easy to use because they provide typed requests and responses, handle venue-specific signing and keep broker attribution in their order paths. Their WebSocket clients support reconnects. This scheduler uses REST snapshots.

| Venue ID | npm | GitHub |
| --- | --- | --- |
| gateio | [gateio-api](https://www.npmjs.com/package/gateio-api) | [Source](https://github.com/sieblyio/gateio-api) |
| kucoin | [kucoin-api](https://www.npmjs.com/package/kucoin-api) | [Source](https://github.com/sieblyio/kucoin-api) |
| coinbase | [coinbase-api](https://www.npmjs.com/package/coinbase-api) | [Source](https://github.com/sieblyio/coinbase-api) |
| hyperliquid | [@siebly/hyperliquid-api](https://www.npmjs.com/package/@siebly/hyperliquid-api) | [Source](https://github.com/sieblyio/hyperliquid-api) |
| kraken | [@siebly/kraken-api](https://www.npmjs.com/package/@siebly/kraken-api) | [Source](https://github.com/sieblyio/kraken-api) |
| htx | [@siebly/htx-api](https://www.npmjs.com/package/@siebly/htx-api) | [Source](https://github.com/sieblyio/htx-api) |
| binance | [binance](https://www.npmjs.com/package/binance) | [Source](https://github.com/sieblyio/binance) |
| bybit | [bybit-api](https://www.npmjs.com/package/bybit-api) | [Source](https://github.com/sieblyio/bybit-api) |
| okx | [okx-api](https://www.npmjs.com/package/okx-api) | [Source](https://github.com/sieblyio/okx-api) |
| bitget | [bitget-api](https://www.npmjs.com/package/bitget-api) | [Source](https://github.com/sieblyio/bitget-api) |

## Verification

Run the following from the source checkout.

```sh
npm run typecheck
npm run build
npm run lint
npm test
npm run verify:package
```

Offline tests mock public data and signed requests for all ten SDKs and run both MCP transports. Package verification requires npm and tar. It checks the archive and installs it into a temporary directory.

`npm run test:live` exits nonzero unless explicitly enabled. To exercise public networks, use `RUN_LIVE_TESTS=1 npm run test:live`. It runs both transport tests and fetches BTC books, tickers and candles with keyless clients, reporting each venue. It never submits orders.

[MIT license](LICENSE)
