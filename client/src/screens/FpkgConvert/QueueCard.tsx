// Card ⑤ Queue: several games made one after another on this computer. Games are added under
// ① (several picked, or a folder of games) or with ④'s "Add this game to the queue"; this card
// lists them. Each takes ②–④'s choices as they were when it was added, and every one of them
// can be changed while it waits (#669). A game that should
// install or upload is handed to Upload & Install's queue once it is made: the transfer is
// that screen's, never a second one here.

import { useState } from "react";
import { ArrowDown, ArrowUp, Send, SlidersHorizontal, X } from "lucide-react";

import { Button, Card, Checkbox } from "../../components";
import {
  buildExtension,
  queueTags,
  type ConvertItem,
  type ConvertItemChange,
  type QueueTag,
} from "../../state/convertQueue";
import { isArchivePasswordError } from "../../state/fpkgConversion";
import { useTr } from "../../state/lang";
import { canShutDown, useShutdownAfter } from "../../state/shutdownAfter";
import { QueueItemOptions } from "./QueueItemOptions";

export interface QueueCardProps {
  items: ConvertItem[];
  running: boolean;
  /** The queue was making a game when its page was closed or reloaded: it waits for Start. */
  stoppedByClose?: boolean;
  /** The game being made is paused (#631): the rest wait for it. */
  paused?: boolean;
  /** Open Upload & Install, where a made game installs or uploads. */
  onOpenUpload: () => void;
  onStart: () => void;
  onStop: () => void;
  onRemove: (id: string) => void;
  /** A .rar refused for its password: try it again with this one. */
  onRetryPassword?: (id: string, password: string) => void;
  /** Change a waiting game's own choices. */
  onUpdate: (id: string, change: ConvertItemChange) => void;
  /** A console answers: installing and uploading can be chosen. */
  canInstall: boolean;
  host: string | null;
  /** A folder picker exists here. */
  canBrowse?: boolean;
  /** Pick a waiting game's output folder; null when the picker was closed. */
  onPickOutput?: () => Promise<string | null>;
  onMove: (id: string, delta: -1 | 1) => void;
  onClearFinished: () => void;
}

/** The game's name in its path. Paths on a server are percent-encoded; a local name may hold a
 *  plain "%" ("100% Orange Juice"), which is not an encoding and must not break the screen. */
