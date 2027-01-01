import { useCallback, useEffect, useState } from "react";
import { Check, Copy, Radio, RefreshCw } from "lucide-react";

import { aria2RpcApi, type Aria2RpcStatus } from "../api/aria2Rpc";
import { Button } from "./Button";
import { Checkbox } from "./Checkbox";
import { useTr } from "../state/lang";

interface Aria2RpcCardProps {
  /** Optional default console address from the current screen (e.g. InstallPackage). */
  host?: string;
  /** Render inside a collapsible details block (compact mode for InstallPackage). */
  collapsible?: boolean;
}

/** Manage the engine's built-in loopback Aria2 JSON-RPC receiver (`GET/POST /api/aria2-rpc`). */
export function Aria2RpcCard({ host, collapsible = false }: Aria2RpcCardProps) {
  const tr = useTr();
  const [status, setStatus] = useState<Aria2RpcStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const [portInput, setPortInput] = useState("6800");
  const [secretInput, setSecretInput] = useState("");
  const [installInput, setInstallInput] = useState(true);
  const [downloadDirInput, setDownloadDirInput] = useState("");
  const [cleanupInput, setCleanupInput] = useState(false);
  const [batchInput, setBatchInput] = useState("2000");

  const syncForm = useCallback((st: Aria2RpcStatus) => {
    setPortInput(String(st.port));
    setInstallInput(st.install);
    setDownloadDirInput(st.download_dir ?? "");
    setCleanupInput(st.cleanup_after_install);
    setBatchInput(String(st.batch_ms));
  }, []);

  const refresh = useCallback(async () => {
    try {
      const st = await aria2RpcApi.get();
      setStatus(st);
      syncForm(st);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [syncForm]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function toggleEnabled() {
    if (!status) return;
    setSaving(true);
    setError(null);
    try {
      const next = await aria2RpcApi.update({
        enabled: !status.enabled,
        console: host || undefined,
      });
      setStatus(next);
      syncForm(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }

  async function saveSettings(clearSecret = false) {
    const port = Number(portInput.trim());
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      setError(
        tr(
          "aria2.badPort",
          undefined,
          "Port must be a number between 1024 and 65535.",
        ),
      );
      return;
    }
    const batchMs = Number(batchInput.trim()) || 2000;
    setSaving(true);
    setError(null);
    try {
      const next = await aria2RpcApi.update({
        port,
        install: installInput,
        download_dir: downloadDirInput.trim(),
        cleanup_after_install: cleanupInput,
        batch_ms: batchMs,
        console: host || undefined,
        ...(clearSecret
          ? { clear_secret: true }
          : secretInput.trim()
            ? { secret: secretInput.trim() }
            : {}),
      });
      setStatus(next);
      syncForm(next);
      setSecretInput("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }

  async function copyUrl() {
    if (!status) return;
    try {
      await navigator.clipboard.writeText(status.rpc_url);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard may be blocked in non-secure contexts; URL remains selectable.
    }
  }

  const running = status?.running ?? false;
  const badge = running
    ? tr("aria2.running", undefined, "Running")
    : status?.enabled
      ? tr("aria2.stoppedError", undefined, "Error")
      : tr("aria2.off", undefined, "Off");

  const body = (
    <div className="space-y-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span
            className={`inline-block h-2 w-2 rounded-full ${
              running
                ? "bg-[var(--color-good)]"
                : status?.enabled
                  ? "bg-[var(--color-bad)]"
                  : "bg-[var(--color-muted)]"
            }`}
          />
          <span className="font-medium text-[var(--color-text)]">{badge}</span>
          {status && (
            <code className="rounded bg-[var(--color-surface-2)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--color-text)] select-all">
              {status.rpc_url}
            </code>
          )}
        </div>
        <div className="flex items-center gap-2">
          {status && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void copyUrl()}
              title={tr("aria2.copyUrl", undefined, "Copy RPC URL")}
            >
              {copied ? <Check size={14} /> : <Copy size={14} />}
              <span className="ml-1">
                {copied
                  ? tr("aria2.copied", undefined, "Copied")
                  : tr("aria2.copy", undefined, "Copy")}
              </span>
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void refresh()}
            disabled={loading || saving}
            title={tr("aria2.refresh", undefined, "Refresh")}
          >
            <RefreshCw size={14} />
          </Button>
          <Button
            variant={status?.enabled ? "secondary" : "primary"}
            size="sm"
            loading={saving}
            disabled={loading || !status}
            onClick={() => void toggleEnabled()}
          >
            {status?.enabled
              ? tr("aria2.disable", undefined, "Stop")
              : tr("aria2.enable", undefined, "Enable")}
          </Button>
        </div>
      </div>

      <p className="text-[var(--color-muted)]">
        {tr(
          "aria2.hint",
          undefined,
          "Listens on 127.0.0.1 only. Paste the RPC URL into a browser downloader's \"Push to Aria2\" dialog to send multi-part RAR/ZIP/PKG links (with cookies & headers) straight into PS5Upload.",
        )}
      </p>

      {(error || status?.last_error) && (
        <p role="alert" className="text-[var(--color-bad)]">
          {error || status?.last_error}
        </p>
      )}

      {status && (
        <div className="grid grid-cols-1 gap-2 rounded-[var(--radius-card)] border border-[var(--glass-edge)] bg-[var(--color-surface-2)]/40 p-3 sm:grid-cols-3">
          <label className="flex flex-col gap-1">
            <span className="text-[11px] text-[var(--color-muted)]">
              {tr("aria2.port", undefined, "Port (127.0.0.1)")}
            </span>
            <input
              type="number"
              min={1024}
              max={65535}
              value={portInput}
              onChange={(e) => setPortInput(e.currentTarget.value)}
              className="input font-mono text-xs"
              disabled={saving}
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-[11px] text-[var(--color-muted)]">
              {status.has_secret
                ? tr("aria2.secretSet", undefined, "Secret token (set)")
                : tr("aria2.secretOptional", undefined, "Secret token (optional)")}
            </span>
            <input
              type="password"
              value={secretInput}
              onChange={(e) => setSecretInput(e.currentTarget.value)}
              placeholder={
                status.has_secret
                  ? "••••••••"
                  : tr("aria2.secretPlaceholder", undefined, "Leave blank for none")
              }
              className="input font-mono text-xs"
              disabled={saving}
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-[11px] text-[var(--color-muted)]">
              {tr("aria2.batchMs", undefined, "Batch window (ms)")}
            </span>
            <input
              type="number"
              min={50}
              max={30000}
              step={100}
              value={batchInput}
              onChange={(e) => setBatchInput(e.currentTarget.value)}
              className="input font-mono text-xs"
              disabled={saving}
            />
          </label>
          <label className="flex flex-col gap-1 sm:col-span-3">
            <span className="text-[11px] text-[var(--color-muted)]">
              {tr("aria2.downloadDir", undefined, "Download folder")}
            </span>
            <input
              type="text"
              value={downloadDirInput}
              onChange={(e) => setDownloadDirInput(e.currentTarget.value)}
              placeholder={
                status.default_download_dir ||
                tr("aria2.downloadDirPlaceholder", undefined, "Leave blank for default download folder")
              }
              className="input font-mono text-xs"
              disabled={saving}
            />
            <span className="text-[11px] text-[var(--color-muted)]">
              {tr(
                "aria2.downloadDirHint",
                undefined,
                "Leave blank to use the engine default. If the sender specifies an Aria2 dir option, that folder is used.",
              )}
            </span>
          </label>
          <div className="flex flex-wrap items-center justify-between gap-2 sm:col-span-3">
            <div className="flex flex-col gap-1.5">
              <Checkbox
                checked={installInput}
                onChange={setInstallInput}
                label={tr(
                  "aria2.autoInstall",
                  undefined,
                  "Automatically unpack and install pushed archives",
                )}
              />
              <Checkbox
                checked={cleanupInput}
                onChange={setCleanupInput}
                disabled={!installInput || saving}
                label={tr(
                  "aria2.cleanupAfterInstall",
                  undefined,
                  "Delete local downloaded files after successful install",
                )}
              />
            </div>
            <div className="flex items-center gap-2">
              {status.has_secret && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={saving}
                  onClick={() => void saveSettings(true)}
                >
                  {tr("aria2.clearSecret", undefined, "Clear token")}
                </Button>
              )}
              <Button
                variant="secondary"
                size="sm"
                loading={saving}
                onClick={() => void saveSettings(false)}
              >
                {tr("aria2.save", undefined, "Save & apply")}
              </Button>
            </div>
          </div>
        </div>
      )}

      {status && status.items.length > 0 && (
        <div className="space-y-1">
          <div className="text-[11px] font-medium text-[var(--color-muted)]">
            {tr("aria2.recent", { count: status.items.length }, "Recent pushes ({count})")}
          </div>
          <ul className="max-h-36 space-y-1 overflow-y-auto rounded-[var(--radius-card)] border border-[var(--glass-edge)] p-2 font-mono text-[11px]">
            {[...status.items].reverse().map((it) => (
              <li
                key={it.gid}
                className="flex items-center justify-between gap-2 truncate"
              >
                <span className="truncate text-[var(--color-text)]">
                  {it.filename || it.gid}
                </span>
                <span
                  className={
                    it.error
                      ? "shrink-0 text-[var(--color-bad)]"
                      : it.list_id
                        ? "shrink-0 text-[var(--color-good)]"
                        : "shrink-0 text-[var(--color-muted)]"
                  }
                >
                  {it.error
                    ? it.error
                    : it.list_id
                      ? tr("aria2.queued", undefined, "Queued")
                      : tr("aria2.collecting", undefined, "Grouping…")}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );

  if (collapsible) {
    return (
      <details
        className="mt-3 rounded-[var(--radius-card)] border border-[var(--glass-edge)] bg-[var(--color-surface)] p-3 text-xs"
        open={running}
        data-testid="aria2-rpc-card"
      >
        <summary className="flex cursor-pointer list-none items-center justify-between gap-2 font-medium text-[var(--color-text)]">
          <span className="flex items-center gap-2">
            <Radio size={14} className={running ? "text-[var(--color-good)]" : "text-[var(--color-muted)]"} />
            {tr("aria2.title", undefined, "Aria2 RPC Receiver")}
          </span>
          <span className={running ? "text-[var(--color-good)]" : "text-[var(--color-muted)]"}>
            {running && status ? `${badge} · :${status.port}` : badge}
          </span>
        </summary>
        <div className="mt-3">{body}</div>
      </details>
    );
  }

  return (
    <section
      className="rounded-[var(--radius-card)] border border-[var(--glass-edge)] bg-[var(--color-surface)] p-4"
      data-testid="aria2-rpc-card"
    >
      <div className="mb-3 flex items-center gap-2 text-sm font-semibold text-[var(--color-text)]">
        <Radio size={16} className={running ? "text-[var(--color-good)]" : "text-[var(--color-muted)]"} />
        {tr("aria2.title", undefined, "Aria2 RPC Receiver")}
      </div>
      {body}
    </section>
  );
}
