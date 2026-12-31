# Local computation benchmark

From the repository root, run `nice -n 10 node compute/bench.mjs` with Node 22.18+ and `rustc`. The script uses Node's built-in SQLite, compiles native Rust with `-O` in a temporary directory, and emits JSON. It requires no packages or cloud credentials.

Each implementation receives identical deterministic inputs. Before reporting times, the runner compares all output rows, decodes the compressed runs and checks the histogram estimates against exact nearest-rank percentiles.

| Task | Inputs | Output rows | Rust µs | Node JS µs | SQLite µs |
|---|---:|---:|---:|---:|---:|
| Reconcile overlapping intervals | 258 | 63 | 11.50 | 109.75 | 925.79 |
| Downsample to min/max pairs | 16,387 | 257 | 19.88 | 73.92 | 2,055.58 |
| Estimate p50, p95 and p99 | 16,387 | 3 | 30.92 | 111.13 | 1,904.75 |
| Run-length encode | 16,387 | 2,074 | 20.29 | 170.58 | 8,388.21 |

These are medians from one 31-trial run with rustc 1.99.1, Node 22.18.0 and SQLite 3.50.2. Compilation, input loading and SQL preparation happen before timing. SQLite includes copying result rows into Node. JS and Rust start with arrays already in memory.

- Interval overrides apply on half-open ranges. The latest covering edit wins. Adjacent spans with the same winner merge, and gaps remain empty. This simple search can become quadratic as edits accumulate.
- Each min/max block covers 64 consecutive samples, including a partial final block.
- The histogram stores 64 counters for integer values from 0 through 1,023 and reports the upper edge of each requested bin. Absolute error is at most 15 on this domain.
- The input deliberately repeats values in runs of 1–15. Compression returns value/count pairs. The row count alone cannot establish storage savings.

Reconciliation saved about 98 µs versus JS in this run. Fetching rows, transferring data into Wasm or persisting results could outweigh that saving. Measure those steps on Workers before choosing an implementation. This benchmark measures local execution only.
