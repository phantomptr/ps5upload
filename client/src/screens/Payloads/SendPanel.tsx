import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "../../lib/invokeLogged";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { pickPath } from "../../lib/pickPath";
import {
  Send,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  ChevronRight,
  History,
  Trash2,
  RotateCcw,
} from "lucide-react";

import { Button, Spinner, Input } from "../../components";

import { useConnectionStore, PS5_LOADER_PORT } from "../../state/connection";
import { sendPayloadChecked } from "../../api/ps5";
import { payloadSendRefusalText } from "../../lib/payloadSendRefusal";
import { useHelperReplaceGuard } from "../Connection/useHelperReplaceGuard";
import { useTr } from "../../state/lang";
import { pushNotification } from "../../state/notifications";
import { BrowseButton } from "../../components/BrowseButton";
import { withLocalCopy } from "../../lib/materialize";
import { isRemotePath } from "../../lib/remotePath";
import { PlaylistsPanel } from "./PlaylistsPanel";
import { dropIsOwnedElsewhere } from "./dropZone";
import { probeVerdict, sendBlockedByRest } from "./probeVerdict";
import { formatAgo } from "../../lib/formatDate";
import { isKstuffName, KstuffKernelNote } from "./hub/kstuffKernel";

/**
 * Send tab of the Payloads screen — send any custom ELF (or BIN/JS/
 * LUA/JAR) to your PS5's payload loader.
 *
 * Mirrors the Connection screen's send step, but unbound from
 * ps5upload's own ELF. Meant for anything else you'd normally `nc`
 * at :9021 — any PS5 homebrew loader or kernel payload, plus
 * browser-stage JS, Lua plugins, BD-JB JARs.
 *
 * Probe-then-send pattern: we run the file through the existing
 * `payload_probe` command before sending so the user sees a clear
 * "looks like our payload" / "no PS5Upload signature found — use only
 * if you trust this" banner. It's not a security gate (you can send
 * anyway), just an informed-consent prompt.
 *
 * Recent-sends history is persisted via Tauri
 * (`send_payload_history.json` in the app data dir) — includes
 * successful AND failed sends, each with a status badge. Clicking a
 * history row fills the form with that record's path + port; the
 * user can then re-send as-is or tweak.
 *
 * (The old standalone /send-payload route was merged into the
 * Payloads tab's "send" sub-tab. Legacy redirects preserve old
 * bookmarks.)
 */

type Status =
  | { kind: "idle" }
  | { kind: "probing" }
  | { kind: "probed"; message: string; good: boolean; blocked: boolean }
  | { kind: "sending"; bytes?: number }
  | { kind: "sent"; bytes: number }
  | { kind: "failed"; error: string };

/** Matches the Tauri `send_payload_history_*` record shape. Fields kept
 *  minimal so the history file stays small. `error` is only set when
 *  status === "failed" so a clean history doesn't carry empty strings. */
interface SendHistoryRecord {
  path: string;
  host: string;
  port: number;
  status: "success" | "failed";
  timestamp: number; // unix ms
  error?: string;
}

interface SendHistoryStore {
  records?: SendHistoryRecord[];
  updated_at?: number;
}

/** Typical PS5 loader port for a payload file's extension. Mirrors the
 *  "Typical loader ports by format" reference table in this panel:
 *  .js → 50000 (WebKit stage), .lua → 9026, .jar → 9025 (BD-JB/BDJ),
 *  .elf/.bin → 9021 (elfldr). Returns null for unknown extensions. */
function loaderPortForExt(path: string): number | null {
  const p = path.toLowerCase();
  if (p.endsWith(".js")) return 50000;
  if (p.endsWith(".lua")) return 9026;
  if (p.endsWith(".jar")) return 9025;
  if (p.endsWith(".elf") || p.endsWith(".bin")) return PS5_LOADER_PORT;
  return null;
}

/** "2m ago", "1h ago", "Apr 18" — compact timestamps for the history
 *  list. Uses absolute date only once a row is older than a week so
 *  users don't have to interpret "240h ago". */

