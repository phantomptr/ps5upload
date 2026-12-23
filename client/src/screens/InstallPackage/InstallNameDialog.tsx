import { useEffect, useId, useMemo, useSyncExternalStore } from "react";

import { readConsolePkgName, type PkgRename } from "../../api/pkgName";
import { Button, Checkbox, Input, Modal, Spinner } from "../../components";
import { useTr } from "../../state/lang";
import { createNameFlow, nameRoom, saveBlocked } from "../Upload/pkgNameFlow";

/**
 * Install a package that is on the PS5 (a USB or extended drive, or its own storage), with the
 * name the game gets there (#1230). The name is read from the package on the console while the
 * dialog is open; Install needs no wait for it. From a drive the PS5 installs a copy, and the copy
 * gets the name: the file on the drive stays as it is.
 */
export function InstallNameDialog({
  host,
  path,
  fileName,
  copied,
  parts = false,
  message,
  explain = false,
  onClose,
  onInstall,
}: {
  host: string;
  path: string;
  fileName: string;
  /** Installed from a copy on internal storage (a package on a drive). */
  copied: boolean;
  /** A package in parts (#1317): only read, so its name is not offered. */
  parts?: boolean;
  message?: string;
  /** Opened to change the name: say why when it can't be. */
  explain?: boolean;
  onClose: () => void;
  onInstall: (rename: PkgRename | null) => void;
}) {
  const tr = useTr();
  const roomId = useId();
  const flow = useMemo(
    () =>
      createNameFlow({
        read: (p) => readConsolePkgName(host, p),
        // Changed as part of the install, not here.
        set: () => Promise.reject(new Error("not here")),
      }),
    [host],
  );
  const state = useSyncExternalStore(flow.subscribe, flow.get, flow.get);
  useEffect(() => {
    if (!parts) void flow.load(path);
  }, [flow, path, parts]);
  const { names } = state;
  const title = tr("upload_pkg_name_title", undefined, "Name on the PS5");
  const room = nameRoom(state);
  const tooLong = room !== null && room.left < 0;
  const typed = state.value.trim();
  const changed = !!names && !names.refusal && (typed !== names.name || state.allLanguages);
  // (saveBlocked: empty, too long, or nothing to change. Nothing to change installs as it is.)
  const bad = changed && saveBlocked(state) !== null;
  const why = names?.refusal
    ? names.refusal.code === "retail"
      ? tr(
          "upload_pkg_name_retail",
          undefined,
          "This is an official package, so its name can't be changed: the name is covered by its publisher's signature.",
        )
      : tr("upload_pkg_name_refused", { reason: names.refusal.reason }, "This package's name can't be changed: {reason}")
    : state.error
      ? tr("upload_pkg_name_refused", { reason: state.error.reason }, "This package's name can't be changed: {reason}")
      : null;
  const install = () => {
    if (bad) return;
    onInstall(changed ? { name: typed, allLanguages: state.allLanguages } : null);
  };
  return (
    <Modal
      open
      onClose={onClose}
      bodyClassName="px-6 py-5"
      title={tr("fs_install_confirm_title", { name: fileName }, `Install "${fileName}"?`)}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} data-testid="install-name-cancel">
            {tr("cancel", undefined, "Cancel")}
          </Button>
          <Button variant="primary" onClick={install} disabled={bad} data-testid="install-name-go">
            {tr("fs_install_action", undefined, "Install")}
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        {message && <p className="text-sm">{message}</p>}
        {names && !names.refusal ? (
          <div className="grid gap-2">
            <Input
              label={title}
              dir="auto"
              value={state.value}
              maxLength={names.max_bytes}
              aria-invalid={tooLong || undefined}
              aria-describedby={roomId}
              onChange={(e) => flow.setValue(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") install();
              }}
              data-testid="install-name-input"
            />
            <p id={roomId} className={`text-xs ${tooLong ? "text-[var(--color-bad)]" : "text-[var(--color-muted)]"}`} role={tooLong ? "alert" : undefined}>
              {tooLong
                ? tr(
                    "upload_pkg_name_too_long",
                    { count: -room.left, limit: room.limit },
                    "This name is too long for this package. Bytes that fit: {limit}. Bytes over: {count}. Make it shorter: letters with accents and non-Latin letters take more room.",
                  )
                : copied
                  ? tr("install_name_copy_hint", undefined, "The game gets this name on the PS5. Your file on the drive isn't changed.")
                  : tr(
                      "upload_pkg_name_hint",
                      undefined,
                      "Changes the name in the package file itself, before you install it. A game that is already installed keeps its name until you install it again.",
                    )}
            </p>
            {names.other_names > 0 && (
              <Checkbox
                checked={state.allLanguages}
                onChange={flow.setAllLanguages}
                label={tr(
                  "upload_pkg_name_all_v2",
                  { count: names.other_names },
                  "Use this name in every language (other names in the package: {count})",
                )}
              />
            )}
          </div>
        ) : state.loading ? (
          <p className="flex items-center gap-2 text-xs text-[var(--color-muted)]" data-testid="install-name-loading">
            <Spinner size={14} /> {title}
          </p>
        ) : explain && why ? (
          <p className="text-xs text-[var(--color-muted)]" data-testid="install-name-why">
            {why}
          </p>
        ) : null}
      </div>
    </Modal>
  );
}
