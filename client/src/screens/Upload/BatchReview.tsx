// Upload with several sources: the review list. Each row shows what it is, where it will land
// and what (if anything) is wrong; shared settings sit below; nothing is queued until Add.

import { useState } from "react";
import { AlertTriangle, CheckCircle2, Loader2, X, XCircle } from "lucide-react";

import { Button, OverflowMenu, Toggle } from "../../components";
import { formatBytes } from "../../lib/format";
import type { BatchCheck } from "../../lib/uploadBatch";
import type { ArchiveChoice } from "../../lib/archiveDefault";
import type { BatchRow } from "../../state/uploadBatch";
import { convertFirstState, type WorkshopHandOver } from "../../lib/convertFirst";
import { useTr } from "../../state/lang";
import type { PkgChoice } from "../../lib/pkgUploadChoice";
import type { InstallWay } from "../../state/installWay";
import { PkgChoiceField } from "./PkgChoiceField";
import { STICKY_ACTIONS } from "./stickyActions";

export interface BatchReviewProps {
  rows: BatchRow[];
  check: BatchCheck;
  /** Where a ready row lands; null until inspected. */
  destFor: (row: BatchRow) => string | null;
  sizeFor: (row: BatchRow) => number | null;
  kindLabel: (row: BatchRow) => string;
  /** The destination picker (the single-source one). */
  destination: React.ReactNode;
  strategy: "overwrite" | "resume";
  onStrategy: (s: "overwrite" | "resume") => void;
  /** Kind-specific options, shown only when the list holds that kind. */
  options: React.ReactNode;
  /** Rows that will be added. */
  addCount: number;
  canAdd: boolean;
  onAdd: (startNow: boolean) => void;
  /** Packages in the list: Install is then the main action. */
  installCount?: number;
  /** The rest, uploaded in the same click. */
  restCount?: number;
  /** How Install sends the packages: the way that works for this PS5. */
  way?: InstallWay;
  canInstall?: boolean;
  /** Install; `start` false is Add to queue, which only adds the rows. */
  onInstall?: (start: boolean) => void;
  /** Whether packages install by themselves once copied to the PS5 (the switch): what the other way
   *  is called while it is off. */
  installsAfterUpload?: boolean;
  /** Stream & install, whatever `way` says. */
  onStream?: () => void;
  canStream?: boolean;
  /** The list is being sent: a second press would send it again. */
  busy?: boolean;
  onRemove: (id: string) => void;
  onInclude: (id: string, include: boolean) => void;
  onPassword: (id: string, password: string) => void;
  /** An archive row: unpack it, or send it as it is (#645). */
  onArchiveChoice?: (id: string, choice: ArchiveChoice) => void;
  /** A .pkg row: install it, or copy it as a file. */
  onPkgChoice?: (id: string, choice: PkgChoice) => void;
  /** What the PS5 has of a package row already. */
  noteFor?: (row: BatchRow) => React.ReactNode;
  /** About all the listed packages together (the room they need). */
  packagesNote?: React.ReactNode;
  /** A row whose set has parts missing from the list: list them too. */
  onAddParts?: (id: string) => void;
  onClear: () => void;
  /** Hand the listed games, folders and images to the Workshop to convert first. */
  onConvert?: (state: WorkshopHandOver) => void;
}

function PasswordField({ onSubmit }: { onSubmit: (pw: string) => void }) {
  const tr = useTr();
  const [pw, setPw] = useState("");
  return (
    <form
      className="flex items-center gap-1"
      onSubmit={(e) => {
        e.preventDefault();
        if (pw) onSubmit(pw);
      }}
    >
      <input
        type="password"
        autoComplete="off"
        value={pw}
        onChange={(e) => setPw(e.target.value)}
        placeholder={tr("fpkg.archivePassword", undefined, "Archive password")}
        className="input input-sm w-36! text-xs"
      />
      <Button size="sm" type="submit" disabled={!pw}>
        {tr("batch_unlock", undefined, "Unlock")}
      </Button>
    </form>
  );
}

