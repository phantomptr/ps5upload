// Generated from engine/crates/ps5upload-engine/src/api_types.rs by ts-rs. Do not edit:
// change the Rust type, then run `make api-types`. See engine/crates/ps5upload-engine/API-TYPES.md.

export type EngineVersion = { caps: EngineCaps, 
/**
 * `PS5_ADDR`, when the operator set one: the web UI lists it for a first browser, so the
 * console the setup named is not typed in again.
 */
default_console: string | null, 
/**
 * The web UI over HTTPS (https_serve.rs): its port and the certificate's SHA-256, for the
 * "Open the secure version" link and Settings. `null` when it is off.
 */
https: HttpsInfo | null, 
/**
 * It runs in a container (Docker), so it does not see this computer's files: the desktop app
 * does not take such an engine on its own port for its own.
 */
in_container: boolean, version: string, };

export type EngineCaps = { 
/**
 * `POST /api/payload/send` takes `console_path`, a payload stored on the PS5 (#900); the
 * playlists offer "Add from the PS5…" only then.
 */
payload_console_path: boolean, 
/**
 * Desktop only (UnRAR is a helper program, which neither phone app has): the client hides
 * the .rar option when this is false.
 */
rar: boolean, };

export type HttpsInfo = { 
/**
 * The names and addresses the certificate covers.
 */
names: Array<string>, port: number, 
/**
 * SHA-256 of the certificate, `AB:CD:...`, as browsers show it.
 */
sha256: string, };

export type EngineUpdateCheck = { available: boolean, current: string, 
/**
 * The engine runs in a container: the page shows the `docker compose pull` way to update.
 */
docker: boolean, 
/**
 * Why the release list could not be read. Only then; `latest` and `notes` are absent.
 */
error?: string, 
/**
 * Who plays through Play Together now: updating ends their game. Read fresh on each call.
 */
friends_playing: Array<FriendsPlaying>, latest?: string, notes?: string, };

export type FriendsPlaying = { console: string, friends: Array<string>, };

export type ArtworkCacheStats = { bytes: number, files: number, };

export type ArtworkCacheCleared = { freed_bytes: number, 
/**
 * Always `true`.
 */
ok: boolean, };

export type ApiError = { code: ApiErrorCode, 
/**
 * More about it, for a log or a report. Not sent by any route yet: the desktop app's
 * commands read a body with keys other than `error` and `code` as raw JSON, so a route
 * that adds it must check those first.
 */
detail?: string, 
/**
 * The message, as the route always sent it.
 */
error: string, };

export type ApiErrorCode = "payload_rejected" | "helper_not_ava1" | "not_paired" | "console_rest_mode" | "ava1_unreachable";

export type HubStatus = { 
/**
 * Whose side an `unreachable` is on, when the engine could tell.
 */
cause: HubCause | null, 
/**
 * When this was learnt (Unix ms).
 */
checked_at: number, 
/**
 * A few plain characters for a bug report: `update_app`, `http 503`, the connect error.
 */
detail: string | null, 
/**
 * The round trip of the probe's last ask (only when `online` and probed).
 */
ms: number | null, state: HubState, 
/**
 * The hub's address (`wss://…/ws`).
 */
url: string, 
/**
 * Learnt by the probe, or by a live connection to the hub (an invite, the Rooms list).
 */
via: HubVia, };

export type HubState = "online" | "unreachable" | "update";

export type HubCause = "internet" | "server";

export type HubVia = "probe" | "live";
