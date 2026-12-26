# Multi-exchange scheduler 0.1.0

## Goal

Provide a typed ESM library and six MCP tools for reproducible USD-sized TWAP and VWAP plans, measurement, and operator-triggered execution through ten Siebly SDKs.

## Decisions

- Use normalized public SDK snapshots and a deterministic offline fixture. Isolate failed reads and identify unavailable venues. Allocate integer cents with deterministic rounding. Use recent intraday volume as a proxy for future activity.
- Keep scheduling separate from submission. Plan individual due limit orders, require server opt-in, request confirmation and environment credentials for writes. Preserve SDK defaults and expose the Hyperliquid fee. Persist reservations before submission, fail closed on ambiguous results, and cancel by journal identity only.
- Benchmark individual slices or the schedule with overlapping one, five, fifteen or sixty minute bars. Check a fresh midpoint before signing and keep asynchronous cancellations open until terminal status is confirmed.
- Serve stdio by default and Streamable HTTP on request. Protect remote access with bearer authentication. Never log credentials.

## Acceptance criteria

- All ten venues support keyless books, tickers and candles plus attributed SDK order and cancellation calls. Schedules conserve notional and report impact, costs, participation and directional benchmarks for expected and actual fills.
- Enforce per-order, session, UTC day and open-order limits. Fixtures cannot trade. Both transports support JSON-RPC discovery and tool calls.
- Publishable MIT package contains CLI, JS and declarations. Document installation, tools, safety limits, data assumptions and reproducible output.

## Test plan

Exercise allocation, benchmarks, failures, validation, durable ownership, caps, SDK signing against local mocks and both transports offline. Include transport checks and all public reads in the explicitly gated live suite. During development verify the disabled gate only. Run typecheck, lint, build, offline tests and clean tarball installation checks.
