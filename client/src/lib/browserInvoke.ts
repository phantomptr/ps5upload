/**
 * Browser transport shim: translates Tauri `invoke(cmd, args)` calls into
 * `fetch()` requests against the ps5upload engine.
 *
 * This file is the sole place that knows the mapping from Tauri command name
 * → HTTP method + path + body. The authoritative spec for each mapping is the
 * corresponding `#[tauri::command]` in `client/src-tauri/src/commands/`:
 *   - `ps5_engine.rs`  — most commands (HTTP proxies to engine routes)
 *   - `probes.rs`      — `payload_check`
 *
 * Commands that are native-only (local filesystem, host temp-zip, OS APIs)
 * throw `BrowserUnsupportedError` so callers fail loudly in dev rather than
 * silently doing nothing. Hiding those buttons in the browser is up to the call
 * sites (`isTauriEnv()`), and nothing enforces it: the coverage test only checks
 * this map's names against the commands.
 */

import { resumeForget, resumeLookup, resumeRemember, type ResumeKey } from "./resumeTxidBrowser";
import { trStatic } from "./trStatic";
import { engineRequest } from "./engineUnreachable";
import { getEngineUrl } from "../state/engine";
import { consoleAddr } from "./addr";
import { WORDED_ERROR_CODES } from "./payloadErrors";

/** The status probe's HTTP timeout (probes.rs `STATUS_HTTP_TIMEOUT` says the same). */
const STATUS_HTTP_TIMEOUT_MS = 8_000;

// ── Error types ──────────────────────────────────────────────────────────────

/** Thrown by `browserInvoke` for commands that require the Tauri desktop
 *  client and have no browser/HTTP equivalent. Callers that might reach these
 *  paths in non-Tauri builds should guard with `isTauriEnv()`. */
export class BrowserUnsupportedError extends Error {
  readonly cmd: string;
  constructor(cmd: string) {
    // Reaches people, and their bug reports: this is for them, not for whoever wrote the call.
    // The command's name is on the error for a developer.
    super(trStatic("browser_unsupported", "This needs the desktop app. It does not work in the browser."));
    this.name = "BrowserUnsupportedError";
    this.cmd = cmd;
  }
}

// ── URL helpers ───────────────────────────────────────────────────────────────

/**
 * Percent-encode a string matching the Rust engine's own `urlencoding()`:
 * only ASCII alphanumeric and `-_.~` are left bare; everything else becomes
 * `%XX`.  `encodeURIComponent` is close but leaves `!'()*` unencoded — strip
 * those too so embedded `!` in PS5 paths don't corrupt query strings.
 */
function uenc(s: string): string {
  return encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * Request body for `ps5_time_sync`, mapping the TS callers' camelCase
 * arguments onto the engine's snake_case route.
 *
 * Exported so the mapping is unit-testable: this request sets a games
 * console's system clock, and a key lost in translation does not throw
 * — it quietly changes the time that gets written. `target_unix_seconds`
 * is omitted entirely for an NTP sync rather than sent as 0, which the
 * engine would read as 1970.
 */
export function timeSyncBody(
  args: Record<string, unknown>,
): Record<string, unknown> {
  const useNtp = args["useNtp"] === true;
  const body: Record<string, unknown> = {
    addr: args["addr"],
    use_ntp: useNtp,
  };
  if (useNtp) {
    if (args["ntpServer"] != null) body["ntp_server"] = args["ntpServer"];
  } else {
    body["target_unix_seconds"] = args["targetUnixSeconds"];
  }
  return body;
}

/**
 * `reason`, `power` and `helper_too_old` from a failed status probe's body
 * (`{ error, reason, power, helper_too_old }`), the fields probes.rs passes through for
 * `payload_check`. Only string values (and `helper_too_old` only when `true`); nothing for an
 * older engine or a body that is not JSON.
 */
export function statusFailureFields(body: string): {
  reason?: string;
  power?: string;
  loader?: string;
  helper_too_old?: true;
  helper_alive?: true;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null) return {};
  const o = parsed as Record<string, unknown>;
  const out: { reason?: string; power?: string; loader?: string; helper_too_old?: true; helper_alive?: true } = {};
  if (typeof o["reason"] === "string") out.reason = o["reason"];
  if (typeof o["power"] === "string") out.power = o["power"];
  if (typeof o["loader"] === "string") out.loader = o["loader"];
  if (o["helper_too_old"] === true) out.helper_too_old = true;
  if (o["helper_alive"] === true) out.helper_alive = true;
  return out;
}

/**
 * The text of a status failure. The engine sends what used to be a plain-text refusal as
 * `{ error, code }`; that reads as its text, as before. Any other body stays raw: the callers
 * match tokens in it.
 */
export function statusFailureText(body: string): string {
  try {
    const o = JSON.parse(body) as Record<string, unknown>;
    if (
      o &&
      typeof o["error"] === "string" &&
      typeof o["code"] === "string" &&
      Object.keys(o).length === 2
    ) {
      return o["error"];
    }
  } catch {
    /* not JSON: the text itself */
  }
  return body.trim();
}

/** Build a path + optional `?addr=` query, matching the Rust `addr_url()`. */
function addrUrl(path: string, addr?: string | null): string {
  return addr && addr.length > 0 ? `${path}?addr=${uenc(addr)}` : path;
}

/**
 * Build `path?k=v&…` using the engine's own encoding, skipping params that
 * are null/undefined/empty-string.
 *
 * This mirrors the `let mut params = Vec::new(); … params.join("&")` shape
 * the Rust commands in `ps5_engine.rs` use, so both transports produce
 * byte-identical URLs. Numeric `0` and boolean `false` are NOT skipped —
 * `since_seq=0` is a meaningful cursor, and dropping it would silently
 * replay the whole notification backlog.
 */
function qs(
  path: string,
  params: Record<string, string | number | boolean | null | undefined>,
): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(params)) {
    if (v === null || v === undefined || v === "") continue;
    parts.push(`${k}=${uenc(String(v))}`);
  }
  return parts.length > 0 ? `${path}?${parts.join("&")}` : path;
}

// ── Fetch helpers ─────────────────────────────────────────────────────────────

const TIMEOUT_STANDARD = 60_000; // 60 s — matches Rust http_client
const TIMEOUT_LONG = 3_600_000; // 1 h  — matches Rust http_client_long

async function extractEngineError(r: Response): Promise<string> {
  // One read: a body can only be consumed once, so parse the text rather than r.json().
  const text = await r.text().catch(() => "");
  try {
    const j = JSON.parse(text) as Record<string, unknown>;
    if (j && typeof j["error"] === "string") {
      // A code the app words itself goes in front, as it does through a desktop command.
      const code = j["code"];
      return typeof code === "string" && WORDED_ERROR_CODES.has(code)
        ? `${code}: ${j["error"] as string}`
        : (j["error"] as string);
    }
  } catch {
    /* plain text: a JSON extractor's rejection, or a reverse proxy's message */
  }
  return text.trim() || `engine HTTP ${r.status}`;
}

/**
 * The engine's payload send reply as the desktop `payload_send` command answers it
 * (`engine_send_reply` in src-tauri `commands/probes.rs`): a refusal (409) is
 * `{ok:false, refused, forceable, retry_after_ms}`, which `payloadSend` turns into the
 * worded refusal and its "Send anyway", not a thrown bare code.
 */
export function payloadSendReply(code: number, body: string): Record<string, unknown> {
  let v: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === "object") v = parsed as Record<string, unknown>;
  } catch {
    /* not JSON: a proxy's page, worded below */
  }
  const text = (k: string) => (typeof v[k] === "string" ? (v[k] as string) : undefined);
  if (code >= 200 && code < 300) {
    return {
      ok: true,
      status: text("status") ?? "",
      bytes: v["bytes"] ?? null,
      via_payload_manager: v["via_payload_manager"] === true,
    };
  }
  if (code === 409) {
    const refused = text("refused") ?? text("error") ?? "loader_busy";
    return {
      ok: false,
      status: text("message") ?? refused,
      refused,
      forceable: v["forceable"] === true,
      retry_after_ms: v["retry_after_ms"] ?? null,
    };
  }
  const status =
    text("error") ?? text("status") ?? (body.trim() ? body.trim() : `engine returned HTTP ${code}`);
  return { ok: false, status };
}

async function getJson<T>(path: string): Promise<T> {
  const url = `${getEngineUrl()}${path}`;
  const r = await engineRequest(fetch(url, { signal: AbortSignal.timeout(TIMEOUT_STANDARD) }));
  if (!r.ok) throw new Error(await extractEngineError(r));
  return r.json() as Promise<T>;
}

async function postJson<T>(
  path: string,
  body: unknown,
  long = false,
): Promise<T> {
  const url = `${getEngineUrl()}${path}`;
  const r = await engineRequest(fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(long ? TIMEOUT_LONG : TIMEOUT_STANDARD),
  }));
  if (!r.ok) throw new Error(await extractEngineError(r));
  return r.json() as Promise<T>;
}

// ── SSE (streaming archive inspect) ──────────────────────────────────────────

