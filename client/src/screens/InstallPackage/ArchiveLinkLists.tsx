import { Fragment, useState } from "react";
import { RotateCcw, X } from "lucide-react";

import { archiveLinksApi, type ArchiveLinkList, type ArchiveLinkStatus } from "../../api/archiveLinks";
import { Button } from "../../components";
import { ProgressBar } from "../../components/ProgressBar";
import { RateFigures } from "../../components/RateFigures";
import { formatBytes } from "../../lib/format";
import { rarPasswordProblem } from "../../lib/rarPassword";
import {
  archiveErrorText,
  archiveListDetail,
  archiveListDownloadTotals,
  archiveListsOf,
  changeArchiveLists,
  unconfirmedPackages,
  useArchiveLinksStore,
} from "../../state/archiveLinks";
import { loadArchivePasswords } from "../../state/archivePasswords";
import { useTr } from "../../state/lang";
import { RarPasswordPrompt } from "../Upload/RarPasswordPrompt";

/** The engine's lists of links for this console, the same in every window: how far each file and
 *  archive is, with Cancel and Retry. `onOpen` opens a downloaded archive in the card. */
export function ArchiveLinkLists({ host, onOpen }: { host: string; onOpen: (path: string) => void }) {
  const lists = useArchiveLinksStore((s) => s.lists);
  const [error, setError] = useState<string | null>(null);
  const run = (change: () => Promise<unknown>) => {
    setError(null);
    changeArchiveLists(change).catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  };
  const mine = archiveListsOf(lists, host);
  if (mine.length === 0) return null;
  return (
    <div className="mt-3 flex flex-col gap-3" data-testid="archive-link-lists">
      {mine.map((l) => (
        <ArchiveLinkListView key={l.id} list={l} run={run} onOpen={onOpen} />
      ))}
      {error && (
        <p role="alert" className="text-xs text-[var(--color-bad)]">
          {error}
        </p>
      )}
    </div>
  );
}

const RETRYABLE: readonly ArchiveLinkStatus[] = ["failed", "cancelled"];
const OPEN: readonly ArchiveLinkStatus[] = ["waiting", "running"];
/** What can be taken out of a list nothing works on: a file that failed, and an archive that asks
 *  for a password. Another archive's update may wait for that one, which could have its game. */
const STUCK: readonly ArchiveLinkStatus[] = ["failed", "needs_password"];