function fileNameFrom(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

export default function SendPanel() {
  const tr = useTr();
  const selectedHost = useConnectionStore((s) => s.host);
  // Where this send goes: the selected console until the user types another address here. It
  // never changes the selected console (that switched consoles on every keystroke, threw away the
  // other consoles' kept screens and snapped the box back to the old address).
  const [hostDraft, setHostDraft] = useState<string | null>(null);
  const host = hostDraft ?? selectedHost;
  const power = useConnectionStore((s) => s.power);
  const helperStatus = useConnectionStore((s) => s.payloadStatus);
  const ucredElevated = useConnectionStore((s) => s.ucredElevated);
  const asleep = sendBlockedByRest(host, selectedHost, power, helperStatus);
  const [elfPath, setElfPath] = useState<string | null>(null);
  // Mirror of `elfPath` used by the editable text input so the user can
  // paste/type a path instead of being forced through the file picker.
  // Separate state because the text input may lag the picker momentarily
  // (picker writes both on success), and we want unsaved typing to not
  // disappear if the user clicks Send immediately.
  const [elfPathText, setElfPathText] = useState<string>("");
  const [portText, setPortText] = useState<string>(String(PS5_LOADER_PORT));
  // Once the user types in the port field (or replays a history record),
  // stop auto-deriving the port from the picked file's extension so a
  // deliberate custom port is never clobbered.
  const [portManuallyEdited, setPortManuallyEdited] = useState(false);
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  // "Typical loader ports" reference table — collapsed by default so
  // the form stays uncluttered. State-driven (not native <details>)
  // because the UA disclosure triangle doesn't follow the theme.
  const [portsOpen, setPortsOpen] = useState(false);

  // Clear a terminal send banner when the user edits the target. The "sent"
  // banner renders the LIVE host/port, so without this, editing the IP after
  // a successful send made it read "Payload sent to <new-host>" — a false
  // success for a console that was never sent to.
  const clearSendBannerOnEdit = () =>
    setStatus((s) =>
      s.kind === "sent" || s.kind === "failed" ? { kind: "idle" } : s,
    );
  const [history, setHistory] = useState<SendHistoryRecord[]>([]);

  const parsedPort = (() => {
    const n = Number(portText);
    if (!Number.isInteger(n) || n < 1 || n > 65535) return null;
    return n;
  })();
  const portValid = parsedPort !== null;

  const loadHistory = useCallback(async () => {
    try {
      const store = await invoke<SendHistoryStore>("send_payload_history_load");
      // Sort newest-first — on disk they're append order, but we want
      // the UI to surface recent sends at the top without the caller
      // needing to think about it.
      const records = (store.records ?? [])
        .slice()
        .sort((a, b) => b.timestamp - a.timestamp);
      setHistory(records);
    } catch {
      // Non-fatal: an empty file / parse error just means "no history yet".
      setHistory([]);
    }
  }, []);

  useEffect(() => {
    loadHistory();
  }, [loadHistory]);

  const commitToHistory = useCallback(
    async (rec: SendHistoryRecord) => {
      try {
        await invoke("send_payload_history_add", { record: rec });
        await loadHistory();
      } catch {
        // Non-fatal — history is a nicety, not load-bearing.
      }
    },
    [loadHistory],
  );

  const clearHistory = useCallback(async () => {
    try {
      await invoke("send_payload_history_clear");
      setHistory([]);
    } catch (e) {
      // User-initiated: clicking Clear and seeing nothing happen is
      // confusing. The on-disk file might be read-only, full, or
      // gone — surface so the user knows to investigate.
      pushNotification("warning", tr("send_notif_clear_failed", undefined, "Couldn't clear send history"), {
        body: e instanceof Error ? e.message : String(e),
      });
    }
  }, [tr]);

  /** Keep elfPath (authoritative for the send call) in sync with the
   *  editable text field. Empty text clears the picked file so the
   *  "No file chosen" placeholder shows correctly. */
  const updateElfPath = (raw: string) => {
    setElfPathText(raw);
    const trimmed = raw.trim();
    setElfPath(trimmed.length > 0 ? trimmed : null);
  };

  const pickFile = async () => {
    // Tauri's dialog plugin can reject if the plugin failed to load
    // (misbuilt binary), permission denied, or the OS dialog itself
    // errors. Without try/catch the rejection becomes an unhandled
    // promise — the user clicks Choose and gets no feedback at all.
    let picked: string | string[] | null;
    try {
      picked = await pickPath({
        purpose: "payloads",
        mode: "file",
        filters: [
          { name: "Payload", extensions: ["elf", "bin", "js", "lua", "jar"] },
          { name: "All files", extensions: ["*"] },
        ],
      });
    } catch (e) {
      pushNotification("warning", tr("send_notif_picker_failed", undefined, "Couldn't open file picker"), {
        body: e instanceof Error ? e.message : String(e),
      });
      return;
    }
    if (typeof picked !== "string") return;
    setElfPath(picked);
    setElfPathText(picked);
    // Auto-set the loader port to the format's typical port so a picked
    // .jar/.lua/.js doesn't silently go to the default 9021 and fail. Skip
    // if the user has set a port themselves — see portManuallyEdited.
    if (!portManuallyEdited) {
      const mapped = loaderPortForExt(picked);
      if (mapped !== null) setPortText(String(mapped));
    }
    await probeFile(picked);
  };

  // Drag-and-drop: dropping a file anywhere on the window fills the payload
  // path (same effect as Choose) — the text input stays the source of truth.
  const [dropActive, setDropActive] = useState(false);
  const applyPathRef = useRef<(p: string) => void>(() => {});
  useEffect(() => {
    applyPathRef.current = (picked: string) => {
      setElfPath(picked);
      setElfPathText(picked);
      if (!portManuallyEdited) {
        const mapped = loaderPortForExt(picked);
        if (mapped !== null) setPortText(String(mapped));
      }
      void probeFile(picked);
    };
  });
  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    getCurrentWebview()
      .onDragDropEvent((e) => {
        if (cancelled) return;
        // A drop on the playlists' zone is the playlist's, not this form's.
        if (e.payload.type === "enter" || e.payload.type === "over") {
          setDropActive(!dropIsOwnedElsewhere(e.payload.position));
        } else if (e.payload.type === "leave") {
          setDropActive(false);
        } else if (e.payload.type === "drop") {
          setDropActive(false);
          if (dropIsOwnedElsewhere(e.payload.position)) return;
          const first = (e.payload.paths ?? [])[0];
          if (first) applyPathRef.current(first);
        }
      })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      if (unlisten) unlisten();
    };
  }, []);

  /** Probe an already-selected path. Extracted so both the file picker
   *  and history-replay can trigger it. History-replayed paths may no
   *  longer exist on disk — in that case the probe surfaces the
   *  filesystem error and we skip setting a "good" state.
   *
   *  Stale-result guard: payload_probe reads + parses the ELF header,
   *  which can take meaningfully longer for big payloads (1+ s for large
   *  statically-linked ELFs). If the user picks payload A then quickly
   *  picks payload B, B's probe can finish first; A's probe (slower)
   *  finishes second and would clobber status with a verdict about A
   *  while the picked file is B. So each probe records itself as the
   *  latest request and only commits its result if it's still the latest.
   *
   *  Why a ref set INSIDE probeFile (not a useEffect-synced mirror of
   *  elfPath): the previous version synced the guard ref via useEffect,
   *  which lags one commit. On the FIRST pick, pickFile → setElfPath →
   *  await probeFile all run before that effect fires, so the probe
   *  resolved with the ref still null (`null !== path`) and the result
   *  was dropped — status stuck on "probing", Send disabled until a
   *  second pick. Setting the ref synchronously at probe start fixes
   *  that while preserving the latest-wins drop for rapid re-picks. */
  const latestProbePathRef = useRef<string | null>(null);
  const pickedIsHelper = useRef(false);
  const { guard: guardReplace, dialog: replaceDialog } = useHelperReplaceGuard();
  // A send is on its way. Kept apart from `status`: a file check started meanwhile (leaving the
  // path field, a click on a recent send) used to overwrite "sending", which put Send back and
  // let the same payload be sent a second time.
  const sendingRef = useRef(false);
  const probeFile = async (path: string) => {
    if (sendingRef.current) return;
    latestProbePathRef.current = path;
    pickedIsHelper.current = false;
    if (isRemotePath(path)) {
      // Nothing to read here yet: it is copied from the server when it is sent.
      setStatus({ kind: "idle" });
      return;
    }
    setStatus({ kind: "probing" });
    try {
      const r = await invoke<{ is_ps5upload: boolean; code: string; error?: string }>(
        "payload_probe",
        { path },
      );
      if (latestProbePathRef.current !== path) return;
      pickedIsHelper.current = !!r.is_ps5upload;
      const v = probeVerdict(r.code, !!r.is_ps5upload, r.error);
      setStatus({
        kind: "probed",
        good: v.good,
        blocked: v.blocked,
        message: tr(v.key, v.vars, v.fallback),
      });
    } catch (e) {
      if (latestProbePathRef.current !== path) return;
      setStatus({
        kind: "failed",
        error: e instanceof Error ? e.message : String(e),
      });
    }
  };

  const replayFromHistory = async (rec: SendHistoryRecord) => {
    setElfPath(rec.path);
    setElfPathText(rec.path);
    setPortText(String(rec.port));
    // The record's port is a deliberate choice — pin it so a later file
    // pick doesn't auto-derive a different port over it.
    setPortManuallyEdited(true);
    if (rec.host && !host) setHostDraft(rec.host);
    await probeFile(rec.path);
  };

  const send = async () => {
    if (!elfPath || !host?.trim() || parsedPort === null || sendingRef.current) return;
    const startedHost = host.trim();
    const startedPort = parsedPort;
    const startedPath = elfPath;
    // The file is our own helper: it replaces the one running, so ask as Connection does.
    if (pickedIsHelper.current && startedPort === 9021 && !(await guardReplace(startedHost))) return;
    if (sendingRef.current) return;
    sendingRef.current = true;
    setStatus({ kind: "sending" });
    try {
      // A payload on a saved server is copied here first (the loader sends local bytes), and
      // the copy goes once it is sent.
      await withLocalCopy(startedPath, (local) => sendPayloadChecked(startedHost, local, startedPort));
      setStatus({ kind: "sent", bytes: 0 });
      void commitToHistory({
        path: startedPath,
        host: startedHost,
        port: startedPort,
        status: "success",
        timestamp: Date.now(),
      });
    } catch (e) {
      const err = payloadSendRefusalText(e);
      setStatus({ kind: "failed", error: err });
      void commitToHistory({
        path: startedPath,
        host: startedHost,
        port: startedPort,
        status: "failed",
        timestamp: Date.now(),
        error: err,
      });
    } finally {
      sendingRef.current = false;
    }
  };

  return (
    <div>
      {replaceDialog}
      {/* Form + history. Font-AWARE auto-fit: each column wants at least
          ~24rem and the row holds as many as fit, collapsing to a single
          stacked column the moment two don't. Critically this is driven by
          the rendered rem widths, NOT a px breakpoint — so at a large
          Text-size setting (where a fixed-rem side column used to balloon
          and crush the form to a 1-char-wide sliver) it simply stacks
          instead. `min(100%,24rem)` keeps a lone column from overflowing a
          narrow viewport. */}
      <div className="grid gap-6 grid-cols-[repeat(auto-fit,minmax(min(100%,24rem),1fr))]">
        <section className="surface-panel !rounded-[var(--radius-card)] p-5">
          {/* IP + port. Stacks vertically by default and only goes
              side-by-side at sm+, with a FLOORED IP column (minmax 10rem) and
              an elastic port column. The old fixed `1fr_7rem` collapsed the IP
              cell below its label's width at large Text-size settings (the
              `* { min-width:0 }` base rule lets a 1fr cell shrink past
              min-content), which wrapped "PS5 IP ADDRESS" one char per line. */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(10rem,1fr)_minmax(5rem,8rem)]">
            <Input
              label={tr("sendpayload_ps5_ip_address", undefined, "PS5 IP address")}
              value={host}
              onChange={(e) => {
                setHostDraft(e.target.value);
                clearSendBannerOnEdit();
              }}
              placeholder="192.168.1.50"
              inputMode="url"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
            />
            <Input
              label={tr("sendpayload_port", undefined, "Port")}
              value={portText}
              onChange={(e) => {
                setPortText(e.target.value);
                setPortManuallyEdited(true);
                clearSendBannerOnEdit();
              }}
              placeholder={String(PS5_LOADER_PORT)}
              inputMode="numeric"
              error={portValid ? undefined : " "}
            />
          </div>
          <div className="mt-1 text-xs text-[var(--color-muted)]">
            {tr("sendpayload_sent_to", undefined, "Sent to")}{" "}
            <code>{host || "…"}</code>:{parsedPort ?? portText}
            {tr("sendpayload_default", undefined, ". Default")}{" "}
            {PS5_LOADER_PORT}{" "}
            {tr(
              "sendpayload_elfldr_convention",
              undefined,
              "matches the elfldr convention — change only if your loader listens elsewhere.",
            )}
          </div>
          {/* Reference: typical loader ports per payload format. Kept
              collapsed so the form stays uncluttered; expanded users
              get a quick lookup without leaving the screen. These are
              community-common defaults — custom loaders may listen
              anywhere, hence the caveat. */}
          <div className="mt-2 text-xs text-[var(--color-muted)]">
            <button
              type="button"
              onClick={() => setPortsOpen((o) => !o)}
              aria-expanded={portsOpen}
              className="inline-flex cursor-pointer select-none items-center gap-1 rounded-md transition-colors hover:text-[var(--color-text)]"
            >
              <ChevronRight
                size={12}
                className={`shrink-0 transition-transform ${portsOpen ? "rotate-90" : "rtl:rotate-180"}`}
              />
              {tr(
                "sendpayload_typical_ports_summary",
                "Typical loader ports by format",
              )}
            </button>
            {portsOpen && (
              <>
                <ul className="mt-2 ms-4 list-disc space-y-1">
                  <li>
                    <code>.elf</code> → <code>9021</code> ·{" "}
                    {tr("sendpayload_port_elf_desc", "elfldr (default)")}
                  </li>
                  <li>
                    <code>.js</code> → <code>50000</code> ·{" "}
                    {tr(
                      "sendpayload_port_js_desc",
                      "WebKit / browser-stage payloads",
                    )}
                  </li>
                  <li>
                    <code>.lua</code> → <code>9026</code> ·{" "}
                    {tr("sendpayload_port_lua_desc", "Lua runtime plugins")}
                  </li>
                  <li>
                    <code>.jar</code> → <code>9025</code> ·{" "}
                    {tr("sendpayload_port_jar_desc", "BD-JB / BDJ runtime")}
                  </li>
                </ul>
                <p className="mt-2">
                  {tr(
                    "sendpayload_typical_ports_caveat",
                    "These are common defaults — custom loaders may listen on any port.",
                  )}
                </p>
              </>
            )}
          </div>

          {/* File picker + editable path. The text input is the
              canonical source of truth — the Choose button just fills
              it for convenience. Users can paste a path from their
              terminal, which is handy when they know exactly where
              their payload lives. */}
          <label className="mt-5 block text-xs uppercase tracking-wide text-[var(--color-muted)]">
            {tr("sendpayload_payload_file", undefined, "Payload file")}
          </label>
          <div className="mt-2 flex items-center gap-2">
            <BrowseButton
              purpose="payloads"
              mode="file"
              remote
              className="shrink-0"
              label={tr("sendpayload_choose", undefined, "Choose")}
              filters={[
                { name: "Payload", extensions: ["elf", "bin", "js", "lua", "jar"] },
                { name: "All files", extensions: ["*"] },
              ]}
              disabled={status.kind === "sending"}
              onMainClick={() => void pickFile()}
              onPick={(p) => applyPathRef.current(p)}
            />
            <input
              value={elfPathText}
              onChange={(e) => updateElfPath(e.target.value)}
              onBlur={() => {
                if (elfPath && elfPath.length > 0) probeFile(elfPath);
              }}
              placeholder={
                dropActive
                  ? tr("send_path_placeholder_drop", undefined, "Drop the payload file…")
                  : tr("send_path_placeholder", undefined, "/path/to/payload.elf, or drag a file onto the window")
              }
              spellCheck={false}
              className={`input flex-1 font-mono text-xs ${
                dropActive ? "!border-[var(--color-accent)] !bg-[var(--color-accent-soft)]" : ""
              }`}
            />
          </div>

          {status.kind === "probing" && (
            <ProbeRow
              icon={
                <Spinner size={14} tone="accent" />
              }
              text={tr("sendpayload_checking_file", "Checking file…")}
            />
          )}
          {status.kind === "probed" && (
            <ProbeRow
              icon={
                status.blocked ? (
                  <XCircle size={14} className="text-[var(--color-bad)]" />
                ) : status.good ? (
                  <CheckCircle2
                    size={14}
                    className="text-[var(--color-good)]"
                  />
                ) : (
                  <AlertTriangle
                    size={14}
                    className="text-[var(--color-warn)]"
                  />
                )
              }
              text={status.message}
            />
          )}

          {asleep && (
            <p className="mt-4 text-xs text-[var(--color-muted)]" data-testid="send-rest-mode">
              {tr("sendpayload_rest_mode", undefined, "The PS5 is in rest mode. Wake it to send a payload.")}
            </p>
          )}
          <div className="mt-5 flex items-center justify-end gap-2">
            <Button
              variant="primary"
              size="md"
              leftIcon={<Send size={14} />}
              loading={status.kind === "sending"}
              onClick={send}
              disabled={
                !elfPath ||
                !host?.trim() ||
                !portValid ||
                asleep ||
                status.kind === "probing" ||
                (status.kind === "probed" && status.blocked)
              }
            >
              {tr("sendpayload_send", undefined, "Send")}
            </Button>
          </div>

          {/* Kernel access is reported for the selected console only. */}
          {host === selectedHost && ucredElevated === true && isKstuffName(elfPath ?? elfPathText) && (
            <div className="mt-4">
              <KstuffKernelNote variant="send" />
            </div>
          )}

          {status.kind === "sent" && (
            <div className="mt-4 flex items-start gap-2 rounded-[var(--radius-card)] border border-[var(--color-good)] bg-[var(--color-surface-3)] p-3 text-xs">
              <CheckCircle2
                size={14}
                className="mt-0.5 text-[var(--color-good)]"
              />
              <div>
                <div className="font-medium text-[var(--color-good)]">
                  {tr(
                    "sendpayload_payload_sent_to",
                    undefined,
                    "Payload sent to",
                  )}{" "}
                  {host}:{parsedPort ?? PS5_LOADER_PORT}
                </div>
                <div className="mt-0.5 text-[var(--color-muted)]">
                  {tr(
                    "sendpayload_sent_followup",
                    undefined,
                    "If the file was a working payload, your PS5 is now running it. Most loaders don't flash an obvious UI change — check the payload's own notification or status indicator on the console.",
                  )}
                </div>
              </div>
            </div>
          )}

          {status.kind === "failed" && (
            <div className="mt-4 flex items-start gap-2 rounded-[var(--radius-card)] border border-[var(--color-bad)] bg-[var(--color-surface-3)] p-3 text-xs">
              <XCircle size={14} className="mt-0.5 text-[var(--color-bad)]" />
              <div>
                <div className="font-medium text-[var(--color-bad)]">
                  {tr("sendpayload_couldnt_send", undefined, "Couldn't send")}
                </div>
                <div className="mt-0.5 text-[var(--color-muted)]">
                  {status.error}
                </div>
              </div>
            </div>
          )}
        </section>

        {/* Recent sends panel — click a row to re-populate the form
            with that record's path+port. The user is responsible for
            making sure the file still exists at that path; we surface
            the probe error clearly if it doesn't. */}
        <HistoryPanel
          records={history}
          onReplay={replayFromHistory}
          onClear={clearHistory}
        />
      </div>

      <p className="mt-4 text-xs text-[var(--color-muted)]">
        {tr(
          "sendpayload_trust_note",
          undefined,
          "Only send payloads from sources you trust — a malicious .elf, .bin, .js, .lua, or .jar file can do anything on your PS5. ps5upload doesn't bundle or verify third-party loaders; you're responsible for the files you pick.",
        )}
      </p>

      <PlaylistsPanel host={host} port={parsedPort ?? PS5_LOADER_PORT} />
    </div>
  );
}

