# H3 migration validation and benchmark results

## Validation scope and verdict inputs

Final relevant-suite run:

```text
ACCEPT_RACE_ITERATIONS=10
npx jest --runInBand --forceExit tests/location tests/dispatch tests/security tests/acceptance tests/trips
Test Suites: 15 passed, 15 total
Tests:       234 passed, 234 total
```

The acceptance race suite ran every case with `ACCEPT_RACE_ITERATIONS=10` (not its heavier default of 1,000). `--forceExit` was used after all suites reported success because existing scheduled-trip asynchronous timers keep Jest alive and log after MongoDB teardown; this is test-harness noise, not a passing assertion. The acceptance integration log also reports the deliberately missing `one_active_trip_per_driver` index during the negative fail-closed case.

Additional checks:

- `npm run ts.check`: passed.
- `git diff --check`: passed (Git emitted only line-ending conversion warnings).
- Focused migration/location/dispatch run: 4 suites, 58 passed, 1 opt-in test skipped before the explicit probe below.
- Explicit local Redis compatibility probe: 1 suite, 4/4 tests passed. It verified PING, temporary SET/GET, TTL, Lua scripts, reconnect, timeout, and graceful shutdown using unique prefixed keys.
- Local Redis was Redis 7.2.4, `cluster_enabled=0`, `maxmemory_policy=noeviction`, `maxmemory=0`, and 16 logical databases. These values describe only the local test Redis; they are not Redis Cloud findings.
- Local MongoDB and Redis/Valkey integration-backed location, dispatch, security, acceptance, and Socket.IO suites completed successfully.
- No Redis Cloud connection, Cloud backfill, production deployment, or database-wide cleanup was run.

The migration tests cover fine-only legacy-record backfill, resumable cursor progress, exact coarse search results, a 45 km legacy captain, atomic read readiness, missing-membership verification failure to `DEGRADED`, lease expiry, stale-worker fencing/recovery, and remote-target refusal. Existing dispatch tests cover incomplete-search handling, per-captain caps, offers, and lease fencing.

## Benchmark method

Ran the guarded local dispatch benchmark with **2,000 captains**, **200 urban orders**, **200 sparse orders**, and bursts of **20** and **100** simultaneous orders. MongoDB used a disposable `byatjo_bench_*` database and Redis used local DB 12 with a unique benchmark prefix. The script deleted only its own test database/prefix after the run. Redis command counts use server-wide `total_commands_processed` deltas and are indicative, not per-client instrumentation. Heap/RSS and CPU deltas are process snapshots and can vary with GC and host load.

Previous baseline values below are from the preceding local benchmark run, before the versioned generation/readiness protocol. Current results are from the generation-safe implementation.

### 2,000 captains — urban

| Metric | Legacy before | Legacy current | H3 before | H3 current |
|---|---:|---:|---:|---:|
| Redis commands/order | 0 | 0 | 1,376 | 1,384 |
| Search p50/p95/p99 ms | — | — | 6.55 / 9.04 / 10.33 | 11.52 / 26.16 / 32.65 |
| Dispatch p50/p95/p99 ms | 3.04 / 4.74 / 5.94 | 5.55 / 10.17 / 11.96 | 12.69 / 16.80 / 18.17 | 20.60 / 42.53 / 51.19 |
| H3 cells/order | 0 | 0 | 547 | 547 |
| Candidate recall | 99.8% | 99.8% | 100% | 100% |
| Incorrect no-driver outcomes | 0 | 0 | 0 | 0 |
| CPU ms/order | 0.55 | 0.39 | 0.70 | 1.88 |
| Heap / RSS delta MB | +6.1 / +1.7 | +8.9 / +2.8 | +51.1 / +61.8 | +1.8 / -5.3 |

### 2,000 captains — sparse (~45 km pickup)

| Metric | Legacy before | Legacy current | H3 before | H3 current |
|---|---:|---:|---:|---:|
| Redis commands/order | 17 | 0 | 9,104 | 9,161 |
| Search p50/p95/p99 ms | — | — | 6.15 / 28.40 / 34.82 | 11.33 / 46.93 / 74.01 |
| Dispatch p50/p95/p99 ms | 91.66 / 134.35 / 153.77 | 162.75 / 299.12 / 388.18 | 45.19 / 64.03 / 68.15 | 76.12 / 138.94 / 160.35 |
| H3 cells/order | 0 | 0 | 6,930 | 6,930 |
| Candidate recall | 100% | 100% | 100% | 100% |
| Incorrect no-driver outcomes | 0 | 0 | 0 | 0 |
| CPU ms/order | 4.85 | 15.79 | 1.87 | 7.03 |
| Heap / RSS delta MB | +12.4 / +25.3 | -2.2 / +2.0 | -101.5 / +53.0 | +3.2 / -3.3 |

### Simultaneous distribution bursts

| Orders | Strategy | Dispatch p50/p95/p99 ms | Search p50/p95/p99 ms | Commands/order | Cells/order | Offers / unique captains | Max open offers/captain | Cap violations | Incorrect no-driver |
|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 20 | Legacy current | 38.04 / 58.53 / 60.93 | — | 0 | 0 | 0 | 0 | 0 | 0 |
| 20 | H3 current | 187.20 / 189.37 / 190.26 | 123.78 / 159.30 / 159.77 | 1,438 | 547 | 100 / 100 | 1 | 0 | 0 |
| 100 | Legacy current | 123.25 / 164.83 / 173.28 | — | 0 | 0 | 0 | 0 | 0 | 0 |
| 100 | H3 current | 596.66 / 610.35 / 613.12 | 477.39 / 494.99 / 501.27 | 1,397 | 547 | 500 / 500 | 1 | 0 | 0 |

Previous H3 burst baselines were dispatch `110.86/114.34/116.00 ms` (20 orders) and `542.85/555.63/559.05 ms` (100 orders), with search `85.94/88.70/88.80 ms` and `470.32/481.13/481.52 ms` respectively. The current 100-order p95 is about 10% higher. H3 correctness/recall and captain caps held, but the per-order urban/sparse latency is higher than the earlier baseline and requires performance review before any search cutover.

## Compatibility and unresolved items

- Redis Cloud provider limits, memory headroom/policy, command permissions, expiry behavior, and topology remain **unverified**. The local compatibility results must not be presented as Cloud compatibility.
- `LOCATION_SEARCH_COARSE_RESOLUTION` and `LOCATION_INDEX_WRITE_COARSE_RESOLUTION` remain defaulted to `0`; no production config was altered. Keep `DISPATCH_STRATEGY=legacy`.
- A complete active-writer inventory is a deployment prerequisite. Old writer binaries do not advertise themselves; an omitted writer cannot be detected automatically.
- No Cloud migration or search cutover is approved by these results. See [h3-production-rollout.md](./h3-production-rollout.md) and [h3-index-migration.md](./h3-index-migration.md).
