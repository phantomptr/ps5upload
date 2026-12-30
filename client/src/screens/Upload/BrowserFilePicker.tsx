import { useEffect, useRef, useState } from "react";
import { Button, ErrorCard } from "../../components";
import { isStagingCancelled } from "../../lib/browserStaging";
import {
  canPickFolder,
  droppedItems,
  picksFromDrop,
  picksFromInput,
  sendablePicks,
  stagePicksWithTask,
  type DevicePick,
} from "../../lib/devicePick";
import { useTr } from "../../state/lang";
import type { BatchEntry } from "../../state/uploadBatch";
import { isTarArchiveName } from "../../lib/tarNames";

const isArchive = (name: string) => /\.(zip|7z|rar|[r-y]\d{2})$/i.test(name) || isTarArchiveName(name);

/** Files and folders of the browser's device become engine paths before entering the existing
 *  review/queue. They are picked here, or dropped anywhere on the page this is on. */
export default function BrowserFilePicker({
  onPicked,
  onDropActive,
}: {
  onPicked: (entries: BatchEntry[]) => void;
  /** Files are being dragged over the page. */
  onDropActive?: (over: boolean) => void;
}) {
  const tr = useTr();
  const box = useRef<HTMLDivElement>(null);
  const filesInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [leftOut, setLeftOut] = useState(false);
  const [percent, setPercent] = useState<number | null>(null);
  const stop = useRef<AbortController | null>(null);

  /** `read` gives the picks: a dropped folder is still to be read through. */
  async function stage(read: (signal: AbortSignal) => DevicePick[] | Promise<DevicePick[]>) {
    if (stop.current) return;
    const controller = new AbortController();
    stop.current = controller;
    setBusy(true);
    setError(null);
    setLeftOut(false);
    try {
      const { sendable: picks, leftOut } = sendablePicks(await read(controller.signal));
      setLeftOut(leftOut);
      if (picks.some((p) => p.kind === "file" && isArchive(p.file.name)))
        throw new Error(tr("browserFile.archive", "Archive uploads require the native app. Choose a plain file or disk image."));
      if (picks.length === 0) return;
      const review = (paths: string[]) =>
        onPicked(paths.map((path, i) => ({ path, isDir: picks[i].kind === "folder" })));
      const paths = await stagePicksWithTask(
        picks,
        undefined,
        (sent, total) => setPercent(total > 0 ? Math.floor((sent / total) * 100) : null),
        controller.signal,
        review,
      );
      review(paths);
    } catch (e) {
      if (!isStagingCancelled(e)) setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      setPercent(null);
      stop.current = null;
    }
  }

  // The whole page takes the drop, whatever is under the pointer. A page the app keeps while
  // another is shown takes none, and one with a window open on top only keeps the browser from
  // opening the file instead of the app.
  const drop = useRef({ stage, onDropActive });
  useEffect(() => {
    drop.current = { stage, onDropActive };
  });
  useEffect(() => {
    const mine = (e: DragEvent) =>
      !e.defaultPrevented &&
      !!e.dataTransfer?.types.includes("Files") &&
      !!box.current?.getClientRects().length;
    const free = () =>
      !stop.current &&
      !Array.from(document.querySelectorAll('[aria-modal="true"]')).some((m) => m.getClientRects().length);
    const over = (e: DragEvent) => {
      if (!mine(e)) return;
      e.preventDefault();
      e.dataTransfer!.dropEffect = free() ? "copy" : "none";
      drop.current.onDropActive?.(free());
    };
    const leave = (e: DragEvent) => {
      if (!e.relatedTarget) drop.current.onDropActive?.(false);
    };
    const dropped = (e: DragEvent) => {
      drop.current.onDropActive?.(false);
      if (!mine(e)) return;
      e.preventDefault();
      if (!free()) return;
      // The items are only readable while the event lasts: take them now, read them after.
      const items = droppedItems(e.dataTransfer!);
      void drop.current.stage((signal) => picksFromDrop(items, signal));
    };
    window.addEventListener("dragover", over);
    window.addEventListener("dragleave", leave);
    window.addEventListener("drop", dropped);
    return () => {
      window.removeEventListener("dragover", over);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("drop", dropped);
    };
  }, []);

  const onInput = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.currentTarget.files ?? []);
    e.currentTarget.value = "";
    if (files.length) void stage(() => picksFromInput(files));
  };
  return <div ref={box} className="rounded-xl border border-[var(--color-border)] p-4 space-y-2">
    <input ref={filesInput} type="file" multiple hidden onChange={onInput} />
    <input
      ref={(el) => {
        folderInput.current = el;
        // React has no prop for it: a folder picker, its files with their paths.
        el?.setAttribute("webkitdirectory", "");
      }}
      type="file"
      hidden
      onChange={onInput}
      data-testid="upload-device-folder"
    />
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="secondary" disabled={busy} onClick={() => filesInput.current?.click()}>
        {!busy
          ? tr("browserFile.choose", "From this device…")
          : percent === null
            ? tr("browserFile.staging", "Uploading to server…")
            : tr("browserFile.staging_percent", { percent }, `Uploading to server… ${percent}%`)}
      </Button>
      {!busy && canPickFolder() && (
        <Button variant="secondary" onClick={() => folderInput.current?.click()}>
          {tr("browserFile.choose_folder", "Folder from this device…")}
        </Button>
      )}
      {busy && (
        <Button variant="secondary" onClick={() => stop.current?.abort()}>
          {tr("task_cancel", "Cancel")}
        </Button>
      )}
    </div>
    <p className="text-xs text-[var(--color-muted)]">{tr("browserFile.hint_copy", "Choose files or folders from this device, or drop them anywhere on this page. They upload to the server first, then appear below for review before sending to the PS5. The server deletes its copy when the upload to the PS5 is done. Keep this tab open until the first upload finishes.")}</p>
    {leftOut && (
      <p role="status" className="text-xs text-[var(--color-warn)]">
        {tr("fs_device_empty_folder", "Empty folders aren't sent from a browser")}
      </p>
    )}
    {error && <ErrorCard title={error} />}
  </div>;
}