/** An archive row's choice: unpack it on the PS5, or send the archive as it is (#645). With
 *  nothing chosen (its listing could not tell) it asks, and the list waits for the answer. */
function ArchiveChoiceField({
  choice,
  onChoose,
}: {
  choice: ArchiveChoice | null;
  onChoose: (c: ArchiveChoice) => void;
}) {
  const tr = useTr();
  const opts: [ArchiveChoice, string][] = [
    ["unpack", tr("batch_archive_unpack", undefined, "Unpack")],
    ["as-is", tr("batch_archive_as_is", undefined, "Send as it is")],
  ];
  return (
    <div className="mt-1 flex flex-wrap items-center gap-2">
      <div role="radiogroup" className="inline-flex overflow-hidden rounded-[var(--radius-field)] border border-[var(--color-border)] text-xs">
        {opts.map(([value, label]) => (
          <button
            key={value}
            type="button"
            role="radio"
            aria-checked={choice === value}
            data-testid={`batch-archive-${value}`}
            onClick={() => onChoose(value)}
            className={
              "px-2 py-0.5 " +
              (choice === value
                ? "bg-[var(--color-accent-solid)] text-[var(--color-accent-contrast)]"
                : "text-[var(--color-muted)] hover:bg-[var(--color-surface-3)]")
            }
          >
            {label}
          </button>
        ))}
      </div>
      {!choice && (
        <span className="text-xs text-[var(--color-warn)]">
          {tr("batch_archive_choose", undefined, "Choose: unpack it, or send it as it is")}
        </span>
      )}
    </div>
  );
}

/** Rows drawn at first, and with each "Show more": thousands of files dropped at once would freeze
 *  the page. */
const ROWS_STEP = 100;