/** Matches `INSPECT_IDLE_TIMEOUT_SECS` in `commands/ps5_engine.rs`. A slow
 *  network mount or a spun-down USB HDD can go quiet for a long time between
 *  events; only a truly wedged engine should trip this. */
const INSPECT_IDLE_TIMEOUT_MS = 30_000;

/** The shape `api/ps5.ts` hands us for progress. In Tauri this is a real
 *  `Channel`; in the browser we only ever touch `.onmessage`, so we accept
 *  any object carrying one. */
type ProgressChannel = { onmessage?: (p: unknown) => void };

/**
 * Consume the engine's `text/event-stream` inspect endpoints, forwarding
 * `progress` events to `channel.onmessage` and resolving with the `done`
 * payload — the browser-side twin of `post_sse_inspect_with_watchdog()`.
 *
 * The idle watchdog is the reason this can't just be an `EventSource`:
 * these endpoints are POSTs with a JSON body, and `EventSource` can only
 * issue bodyless GETs. Progress delivery is fire-and-forget to match the
 * Rust side — a throwing callback (e.g. an unmounted component) must not
 * abort an inspect that is otherwise succeeding.
 */
async function postSseInspect<T>(
  path: string,
  body: unknown,
  channel: ProgressChannel | undefined,
): Promise<T> {
  const r = await fetch(`${getEngineUrl()}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify(body),
  });
  // A non-200 means the engine rejected the request shape outright; stream
  // errors arrive as a final `event: error` on an otherwise-200 response.
  if (!r.ok) throw new Error(await extractEngineError(r));
  if (!r.body) throw new Error("engine returned no SSE body");

  const reader = r.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const idle = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `engine stopped responding (no SSE event for ${INSPECT_IDLE_TIMEOUT_MS / 1000}s)`,
              ),
            ),
          INSPECT_IDLE_TIMEOUT_MS,
        );
      });
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await Promise.race([reader.read(), idle]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      if (chunk.done) {
        throw new Error(
          "engine closed the inspect stream before sending a done/error event",
        );
      }
      buf += decoder.decode(chunk.value, { stream: true });

      for (;;) {
        const m = /\r?\n\r?\n/.exec(buf);
        if (!m) break;
        const block = buf.slice(0, m.index);
        buf = buf.slice(m.index + m[0].length);
        const ev = parseSseBlock(block);
        if (!ev) continue;
        if (ev.event === "progress") {
          try {
            channel?.onmessage?.(JSON.parse(ev.data));
          } catch {
            /* fire-and-forget, exactly like the Rust Channel::send */
          }
        } else if (ev.event === "done") {
          return JSON.parse(ev.data) as T;
        } else if (ev.event === "error") {
          let msg = ev.data;
          try {
            const j = JSON.parse(ev.data) as Record<string, unknown>;
            if (typeof j["error"] === "string") msg = j["error"] as string;
          } catch {
            /* fall back to the raw data */
          }
          throw new Error(`engine reported: ${msg}`);
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/** Parse one SSE block into `{ event, data }`, mirroring the Rust
 *  `parse_sse_block()` — multi-line `data:` fields join with newlines and
 *  comment lines (`:`) are skipped. Exported for unit tests. */
export function parseSseBlock(
  block: string,
): { event?: string; data: string } | null {
  let event: string | undefined;
  const data: string[] = [];
  for (const raw of block.split("\n")) {
    const line = raw.replace(/\r+$/, "");
    if (line === "" || line.startsWith(":")) continue;
    if (line.startsWith("event:")) event = line.slice(6).replace(/^ +/, "");
    else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ +/, ""));
  }
  if (event === undefined && data.length === 0) return null;
  return { event, data: data.join("\n") };
}

// ── Dispatch ──────────────────────────────────────────────────────────────────

type AnyArgs = Record<string, any>;

/**
 * Translate a Tauri command name + args into a `fetch()` against the engine.
 * Called by `invokeLogged.ts` when `!isTauriEnv()`.
 *
 * Arg shapes follow the Tauri 2 IPC convention:
 *   - Scalar params: camelCase keys in the args object
 *     (Tauri 2 converts `job_id` → `jobId` on the TS side).
 *   - Struct params (`req: FooReq`): nested as `{ req: { snake_case_fields } }`
 *     (serde default naming is preserved inside the struct).
 */
export async function browserInvoke<T>(
  cmd: string,
  args: AnyArgs = {},
): Promise<T> {
  switch (cmd) {
    // ── PS5 filesystem ──────────────────────────────────────────────────────

    case "ps5_volumes":
      return getJson<T>(addrUrl("/api/ps5/volumes", args["addr"]));

    case "ps5_list_dir": {
      const { addr, path, offset, limit } = args as {
        addr?: string | null;
        path: string;
        offset?: number;
        limit?: number;
      };
      let url = addrUrl("/api/ps5/list-dir", addr);
      url += `${url.includes("?") ? "&" : "?"}path=${uenc(path)}`;
      if (offset !== undefined) url += `&offset=${offset}`;
      if (limit !== undefined) url += `&limit=${limit}`;
      return getJson<T>(url);
    }

    case "ps5_disk_usage_start": {
      const { addr, path } = args as { addr?: string | null; path: string };
      return postJson<T>("/api/ps5/disk-usage", { addr: addr ?? null, path });
    }

    case "ps5_disk_usage_status":
      return getJson<T>(`/api/ps5/disk-usage/${uenc(String(args["id"]))}`);

    case "ps5_disk_usage_cancel":
      return postJson<T>(
        `/api/ps5/disk-usage/${uenc(String(args["id"]))}/cancel`,
        {},
      );

    case "ps5_fs_delete": {
      const { addr, path, op_id } = args["req"] as {
        addr?: string | null;
        path: string;
        op_id?: number;
      };
      return postJson<T>(
        "/api/ps5/fs/delete",
        { addr, path, op_id: op_id ?? 0 },
        /*long=*/ true,
      );
    }

    case "ps5_fs_move": {
      const { addr, from, to, op_id, overwrite } = args["req"] as {
        addr?: string | null;
        from: string;
        to: string;
        op_id?: number;
        overwrite?: boolean;
      };
      return postJson<T>(
        "/api/ps5/fs/move",
        { addr, from, to, op_id: op_id ?? 0, overwrite: overwrite ?? false },
        /*long=*/ true,
      );
    }

    case "ps5_fs_copy": {
      const { addr, from, to, op_id, overwrite } = args["req"] as {
        addr?: string | null;
        from: string;
        to: string;
        op_id?: number;
        overwrite?: boolean;
      };
      return postJson<T>(
        "/api/ps5/fs/copy",
        { addr, from, to, op_id: op_id ?? 0, overwrite: overwrite ?? false },
        /*long=*/ true,
      );
    }

    case "ps5_fs_op_status": {
      const { addr, op_id } = args["req"] as {
        addr?: string | null;
        op_id: number;
      };
      let url = `/api/ps5/fs/op-status?op_id=${op_id}`;
      if (addr) url += `&addr=${uenc(addr)}`;
      return getJson<T>(url);
    }

    case "ps5_fs_op_cancel": {
      const { addr, op_id } = args["req"] as {
        addr?: string | null;
        op_id: number;
      };
      return postJson<T>("/api/ps5/fs/op-cancel", { addr, op_id });
    }

    case "ps5_fs_mkdir": {
      const { addr, path } = args["req"] as {
        addr?: string | null;
        path: string;
      };
      return postJson<T>("/api/ps5/fs/mkdir", { addr, path });
    }

    case "ps5_fs_chmod": {
      const { addr, path, mode, recursive } = args["req"] as {
        addr?: string | null;
        path: string;
        mode: string;
        recursive?: boolean;
      };
      // Long, as the desktop proxy: a recursive chmod runs for up to 10 minutes.
      return postJson<T>(
        "/api/ps5/fs/chmod",
        { addr, path, mode, recursive: recursive ?? false },
        /*long=*/ true,
      );
    }

    case "ps5_fs_mount": {
      const { addr, image_path, mount_name, mount_point, read_only } = args[
        "req"
      ] as {
        addr?: string | null;
        image_path: string;
        mount_name?: string | null;
        mount_point?: string | null;
        read_only?: boolean | null;
      };
      return postJson<T>("/api/ps5/fs/mount", {
        addr,
        image_path,
        mount_name,
        mount_point,
        read_only,
      });
    }

    case "ps5_fs_unmount": {
      const { addr, mount_point } = args["req"] as {
        addr?: string | null;
        mount_point: string;
      };
      return postJson<T>("/api/ps5/fs/unmount", { addr, mount_point });
    }

    // ── PS5 apps ────────────────────────────────────────────────────────────

    case "ps5_apps_installed":
      return getJson<T>(addrUrl("/api/ps5/apps/installed", args["addr"]));

    case "ps5_readiness":
      return getJson<T>(addrUrl("/api/ps5/readiness", args["addr"]));

    case "ps5_app_launch": {
      const { addr, title_id } = args["req"] as {
        addr?: string | null;
        title_id: string;
      };
      return postJson<T>("/api/ps5/app/launch", { addr, title_id }, /*long=*/ true);
    }

    case "ps5_app_register": {
      const { addr, src_path, patch_drm_type } = args["req"] as {
        addr?: string | null;
        src_path: string;
        patch_drm_type?: boolean | null;
      };
      return postJson<T>(
        "/api/ps5/app/register",
        { addr, src_path, patch_drm_type },
        /*long=*/ true,
      );
    }

    // Restore to home screen (#961): the same routes the desktop command calls.
    case "ps5_app_restore": {
      const op = args["op"] as string;
      const req = args["req"] as {
        addr: string;
        title_id?: string | null;
        title_ids?: string[] | null;
        rollback?: boolean;
        install_ended?: boolean;
        clear?: boolean;
      };
      const q = `?addr=${uenc(req.addr)}${req.title_id ? `&title_id=${uenc(req.title_id)}` : ""}`;
      switch (op) {
        case "check":
          return getJson<T>(`/api/ps5/app/restore/check${q}`);
        case "candidates":
          return getJson<T>(`/api/ps5/app/restore/candidates${q}`);
        case "status":
          return getJson<T>(`/api/ps5/app/restore/status${q}`);
        case "start":
          return postJson<T>(
            "/api/ps5/app/restore",
            { addr: req.addr, title_id: req.title_id ?? null, title_ids: req.title_ids ?? null },
            /*long=*/ true,
          );
        case "finish":
          // Long: a clear runs Sony's uninstall and waits for it to remove the console's copy.
          return postJson<T>(
            "/api/ps5/app/restore/finish",
            {
              addr: req.addr,
              title_id: req.title_id,
              rollback: req.rollback === true,
              install_ended: req.install_ended === true,
              clear: req.clear === true,
            },
            /*long=*/ true,
          );
        default:
          throw new Error(`unknown restore step ${op}`);
      }
    }

    case "ps5_app_unregister": {
      // registration_only as the desktop command forwards it: without it the engine runs a
      // full uninstall, and a console-installed game sharing the title id is not protected.
      const { addr, title_id, registration_only } = args["req"] as {
        addr?: string | null;
        title_id: string;
        registration_only?: boolean;
      };
      return postJson<T>(
        "/api/ps5/app/unregister",
        { addr, title_id, registration_only: registration_only === true },
        /*long=*/ true,
      );
    }

    // ── Hardware monitoring ─────────────────────────────────────────────────

    case "ps5_hw_info":
      return getJson<T>(addrUrl("/api/ps5/hw/info", args["addr"]));

    case "ps5_hw_temps": {
      const { addr, extended, clocks } = args as {
        addr?: string | null;
        extended?: boolean | null;
        clocks?: boolean | null;
      };
      let url = addrUrl("/api/ps5/hw/temps", addr);
      if (extended) url += `${url.includes("?") ? "&" : "?"}extended=1`;
      if (clocks) url += `${url.includes("?") ? "&" : "?"}clocks=1`;
      return getJson<T>(url);
    }

    case "ps5_hw_power":
      return getJson<T>(addrUrl("/api/ps5/hw/power", args["addr"]));

    case "ps5_hw_storage":
      return getJson<T>(addrUrl("/api/ps5/hw/storage", args["addr"]));

    // The disc drive, the beeper and the front light: one engine route, one action each.
    case "peripheral_eject":
      return postJson<T>("/api/ps5/peripheral", { addr: args["addr"], action: "eject_disc" });
    case "peripheral_bd_off":
      return postJson<T>("/api/ps5/peripheral", { addr: args["addr"], action: "bd_power_off" });
    case "peripheral_bd_on":
      return postJson<T>("/api/ps5/peripheral", { addr: args["addr"], action: "bd_power_on" });
    case "peripheral_beep":
      return postJson<T>("/api/ps5/peripheral", {
        addr: args["addr"],
        action: "beep",
        port: args["pattern"],
      });
    case "peripheral_led_off":
      return postJson<T>("/api/ps5/peripheral", { addr: args["addr"], action: "led_off" });
    case "peripheral_led_dim":
      return postJson<T>("/api/ps5/peripheral", {
        addr: args["addr"],
        action: "led_dim",
        port: args["level"],
      });

    case "ps5_hw_set_fan_threshold":
      // TS caller: { addr, thresholdC } — engine body uses threshold_c
      return postJson<T>("/api/ps5/hw/fan-threshold", {
        addr: args["addr"],
        threshold_c: args["thresholdC"],
      });

    // ── Syslog + time ───────────────────────────────────────────────────────

    // Reads a console file for the bug-report collector. Without this the
    // browser build silently collected NO on-console logs: the collector
    // (correctly) treats a per-file read failure as "file absent", so the
    // missing route looked like an empty console rather than an error.
    case "fs_read_preview":
      return postJson<T>("/api/ps5/fs/read-preview", {
        addr: args["addr"],
        path: args["path"],
        max_bytes: args["maxBytes"] ?? args["max_bytes"],
        offset: args["offset"] ?? undefined,
      });

    // App lifecycle (suspend / resume / kill / list). Without these the
    // browser build could not close a running game at all — the desktop app
    // reaches them through Tauri commands that call core directly, with no
    // HTTP route behind them.
    case "app_suspend":
    case "app_resume":
    case "app_kill":
    case "app_list_running": {
      const action =
        cmd === "app_suspend"
          ? "suspend"
          : cmd === "app_resume"
            ? "resume"
            : cmd === "app_kill"
              ? "kill"
              : "list";
      return postJson<T>("/api/ps5/app/lifecycle", {
        addr: args["addr"],
        action,
        app_id: args["appId"] ?? args["app_id"] ?? 0,
      });
    }

    // Console diagnostics used by the bug-report collector. Without these
    // a web-generated report silently carried no kernel log, no network
    // interfaces and no process list — the collector treats an unsupported
    // command as "nothing to collect", so the gap looked like a quiet
    // console rather than a broken route.
    case "klog_chunk": {
      let url = addrUrl("/api/ps5/klog", args["addr"]);
      const mb = args["maxBytes"] ?? args["max_bytes"];
      if (mb) url += `${url.includes("?") ? "&" : "?"}max_bytes=${mb}`;
      // The desktop command resolves to the log text itself, not an object.
      return getJson<{ text?: string }>(url).then(
        (r) => (r?.text ?? "") as unknown as T,
      );
    }

    case "net_interfaces_get":
      return getJson<T>(addrUrl("/api/ps5/net/interfaces", args["addr"]));

    case "proc_list_get":
      return getJson<T>(addrUrl("/api/ps5/proc/list", args["addr"]));

    case "remoteplay_status":
      return getJson<T>(addrUrl("/api/ps5/remoteplay/status", args["addr"]));

    case "remoteplay_cancel":
      // In the query like the desktop app: engines before the cancel fix read only that, and sent
      // a body-only addr to the default console instead.
      return postJson<T>(
        addrUrl("/api/ps5/remoteplay/cancel", args["addr"] as string | null),
        { addr: args["addr"] },
      );

    case "remoteplay_request": {
      // TS caller nests everything under `req`.
      const req = (args["req"] ?? {}) as Record<string, unknown>;
      return postJson<T>("/api/ps5/remoteplay/request", {
        addr: req["addr"] ?? args["addr"],
        manual_account_id: req["manual_account_id"] ?? null,
      });
    }

    case "ps5_focus":
      return getJson<T>(addrUrl("/api/ps5/focus", args["addr"]));

    // In the browser the direct <img> URL already works (same origin as the
    // engine), so these only exist to keep the code path uniform.
    case "ps5_app_icon_data":
    case "ps5_game_icon_data": {
      const base = addrUrl(
        cmd === "ps5_app_icon_data"
          ? "/api/ps5/app-icon"
          : "/api/ps5/game-icon",
        args["addr"],
      );
      const sep = base.includes("?") ? "&" : "?";
      const size = args["size"] ? `&size=${encodeURIComponent(String(args["size"]))}` : "";
      const q =
        (cmd === "ps5_app_icon_data"
          ? `title_id=${encodeURIComponent(String(args["titleId"] ?? ""))}`
          : `path=${encodeURIComponent(String(args["path"] ?? ""))}`) + size;
      // Through getEngineUrl like every other route: a bare "/api/…" misses
      // the PS5UPLOAD_BASE_URL prefix behind a reverse proxy (REVERSE_PROXY.md).
      const res = await fetch(`${getEngineUrl()}${base}${sep}${q}`);
      if (!res.ok) throw new Error(`icon HTTP ${res.status}`);
      const blob = await res.blob();
      return (await new Promise<string>((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve(String(fr.result));
        fr.onerror = () => reject(new Error("icon read failed"));
        fr.readAsDataURL(blob);
      })) as T;
    }

    case "resume_txid_lookup":
      return resumeLookup(args["req"] as ResumeKey) as T;
    case "resume_txid_remember":
      resumeRemember(args["req"] as ResumeKey & { tx_id_hex: string; mode?: string });
      return undefined as T;
    case "resume_txid_forget":
      resumeForget(args["req"] as ResumeKey);
      return undefined as T;

    // The console's own notification, over its management port: the engine sends it.
    case "toast_push":
      return postJson<T>("/api/ps5/toast", {
        addr: args["addr"],
        title: args["title"],
        subtitle: args["subtitle"] ?? null,
        icon: args["icon"] ?? null,
        action_url: args["actionUrl"] ?? null,
      });

    case "collection_cover_data": {
      const res = await fetch(
        `${getEngineUrl()}/api/collection/games/${encodeURIComponent(String(args["gameId"] ?? ""))}/cover${
          args["size"] ? `?size=${encodeURIComponent(String(args["size"]))}` : ""
        }`,
      );
      if (!res.ok) throw new Error(`cover HTTP ${res.status}`);
      const blob = await res.blob();
      return (await new Promise<string>((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve(String(fr.result));
        fr.onerror = () => reject(new Error("cover read failed"));
        fr.readAsDataURL(blob);
      })) as T;
    }

    case "cache_artwork_stats":
      return getJson<T>("/api/cache/artwork");

    case "cache_artwork_clear": {
      const res = await fetch(`${getEngineUrl()}/api/cache/artwork`, {
        method: "DELETE",
      });
      if (!res.ok) throw new Error(`cache clear HTTP ${res.status}`);
      return (await res.json()) as T;
    }

    case "ps5_appinfo_query": {
      const base = addrUrl("/api/ps5/appinfo", args["addr"]);
      const sep = base.includes("?") ? "&" : "?";
      const keys = String(args["keys"] ?? "");
      const q =
        // Tauri callers pass `titleId` (its camelCase convention); accept
        // the snake_case spelling too.
        `title_id=${encodeURIComponent(String(args["titleId"] ?? args["title_id"] ?? ""))}` +
        (keys ? `&keys=${encodeURIComponent(keys)}` : "");
      return getJson<T>(`${base}${sep}${q}`);
    }

    case "ps5_syslog_tail":
      return getJson<T>(addrUrl("/api/ps5/syslog/tail", args["addr"]));

    case "ps5_time_get":
      return getJson<T>(addrUrl("/api/ps5/time/get", args["addr"]));

    case "ps5_time_sync":
      return postJson<T>("/api/ps5/time/sync", timeSyncBody(args));

    // ── SMP meta ────────────────────────────────────────────────────────────

    case "ps5_smp_meta_control": {
      const body: Record<string, unknown> = { action: args["action"] };
      if (args["addr"] != null) body["addr"] = args["addr"];
      if (args["interval"] != null) body["interval"] = args["interval"];
      return postJson<T>("/api/ps5/smp-meta/control", body);
    }

    case "ps5_smp_meta_stats":
      return getJson<T>(addrUrl("/api/ps5/smp-meta/stats", args["addr"]));

    // ── Profile ─────────────────────────────────────────────────────────────

    case "profile_info":
      return getJson<T>(addrUrl("/api/profile/info", args["req"]?.addr));

    case "profile_avatar_current": {
      const { addr, uid } = args["req"] as {
        addr?: string | null;
        uid: number;
      };
      let url = `/api/profile/avatar/current?uid=${uid}`;
      if (addr)
        url = `/api/profile/avatar/current?addr=${uenc(addr)}&uid=${uid}`;
      return getJson<T>(url);
    }

    case "profile_set_username": {
      const { addr, slot, name } = args["req"] as {
        addr?: string | null;
        slot: number;
        name: string;
      };
      return postJson<T>("/api/profile/username", { addr, slot, name });
    }

    case "profile_rename_user": {
      const { addr, uid, name } = args["req"] as {
        addr?: string | null;
        uid: number;
        name: string;
      };
      return postJson<T>("/api/profile/local-username", { addr, uid, name });
    }

    case "profile_activate": {
      const { addr, slot, id, uid } = args["req"] as {
        addr?: string | null;
        slot: number;
        // "0x…" or decimal: a 64-bit id does not fit a JS number.
        id?: string | null;
        uid?: number | null;
      };
      return postJson<T>("/api/profile/activate", { addr, slot, id, uid });
    }

    case "profile_trophies_fix": {
      const { addr, uid, slot, dry_run } = args["req"] as {
        addr?: string | null;
        uid: number;
        slot?: number | null;
        dry_run?: boolean;
      };
      // Only an explicit false writes; the route's own default is a dry run.
      const dry = dry_run === false ? "false" : "true";
      return postJson<T>(`/api/profile/trophies/fix?dry_run=${dry}`, { addr, uid, slot });
    }

    case "profile_trophies_backups":
    case "profile_trophies_restore": {
      const { addr, uid, backup } = args["req"] as {
        addr?: string | null;
        uid: number;
        backup?: string | null;
      };
      const route = cmd.slice("profile_trophies_".length);
      return postJson<T>(`/api/profile/trophies/${route}`, { addr, uid, backup });
    }

    case "profile_np_state":
    case "profile_np_backup":
    case "profile_np_restore": {
      const { addr, slot, uid } = args["req"] as {
        addr?: string | null;
        slot?: number;
        uid?: number;
      };
      const route = cmd.slice("profile_np_".length);
      return postJson<T>(`/api/profile/np/${route}`, { addr, slot: slot ?? 0, uid: uid ?? 0 });
    }

    // ── Jobs ────────────────────────────────────────────────────────────────

    case "game_inspect": {
      return postJson<T>("/api/game/inspect", { path: args["path"] });
    }
    case "game_inspect_files": {
      const q = new URLSearchParams({ token: String(args["token"]) });
      return getJson<T>(`/api/game/inspect/files?${q}`);
    }
    case "game_inspect_image": {
      const q = new URLSearchParams({
        token: String(args["token"]),
        name: String(args["name"]),
      });
      const r = await fetch(`${getEngineUrl()}/api/game/inspect/image?${q}`, {
        signal: AbortSignal.timeout(TIMEOUT_STANDARD),
      });
      if (!r.ok) throw new Error(await extractEngineError(r));
      const bytes = new Uint8Array(await r.arrayBuffer());
      let bin = "";
      for (let i = 0; i < bytes.length; i += 0x8000) {
        bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      }
      return { base64: btoa(bin) } as T;
    }
    case "fpkg_inspect": {
      // TS caller: { source, outputDir, update, workDir }
      return postJson<T>("/api/fpkg/inspect", {
        source: args["source"],
        output_dir: args["outputDir"],
        work_dir: args["workDir"],
        update: args["update"],
      }, true);
    }
    case "fpkg_build": {
      return postJson<T>("/api/fpkg/build", {
        source: args["source"],
        output_dir: args["outputDir"],
        work_dir: args["workDir"],
        origin: args["origin"],
        resume_only: args["resumeOnly"],
        content_id: args["contentId"],
        name: args["name"],
        compression: args["compression"],
        firmware: args["firmware"],
        console_firmware: args["consoleFirmware"],
        language: args["language"],
        full_verify: args["fullVerify"] ?? false,
        keep_both: args["keepBoth"] ?? false,
        update: args["update"],
        unpack_packs: args["unpackPacks"] ?? false,
        add_ampr_emu: args["addAmprEmu"] ?? true,
        ampr_emu_build: args["amprEmuBuild"],
        leave_out_ampr_emu: args["leaveOutAmprEmu"] ?? false,
        remove_backport: args["removeBackport"] ?? false,
        ps4_whole_game: args["ps4WholeGame"] ?? false,
        // Absent unless languages were picked (#1221): the request is then as it always was.
        leave_out_languages: args["leaveOutLanguages"],
      }, true);
    }
    case "fpkg_languages": {
      // TS caller: { source, archivePassword }
      return postJson<T>("/api/fpkg/languages", {
        source: args["source"],
        archive_password: args["archivePassword"],
      }, true);
    }
    case "ps5_elfldr_health": {
      return getJson<T>(`/api/ps5/elfldr/health?host=${encodeURIComponent(String(args["host"] ?? ""))}`);
    }
    case "ps5_elfldr_ensure": {
      return postJson<T>("/api/ps5/elfldr/ensure", { host: args["host"], asked: args["asked"] === true });
    }
    case "ps5_payload_load_console": {
      return postJson<T>("/api/ps5/payload/load-console", { host: args["host"], path: args["path"] });
    }
    case "fpkg_estimate": {
      return postJson<T>("/api/fpkg/estimate", {
        source: args["source"],
        output_dir: args["outputDir"],
      }, true);
    }
    case "fpkg_delete": {
      return postJson<T>("/api/fpkg/delete", { path: args["path"] });
    }
    case "fpkg_finish": {
      return postJson<T>("/api/fpkg/finish", {
        path: args["path"],
        full_verify: args["fullVerify"] ?? false,
      });
    }
    case "fpkg_unchecked": {
      const dir = args["outputDir"];
      return getJson<T>(
        typeof dir === "string" && dir.trim() ? `/api/fpkg/unchecked?dir=${uenc(dir)}` : "/api/fpkg/unchecked",
      );
    }
    case "fpkg_zstd_runtime":
      return postJson<T>("/api/fpkg/zstd-runtime", { source: args["source"] });
    case "ps5_smp_emulator":
      return getJson<T>(addrUrl("/api/ps5/smp-emulator", args["addr"]));
    case "fpkg_ampr_emu": {
      return postJson<T>("/api/fpkg/ampr-emu", { source: args["source"], build: args["build"] });
    }
    case "fpkg_ampr_index": {
      return postJson<T>("/api/fpkg/ampr-index", { source: args["source"] });
    }
    case "fpkg_extract": {
      return postJson<T>("/api/fpkg/extract", {
        source: args["source"],
        output_dir: args["outputDir"],
        work_dir: args["workDir"],
        password: args["password"],
        // Deletes the archive as it unpacks: only ever set by a confirmed choice.
        ...(args["freeArchive"] === true ? { free_archive: true } : {}),
      });
    }
    case "fpkg_extract_free_check": {
      return postJson<T>("/api/fpkg/extract/free-check", {
        source: args["source"],
        output_dir: args["outputDir"],
        password: args["password"],
      });
    }
    case "fpkg_extract_cleanup": {
      return postJson<T>("/api/fpkg/extract/cleanup", {
        path: args["path"],
        ...(args["kept"] === true ? { kept: true } : {}),
      });
    }
    case "workshop_jobs": {
      return getJson<T>("/api/workshop/jobs");
    }
    case "exfat_build": {
      return postJson<T>("/api/exfat/build", {
        source: args["source"],
        output_dir: args["outputDir"],
        work_dir: args["workDir"],
        origin: args["origin"],
        resume_only: args["resumeOnly"],
        format: args["format"],
        compress: args["compress"] ?? false,
        ampr_lz4: args["amprLz4"],
        verify_chunk_kib: args["verifyChunkKib"],
        full_verify: args["fullVerify"] ?? false,
        name: args["name"],
        ffpfsc_level: args["ffpfscLevel"],
        edits: args["edits"] ?? [],
        keep_both: args["keepBoth"] ?? false,
        rebuild_ampr_index: args["rebuildAmprIndex"] ?? false,
        add_ampr_emu: args["addAmprEmu"] ?? true,
        ampr_zstd: args["amprZstd"],
        ampr_emu_build: args["amprEmuBuild"],
        destination: args["destination"],
        update: args["update"],
        remove_backport: args["removeBackport"] ?? false,
        delete_source: args["deleteSource"] ?? false,
        unpack_packs: args["unpackPacks"] ?? false,
        in_place: args["inPlace"] ?? false,
        archive_password: args["archivePassword"],
        leave_out_languages: args["leaveOutLanguages"],
      });
    }
    case "folder_build": {
      return postJson<T>("/api/folder/build", {
        source: args["source"],
        output_dir: args["outputDir"],
        work_dir: args["workDir"],
        origin: args["origin"],
        resume_only: args["resumeOnly"],
        name: args["name"],
        full_verify: args["fullVerify"] ?? false,
        entry: args["entry"],
        keep_both: args["keepBoth"] ?? false,
        ampr_zstd: args["amprZstd"],
        ampr_lz4: args["amprLz4"],
        update: args["update"],
        destination: args["destination"],
        remove_backport: args["removeBackport"] ?? false,
        delete_source: args["deleteSource"] ?? false,
        unpack_packs: args["unpackPacks"] ?? false,
        add_ampr_emu: args["addAmprEmu"] ?? true,
        ampr_emu_build: args["amprEmuBuild"],
        archive_password: args["archivePassword"],
        leave_out_languages: args["leaveOutLanguages"],
      });
    }
    case "image_edit_check": {
      return postJson<T>("/api/image/edit/check", {
        path: args["path"],
        edits: args["edits"] ?? [],
      });
    }
    case "image_browse": {
      return postJson<T>("/api/image/browse", {
        path: args["path"],
        dir: args["dir"],
      });
    }
    case "job_status": {
      // TS caller: { jobId } (Tauri 2 camelCases job_id → jobId)
      const jobId = args["jobId"] as string;
      return getJson<T>(`/api/jobs/${encodeURIComponent(jobId)}`);
    }

    case "job_cancel": {
      const jobId = args["jobId"] as string;
      return postJson<T>(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, {});
    }

    case "job_pause": {
      const jobId = args["jobId"] as string;
      return postJson<T>(`/api/jobs/${encodeURIComponent(jobId)}/pause`, {});
    }

    case "job_resume": {
      const jobId = args["jobId"] as string;
      return postJson<T>(`/api/jobs/${encodeURIComponent(jobId)}/resume`, {});
    }

    case "workshop_settings_get":
      return getJson<T>("/api/workshop/settings");

    case "workshop_settings_set":
      return postJson<T>("/api/workshop/settings", { gentle: args["gentle"] === true });

    // ── Engine logs ─────────────────────────────────────────────────────────

    case "engine_logs_tail":
      return getJson<T>(`/api/engine-logs?since=${args["since"] ?? 0}`);

    // ── Packages ────────────────────────────────────────────────────────────

    case "pkg_scan_external":
      return getJson<T>(
        qs("/api/ps5/pkg/scan-external", {
          addr: args["addr"] as string | undefined,
          for_title: args["forTitle"] as string | undefined,
        }),
      );

    case "pkg_metadata_console": {
      const { addr, path, size } = args as {
        addr?: string | null;
        path: string;
        size?: number | null;
      };
      let url = `/api/ps5/pkg/metadata?path=${uenc(path)}`;
      if (addr)
        url = `/api/ps5/pkg/metadata?addr=${uenc(addr)}&path=${uenc(path)}`;
      if (size && size > 0) url += `&size=${size}`;
      return getJson<T>(url);
    }

    // Identify a package behind a link before committing to the install.
    case "pkg_remote_probe":
      return postJson<T>("/api/pkg/remote/probe", {
        url: args["url"],
        insecure_tls: args["insecureTls"] ?? false,
      });

    // What a link actually serves (package / other file / not a download) and
    // download-only to a console folder (R4, #368).
    case "link_probe":
      return postJson<T>("/api/link/probe", {
        url: args["url"],
        insecure_tls: args["insecure_tls"] ?? args["insecureTls"] ?? false,
      });
    case "link_download":
      return postJson<T>("/api/link/download", args["req"], /*long=*/ true);

    // R6 (#370): the packages inside a RAR, and a package already on the console.
    case "rar_packages":
      return postJson<T>(
        "/api/rar/packages",
        {
          archive_path: args["req"]?.archive_path,
          password: args["req"]?.password,
        },
        /*long=*/ true,
      );
    case "pkg_console_probe":
      return postJson<T>("/api/pkg/console-probe", {
        host: args["host"],
        path: args["path"],
        parts: args["parts"] ?? false,
      });

    // Download-then-install: the engine pulls the package to ITS disk, which
    // for the browser build is the machine running the engine, not the one
    // running the browser. Same routes, so the mode works from the web UI.
    // (lib/linkDownload.ts starts one over HTTP in both builds.)
    case "pkg_remote_download_status":
      return getJson<T>(
        `/api/pkg/remote/download/status?id=${uenc(args["id"] as string)}`,
      );

    case "pkg_remote_download_cancel":
      return postJson<T>("/api/pkg/remote/download/cancel", {
        id: args["id"],
      });

    case "pkg_installed_inventory": {
      const addr = args["addr"] as string;
      const titleId = args["titleId"] as string;
      return getJson<T>(
        `/api/pkg/installed?addr=${uenc(addr)}&title_id=${uenc(titleId)}`,
      );
    }

    // "Do you already have this?" — answered by the engine, so the browser
    // build gets the same verdict as the desktop one.
    case "pkg_install_preflight":
      return getJson<T>(
        `/api/pkg/install/preflight?addr=${uenc(args["addr"] as string)}` +
          `&content_id=${uenc(args["contentId"] as string)}` +
          `&package_type=${uenc((args["packageType"] as string) ?? "")}` +
          `&expected_size=${(args["expectedSize"] as number) ?? 0}` +
          `&package_fingerprint=${uenc((args["packageFingerprint"] as string) ?? "")}`,
      );

    // Unified install (spec 2): one endpoint, per-job status, per-console history.
    case "pkg_install":
      return postJson<T>("/api/pkg/install", args["req"]);

    case "pkg_install_stop":
      return postJson<T>("/api/pkg/install/stop", { job: args["job"] });

    case "pkg_install_status_v2":
      return getJson<T>(
        `/api/pkg/install/status?job=${uenc(args["job"] as string)}`,
      );

    // Windows network fixes (F2.1): run by the engine, on the computer the console talks to.
    case "host_net_open_settings":
      return postJson<T>("/api/host-net/open-settings", {
        adapter: args["adapter"],
      });
    case "host_net_allow_firewall":
      return postJson<T>(
        "/api/host-net/allow-firewall",
        { profile: args["profile"], confirm: args["confirm"] },
        /*long=*/ true,
      );

    case "payload_restore":
      // Browser-only command (no Tauri twin): the desktop resolves its
      // bundled payload path and calls `payload_send`, which a browser
      // cannot do. Never long: a stuck restore must not hold the install
      // cascade's `finally` open for an hour.
      // The helper gate's options (engine helper_send.rs): an older engine ignores them.
      return postJson<T>("/api/pkg/payload-restore", {
        ps5_addr: args["ip"],
        mode: args["mode"] ?? undefined,
        force: args["force"] ?? undefined,
        replace: args["replace"] ?? undefined,
        app_version: args["appVersion"] ?? undefined,
      });

    // The helper this engine sends and its version (the browser has no bundled ELF of its own).
    case "payload_bundled_info":
      return getJson<T>("/api/payload/bundled");

    // Local .pkg header/split parse. Missing here meant the browser build
    // could not stream-install at all: installStream reads metadata through
    // this before it can open a serve-only session.
    case "pkg_metadata_split":
      return postJson<T>("/api/pkg/parse-split", { path: args["path"] });

    // ── Payload probe ────────────────────────────────────────────────────────

    case "payload_check": {
      // Rust probes.rs: GET /api/ps5/status?addr={ip}, wraps the
      // response as { ok, reachable, engine, status } or
      // { ok:false, reachable:false, engine, error }. Keep `engine` in step
      // with the Rust side: an engine that never answered is not evidence
      // about the console (see the 2026-09-14 post-mortem in probes.rs).
      const ip = args["ip"] as string;
      const addr = uenc(consoleAddr(ip));
      const url = `${getEngineUrl()}/api/ps5/status?addr=${addr}`;
      try {
        // Longer than the engine's own worst case (a new session, then the status call: about
        // 5 s), so a slow console is answered by the engine, never mistaken for no engine.
        const r = await engineRequest(fetch(url, { signal: AbortSignal.timeout(STATUS_HTTP_TIMEOUT_MS) }));
        if (r.ok) {
          const status = (await r.json()) as unknown;
          return { ok: true, reachable: true, engine: true, status } as unknown as T;
        }
        const body = await r.text().catch(() => "");
        return {
          ok: false,
          reachable: false,
          engine: true,
          error: statusFailureText(body) || `engine HTTP ${r.status}`,
          // The engine's `{ error, reason, power, helper_too_old }`: passed through like
          // probes.rs does.
          ...statusFailureFields(body),
        } as unknown as T;
      } catch (e) {
        return {
          ok: false,
          reachable: false,
          engine: false,
          error: e instanceof Error ? e.message : String(e),
        } as unknown as T;
      }
    }

    // ── Process manager ─────────────────────────────────────────────────────

    case "process_list_get":
      return getJson<T>(addrUrl("/api/ps5/process/list", args["addr"]));

    case "process_kill_pid": {
      const { addr, pid } = args as { addr?: string | null; pid: number };
      return postJson<T>("/api/ps5/process/kill", { addr, pid });
    }

    // ── Power control + telemetry ───────────────────────────────────────────

    case "power_reboot":
      return postJson<T>("/api/ps5/power/control", {
        addr: args["addr"],
        action: "reboot",
      });

    case "power_shutdown":
      return postJson<T>("/api/ps5/power/control", {
        addr: args["addr"],
        action: "shutdown",
      });

    case "power_standby":
      return postJson<T>("/api/ps5/power/control", {
        addr: args["addr"],
        action: "standby",
      });

    case "power_tick":
      return postJson<T>("/api/ps5/power/control", {
        addr: args["addr"],
        action: "tick",
      });

    case "ps5_helper_uninstall": {
      // Same answers as the stop, plus `paths` for an `in_use` refusal. The helper waits for the
      // home-screen tile to go (Sony calls), so this one is given longer.
      const r = await fetch(`${getEngineUrl()}/api/ps5/helper/uninstall`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          addr: args["addr"],
          keep_backups: args["keepBackups"],
          check: args["check"] ?? false,
        }),
        signal: AbortSignal.timeout(300_000),
      });
      const body = (await r.json().catch(() => ({}))) as {
        error?: string;
        reason?: string;
        paths?: string[];
      };
      if (r.ok) return body as T;
      if (body.reason)
        return {
          state: "refused",
          reason: body.reason,
          error: body.error ?? "",
          paths: body.paths ?? [],
        } as T;
      throw new Error(body.error || `engine HTTP ${r.status}`);
    }

    case "ps5_helper_stop": {
      // The engine's decided refusals (409 busy, 502 refused / still running) carry a
      // `reason`: they are an answer, like the desktop command returns them.
      const r = await fetch(`${getEngineUrl()}/api/ps5/helper/stop`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ addr: args["addr"] }),
        signal: AbortSignal.timeout(TIMEOUT_STANDARD),
      });
      const body = (await r.json().catch(() => ({}))) as {
        state?: string;
        error?: string;
        reason?: string;
      };
      if (r.ok) return body as T;
      if (body.reason)
        return {
          state: "refused",
          reason: body.reason,
          error: body.error ?? "",
        } as T;
      throw new Error(body.error || `engine HTTP ${r.status}`);
    }

    case "power_telemetry_get":
      return getJson<T>(addrUrl("/api/ps5/power/telemetry", args["addr"]));

    // ── Saves / screenshots / videos ────────────────────────────────────────

    case "saves_list": {
      // TS caller: { addr, userId } (Tauri 2 camelCases user_id → userId)
      const { addr, userId } = args as {
        addr?: string | null;
        userId?: number | null;
      };
      let url = addrUrl("/api/ps5/saves/list", addr);
      if (userId != null) {
        url += `${url.includes("?") ? "&" : "?"}user_id=${userId}`;
      }
      return getJson<T>(url);
    }

    case "screenshots_list":
      return getJson<T>(addrUrl("/api/ps5/screenshots/list", args["addr"]));

    case "videos_list":
      return getJson<T>(addrUrl("/api/ps5/videos/list", args["addr"]));

    // ── ShadowMount+ status ──────────────────────────────────────────────────

    case "smp_status":
      return getJson<T>(addrUrl("/api/ps5/smp/status", args["addr"]));

    case "smp_rescan":
      return postJson<T>(addrUrl("/api/ps5/smp/rescan", args["addr"]), {});

    case "kraken_remove":
      return postJson<T>("/api/ps5/kraken/remove", {
        addr: args["addr"],
        title_id: args["titleId"],
        path: args["path"],
      });

    // Small-file write. The desktop app has this as a Tauri command; without
    // the browser counterpart anything that writes a config file to the
    // console failed here — including handing a game to ShadowMount+, which
    // appends to its manual.lst.
    case "fs_write_bytes_run":
      return postJson<T>("/api/ps5/fs/write-bytes", {
        addr: args["addr"],
        path: args["path"],
        bytes_b64: args["bytesB64"],
        create_only: args["createOnly"] ?? false,
      });

    // ── ShadowMount+ edit sessions ──────────────────────────────────────────
    // The engine wraps these in `{ checkout: ... }` so the GET can express
    // "nothing is checked out" as a null field rather than a 404; unwrap here
    // so browser mode and Tauri mode hand the caller the same shape.

    case "smp_checkout_status":
      return getJson<{ checkout: T }>(
        addrUrl("/api/ps5/smp/checkout", args["addr"]),
      ).then((r) => r.checkout);

    case "smp_checkout_begin":
      return postJson<T>("/api/ps5/smp/checkout/begin", {
        addr: args["addr"],
        image_path: args["imagePath"],
        mount_point: args["mountPoint"],
        title_id: args["titleId"] ?? "",
      });

    case "smp_checkout_finish":
      return postJson<{ checkout: T }>("/api/ps5/smp/checkout/finish", {
        addr: args["addr"],
      }).then((r) => r.checkout);

    case "smp_image_rw_status":
      return getJson<{ session: T }>(
        addrUrl("/api/ps5/smp/image-rw", args["addr"]),
      ).then((r) => r.session);

    case "smp_image_rw_begin":
      return postJson<T>("/api/ps5/smp/image-rw/begin", {
        addr: args["addr"],
        title_id: args["titleId"],
      });

    case "smp_image_rw_finish":
      return postJson<T>("/api/ps5/smp/image-rw/finish", {
        addr: args["addr"],
      });

    // ── Local (engine host) filesystem browse ───────────────────────────────
    // Browser-mode counterpart to the Tauri file/folder dialog: browses the
    // ENGINE's own filesystem (e.g. a Docker container's mounted volumes),
    // backing the same in-app picker (LocalPathPicker) Android already uses.

    case "local_list_dir": {
      // The route sends the whole folder; a page is cut from it here, as the command does it.
      const all = await getJson<unknown[]>(
        `/api/local/list-dir?path=${uenc(args["path"] as string)}`,
      );
      if (args["sort"] === "newest") {
        // Folders first, then newest first, as the command does it; a route without times keeps its order.
        type E = { is_dir?: boolean; mtime?: number };
        all.sort((a, b) => Number(!!(b as E).is_dir) - Number(!!(a as E).is_dir) || ((b as E).mtime ?? 0) - ((a as E).mtime ?? 0));
      }
      if (args["limit"] == null) return all as T;
      const offset = Number(args["offset"] ?? 0);
      return all.slice(offset, offset + Number(args["limit"])) as T;
    }

    case "local_storage_roots":
      return getJson<T>("/api/local/storage-roots");

    case "storage_access_granted":
      // No scoped-storage concept in a browser — always granted, matching
      // the Tauri command's own non-Android ("desktop") behavior.
      return true as unknown as T;

    case "request_storage_access":
      // No permission to request in a browser — no-op, matching the Tauri
      // command's own non-Android behavior.
      return undefined as unknown as T;

    // ── Transfer jobs (Upload screen) ───────────────────────────────────────
    // These take a plain local path the ENGINE reads via std::fs — same
    // contract whether that's the Tauri desktop's bundled engine or a
    // Dockerized one. The TS wrapper's `req` already carries the exact
    // snake_case body the engine handler deserializes, so it's forwarded
    // verbatim (no field remapping, unlike some older hand-written cases).

    case "transfer_file":
      return postJson<T>("/api/transfer/file", args["req"], /*long=*/ true);

    case "transfer_dir":
      return postJson<T>("/api/transfer/dir", args["req"], /*long=*/ true);

    // The Files screen's multi-file upload: one job for the whole set (same body shape).
    case "transfer_file_list":
      return postJson<T>("/api/transfer/file-list", args["req"], /*long=*/ true);

    case "transfer_dir_reconcile":
      return postJson<T>(
        "/api/transfer/dir-reconcile",
        args["req"],
        /*long=*/ true,
      );

    // Host-filesystem helpers. The desktop app answers these in-process
    // via Tauri commands; in the browser the "host" is the engine's own
    // machine, which is exactly what the Upload screen browses there.
    // Without these, picking a folder threw BrowserUnsupportedError (#262).
    case "path_kind":
      return getJson<T>(`/api/local/path-kind?path=${uenc(args["path"] as string)}`);

    case "local_image_attach":
      return postJson<T>("/api/local/image/attach", { path: args["path"] });

    case "local_image_detach":
      return postJson<T>("/api/local/image/detach", { device: args["device"] });

    case "local_image_status":
      return getJson<T>("/api/local/image/status");

    case "activity_reset":
      return postJson<T>(
        addrUrl("/api/ps5/activity/reset", args["addr"] as string | null),
        {},
      );

    case "notif_clear":
      return postJson<T>(
        addrUrl("/api/ps5/notif/clear", args["addr"] as string | null),
        {},
      );

    case "health_scan":
      return getJson<T>(
        addrUrl("/api/ps5/health/scan", args["addr"] as string | null),
      );

    case "health_junk":
      return getJson<T>(
        addrUrl("/api/ps5/health/junk", args["addr"] as string | null),
      );

    case "health_fix":
      return postJson<T>("/api/ps5/health/fix", {
        addr: args["addr"],
        action: args["action"],
        paths: args["paths"],
      });

    case "speed_test_prepare":
      return postJson<T>("/api/speed-test/prepare", { size_mib: args["sizeMib"] ?? null });

    case "speed_test_cleanup":
      return postJson<T>("/api/speed-test/cleanup", {});

    case "remoteplay_readiness":
      return getJson<T>(
        addrUrl("/api/ps5/remoteplay/readiness", args["addr"] as string | null),
      );

    case "remoteplay_enable":
      return postJson<T>(
        addrUrl("/api/ps5/remoteplay/enable", args["addr"] as string | null),
        { scope: args["scope"] },
      );

    case "inspect_folder":
      return getJson<T>(
        `/api/local/inspect-folder?path=${uenc(args["path"] as string)}`,
      );

    // ── Cheats ───────────────────────────────────────────────────────────────
    // The whole Cheats screen used to be dead in a self-hosted browser
    // session: the engine served every one of these routes, but the shim
    // had no mapping so each button threw BrowserUnsupportedError (#300).

    case "cheats_list":
      return getJson<T>(
        qs("/api/ps5/cheats/list", { addr: args["req"]?.addr }),
      );

    case "cheats_get":
      return getJson<T>(
        qs("/api/ps5/cheats/get", {
          addr: args["req"]?.addr,
          title_id: args["req"]?.title_id,
        }),
      );

    case "cheats_delete":
      return postJson<T>("/api/ps5/cheats/delete", {
        addr: args["req"]?.addr,
        title_id: args["req"]?.title_id,
      });

    case "cheats_delete_file":
      return postJson<T>("/api/ps5/cheats/delete-file", {
        addr: args["req"]?.addr,
        title_id: args["req"]?.title_id,
        file: args["req"]?.file,
      });

    case "cheats_reload":
      return postJson<T>("/api/ps5/cheats/reload", {
        addr: args["req"]?.addr,
      });

    case "cheats_status":
      return getJson<T>(
        qs("/api/ps5/cheats/status", { addr: args["req"]?.addr }),
      );

    case "cheats_toggle":
      return postJson<T>("/api/ps5/cheats/toggle", {
        addr: args["req"]?.addr,
        title_id: args["req"]?.title_id,
        index: args["req"]?.index,
        on: args["req"]?.on,
      });

    case "cheats_engine_set":
      return postJson<T>("/api/ps5/cheats/engine-set", {
        addr: args["req"]?.addr,
        enabled: args["req"]?.enabled,
        code_cheats: args["req"]?.code_cheats,
      });

    case "cheats_repos_list":
      return getJson<T>("/api/ps5/cheats/repos/list");

    case "cheats_repos_search":
      return getJson<T>(
        qs("/api/ps5/cheats/repos/search", { query: args["req"]?.query, retry: args["req"]?.retry ? 1 : undefined }),
      );

    case "cheats_repos_download":
      return postJson<T>("/api/ps5/cheats/repos/download", {
        addr: args["req"]?.addr,
        repo_id: args["req"]?.repo_id,
        filename: args["req"]?.filename,
        title_id: args["req"]?.title_id,
      });

    // ── Activity / notifications / hardware ──────────────────────────────────

    case "activity_get":
      return getJson<T>(
        qs("/api/ps5/activity/get", { addr: args["req"]?.addr }),
      );

    case "activity_db_query":
      return getJson<T>(
        qs("/api/ps5/activity/db-query", {
          addr: args["req"]?.addr,
          query: args["req"]?.query,
        }),
      );

    case "notif_list":
      return getJson<T>(
        qs("/api/ps5/notif/list", {
          addr: args["req"]?.addr,
          since_seq: args["req"]?.since_seq ?? 0,
        }),
      );

    case "ps5_hw_drive_sensors":
      return getJson<T>(
        addrUrl("/api/ps5/hw/drive-sensors", args["addr"] as string | null),
      );

    // ── Firmware spoof / SDK changer ───────────────────────────────────

    case "fw_spoof_status":
      return getJson<T>(
        qs("/api/ps5/fw-spoof/status", { addr: args["req"]?.addr }),
      );

    case "sdk_scan":
      return getJson<T>(qs("/api/ps5/sdk/scan", { addr: args["req"]?.addr }));

    case "sdk_patch":
      return postJson<T>("/api/ps5/sdk/patch", {
        addr: args["req"]?.addr,
        title_id: args["req"]?.title_id,
        target_sdk: args["req"]?.target_sdk,
        // Must be forwarded: dropping it here would silently turn the
        // opt-in libc patch off for every web-UI user, which is the same
        // class of bug as the desktop-only calls that no-op in a browser.
        patch_libc: args["req"]?.patch_libc,
      });

    case "sdk_restore":
      return postJson<T>("/api/ps5/sdk/restore", {
        addr: args["req"]?.addr,
        title_id: args["req"]?.title_id,
      });

    // ── Users / backup ───────────────────────────────────────────────────────

    case "user_delete":
      return postJson<T>("/api/ps5/users/delete", {
        addr: args["req"]?.addr,
        uid: args["req"]?.uid,
        wipe_saves: args["req"]?.wipe_saves,
      });

    case "backup_list":
      return getJson<T>(
        qs("/api/ps5/backup/list", {
          addr: args["req"]?.addr,
          tag: args["req"]?.tag,
        }),
      );

    case "backup_snapshot":
      return postJson<T>(
        "/api/ps5/backup/snapshot",
        {
          addr: args["req"]?.addr,
          tag: args["req"]?.tag,
          path: args["req"]?.path,
        },
        /*long=*/ true,
      );

    case "backup_restore":
      return postJson<T>(
        "/api/ps5/backup/restore",
        {
          addr: args["req"]?.addr,
          tag: args["req"]?.tag,
          timestamp: args["req"]?.timestamp,
        },
        /*long=*/ true,
      );

    case "backup_delete":
      return postJson<T>(
        "/api/ps5/backup/delete",
        {
          addr: args["req"]?.addr,
          tag: args["req"]?.tag,
          timestamp: args["req"]?.timestamp,
        },
        /*long=*/ true,
      );

    // ── Package / archive inspection ─────────────────────────────────────────

    case "ffpkg_inspect":
      return postJson<T>("/api/ffpkg/inspect", { path: args["path"] });

    case "ffpkg_extract":
      return postJson<T>("/api/ffpkg/extract", {
        ffpkg_path: args["ffpkgPath"],
        inner_path: args["innerPath"],
        dest_dir: args["destDir"],
      });

    case "rar_inspect":
      return postJson<T>(
        "/api/rar/inspect",
        {
          archive_path: args["req"]?.archive_path,
          password: args["req"]?.password,
        },
        /*long=*/ true,
      );

    case "zip_inspect_stream":
      return postSseInspect<T>(
        "/api/zip/inspect/stream",
        { zip_path: args["req"]?.zip_path },
        args["onProgress"] as ProgressChannel | undefined,
      );

    case "sevenz_inspect_stream":
      return postSseInspect<T>(
        "/api/7z/inspect/stream",
        { archive_path: args["req"]?.archive_path },
        args["onProgress"] as ProgressChannel | undefined,
      );

    case "tar_inspect_stream":
      return postSseInspect<T>(
        "/api/tar/inspect/stream",
        { archive_path: args["req"]?.archive_path },
        args["onProgress"] as ProgressChannel | undefined,
      );

    // ── Profile avatar ───────────────────────────────────────────────────────

    case "profile_avatar_preview":
      return postJson<T>("/api/profile/avatar/preview", {
        image_path: args["req"]?.image_path,
        mode: args["req"]?.mode,
        crop: args["req"]?.crop,
      });

    case "profile_apply_avatar":
      return postJson<T>(
        "/api/profile/avatar",
        {
          addr: args["req"]?.addr,
          image_path: args["req"]?.image_path,
          mode: args["req"]?.mode,
          crop: args["req"]?.crop,
          uid: args["req"]?.uid,
          username: args["req"]?.username,
        },
        /*long=*/ true,
      );

    // ── Transfers ────────────────────────────────────────────────────────────
    // Paths here are the ENGINE's filesystem, not the browser's. On a
    // self-hosted engine that is the point: the server holds the library and
    // the browser is only the remote control.

    case "transfer_zip":
      return postJson<T>(
        "/api/transfer/zip",
        {
          zip_path: args["req"]?.zip_path,
          dest_root: args["req"]?.dest_root,
          addr: args["req"]?.addr,
          tx_id: args["req"]?.tx_id,
          excludes: args["req"]?.excludes,
          bandwidth_cap_mbps: args["req"]?.bandwidth_cap_mbps,
        },
        /*long=*/ true,
      );

    case "transfer_7z":
      return postJson<T>(
        "/api/transfer/7z",
        {
          archive_path: args["req"]?.archive_path,
          dest_root: args["req"]?.dest_root,
          addr: args["req"]?.addr,
          tx_id: args["req"]?.tx_id,
          excludes: args["req"]?.excludes,
          bandwidth_cap_mbps: args["req"]?.bandwidth_cap_mbps,
        },
        /*long=*/ true,
      );

    case "transfer_tar":
      return postJson<T>(
        "/api/transfer/tar",
        {
          archive_path: args["req"]?.archive_path,
          dest_root: args["req"]?.dest_root,
          addr: args["req"]?.addr,
          tx_id: args["req"]?.tx_id,
          excludes: args["req"]?.excludes,
          bandwidth_cap_mbps: args["req"]?.bandwidth_cap_mbps,
        },
        /*long=*/ true,
      );

    case "transfer_rar":
      return postJson<T>(
        "/api/transfer/rar",
        {
          archive_path: args["req"]?.archive_path,
          dest_root: args["req"]?.dest_root,
          addr: args["req"]?.addr,
          tx_id: args["req"]?.tx_id,
          excludes: args["req"]?.excludes,
          bandwidth_cap_mbps: args["req"]?.bandwidth_cap_mbps,
          password: args["req"]?.password,
        },
        /*long=*/ true,
      );

    case "transfer_download":
      return postJson<T>("/api/transfer/download", {
        src_path: args["req"]?.src_path,
        dest_dir: args["req"]?.dest_dir,
        addr: args["req"]?.addr,
        kind: args["req"]?.kind,
        unsafe_read: args["req"]?.unsafe_read,
        remove_source: args["req"]?.remove_source,
      });

    case "transfer_download_zip":
      return postJson<T>("/api/transfer/download-zip", {
        src_path: args["req"]?.src_path,
        dest_zip: args["req"]?.dest_zip,
        addr: args["req"]?.addr,
        kind: args["req"]?.kind,
        unsafe_read: args["req"]?.unsafe_read,
        existing: args["req"]?.existing,
      });

    case "transfer_dir_diff_preview":
      return postJson<T>(
        "/api/transfer/dir-diff-preview",
        {
          src_dir: args["srcDir"],
          dest_root: args["destRoot"],
          addr: args["addr"],
          excludes: args["excludes"],
        },
        /*long=*/ true,
      );

    // ── Reachability ─────────────────────────────────────────────────────────

    case "port_check":
      // The desktop client opens the socket itself; a browser borrows the
      // engine's, which is on the console's LAN even when the browser is not.
      return getJson<T>(
        qs("/api/ps5/port-check", { ip: args["ip"], port: args["port"] }),
      );

    // ── Payload Library ──────────────────────────────────────────────────────
    // The catalogue, its cache and sends run on the engine here, over the engine's own folder,
    // so an inventory `path` is one the engine can read.

    case "payloads_catalog":
      return (await getJson<{ payloads: T }>("/api/payloads")).payloads;

    case "payloads_local_inventory":
      return (await getJson<{ local: T }>("/api/payloads")).local;

    case "payloads_local_path": {
      const { local } = await getJson<{
        local: Array<{ payload_id: string; path: string }>;
      }>("/api/payloads");
      return (local.find((e) => e.payload_id === args["id"])?.path ?? null) as T;
    }

    case "payloads_release":
      return getJson<T>(
        qs(`/api/payloads/${uenc(args["id"] as string)}/releases/latest`, {
          force: args["forceRefresh"] ? 1 : undefined,
        }),
      );

    case "payloads_releases":
      return getJson<T>(
        qs(`/api/payloads/${uenc(args["id"] as string)}/releases`, {
          force: args["forceRefresh"] ? 1 : undefined,
        }),
      );

    case "payloads_remove_custom_repo": {
      const r = await fetch(
        `${getEngineUrl()}/api/payloads/repos/${uenc(args["id"] as string)}`,
        { method: "DELETE", signal: AbortSignal.timeout(TIMEOUT_STANDARD) },
      );
      if (!r.ok) throw new Error(await extractEngineError(r));
      return ((await r.json()) as { removed: T }).removed;
    }

    case "payloads_sources":
      return (await getJson<{ sources: T }>("/api/payloads/sources")).sources;

    case "payloads_remove_source": {
      const r = await fetch(
        `${getEngineUrl()}/api/payloads/sources/${uenc(args["id"] as string)}`,
        { method: "DELETE", signal: AbortSignal.timeout(TIMEOUT_STANDARD) },
      );
      if (!r.ok) throw new Error(await extractEngineError(r));
      return ((await r.json()) as { removed: T }).removed;
    }

    case "payload_send": {
      // The gate's options as the desktop command sends them, and its reply shape: without them
      // a refusal reached the person as a bare code and "Send anyway" (force) did nothing.
      const r = await fetch(`${getEngineUrl()}/api/payload/send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          host: args["ip"],
          path: args["path"],
          port: args["port"] ?? undefined,
          mode: args["mode"] ?? undefined,
          force: args["force"] === true,
          replace: args["replace"] === true,
          app_version: args["appVersion"] ?? undefined,
        }),
        signal: AbortSignal.timeout(TIMEOUT_LONG),
      });
      return payloadSendReply(r.status, await r.text().catch(() => "")) as T;
    }

    case "companion_probe":
      return getJson<T>(qs("/api/ps5/companions", { addr: args["host"] as string }));

    case "discover_ps5":
      return postJson<T>(
        "/api/discover",
        {
          timeout_ms:
            args["timeoutSecs"] == null ? undefined : (args["timeoutSecs"] as number) * 1000,
          ask_consoles: args["askConsoles"] === true ? true : undefined,
        },
        /*long=*/ true,
      );

    // ── Console diagnostics ──────────────────────────────────────────────────

    case "shell_run_cmd":
      return postJson<T>(
        "/api/ps5/shell/run",
        {
          addr: args["addr"],
          cmd: args["cmd"],
          session_id: args["sessionId"],
          cwd: args["cwd"],
          timeout_s: args["timeoutSecs"],
        },
        /*long=*/ true,
      );

    case "appdb_query_get":
      return getJson<T>(qs("/api/ps5/appdb", { addr: args["addr"] as string }));

    case "proc_modules_get":
      return getJson<T>(
        qs(`/api/ps5/process/${Number(args["pid"] ?? 0)}/modules`, {
          addr: args["addr"] as string,
        }),
      );

    case "fs_blake3_hash":
      return postJson<T>(
        "/api/ps5/fs/hash",
        { addr: args["addr"], path: args["path"], algo: "blake3" },
        /*long=*/ true,
      );

    // A game's public title page (the name and cover in Game details): the engine fetches it,
    // allowlisted the same way as the desktop command.
    case "title_meta_fetch": {
      const r = await postJson<{ html?: unknown }>("/api/title-meta/fetch", {
        url: args["url"],
        ...(args["retry"] ? { retry: true } : {}),
      });
      if (typeof r.html !== "string") throw new Error("title-meta: bad reply");
      return r.html as T;
    }

    case "crc32_file_get":
      return postJson<T>(
        "/api/ps5/fs/hash",
        { addr: args["addr"], path: args["path"], algo: "crc32" },
        /*long=*/ true,
      );

    case "heal_appmeta":
      return postJson<T>(
        "/api/ps5/appmeta/heal",
        {
          addr: args["addr"],
          title_id: args["titleId"],
          source_path: args["sourcePath"],
        },
        /*long=*/ true,
      );

    // ── Native-only / unsupported ────────────────────────────────────────────

    default:
      throw new BrowserUnsupportedError(cmd);
  }
}
