# Typed API bodies

Most routes still build their answer with `serde_json::json!`, and the client keeps a hand-written
TypeScript copy of each shape. The routes in `src/api_types.rs` answer a Rust struct instead, and
the client imports the TypeScript type generated from it, so the two cannot drift.

* `src/api_types.rs` holds the types. Each derives `serde::Serialize`, and `ts_rs::TS` in the
  tests only (`#[cfg_attr(test, derive(ts_rs::TS))]`; ts-rs is a dev-dependency, so the engine
  binary does not carry it).
* `client/src/api/generated/engine.ts` is generated from them. Do not edit it.
* `make api-types` writes it; `make api-types ARGS=--check` checks it. The check is also an
  ordinary engine test (`api_types::ts_tests::generated_typescript_is_fresh`), so the engine's test
  run in CI fails when the file is stale, and a change to the generated file turns that run on.
* `cargo run -p ps5upload-apidoc` (OpenAPI) reads structs as well as `json!` keys, so run it after
  moving a route and commit `api/openapi.json` with the change.

## Moving a route over

1. Write the struct in `api_types.rs`, under a heading naming the route. Declare the fields in
   name order: `json!` objects are written with their keys sorted (`serde_json` without
   `preserve_order`), and a struct is written in field order, so name order keeps the body byte for
   byte what it was.
2. Match the `json!` exactly:
   * a key that was always there with `null` for nothing is `Option<T>` (no attributes);
   * a key that was left out when empty is `Option<T>` with
     `#[serde(skip_serializing_if = "Option::is_none")]` and `#[cfg_attr(test, ts(optional))]`;
   * a number that is a size or a count is `u64`; it comes out as `number` (the generator maps
     64-bit integers to `number`, since no value the API sends is past 2^53).
3. Add a test in `api_types.rs` that writes the struct and the old `json!` (copied from the
   handler as it was) and compares the two strings. Cover each optional field present and absent.
4. Add the type, and every type it uses, to `declarations()` in `ts_tests`.
5. Make the handler return `Json(TheStruct { .. })`. Leave the route's path, status codes and
   error bodies alone.
6. `make api-types`, then `cargo run -p ps5upload-apidoc` in `engine/`.
7. In the client, replace the hand-written interface with the generated type
   (`import type { TheStruct } from "./generated/engine"`). Where an older engine may leave a field
   out, keep reading it defensively (`Partial<...>`, or an `Omit` with that field optional): a
   browser can be talking to an engine of another version.

Do not change the transports while moving a route (the desktop commands in
`client/src-tauri/src/commands/`, `client/src/lib/browserInvoke.ts`): they pass the same JSON either
way.

## Error codes

`ApiError` is `{ error, code, detail? }`, with `code` one of `ApiErrorCode` (a stable snake_case
enum; a value is never renamed or reused). `api_types::payload_error(status, &e)` answers a route's
error as `{ error }` exactly as before, with `code` added when the error is a helper refusal
(`MgmtError`). The routes that use it so far: `GET /api/ps5/list-dir`, `GET /api/ps5/volumes`,
`POST /api/ps5/fs/mkdir`, `/fs/chmod`, `/fs/delete`.

The body keeps to exactly `error` and `code` on purpose: the desktop commands and the browser shim
read such a body as its `error` text, the same as `{ error }`. A body with any other key reaches the
renderer as raw JSON, so `detail` is not sent until those readers learn it.

In the client, `humanizeApiError` (`client/src/lib/humanizeError.ts`) words an error by its code
first and falls back to the text rules. To move another route's errors over: call `payload_error`
in its error arm (only where the body was `{ error }` with no `code` already: some routes send a
numeric `code`), add a test of the body, and pass the code to `humanizeApiError` where the client
reads that route's body.

## Next routes

In order of use, all `json!` today:

* `GET /api/jobs`, `GET /api/jobs/{id}`: the transfer screens poll them.
* `GET /api/ps5/status`: the connection dot. Its error body (`status_failure_body`) is the
  next one for `ApiError` (it has `reason` already; the desktop probe reads its keys, see
  `statusFailureText` in browserInvoke.ts and `status_failure` in probes.rs).
* `GET /api/activity`: the background watcher.
* `GET /api/ps5/connect-timings`, `GET /api/ps5/link-history`.
* `POST /api/ps5/fs/move`, `/fs/copy`, `/fs/unpack`, `/fs/extract`: the same `payload_error`
  change as the routes above.
* `GET /api/ps5/hw/info`, `/hw/temps`, `/hw/storage`.

`DirListing` and `VolumeList` (list-dir, volumes) are already structs, in `ps5upload-core`; they
need the same `cfg_attr` derive there (and ts-rs as that crate's dev-dependency) to be generated.