export function ArchiveLinkListView({
  list,
  run,
  onOpen,
}: {
  list: ArchiveLinkList;
  run: (change: () => Promise<unknown>) => void;
  onOpen: (path: string) => void;
}) {
  const tr = useTr();
  const words: Record<ArchiveLinkStatus, string> = {
    waiting: tr("cq_pending", undefined, "Waiting"),
    running: "",
    needs_password: tr("queue_rar_password_required", undefined, "This archive needs a password."),
    done: tr("cq_done", undefined, "Done"),
    unverified: tr("queue_install_unverified", undefined, "install accepted; verify on PS5 (package kept)"),
    failed: tr("cq_failed", undefined, "Failed"),
    cancelled: tr("cq_cancelled", undefined, "Cancelled"),
  };
  const asks = list.units.find((u) => u.status === "needs_password");
  /** A list the engine is done with is only "Done" when the PS5 confirmed every package. */
  const open = unconfirmedPackages(list);
  const ended: ArchiveLinkStatus = list.state === "done" && open.length > 0 ? "unverified" : (list.state as ArchiveLinkStatus);
  const kept = list.links.filter((l) => l.status === "done" && l.path);
  /** What a download had fetched when it stopped stays on this computer until the list is cleared. */
  const partKept = list.links.some((l) => (l.status === "cancelled" || l.status === "failed") && l.written > 0);
  const dlTotals = archiveListDownloadTotals(list);
  const showOverallDownload = dlTotals.runningCount > 0 && dlTotals.knownTotalBytes > 0;
  const row = (
    r: { id: string; status: ArchiveLinkStatus; error: string | null },
    name: string,
    done: number,
    total: number,
  ) => (
    <li key={r.id} className="flex flex-col gap-1">
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate" title={name}>
          {name}
        </span>
        <span className="shrink-0 tabular-nums text-[var(--color-muted)]">
          {r.status === "running" && total > 0 ? `${formatBytes(done)} / ${formatBytes(total)}` : words[r.status]}
        </span>
        {(OPEN.includes(r.status) || (STUCK.includes(r.status) && !list.active)) && (
          <Button
            variant="ghost"
            size="sm"
            aria-label={`${tr("cancel", undefined, "Cancel")}: ${name}`}
            onClick={() => run(() => archiveLinksApi.cancel(list.id, r.id))}
          >
            <X size={12} aria-hidden />
          </Button>
        )}
        {RETRYABLE.includes(r.status) && (
          <Button
            variant="ghost"
            size="sm"
            aria-label={`${tr("retry", undefined, "Retry")}: ${name}`}
            onClick={() => run(() => archiveLinksApi.retry(list.id, r.id))}
          >
            <RotateCcw size={12} aria-hidden />
          </Button>
        )}
      </div>
      {r.status === "running" && <ProgressBar value={total > 0 ? done / total : null} size="sm" />}
      {r.error && <p className="text-[var(--color-bad)]">{archiveErrorText(r.error)}</p>}
    </li>
  );
  return (
    <div className="rounded-[var(--radius-card)] border border-[var(--glass-edge)] bg-[var(--color-surface)] p-3 text-xs">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 basis-[12rem]" role="status">
          {list.active ? archiveListDetail(list) : words[ended]}
        </span>
        {list.active ? (
          <Button variant="secondary" size="sm" onClick={() => run(() => archiveLinksApi.cancel(list.id))}>
            {tr("cancel", undefined, "Cancel")}
          </Button>
        ) : (
          <>
            {(list.state === "failed" || list.state === "cancelled") && !list.code && (
              <Button variant="secondary" size="sm" onClick={() => run(() => archiveLinksApi.retry(list.id))}>
                {tr("retry", undefined, "Retry")}
              </Button>
            )}
            {list.first_archive && list.state !== "needs_password" && !(list.install && list.state === "done") && (
              <Button variant="secondary" size="sm" onClick={() => onOpen(list.first_archive as string)}>
                {tr("arcpkg.list.open", undefined, "Choose packages…")}
              </Button>
            )}
            <Button variant="ghost" size="sm" onClick={() => run(() => archiveLinksApi.remove(list.id))}>
              {tr("clear", undefined, "Clear")}
            </Button>
          </>
        )}
      </div>
      {showOverallDownload && (
        <div
          className="mb-2.5 flex flex-col gap-1 rounded-md border border-[var(--glass-edge)] bg-[var(--color-surface-2)]/40 px-2.5 py-2"
          data-testid="archive-links-overall"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <span className="font-medium text-[var(--color-text)] tabular-nums">
              {tr(
                "arcpkg.links.totalProgress",
                {
                  done: formatBytes(dlTotals.doneBytes),
                  total: formatBytes(dlTotals.knownTotalBytes),
                  doneFiles: dlTotals.doneCount,
                  totalFiles: dlTotals.totalCount,
                },
                "Total: {done} / {total} ({doneFiles}/{totalFiles} files)",
              )}
            </span>
            <RateFigures
              id={`archive-links-total-${list.id}`}
              done={dlTotals.doneBytes}
              total={dlTotals.allSizesKnown ? dlTotals.knownTotalBytes : 0}
              className="tabular-nums text-[var(--color-muted)]"
            />
          </div>
          <ProgressBar
            value={dlTotals.knownTotalBytes > 0 ? dlTotals.doneBytes / dlTotals.knownTotalBytes : null}
            size="sm"
          />
        </div>
      )}
      <ul className="flex flex-col gap-1.5">
        {list.links.map((l, i) =>
          row(l, l.name ?? tr("arcpkg.list.file", { n: i + 1 }, "File {n}"), l.written, l.total),
        )}
        {list.units.map((u) => {
          const names = u.packages.map((p) => p.name).join(", ");
          const unsure = u.packages.filter((p) => p.status === "unverified");
          // Its packages were handed over, but not all of them confirmed.
          const shown = u.status === "done" && unsure.length > 0 ? { ...u, status: "unverified" as const } : u;
          return (
            <Fragment key={u.id}>
              {row(shown, u.name ? tr("arcpkg.task", { name: u.name }, "Packages from {name}") : names, u.done_bytes, u.total_bytes)}
              {unsure.map((p) => (
                <li key={`${u.id}/${p.name}`} className="ps-3 text-[var(--color-warn)]" data-testid="archive-package-unverified">
                  <span className="break-words">
                    {p.name}: {p.message ?? words.unverified}
                  </span>
                </li>
              ))}
            </Fragment>
          );
        })}
      </ul>
      {asks && !list.active && (
        <RarPasswordPrompt
          problem={rarPasswordProblem(asks.code) ?? "required"}
          onSubmit={(pw, remember) =>
            run(async () => {
              await archiveLinksApi.password(list.id, pw, remember);
              // The engine saved it, or did not: the count is its to say.
              if (remember) void loadArchivePasswords();
            })
          }
        />
      )}
      {list.code === "no_first_part" && (
        <p className="mt-2 text-[var(--color-warn)]">
          {tr(
            "arcpkg.noFirstPart",
            undefined,
            "The files were downloaded, but none of them is the first part of an archive (.zip, .7z, .rar or .part1.rar). Check the links.",
          )}
        </p>
      )}
      {!list.active && kept.length > 0 && (
        <p className="mt-2 text-[var(--color-muted)]">
          {tr(
            "arcpkg.links.kept",
            { count: kept.length, dir: (kept[0].path as string).replace(/[\\/][^\\/]*$/, "") },
            "{count} downloaded file(s) are in {dir}. They are kept so the install can be retried; delete them when you are done.",
          )}
        </p>
      )}
      {!list.active && partKept && (
        <p className="mt-2 text-[var(--color-muted)]" data-testid="archive-partial-kept">
          {tr(
            "arcpkg.links.partKept",
            undefined,
            "What was downloaded of an unfinished file is kept, so Retry goes on from there. Clear removes it.",
          )}
        </p>
      )}
    </div>
  );
}
