# Contributing

Open a pull request against `main`. Use synthetic fixtures and include a regression test for changes to routing, SQL rewriting or extensions. Keep credentials, database IDs and private applications out of the repository. Report possible security issues [privately](SECURITY.md).

Use Node 22.21, pnpm 10.32.1 and Rust 1.99.1. From the repository root, run these commands serially.

```sh
nice -n 10 pnpm install --frozen-lockfile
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
