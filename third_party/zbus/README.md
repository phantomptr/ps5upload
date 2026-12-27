# zbus 5.19.0, vendored with one fix

Upstream: <https://github.com/z-galaxy/zbus> (MIT). Only `src/`, `Cargo.toml` and the licence are
here; upstream's examples, tests and benchmarks, and the dev-dependencies they need, are not.

The desktop app redirects to this copy in `client/src-tauri/Cargo.toml` (`[patch.crates-io]`). Only
the Linux app uses it, through `tauri-plugin-notification`, `-opener` and `-single-instance`. Our own
code uses zbus 6, from crates.io.

## The change: unknown header fields and flags are ignored

[RUSTSEC-2026-0724](https://rustsec.org/advisories/RUSTSEC-2026-0724): a message with a header field
or a flag that zbus doesn't know was an error, which ended the connection to D-Bus. The app would then
show no notifications, and a second start would not bring the open window to the front. Upstream fixed
it in 6.9.0 (<https://github.com/z-galaxy/zbus/pull/2251>) and has no release for 5.x.

- `src/message/field_code.rs`, `fields.rs`: an unknown code is skipped; 0 stays an error.
- `src/message/header.rs`: unknown flags are left out.

Besides that, the unit tests that need a running bus or the dev-dependencies are left out, and the others
use the plain `#[test]` instead of the `test-log` crate.

Tests: `cargo test -p zbus@5.19.0 --lib unknown_field` in `client/src-tauri`.

Drop this copy once the three plugins use zbus 6.9 or later, or a fixed 5.x is released.
