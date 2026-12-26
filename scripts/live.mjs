import process from 'node:process';
import { spawnSync } from 'node:child_process';
import console from 'node:console';
if (process.env.RUN_LIVE_TESTS !== '1') {
  console.error('Public network tests require RUN_LIVE_TESTS=1');
  process.exit(1);
}
const build = spawnSync('npm', ['run', 'build'], { stdio: 'inherit' });
if (build.status !== 0) process.exit(1);
const rpc = spawnSync(
  process.execPath,
  ['--import', 'tsx', '--test', 'test/transport.test.ts'],
  { stdio: 'inherit' },
);
if (rpc.status !== 0) process.exitCode = 1;
const { fetchMarket, venues } = await import('../dist/index.js');
await Promise.all(
  venues.map(async (v) => {
    try {
      const s = await fetchMarket(v, 'BTC');
      console.log(
        'PASS',
        v,
        'book levels',
        s.bids.length,
        s.asks.length,
        'ticker',
        s.ticker,
        'candles',
        s.candles.length,
      );
    } catch {
      console.error('FAIL', v, 'public book, ticker or candles unavailable');
      process.exitCode = 1;
    }
  }),
);
