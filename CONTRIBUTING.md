# Contributing

Open a pull request against `main`. Use synthetic fixtures and include a regression test for changes to routing, SQL rewriting or extensions. Keep credentials, database IDs and private applications out of the repository. Report possible security issues [privately](SECURITY.md).

## Direct D1 checks

Use Node 22.21 and pnpm 10.32.1. Run the commands from the repository root. The source build and these tests need no Rust toolchain.

```sh
nice -n 10 pnpm install --frozen-lockfile
nice -n 10 pnpm test:core
nice -n 10 pnpm pack:core
nice -n 10 pnpm test:package core
```

This builds the TypeScript library, checks the types and tests each Worker import with esbuild. It also runs the [model call example](examples/token-usage) and applies a generated migration to local D1 with Wrangler.

The archive in `.wrangler/core/` contains the compiler and the application helpers. Install it with `pnpm add /path/to/archive.tgz` in your Worker project. The archive tests use clean projects with and without Drizzle.

To test hosted D1, sign in to Wrangler. If you have several accounts, set `CLOUDFLARE_ACCOUNT_ID` to your test account first. The following command creates a temporary database and can incur charges.

```sh
nice -n 10 pnpm test:core:remote
```

The [integration test](compatibility/core-compiler.test.mjs) applies the migrations with `--remote`. It uses a [remote D1 binding](https://developers.cloudflare.com/workers/wrangler/api/#getplatformproxy) for Drizzle and raw SQL, then checks the results with a separate `wrangler d1 execute --remote` call. Only the integration test uses hosted D1. The compiler checks still run locally. The test prints the database name and deletes it on completion. Check for that name if the process stops early.

To [benchmark materialized views](integrations/drizzle/timeseries.md#what-does-it-cost), run `nice -n 10 pnpm bench:rollups` locally. For hosted D1, run `nice -n 10 pnpm bench:rollups --remote`. This runs the integration test and benchmark on the same temporary database. The hosted benchmark writes about 59,000 rows, including indexes and triggers. Each command replaces the corresponding JSON report in `results/`.

## Gateway checks

Run these commands at the repository root. The Gateway build compiles its client and the shared SQL helpers directly from source. It does not need a D1Works build.

```sh
nice -n 10 pnpm install --frozen-lockfile
nice -n 10 rustup toolchain install 1.99.1 --profile minimal --target wasm32-unknown-unknown --component rustfmt,clippy
export RUSTUP_TOOLCHAIN=1.99.1 CARGO_BUILD_JOBS=2
nice -n 10 cargo install worker-build --version 0.10.0 --locked -j 2
nice -n 10 cargo fmt --manifest-path gateway/rust/Cargo.toml --check
nice -n 10 cargo clippy --locked --all-features --manifest-path gateway/rust/Cargo.toml -- -D warnings
nice -n 10 pnpm check:gateway
nice -n 10 pnpm pack:gateway
nice -n 10 pnpm test:package gateway
```

The archive in `.wrangler/gateway/` contains the CLI, client and private Worker. The release build excludes the benchmark endpoints. Use `pnpm --filter d1works-gateway cli --help` to inspect the CLI in this checkout.

## Test both products

With both toolchains installed, run the following commands at the repository root.

```sh
nice -n 10 pnpm check
nice -n 10 pnpm test:package
```

The first command builds both products, runs the unit and integration tests, packs both archives and runs a combined smoke test. The second checks five configurations with and without Drizzle. The ten fixtures cover direct D1, tenant routing, read-only reporting, service roles and both products together. Each checks its CLI, application bundle and local D1 results.

Public CI uses no Cloudflare credentials. For a manual hosted check, sign in to Wrangler and set `CLOUDFLARE_ACCOUNT_ID` if needed. Run `nice -n 10 pnpm test:package:remote` with the same archives. Add `core`, `gateway` or `both` to select the packages. The `gateway` tests cover tenant routing, read-only reporting and service roles. Use `reader` or `roles` to test just one permission mode.

Each fixture creates a disposable D1 database. Gateway tests also deploy a private Worker. The test uses remote bindings, checks the results through a separate Wrangler process and deletes the resources. This can incur charges. If the test stops early, check the printed name and the Worker with the same name plus `-gateway`.

The [hosted test](compatibility/remote-bindings.mjs) sends a GET request before using a new service binding. If the service is unavailable during deployment, the test can open up to four fresh sessions. It never retries a SQL write.

Use `nice -n 10 pnpm bench:roles:remote` to [compare automatic and handwritten account filters](compatibility/service-permissions.md) on hosted D1. The benchmark adds 4,096 invoices and deploys three additional private Workers with suffixes `-caller`, `-rpc` and `-reader`. It replaces `results/scopes-remote.json`.

## Release

Both packages stay private in the registry. Publish the tested archives on GitHub only.

| Product | Version files | Git tag | CI artifact |
| --- | --- | --- | --- |
| D1Works | Root `package.json` | `v<version>` | `d1works-core` |
| Gateway | `gateway/package.json` and the matching Cargo manifest and lockfile | `gateway-v<version>` | `d1works-gateway` |

1. Update the selected version, changelog and installation instructions. Run that product’s checks from a clean checkout. Run the combined checks for changes to shared code.
2. Verify the SHA-256 checksum and test the exact archive on disposable Cloudflare resources. Confirm cleanup. For Gateway changes, review the [live benchmark](compatibility/benchmarks.md) and investigate median point-read overhead above 5 ms.
3. Attach the tested archive, checksum and relevant reports to the corresponding GitHub prerelease. Run `nice -n 10 pnpm test:package core <url>` or `nice -n 10 pnpm test:package gateway <url>` against the uploaded asset.