export function nameOf(source: string): string {
  const last = source.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? source;
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

/** The password box of a queued .rar that was refused for its password. Kept in memory only. */
function PasswordRow({ onRetry }: { onRetry: (password: string) => void }) {
  const tr = useTr();
  const [password, setPassword] = useState("");
  return (
    <form
      className="flex flex-wrap items-center gap-2 border-t border-[var(--color-border)] px-3 py-2"
      data-testid="cq-password"
      onSubmit={(e) => {
        e.preventDefault();
        if (password) onRetry(password);
      }}
    >
      <input
        type="password"
        autoComplete="off"
        className="input min-w-0 flex-1"
        aria-label={tr("fpkg.archivePassword", undefined, "Archive password")}
        placeholder={tr("fpkg.archivePassword", undefined, "Archive password")}
        value={password}
        onChange={(e) => setPassword(e.target.value)}
      />
      <Button size="sm" type="submit" disabled={!password}>
        {tr("cq_password_retry", undefined, "Try again")}
      </Button>
    </form>
  );
}

export function QueueCard(p: QueueCardProps) {
  const tr = useTr();
  // The waiting game whose choices are open.
  const [editing, setEditing] = useState<string | null>(null);
  const armed = useShutdownAfter((s) => s.armed);
  const statusText: Record<ConvertItem["status"], string> = {
    pending: tr("cq_pending", undefined, "Waiting"),
    running: tr("cq_running", undefined, "Converting"),
    installing: tr("cq_installing", undefined, "Installing on the PS5"),
    handed: tr("cq_handed", undefined, "Sent to the console's queue"),
    done: tr("cq_done", undefined, "Done"),
    failed: tr("cq_failed", undefined, "Failed"),
    cancelled: tr("cq_cancelled", undefined, "Cancelled"),
  };
  const tagText = (t: QueueTag): string => {
    switch (t.kind) {
      case "zstd":
        return tr("cq_tag_zstd", { level: t.level }, "zstd {level}");
      case "lz4":
        return tr("cq_tag_lz4", undefined, "LZ4");
      case "unpack":
        return tr("cq_tag_unpack", undefined, "unpacked");
      case "no-emulator":
        return tr("cq_tag_no_emulator", undefined, "no AMPR emulator");
      case "free-archive":
        return tr("cq_tag_free_archive", undefined, "deletes archive");
      case "level":
        return t.level === "fast"
          ? tr("cq_tag_level_fast", undefined, "fast")
          : t.level === "smallest"
            ? tr("cq_tag_level_smallest", undefined, "smallest")
            : tr("cq_tag_level_balanced", undefined, "balanced");
      case "language":
        return t.code;
    }
  };
  const pending = p.items.filter((i) => i.status === "pending").length;
  const finished = p.items.some(
    (i) => i.status === "done" || i.status === "failed" || i.status === "handed" || i.status === "cancelled",
  );
  const sent = p.items.some((i) => i.status === "handed" || i.status === "installing");
  // Nothing queued: no card. ① says how games get here.
  // Except while the computer is to shut down: the switch must stay in reach.
  if (p.items.length === 0 && !armed) return null;
  const send = tr("send_title_v2", undefined, "Upload & Install");
  return (
    <Card padded={false} className="p-3.5 sm:p-4">
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-sm font-medium">{tr("cq_title_v2", undefined, "⑤ Queue")}</div>
          <div className="flex gap-2">
            {p.running ? (
              <Button size="sm" onClick={p.onStop}>
                {tr("cq_stop", undefined, "Stop after this one")}
              </Button>
            ) : pending > 0 ? (
              <Button size="sm" variant="primary" onClick={p.onStart}>
                {tr("cq_start", { count: pending }, "Convert {count} queued")}
              </Button>
            ) : null}
            {finished && (
              <Button size="sm" variant="ghost" onClick={p.onClearFinished}>
                {tr("cq_clear", undefined, "Clear finished")}
              </Button>
            )}
          </div>
        </div>

        <div className="-mt-1 text-xs text-[var(--color-muted)]" data-testid="cq-about">
          {tr(
            "cq_about",
            undefined,
            "Made one after another on this computer, each as ②, ③ and ④ were set when it was added. Add more under ①, even while the queue runs; change a waiting game with its options button.",
          )}{" "}
          {tr(
            "cq_then_send",
            { send },
            "A game set to install or upload goes on to {send}'s queue once it is made.",
          )}
        </div>

        {p.running ? (
          <div className="text-xs text-[var(--color-muted)]" data-testid="cq-page-note">
            {tr(
              "cq_page_close_note",
              undefined,
              "Closing this page does not stop the game being made. The next game starts only while this page is open.",
            )}
          </div>
        ) : p.stoppedByClose && pending > 0 ? (
          <div className="text-xs text-[var(--color-warn)]" role="status" data-testid="cq-stopped-by-close">
            {tr(
              "cq_stopped_by_close",
              undefined,
              "The queue stopped when this page was closed. The game it was making went on. Start the queue again to continue.",
            )}
          </div>
        ) : null}

        {canShutDown() && (p.running || pending > 0 || armed) && (
          <Checkbox
            checked={armed}
            onChange={(on) => useShutdownAfter.getState().arm(on)}
            label={tr("shutdown_after", undefined, "Shut down this computer when everything is done")}
            hint={tr(
              "shutdown_after_hint",
              undefined,
              "This once. It waits for the uploads and installs too, and you get a minute to cancel.",
            )}
          />
        )}

        {sent && (
          <div>
            <Button size="sm" variant="secondary" leftIcon={<Send size={14} />} onClick={p.onOpenUpload}>
              {tr("cq_open_send", { send }, "Open {send}")}
            </Button>
          </div>
        )}

        {p.items.length > 0 && (
          <ul className="divide-y divide-[var(--color-border)] rounded-[var(--radius-card)] border border-[var(--glass-edge)]">
            {p.items.map((i, idx) => (
              <li key={i.id} className="flex flex-col">
              <div className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm">
                <div className="min-w-0 flex-1 basis-[12rem]">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate font-medium" title={i.source}>
                      {nameOf(i.source)}
                    </span>
                    <span
                      className="shrink-0 rounded bg-[var(--color-surface-3)] px-1.5 py-px font-mono text-[10px] text-[var(--color-muted)]"
                      data-testid="cq-ext"
                    >
                      {i.build?.kind === "folder" ? tr("cq_ext_folder", undefined, "folder") : buildExtension(i.build)}
                    </span>
                    {/* The key choices, so a game set up wrongly shows before the queue runs (#905). */}
                    {queueTags(i).map((t) => (
                      <span
                        key={t.kind}
                        className={`shrink-0 rounded bg-[var(--color-surface-3)] px-1.5 py-px font-mono text-[10px] ${
                          // The one tag that says something is destroyed.
                          t.kind === "free-archive" ? "text-[var(--color-bad)]" : "text-[var(--color-muted)]"
                        }`}
                        data-testid={`cq-tag-${t.kind}`}
                      >
                        {tagText(t)}
                      </span>
                    ))}
                  </div>
                  <div
                    className={`truncate text-xs ${i.status === "failed" ? "text-[var(--color-bad)]" : "text-[var(--color-muted)]"}`}
                  >
                    {i.status === "running" && p.paused
                      ? tr("fpkg.paused_queue_waits", undefined, "Paused — the queue waits")
                      : statusText[i.status]}
                    {i.error
                      ? ` — ${i.error}`
                      : i.packagePath
                        ? ` — ${i.packagePath}`
                        : i.status === "pending" && i.outputDir?.trim()
                          ? ` — ${i.outputDir.trim()}`
                          : ""}
                  </div>
                </div>
                {i.status === "pending" && (
                  <>
                    <button
                      type="button"
                      onClick={() => setEditing(editing === i.id ? null : i.id)}
                      aria-label={tr("cq_options", undefined, "This game's choices")}
                      aria-expanded={editing === i.id}
                      title={tr("cq_options", undefined, "This game's choices")}
                      className={`rounded-full p-1.5 hover:bg-[var(--color-surface-3)] ${editing === i.id ? "text-[var(--color-accent-bright)]" : "text-[var(--color-muted)]"}`}
                    >
                      <SlidersHorizontal size={14} />
                    </button>
                    <button
                      type="button"
                      disabled={idx === 0}
                      onClick={() => p.onMove(i.id, -1)}
                      aria-label={tr("queue_move_up", undefined, "Move up")}
                      className="rounded-full p-1.5 text-[var(--color-muted)] hover:bg-[var(--color-surface-3)] disabled:opacity-30"
                    >
                      <ArrowUp size={14} />
                    </button>
                    <button
                      type="button"
                      disabled={idx === p.items.length - 1}
                      onClick={() => p.onMove(i.id, 1)}
                      aria-label={tr("queue_move_down", undefined, "Move down")}
                      className="rounded-full p-1.5 text-[var(--color-muted)] hover:bg-[var(--color-surface-3)] disabled:opacity-30"
                    >
                      <ArrowDown size={14} />
                    </button>
                  </>
                )}
                {i.status !== "running" && i.status !== "installing" && (
                  <button
                    type="button"
                    onClick={() => p.onRemove(i.id)}
                    aria-label={tr("queue_remove", undefined, "Remove from queue")}
                    className="rounded-full p-1.5 text-[var(--color-muted)] hover:bg-[var(--color-surface-3)]"
                  >
                    <X size={14} />
                  </button>
                )}
              </div>
              {i.status === "failed" && isArchivePasswordError(i.error) && p.onRetryPassword && (
                <PasswordRow onRetry={(pw) => p.onRetryPassword?.(i.id, pw)} />
              )}
              {editing === i.id && i.status === "pending" && (
                <QueueItemOptions
                  item={i}
                  canInstall={p.canInstall}
                  host={p.host}
                  canBrowse={p.canBrowse}
                  onPickOutput={p.onPickOutput}
                  onChange={(change) => p.onUpdate(i.id, change)}
                />
              )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </Card>
  );
}