function HistoryPanel({
  records,
  onReplay,
  onClear,
}: {
  records: SendHistoryRecord[];
  onReplay: (rec: SendHistoryRecord) => void;
  onClear: () => void;
}) {
  const tr = useTr();
  return (
    <aside className="surface-panel p-5">
      <header className="mb-3 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <History size={14} />
          <h2 className="text-sm font-semibold">
            {tr("sendpayload_recent_sends", undefined, "Recent sends")}
          </h2>
        </div>
        <button
          type="button"
          onClick={onClear}
          disabled={records.length === 0}
          title={tr("sendpayload_clear_history", undefined, "Clear history")}
          className="flex items-center gap-1 rounded-full border border-[var(--color-border)] px-2 py-1 text-xs hover:bg-[var(--color-surface-3)] disabled:opacity-40"
        >
          <Trash2 size={11} />
          {tr("sendpayload_clear", undefined, "Clear")}
        </button>
      </header>

      {records.length === 0 ? (
        <div className="rounded-[var(--radius-card)] border border-dashed border-[var(--color-border)] p-4 text-center text-xs text-[var(--color-muted)]">
          {tr(
            "sendpayload_no_sends_yet",
            undefined,
            "No sends yet. Successful and failed sends will both appear here for quick replay.",
          )}
        </div>
      ) : (
        <ul className="grid max-h-[28rem] gap-1.5 overflow-y-auto pe-1">
          {records.map((rec) => (
            <li key={`${rec.timestamp}-${rec.path}`}>
              <button
                type="button"
                onClick={() => onReplay(rec)}
                title={rec.path}
                className="group flex w-full items-start gap-2 rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface)] p-3 text-start text-xs hover:border-[var(--color-accent)] hover:bg-[var(--color-surface-3)]"
              >
                <StatusDot ok={rec.status === "success"} />
                <div className="min-w-0 flex-1">
                  <div className="truncate font-mono">
                    {fileNameFrom(rec.path)}
                  </div>
                  <div className="mt-0.5 flex items-center gap-2 text-xs text-[var(--color-muted)]">
                    <span>
                      {rec.host}:{rec.port}
                    </span>
                    <span>·</span>
                    <span>{formatAgo(rec.timestamp)}</span>
                  </div>
                </div>
                <RotateCcw
                  size={12}
                  className="mt-0.5 shrink-0 text-[var(--color-muted)] opacity-0 group-hover:opacity-100 [@media(hover:none)]:opacity-100"
                />
              </button>
            </li>
          ))}
        </ul>
      )}
    </aside>
  );
}

function StatusDot({ ok }: { ok: boolean }) {
  const tr = useTr();
  return (
    <span
      className={`mt-1 inline-block h-1.5 w-1.5 shrink-0 rounded-full ${
        ok ? "bg-[var(--color-good)]" : "bg-[var(--color-bad)]"
      }`}
      aria-label={ok ? tr("sendpayload_success", "success") : tr("sendpayload_failed", "failed")}
    />
  );
}

function ProbeRow({ icon, text }: { icon: React.ReactNode; text: string }) {
  return (
    <div className="mt-2 flex items-start gap-2 text-xs text-[var(--color-muted)]">
      <div className="mt-0.5 shrink-0">{icon}</div>
      <span>{text}</span>
    </div>
  );
}
