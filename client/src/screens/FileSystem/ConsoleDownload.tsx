import { useEffect, useRef, useState } from "react";
import { ShieldAlert } from "lucide-react";

import { consoleLinkScheme, nameFromLink, startConsoleDownload } from "../../api/consoleDownload";
import { jobCancel, jobStatus } from "../../api/ps5";
import { Button, Checkbox, Input, Spinner } from "../../components";
import { consoleAddr, hostOf } from "../../lib/addr";
import { formatBytes } from "../../lib/format";
import { usePhoneLayout } from "../../lib/phoneLayout";
import { useTr } from "../../state/lang";
import {
  dismissWatchedJob,
  stopWatchedJob,
  useWatchedJobStore,
  watchJob,
  watchedJob,
  type WatchedJobDeps,
} from "../../state/watchedJobs";
import { revealAboveKeyboard } from "./phoneFiles";

const watchDeps: WatchedJobDeps = {
  jobStatus: (id) => jobStatus(id),
  jobCancel,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

/** Files › Download from a link › "The PS5 downloads it": the console's helper downloads the
 *  link itself into the open folder, so this computer need not stay on. An https:// link is
 *  encrypted but NOT verified there (the PS5 checks no certificate): the user is told and must
 *  agree before it starts. */
export function ConsoleDownload({
  host,
  dir,
  initialUrl = "",
  onSaved,
  onClose,
}: {
  host: string;
  /** The folder that is open: the file lands here. */
  dir: string;
  initialUrl?: string;
  /** The file landed: the listing is stale. */
  onSaved: () => void;
  onClose: () => void;
}) {
  const tr = useTr();
  const phone = usePhoneLayout();
  const [url, setUrl] = useState(initialUrl);
  const [name, setName] = useState(() => nameFromLink(initialUrl));
  const [nameEdited, setNameEdited] = useState(false);
  const [overwrite, setOverwrite] = useState(false);
  const [acceptUnverified, setAcceptUnverified] = useState(false);

  const scheme = consoleLinkScheme(url);
  const jobKey = `condl:${hostOf(host)}:${dir}:${url.trim()}`;
  const job = useWatchedJobStore((s) => watchedJob(s, jobKey));
  const phase: "idle" | "running" | "done" | "failed" =
    !job || job.phase === "stopped" ? "idle" : job.phase;
  const running = phase === "running";
  const error = job?.phase === "failed" ? job.error : null;

  const doneTold = useRef(false);
  useEffect(() => {
    if (phase !== "done" || doneTold.current) return;
    doneTold.current = true;
    onSaved();
  }, [phase, onSaved]);

  function changeUrl(next: string) {
    setUrl(next);
    if (!nameEdited) setName(nameFromLink(next));
  }

  const canStart =
    !running &&
    scheme !== null &&
    name.trim() !== "" &&
    (scheme === "http" || acceptUnverified);

  function start() {
    if (!canStart) return;
    const fileName = name.trim();
    void watchJob(
      {
        key: jobKey,
        kind: "download",
        origin: "files",
        label: fileName,
        host,
        detail: dir,
        fallbackDest: `${dir.replace(/\/+$/, "")}/${fileName}`,
      },
      () =>
        startConsoleDownload({
          addr: consoleAddr(host),
          url,
          destDir: dir,
          fileName,
          overwrite,
          insecureTls: scheme === "https" && acceptUnverified,
        }),
      watchDeps,
    );
  }

  const close = () => {
    if (!running) dismissWatchedJob(jobKey);
    onClose();
  };

  const sent = job?.sent ?? 0;
  const total = job?.total ?? 0;
  const pct = total > 0 ? Math.min(100, Math.round((sent / total) * 100)) : null;

  return (
    <div
      className="rounded-[var(--radius-card)] border border-[var(--glass-edge)] bg-[var(--color-surface)] mb-3 p-2 text-sm"
      data-testid="fs-console-download"
    >
      <p className="text-xs text-[var(--color-muted)]">
        {tr(
          "condl.help",
          undefined,
          "The PS5 downloads the link itself, so this computer does not need to stay on.",
        )}{" "}
        <span className="break-all">
          {tr("condl.into", { dir }, "It is saved in {dir}.")}
        </span>
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        <input
          autoFocus
          value={url}
          placeholder="http://"
          inputMode="url"
          spellCheck={false}
          disabled={running}
          onChange={(e) => changeUrl(e.target.value)}
          onFocus={(e) => revealAboveKeyboard(e.currentTarget.parentElement, phone)}
          onKeyDown={(e) => {
            if (e.key === "Enter") start();
            if (e.key === "Escape") close();
          }}
          className="input input-sm min-w-40 flex-1 text-xs phone:basis-full phone:text-base"
          aria-label={tr("fs_link_field", undefined, "Link")}
          data-testid="condl-url"
        />
      </div>
      {url.trim() !== "" && scheme === null && (
        <p className="mt-1 text-xs text-[var(--color-bad)]" data-testid="condl-invalid">
          {tr("condl.invalid", undefined, "Enter an http:// or https:// link.")}
        </p>
      )}
      <div className="mt-2 min-w-40">
        <Input
          label={tr("linkdl.name", undefined, "File name")}
          value={name}
          disabled={running}
          spellCheck={false}
          onChange={(e) => {
            setName(e.currentTarget.value);
            setNameEdited(true);
          }}
          data-testid="condl-name"
        />
      </div>
      <Checkbox
        className="mt-2"
        checked={overwrite}
        disabled={running}
        onChange={setOverwrite}
        label={tr("condl.overwrite", undefined, "Replace a file with the same name")}
      />
      {scheme === "https" && (
        <div
          role="note"
          className="mt-2 rounded-[var(--radius-card)] border border-[var(--color-warn)] p-2"
          data-testid="condl-not-verified"
        >
          <div className="flex items-center gap-1 text-xs font-semibold text-[var(--color-warn)]">
            <ShieldAlert size={14} className="shrink-0" />
            {tr("condl.not_verified", undefined, "Not verified")}
          </div>
          <p className="mt-1 text-xs text-[var(--color-muted)]">
            {tr(
              "condl.not_verified_body",
              undefined,
              "The PS5 cannot check HTTPS certificates. The download is encrypted, but the PS5 cannot tell whether it reached the real server. For a checked download, let this computer download it instead.",
            )}
          </p>
          <Checkbox
            className="mt-1"
            checked={acceptUnverified}
            disabled={running}
            onChange={setAcceptUnverified}
            label={tr("condl.accept", undefined, "Download it without checking the certificate")}
          />
        </div>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {!running && phase !== "done" && (
          <Button
            size="sm"
            variant="primary"
            disabled={!canStart}
            onClick={start}
            data-testid="condl-start"
            className="phone:flex-1"
          >
            {tr("condl.start", undefined, "Download to PS5")}
          </Button>
        )}
        {running && (
          <>
            <Spinner size={14} tone="accent" />
            <span className="text-xs" data-testid="condl-progress">
              {total > 0
                ? tr(
                    "condl.progress",
                    { sent: formatBytes(sent), total: formatBytes(total), pct: pct ?? 0 },
                    "The PS5 is downloading: {sent} of {total} ({pct}%)",
                  )
                : tr(
                    "condl.progress_unknown",
                    { sent: formatBytes(sent) },
                    "The PS5 is downloading: {sent}",
                  )}
            </span>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => stopWatchedJob(jobKey, watchDeps)}
              data-testid="condl-cancel"
            >
              {tr("linkdl.cancel", undefined, "Cancel")}
            </Button>
          </>
        )}
        {phase === "done" && (
          <span className="text-xs text-[var(--color-good)]" data-testid="condl-done">
            {tr("linkdl.done", { path: job?.dest ?? "" }, "Saved on the PS5 at {path}")}
          </span>
        )}
        {!running && (
          <Button size="sm" variant="ghost" onClick={close} className="phone:flex-1">
            {phase === "done"
              ? tr("linkdl.close", undefined, "Close")
              : tr("cancel", undefined, "Cancel")}
          </Button>
        )}
      </div>
      {error && (
        <p role="alert" className="mt-2 text-xs text-[var(--color-bad)]" data-testid="condl-error">
          {error}
        </p>
      )}
    </div>
  );
}
