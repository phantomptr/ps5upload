import { useEffect, useState } from "react";
import { PencilLine, Sparkles } from "lucide-react";

import {
  collection,
  type CollectionLocation,
  type CopyNameInfo,
} from "../../api/collection";
import { Button, Input, Modal, Spinner } from "../../components";
import { isRemotePath } from "../../lib/remotePath";
import { copyInUse } from "../../state/copyActivity";
import { useTr } from "../../state/lang";
import { pushNotification } from "../../state/notifications";
import { reasonText } from "../Collection/trashCopies";
import {
  nameProblem,
  nameProblemText,
  renamedFiles,
  renameErrorText,
} from "./renameCopy";

/** Dialog that renames one copy in place, or gives it its canonical name. */
export function RenameCopyModal({
  loc,
  onClose,
  onRenamed,
}: {
  loc: CollectionLocation;
  onClose: () => void;
  /** Called with the copy's new path. */
  onRenamed: (path: string) => void;
}) {
  const tr = useTr();
  const [info, setInfo] = useState<CopyNameInfo | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const remote = isRemotePath(loc.absolute_path);
  const who = { name: loc.name, server: info?.server, remote };

  useEffect(() => {
    let live = true;
    collection
      .renameInfo(loc.absolute_path)
      .then((i) => {
        if (!live) return;
        setInfo(i);
        setTyped(i.stem);
      })
      .catch((e) => {
        if (live) setLoadError(renameErrorText(tr, e, { name: loc.name, remote }));
      });
    return () => {
      live = false;
    };
    // Not on `tr`: a language change must not read the name again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loc.absolute_path]);

  const max = info?.max_chars ?? 120;
  const files = info ? renamedFiles(info, typed) : [];
  const problem = info ? nameProblem(typed, max, files) : null;
  const problemText = typed.trim() === "" ? null : nameProblemText(tr, problem, max);
  const unchanged = !!info && typed.trim() === info.stem;
  const canonical = info?.canonical || null;
  const isCanonical = !!canonical && typed.trim() === canonical;

  const submit = async () => {
    if (!info || problem || unchanged || busy) return;
    if (copyInUse(loc.absolute_path)) {
      setError(reasonText(tr, "in_use", { name: loc.name, remote, raw: "" }));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const r = await collection.rename(loc.absolute_path, typed.trim());
      if (r.changed) {
        pushNotification(
          "info",
          tr("collection.renamed", { name: r.name }, "Renamed to {name}"),
        );
      }
      onRenamed(r.path);
      onClose();
    } catch (e) {
      setError(renameErrorText(tr, e, who));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      onClose={busy ? () => {} : onClose}
      size="lg"
      bodyClassName="px-4 py-4 sm:px-6"
      titleIcon={<PencilLine size={16} aria-hidden />}
      title={tr("collection.rename_title", { name: loc.name }, "Rename “{name}”")}
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <Button size="sm" variant="secondary" onClick={onClose} disabled={busy}>
            {tr("cancel", undefined, "Cancel")}
          </Button>
          <Button
            size="sm"
            leftIcon={<PencilLine size={13} />}
            loading={busy}
            disabled={!info || !!problem || unchanged}
            data-testid="rename-copy-go"
            onClick={() => void submit()}
          >
            {tr("collection.rename_go", undefined, "Rename")}
          </Button>
        </div>
      }
    >
      {!info && !loadError && (
        <div className="flex items-center gap-2 text-sm text-[var(--color-muted)]" role="status">
          <Spinner size={14} tone="inherit" />
          {tr("collection.rename_reading", undefined, "Reading its name…")}
        </div>
      )}
      {loadError && (
        <p className="text-sm text-[var(--color-warn)]" role="alert" data-testid="rename-copy-error">
          {loadError}
        </p>
      )}
      {info && (
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <Input
            // Select all, ready to type over.
            autoFocus
            onFocus={(e) => e.currentTarget.select()}
            label={
              info.folder
                ? tr("collection.rename_folder_label", undefined, "New folder name")
                : tr("collection.rename_label", undefined, "New file name")
            }
            labelHint={info.server ?? undefined}
            value={typed}
            onChange={(e) => {
              setTyped(e.target.value);
              setError(null);
            }}
            maxLength={max + 40}
            spellCheck={false}
            autoComplete="off"
            disabled={busy}
            data-testid="rename-copy-input"
            error={problemText ?? undefined}
            rightSlot={
              info.extension ? (
                <span className="pe-1 font-mono text-xs text-[var(--color-muted)]">
                  {info.extension}
                </span>
              ) : undefined
            }
          />

          <div className="rounded-[var(--radius-card)] border border-[var(--glass-edge)] bg-[var(--color-surface)] px-3 py-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium text-[var(--color-text)]">
                {tr("collection.rename_canonical", undefined, "Canonical package name")}
              </span>
              <Button
                size="sm"
                variant="secondary"
                leftIcon={<Sparkles size={13} />}
                disabled={!canonical || isCanonical || busy}
                data-testid="rename-copy-canonical"
                onClick={() => {
                  if (!canonical) return;
                  setTyped(canonical);
                  setError(null);
                }}
              >
                {isCanonical
                  ? tr("collection.rename_canonical_set", undefined, "Chosen")
                  : tr("collection.rename_canonical_use", undefined, "Use it")}
              </Button>
            </div>
            <p className="mt-1 break-all font-mono text-[0.6875rem] text-[var(--color-muted)]">
              {canonical
                ? `${canonical}${info.extension}`
                : tr(
                    "collection.rename_canonical_none",
                    undefined,
                    "Not known: what this copy is has not been read (scan again, or check the copy).",
                  )}
            </p>
            <p className="mt-1 text-[0.6875rem] text-[var(--color-muted)]">
              {tr(
                "collection.rename_canonical_hint",
                undefined,
                "The name Organize gives it: Title - TitleID - vVersion - Region - KIND.",
              )}
            </p>
          </div>

          {files.length > 1 && !problem && (
            <div className="text-xs text-[var(--color-muted)]">
              <p>
                {tr(
                  "collection.rename_parts",
                  { n: files.length },
                  "A split package: its {n} files are renamed together.",
                )}
              </p>
              <ul className="mt-1 break-all font-mono text-[0.6875rem]">
                {files.slice(0, 6).map((f) => (
                  <li key={f}>{f}</li>
                ))}
                {files.length > 6 && <li>…</li>}
              </ul>
            </div>
          )}

          {error && (
            <p className="text-sm text-[var(--color-warn)]" role="alert" data-testid="rename-copy-error">
              {error}
            </p>
          )}
        </form>
      )}
    </Modal>
  );
}