export function BatchReview(p: BatchReviewProps) {
  const [shown, setShown] = useState(ROWS_STEP);
  // A row that holds the list back (it asks something, or has another's destination) is always
  // there to be answered, up to a page of them at a time.
  const stops = new Set(Array.from(p.check.blocking).slice(0, ROWS_STEP));
  const drawn = p.rows.filter(
    (r, i) =>
      i < shown ||
      r.status === "needs-password" ||
      stops.has(r.id) ||
      (r.include && r.status === "ready" && r.source?.kind === "archive" && !r.archiveChoice),
  );
  const installs = !!p.onInstall && (p.installCount ?? 0) > 0;
  const rest = p.restCount ?? 0;
  const tr = useTr();
  const inspecting = p.rows.filter((r) => r.status === "inspecting").length;
  const convertState = convertFirstState(
    p.rows
      .filter((r) => r.include)
      .map((r) => ({ path: r.path, isDir: r.isDir, kind: r.source?.kind })),
  );
  return (
    <section className="mb-4 grid gap-3">
      <div className="rounded-[var(--radius-panel)] border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] shadow-[var(--edge-highlight),var(--shadow-1)]">
        <header className="flex items-center justify-between gap-2 border-b border-[var(--color-border)] px-4 py-2.5">
          <div className="text-sm font-semibold">
            {tr("batch_title", { count: p.rows.length }, "{count} sources")}
            {inspecting > 0 && (
              <span className="ms-2 font-normal text-[var(--color-muted)]">
                {tr("batch_inspecting", { count: inspecting }, "checking {count}…")}
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-end gap-1">
            {p.onConvert && convertState && (
              <Button
                size="sm"
                variant="ghost"
                data-testid="batch-convert-first"
                title={tr(
                  "batch_convert_first_hint",
                  undefined,
                  "Open the ticked games, folders and images in Workshop, to make packages, images or folders of them first",
                )}
                onClick={() => p.onConvert!(convertState)}
              >
                {tr("upload_convert_first", undefined, "Convert first")}
              </Button>
            )}
            <Button size="sm" variant="ghost" onClick={p.onClear}>
              {tr("batch_clear", undefined, "Clear list")}
            </Button>
          </div>
        </header>
        <ul className="divide-y divide-[var(--color-border)]">
          {drawn.map((r) => {
            const issues = p.check.issues.get(r.id) ?? [];
            const skipped = p.check.skip.has(r.id);
            const dest = p.destFor(r);
            const size = p.sizeFor(r);
            const name = r.path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? r.path;
            const archiveRow = r.status === "ready" && r.source?.kind === "archive";
            const undecided = archiveRow && !r.archiveChoice;
            return (
              <li key={r.id} className="flex items-start gap-3 px-4 py-2.5 text-sm">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={r.include}
                  disabled={r.status === "error"}
                  onChange={(e) => p.onInclude(r.id, e.target.checked)}
                  aria-label={tr("batch_include", { name }, "Include {name}")}
                />
                <span className="mt-0.5 shrink-0">
                  {r.status === "inspecting" ? (
                    <Loader2 size={14} className="animate-spin text-[var(--color-muted)]" />
                  ) : r.status === "error" ? (
                    <XCircle size={14} className="text-[var(--color-bad)]" />
                  ) : issues.length || r.status === "needs-password" || (undecided && r.include) ? (
                    <AlertTriangle size={14} className="text-[var(--color-warn)]" />
                  ) : (
                    <CheckCircle2 size={14} className="text-[var(--color-good)]" />
                  )}
                </span>
                <div className={`min-w-0 flex-1 ${r.include ? "" : "opacity-60"}`}>
                  <div className="flex flex-wrap items-baseline gap-x-2">
                    <span className="truncate font-medium" title={r.path}>
                      {name}
                    </span>
                    <span className="text-xs text-[var(--color-muted)]">{p.kindLabel(r)}</span>
                    {size != null && (
                      <span className="text-xs tabular-nums text-[var(--color-muted)]">{formatBytes(size)}</span>
                    )}
                  </div>
                  {dest && r.include && (
                    <div className="truncate font-mono text-xs text-[var(--color-muted)]" title={dest}>
                      → {dest}
                    </div>
                  )}
                  {r.error && <div className="text-xs text-[var(--color-bad)]">{r.error}</div>}
                  {skipped && (
                    <div className="text-xs text-[var(--color-muted)]">
                      {tr("batch_already_queued", undefined, "Already in the queue — skipped")}
                    </div>
                  )}
                  {issues.map((i) => (
                    <div key={i.text} className="text-xs text-[var(--color-warn)]">
                      {tr(i.key, i.vars, i.text)}
                      {!!i.missingParts && p.onAddParts && (
                        <Button
                          size="sm"
                          variant="secondary"
                          className="mt-1 flex"
                          onClick={() => p.onAddParts!(r.id)}
                          data-testid="batch-add-parts"
                        >
                          {tr("batch_add_parts", { count: i.missingParts }, "Add the other {count}")}
                        </Button>
                      )}
                    </div>
                  ))}
                  {r.include && p.noteFor?.(r)}
                  {archiveRow && p.onArchiveChoice && (
                    <ArchiveChoiceField
                      choice={r.archiveChoice}
                      onChoose={(c) => p.onArchiveChoice!(r.id, c)}
                    />
                  )}
                  {r.pkgChoice && p.onPkgChoice && (
                    <div className="mt-1">
                      <PkgChoiceField
                        choice={r.pkgChoice}
                        onChoose={(c) => p.onPkgChoice!(r.id, c)}
                      />
                    </div>
                  )}
                  {r.status === "needs-password" && (
                    <div className="mt-1">
                      <PasswordField onSubmit={(pw) => p.onPassword(r.id, pw)} />
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => p.onRemove(r.id)}
                  aria-label={tr("queue_remove", undefined, "Remove from queue")}
                  className="rounded-full p-1.5 text-[var(--color-muted)] hover:bg-[var(--color-surface-3)]"
                >
                  <X size={14} />
                </button>
              </li>
            );
          })}
        </ul>
        {drawn.length < p.rows.length && (
          <div className="border-t border-[var(--color-border)] px-4 py-2 text-center">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setShown((n) => n + ROWS_STEP)}
              data-testid="batch-show-more"
            >
              {tr("cw_files_rows_more", { n: p.rows.length - drawn.length }, "Show more rows ({n} left)")}
            </Button>
          </div>
        )}
      </div>

      {p.destination}

      <div className="rounded-[var(--radius-panel)] border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] shadow-[var(--edge-highlight),var(--shadow-1)] grid gap-3 p-4">
        <Toggle
          checked={p.strategy === "resume"}
          onChange={(on) => p.onStrategy(on ? "resume" : "overwrite")}
          label={tr("batch_resume", undefined, "Keep what's already on the PS5 (resume)")}
          hint={tr(
            "batch_resume_hint",
            undefined,
            "Off: every destination that already exists is replaced.",
          )}
        />
        {p.options}
      </div>

      {p.check.space.length > 0 && (
        <div className="rounded-[var(--radius-field)] border border-[color-mix(in_srgb,var(--color-warn)_40%,transparent)] bg-[var(--color-warn)]/10 px-3 py-2 text-sm text-[var(--color-warn)]">
          {p.check.space.map((s) => (
            <div key={s.text}>{tr(s.key, s.vars, s.text)}</div>
          ))}
        </div>
      )}

      {p.packagesNote}

      <div className={STICKY_ACTIONS} data-testid="batch-actions">
        {installs ? (
          <>
            <Button
              variant="primary"
              loading={p.busy}
              disabled={p.busy || !p.canInstall}
              onClick={() => p.onInstall!(true)}
              data-testid="batch-install"
            >
              {rest > 0
                ? tr(
                    "batch_install_and_upload",
                    { count: p.installCount ?? 0, rest },
                    "Install {count} and upload {rest}",
                  )
                : tr("batch_install_now", { count: p.installCount ?? 0 }, "Install {count}")}
            </Button>
            <Button disabled={p.busy || !p.canInstall} onClick={() => p.onInstall!(false)} data-testid="batch-add-install">
              {tr("batch_add", { count: (p.installCount ?? 0) + rest }, "Add {count} to queue")}
            </Button>
            <OverflowMenu
              ariaLabel={tr("more_actions", undefined, "More actions")}
              triggerVariant="secondary"
              triggerClassName="h-10 w-10 shrink-0 justify-center rounded-full px-0"
              items={[
                p.way === "upload"
                  ? {
                      label: tr("pkglib.streamInstall", undefined, "Stream & install"),
                      onSelect: () => p.onStream?.(),
                      disabled: p.busy || !p.canStream,
                      description: tr(
                        "upload_other_way_stream",
                        undefined,
                        "The PS5 fetches it from this computer, without a copy first.",
                      ),
                      testId: "batch-other-way",
                    }
                  : {
                      label: p.installsAfterUpload
                        ? tr("install.uploadInstall", undefined, "Upload & install")
                        : tr("batch_upload_now", { count: p.addCount }, "Upload {count} now"),
                      onSelect: () => p.onAdd(true),
                      disabled: p.busy || !p.canAdd,
                      description: p.installsAfterUpload
                        ? tr("upload_phone_upload_first", undefined, "Copies it to the PS5 first, then installs it.")
                        : undefined,
                      testId: "batch-other-way",
                    },
              ]}
            />
          </>
        ) : (
          <>
            <Button variant="primary" loading={p.busy} disabled={p.busy || !p.canAdd} onClick={() => p.onAdd(true)}>
              {tr("batch_upload_now", { count: p.addCount }, "Upload {count} now")}
            </Button>
            <Button disabled={p.busy || !p.canAdd} onClick={() => p.onAdd(false)}>
              {tr("batch_add", { count: p.addCount }, "Add {count} to queue")}
            </Button>
          </>
        )}
      </div>
    </section>
  );
}
