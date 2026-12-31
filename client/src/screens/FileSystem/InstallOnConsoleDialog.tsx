import { useEffect, useMemo, useState } from "react";
import { Monitor, PackagePlus } from "lucide-react";

import { fetchVolumes, type Volume } from "../../api/ps5";
import { Button, Modal } from "../../components";
import { consoleAddr, hostOf } from "../../lib/addr";
import { installableElsewhere } from "../../lib/bulkPkgInstall";
import { driveList, installDrives, installSpaceWarningText } from "../../lib/installSpace";
import { useTr } from "../../state/lang";
import { useRosterStore } from "../../state/roster";

/** Whether a row of Files offers "Install on another console…": a package, or the first of its
 *  parts, and a second PS5 in the app. */
export function offersInstallElsewhere(
  entry: { name: string; kind: string },
  entries: readonly { name: string; kind: string; size: number }[],
  otherConsoles: number,
): boolean {
  return otherConsoles > 0 && entry.kind !== "dir" && installableElsewhere(entry.name, entries);
}

/** Install a package that lies on this PS5 on another one (#1439): pick the PS5, and it starts.
 *  That PS5 reads the package from here through this computer; nothing is copied first. */
export function InstallOnConsoleDialog({
  fromHost,
  name,
  size,
  onCancel,
  onConfirm,
}: {
  /** The PS5 the package is on: never offered. */
  fromHost: string;
  name: string;
  /** With all its parts. */
  size: number;
  onCancel: () => void;
  onConfirm: (targetHost: string) => void;
}) {
  const tr = useTr();
  const profiles = useRosterStore((s) => s.profiles);
  const others = useMemo(
    () => profiles.filter((p) => hostOf(p.host) !== hostOf(fromHost)),
    [profiles, fromHost],
  );
  const [target, setTarget] = useState(() => hostOf(others[0]?.host ?? ""));
  // The picked PS5's drives, once it answered; null while it is asked.
  const [answer, setAnswer] = useState<{ host: string; volumes: Volume[] | null } | null>(null);
  useEffect(() => {
    if (!target) return;
    let live = true;
    setAnswer(null);
    fetchVolumes(consoleAddr(target))
      .then((volumes) => live && setAnswer({ host: target, volumes }))
      .catch(() => live && setAnswer({ host: target, volumes: null }));
    return () => {
      live = false;
    };
  }, [target]);
  const targetName = others.find((p) => hostOf(p.host) === target)?.name || target;
  const unreachable = answer !== null && answer.volumes === null;
  const drives = installDrives(answer?.volumes ?? []);
  const short = installSpaceWarningText(name, drives, size);

  return (
    <Modal
      open
      onClose={onCancel}
      titleIcon={<PackagePlus size={18} />}
      title={tr("fs_install_on_title", { what: `"${name}"` }, `Install "${name}" on another console`)}
      footer={
        <div className="flex w-full flex-wrap items-center justify-end gap-2">
          <Button variant="ghost" onClick={onCancel}>
            {tr("cancel", undefined, "Cancel")}
          </Button>
          <Button
            variant="primary"
            leftIcon={<PackagePlus size={14} />}
            disabled={!target || !answer?.volumes}
            onClick={() => onConfirm(target)}
            data-testid="install-console-confirm"
          >
            {tr("fs_install_on_go", { name: targetName }, `Install on ${targetName}`)}
          </Button>
        </div>
      }
    >
      <div className="grid gap-4">
        <div
          className="grid gap-1 sm:grid-cols-2"
          role="radiogroup"
          aria-label={tr("fs_send_console", undefined, "To")}
        >
          {others.map((p) => {
            const h = hostOf(p.host);
            const on = h === target;
            return (
              <button
                key={h}
                type="button"
                role="radio"
                aria-checked={on}
                onClick={() => setTarget(h)}
                className={`border rounded-[var(--radius-card)] transition-[background-color,border-color,box-shadow] flex items-center gap-2 px-3.5 py-3 text-start text-sm ${
                  on
                    ? "border-[color-mix(in_srgb,var(--color-accent)_45%,transparent)] bg-[var(--color-surface-raised)] shadow-[var(--edge-highlight),var(--shadow-1)] ring-1 ring-[color-mix(in_srgb,var(--color-accent)_30%,transparent)]"
                    : "border-[var(--color-border)] bg-[var(--color-surface)] hover:bg-[var(--color-surface-raised)]"
                }`}
              >
                <Monitor size={16} className="shrink-0 text-[var(--color-muted)]" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{p.name || h}</span>
                  <span className="block truncate font-mono text-[11px] text-[var(--color-muted)]">{h}</span>
                </span>
              </button>
            );
          })}
        </div>
        {unreachable && (
          <p className="text-xs text-[var(--color-bad)]" role="alert">
            {tr(
              "fs_send_unreachable",
              { name: targetName },
              `${targetName} isn't answering. Check that it is on and its helper is running.`,
            )}
          </p>
        )}
        <p className="text-sm">
          {tr(
            "fs_install_on_body",
            { name: targetName },
            `${targetName} installs the package straight from this PS5, through this computer. Nothing is copied first, and the package stays here. Leave both PS5s and this computer on until the install is done.`,
          )}
        </p>
        {drives.length > 0 && (
          <p className="text-xs text-[var(--color-muted)]" data-testid="install-console-drives">
            {tr("fs_send_drives", { name: targetName }, `Drives on ${targetName}`)}: {driveList(drives)}
          </p>
        )}
        {short && (
          <p
            className="rounded-[var(--radius-field)] border border-[color-mix(in_srgb,var(--color-warn)_40%,transparent)] bg-[var(--color-warn-soft)] px-3 py-2 text-xs"
            data-testid="install-console-space"
          >
            {short}
          </p>
        )}
      </div>
    </Modal>
  );
}
