# Contributing

Open a pull request against `main`. Use synthetic fixtures and include a regression test for changes to routing, SQL rewriting or extensions. Keep credentials, database IDs and private applications out of the repository. Report possible security issues [privately](SECURITY.md).

## Direct D1 checks

Use Node 22.21 and pnpm 10.32.1. Run the commands from the repository root. The source build and these tests need no Rust toolchain.

```sh
nice -n 10 pnpm install --frozen-lockfile
nice -n 10 pnpm test:core
```

This builds the TypeScript library, checks the types and tests each Worker import with esbuild. It also runs the [model call example](examples/token-usage) and applies a generated migration to local D1 with Wrangler.

To use this checkout with direct D1, run `nice -n 10 pnpm pack --pack-destination tmp` after the checks. In your Worker project, run `nice -n 10 pnpm add /path/to/archive.tgz` with the path that `pnpm pack` printed. For the optional gateway, use the full build below.

To test hosted D1, sign in to Wrangler. If you have several accounts, set `CLOUDFLARE_ACCOUNT_ID` to your test account first. The following command creates a temporary database and can incur charges.

```sh
nice -n 10 pnpm test:core:remote
```

The [integration test](compatibility/core-compiler.test.mjs) applies the migrations with `--remote`. It uses a [remote D1 binding](https://developers.cloudflare.com/workers/wrangler/api/#getplatformproxy) for Drizzle and raw SQL, then checks the results with a separate `wrangler d1 execute --remote` call. Only the integration test uses hosted D1. The compiler checks still run locally. The test prints the database name and deletes it on completion. Check for that name if the process stops early.

To [benchmark materialized views](integrations/drizzle/timeseries.md#what-does-it-cost), run `nice -n 10 pnpm bench:rollups` locally. For hosted D1, run `nice -n 10 pnpm bench:rollups --remote`. This runs the integration test and benchmark on the same temporary database. The hosted benchmark writes about 59,000 rows, including indexes and triggers. Each command replaces the corresponding JSON report in `results/`.

## Full package checks

Use Rust 1.99.1 for the packaged gateway. After installing the dependencies above, run the following commands serially.

```sh
nice -n 10 rustup toolchain install 1.99.1 --profile minimal --target wasm32-unknown-unknown --component rustfmt,clippy
export RUSTUP_TOOLCHAIN=1.99.1 CARGO_BUILD_JOBS=2
nice -n 10 cargo install worker-build --version 0.10.0 --locked -j 2
nice -n 10 cargo fmt --manifest-path rust/Cargo.toml --check
nice -n 10 cargo clippy --locked --all-features --manifest-path rust/Cargo.toml -- -D warnings
nice -n 10 pnpm check
nice -n 10 pnpm test:package
```

`pnpm check` compiles TypeScript, builds the release and benchmark Workers separately, checks types, runs Rust and Node tests and exercises the packed Worker with Miniflare on ephemeral loopback ports. `pnpm test:package` installs the archive in two temporary projects, applies local Wrangler migrations and checks both clients. The archive in `.wrangler/` contains the release build only. The CLI uses Node's built-in SQLite API, which can emit an experimental warning.

Public CI uses no Cloudflare credentials. The [live benchmark](compatibility/benchmarks.md) is a manual release check on disposable resources and can incur charges.

## Release

Update the package and Cargo versions, lockfile, install URL and changelog together. Verify the package from a clean checkout. Test the same tarball against disposable Cloudflare resources and confirm cleanup. Review the [results](compatibility/performance.md), verify all indexed row counts, and investigate any median point-read overhead above 5 ms. Attach the tested archive, its SHA-256 checksum, the compatibility matrix and performance reports to a GitHub prerelease for that commit. Re-run `nice -n 10 pnpm test:package <release-tarball-url>` against the uploaded asset. The package stays private to prevent registry publication.
