# Transport and compute measurements

Can a Drizzle query go through a Rust Worker cheaply enough to justify a gateway? This is an experiment, not a production SQL service. Use the commands below to generate local HTML reports and compare the [native kernels](../results/native.json).

## Reproduce

Run all commands from the project root.

Use Node 22.18+, pnpm 10 and recent stable Rust. On this Mac, the build used Rust 1.99.1 and worker-build 0.10.0.

```sh
nice -n 10 pnpm install --frozen-lockfile
nice -n 10 rustup target add wasm32-unknown-unknown
nice -n 10 cargo install worker-build --version 0.10.0 --locked -j 2
nice -n 10 env CARGO_BUILD_JOBS=2 pnpm build
nice -n 10 env CARGO_BUILD_JOBS=2 pnpm --filter d1works-gateway build:bench
nice -n 10 node --test --test-concurrency=1 test.mjs
nice -n 10 node compute/bench.mjs
nice -n 10 env ROUNDS=100 pnpm bench
nice -n 10 env ROWS=86400 ROUNDS=20 pnpm bench
```

Each run replaces its matching local HTML and JSON. Open the HTML directly and filter by workload. Native SQLite checks run up to one million samples. Limit local Worker workloads to sizes the runtime can process in one statement. Miniflare uses ephemeral storage and an automatically assigned loopback port.

## Reading the measurements

The client sends the same SQL and positional bindings to each Worker. Point, page and join queries come from Drizzle's SQLite QueryBuilder. The gateway accepts the compiled statements, not arbitrary Drizzle objects. Rust passes the bindings to D1 and preserves the result metadata. The direct path uses the same JSON envelope to control for parsing costs. All paths share a client bundle, including embedded Wasm. These warm measurements do not establish the startup cost of a separate JS-only application.

- Direct, JS service, embedded Rust and Rust service test transport, compute and database access. Object adds a private forwarding Worker and one SQLite Durable Object.
- Hourly also tests Rust reading a D1 aggregate, serialized D1 result, versioned KV hit and missing KV key with D1 fallback. KV generation is supplied by the caller. Snapshots expire logically by age. A single benchmark writer publishes a unique generation. There is no background cache refresh or mutable latest pointer. Aggregate triggers cover inserts and value corrections in these fixtures only.
- The temporal workload selects the latest eligible point observation by device with separate observation and recording cutoffs. It is not interval splitting. The reconciliation kernel separately tests overlapping intervals.
- Ingestion counts include fixtures, the history index and the hourly trigger. Per-query report prices exclude initial construction. Input generation, native result checking and client-side JSON parsing are outside elapsed time. All routes must return matching values. A mismatch aborts the run.
- The first two local observations per path are warmup. Samples are serial with shuffled path order after the first direct reference. Ops/s is reciprocal mean latency, not saturation throughput. Small-sample tail percentiles are descriptive only. Treat zero-duration binding or SQL times as below timer resolution. Worker CPU is unknown and the estimator uses an editable assumption.
- The compute suite compares identical generated inputs through JS and Rust with JSON transfers. See compute/README.md for the separate native tests. Miniflare cannot measure Cloudflare routing, billing, global KV propagation or cold-edge performance.

## Optional cloud smoke

Only use an authorized disposable account with headroom. Wrangler needs D1, KV, Worker, Durable Object and workers.dev deployment permissions. With a working Wrangler login or account environment, run `nice -n 10 pnpm bench:remote`. The runner creates an isolated random prefix, private services and a temporary authenticated front Worker. The credential is generated in a private temporary directory. Never separately expose the raw SQL services.

The remote fixture uses 240 samples. Six rounds per path except one for 1 MiB and batch100. This checks compatibility, not tail latency. Client-side guards check counted reads/writes, requests, KV publications and database footprint between calls. They cannot cap charges incurred by a single failed request or platform retries. No read replication or placement overrides. Collect CPU and geographical propagation separately from deployed telemetry. Cleanup runs in reverse order even on failure. If killed, inspect the printed resource prefix and remove only the matching test resources.

## Local results on this Mac

100 timed samples per small workload, 20 per 86,400-row workload. The JSON files include the two excluded warmups per path. Compare medians for these particular fixtures.

| Small test in ms | Direct JS | JS service | Embedded Rust | Rust service |
|---|---:|---:|---:|---:|
| Point lookup | 0.580 | 0.609 | 0.633 | 0.675 |
| 1,000 rows | 2.140 | 2.192 | 2.216 | 2.341 |
| 1 MiB JSON echo | 4.087 | 4.203 | 39.815 | 40.070 |
| 1 MiB binary echo | 3.176 | 3.251 | 1.583 | 1.660 |
| Downsample JSON | 0.652 | 0.685 | 2.390 | 2.350 |
| Downsample binary | 1.249 | 1.272 | 0.531 | 0.570 |

Binary downsampling uses packed little-endian unsigned 16-bit inputs and the same JSON result. Echo compares parsing and returning a JSON string against passing raw bytes. The harness pre-encodes both request formats. These results reflect specific serializers and data transfer as much as the languages.

The Rust service stayed under the added 1 ms median and 3 ms p95 targets for a point lookup. The 1 MiB JSON echo missed both targets. The embedded version showed almost the same cost. Keep ordinary Drizzle access direct until the gateway provides a concrete benefit. For numeric computation, test packed data before choosing a runtime.

For 86,400 observations, a direct hourly report took 14.29 ms and scanned 172,800 rows. Reading 24 maintained totals through Rust took 0.86 ms. Reading one serialized D1 row took 0.87 ms, a KV hit 0.97 ms, and a KV miss with D1 fallback 1.25 ms. Prefer the D1 aggregate for exact reports. Only a deployed test can establish the value of globally cached snapshots.

## Cloudflare smoke test, 31 December 2026

All 643 timed responses came through SIN. The fixture was 240 observations and one hourly bucket. Each ordinary path has six observations and the 1 MiB and 100-statement cases have one. The reported p50 is the lower median. Tail estimates are not reliable. The 655 harness calls include setup and retries. The sample timings exclude transient edge 404s retried during rollout and omit readiness probes. The combined D1 and Object counters reported 87,412 reads and 2,447 writes. Both test deployments were removed.

Direct and Rust point lookups measured 49.28 and 49.34 ms at the client. Inside the front Worker their respective elapsed times were 6–10 and 5–7 ms, including D1. SQL averaged 0.10 ms for each. The difference between those client medians is below the observed jitter.

The hourly D1 materialization measured 48.2 ms at the client. Warm KV measured 45.3 ms and a unique absent key followed by D1 fallback measured 230.1 ms. The latter is a deliberately cold negative lookup. Do not assume a populated but uncached snapshot has the same latency. Compare known generations directly and avoid probing absent keys in the request path.
