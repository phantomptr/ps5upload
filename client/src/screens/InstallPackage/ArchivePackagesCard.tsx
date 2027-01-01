import { useEffect, useState } from "react";
import { FileArchive } from "lucide-react";

import { Button, Spinner } from "../../components";
import { Checkbox } from "../../components/Checkbox";
import { useConfirm } from "../../components/ConfirmDialog";
import { ProgressBar } from "../../components/ProgressBar";
import { formatBytes } from "../../lib/format";
import { RateFigures } from "../../components/RateFigures";
import { isAndroid } from "../../lib/platform";
import { isTauriEnv } from "../../lib/tauriEnv";
import { pickPath } from "../../lib/pickPath";
import { useLinkInstallPrefs } from "../../state/linkInstallPrefs";
import type { ArchiveRow } from "../../api/archiveEntries";
import type { RarPackage } from "../../api/links";
import { ArchiveRowList, ChoiceSummary } from "../../components/ArchiveChooser";
import { choiceOf } from "../../lib/archiveChoice";
import {
  archiveInstallFor,
  archiveLeftoversFor,
  chooseArchive,
  chooseArchivePackages,
  queuedInstallPaths,
  removeArchiveLeftovers,
  scanArchiveLeftovers,
  clearArchiveInstall,
  parseArchiveLinks,
  stopArchiveUnpack,
  runArchiveInstall,
  submitArchivePassword,
  useArchiveInstallStore,
} from "../../state/archiveInstall";
import { archiveLinksApi, NoArchiveLinks } from "../../api/archiveLinks";
import { changeArchiveLists } from "../../state/archiveLinks";
import { rememberArchivePassword } from "../../state/archivePasswords";
import { useTr } from "../../state/lang";
import { useUploadQueueStore } from "../../state/uploadQueue";
import type { ArchiveTarget } from "../../state/rarPackages";
import { RarPasswordPrompt } from "../Upload/RarPasswordPrompt";
import { ArchiveLinkLists } from "./ArchiveLinkLists";
import { SavedArchivePasswords } from "./SavedArchivePasswords";
import { Aria2RpcCard } from "../../components/Aria2RpcCard";

/** Example addresses, not words: nothing to translate. */
const LINKS_PLACEHOLDER =
  "https://example.com/game.part1.rar\nhttps://example.com/game.part2.rar";

/** Install the packages inside a ZIP, 7z or RAR (R6, #370): they are unpacked to the console
 *  over AVA1 (no extraction on this computer) and each is queued as its own install, base
 *  first. The run lives in a store (state/archiveInstall), so leaving this screen neither
 *  stops it nor forgets where it was. */
export function ArchivePackagesCard({ host }: { host: string }) {
  const tr = useTr();
  const st = useArchiveInstallStore((s) => archiveInstallFor(s, host));
  const busy = st?.busy ?? false;
  const phase = st?.phase ?? null;
  const insecure = useLinkInstallPrefs((s) => s.insecureFor(host));
  const [linksText, setLinksText] = useState("");
  const links = parseArchiveLinks(linksText);
  const [installToo, setInstallToo] = useState(true);
  const [adding, setAdding] = useState(false);
  const [linksError, setLinksError] = useState<string | null>(null);

  /** Hands the links to the engine, which works through them whatever becomes of this page. */
  async function addLinks() {
    setAdding(true);
    setLinksError(null);
    try {
      await changeArchiveLists(() => archiveLinksApi.add(host, links, { install: installToo, insecureTls: insecure }));
      setLinksText("");
    } catch (e) {
      setLinksError(
        e instanceof NoArchiveLinks
          ? tr("arcpkg.list.oldEngine", undefined, "This needs a newer PS5Upload on the computer that runs the engine. Update it first.")
          : e instanceof Error
            ? e.message
            : String(e),
      );
    } finally {
      setAdding(false);
    }
  }
  const leftovers = useArchiveInstallStore((s) => archiveLeftoversFor(s, host));
  // Read when asked (not a snapshot): a removal checks each folder again before each try.
  const queuedPaths = () =>
    queuedInstallPaths(useUploadQueueStore.getState().items, host);
  // While leftovers are being deleted, nothing may start that could use one of them.
  const removing = leftovers?.removing ?? false;
  const { confirm, dialog: confirmDialog } = useConfirm();
  // Look for folders earlier runs left behind: when the card opens, and after each run.
  useEffect(() => {
    if (!busy)
      void scanArchiveLeftovers(host, () =>
        queuedInstallPaths(useUploadQueueStore.getState().items, host),
      );
  }, [host, busy]);
  const leftoverBytes = (leftovers?.items ?? []).reduce((n, l) => n + l.bytes, 0);
  const noRoom = st?.target?.space.kind === "no_room";
  // The Android app reads .zip and .7z; its engine has no RAR reader.
  const noRar = isAndroid() && isTauriEnv();

  async function removeLeftovers() {
    const items = leftovers?.items ?? [];
    const ok = await confirm({
      title: tr(
        "arcpkg.leftovers.confirmTitle",
        { count: items.length },
        "Delete {count} unpacked folder(s) from the PS5?",
      ),
      message: `${items.map((l) => l.path).join("\n")}\n\n${tr(
        "arcpkg.leftovers.confirmBody",
        undefined,
        "Failed installs from these files cannot be retried afterwards.",
      )}`,
      confirmLabel: tr("arcpkg.leftovers.remove", undefined, "Remove"),
      destructive: true,
    });
    if (ok) await removeArchiveLeftovers(host, queuedPaths);
  }

  async function choose() {
    const picked = await pickPath({
      purpose: "archive",
      mode: "file",
      title: tr("arcpkg.pick", undefined, "Choose an archive"),
      filters: noRar
        ? [{ name: "ZIP, 7z", extensions: ["zip", "7z"] }]
        : [{ name: "ZIP, 7z, RAR", extensions: ["zip", "7z", "rar"] }],
    });
    if (picked) await chooseArchive(host, picked);
  }

  const phaseText = (() => {
    if (!phase) return null;
    switch (phase.phase) {
      case "listing":
        return tr("rarpkg.listing", undefined, "Reading the archive…");
      case "unpacking":
        return phase.total > 0
          ? tr(
              "rarpkg.unpacking",
              {
                sent: formatBytes(phase.sent),
                total: formatBytes(phase.total),
              },
              "Unpacking to the PS5: {sent} of {total}",
            )
          : tr("rarpkg.unpackingNoTotal", undefined, "Unpacking to the PS5…");
      case "reading":
        return tr(
          "rarpkg.reading",
          { n: phase.index, count: phase.count },
          "Checking package {n} of {count}…",
        );
      case "installing":
        return tr(
          "rarpkg.installing",
          { n: phase.index, count: phase.count, name: phase.name },
          "Installing {n} of {count}: {name}",
        );
    }
  })();
  const error =
    st?.error === "not_first"
      ? tr(
          "rarpkg.notFirst",
          undefined,
          "Choose the first part of the archive (the .rar or .part1.rar file).",
        )
      : st?.error === "not_archive"
        ? tr(
            "arcpkg.notArchive",
            undefined,
            "That file is not a .zip, .7z or .rar archive.",
          )
        : st?.error === "rar_needs_desktop"
            ? tr(
                "err_rar_phones",
                undefined,
                "RAR archives aren't supported on phones (the app uploads .zip and .7z only). Extract the .rar on a computer first, or use the desktop app.",
              )
            : (st?.error ?? null);

  return (
    <section
      className="rounded-[var(--radius-panel)] border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] shadow-[var(--edge-highlight),var(--shadow-1)] p-4"
      data-testid="archive-packages-card"
    >
      <header className="mb-1 flex items-center gap-2">
        <FileArchive size={15} aria-hidden />
        <h3 className="text-sm font-semibold">
          {tr("arcpkg.title", undefined, "Install packages from an archive")}
        </h3>
      </header>
      <p className="mb-3 text-xs text-[var(--color-muted)]">
        {noRar
          ? tr(
              "arcpkg.helpNoRar",
              undefined,
              "For a .zip or .7z that holds one or more .pkg files, in any folder. Only the packages are unpacked, straight to the PS5 (nothing is extracted on this device), then installed one by one: the base game before its update, then DLC. Password-protected files are not supported, and .rar needs the desktop app.",
            )
          : tr(
              "arcpkg.help",
              undefined,
              "For a .zip, .7z or .rar that holds one or more .pkg files, in any folder. Only the packages are unpacked, straight to the PS5 (nothing is extracted on this computer), then installed one by one: the base game before its update, then DLC. A multi-part RAR (.part1.rar, .part2.rar…) works: choose the first part and keep the rest beside it. A password is asked for when a RAR needs one; password-protected ZIP and 7z files are not supported.",
            )}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="secondary"
          size="sm"
          onClick={choose}
          disabled={busy || removing}
        >
          {tr("arcpkg.choose", undefined, "Choose archive…")}
        </Button>
        {st?.archive && (
          <span
            className="min-w-0 truncate font-mono text-xs text-[var(--color-muted)]"
            title={st.archive}
          >
            {st.archive.replace(/\\/g, "/").split("/").pop()}
          </span>
        )}
        {st && !busy && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => clearArchiveInstall(host)}
          >
            {tr("clear", undefined, "Clear")}
          </Button>
        )}
      </div>
      {/* Download links, to the parts of an archive, to archives or to packages: the engine works
          through them by itself (#1432, #1429). */}
      <details className="rounded-[var(--radius-card)] border border-[var(--glass-edge)] bg-[var(--color-surface)] mt-3 text-xs">
        <summary className="cursor-pointer px-3 py-2 text-[var(--color-text)]">
          {tr("arcpkg.links.title", undefined, "The archive is behind download links")}
        </summary>
        <div className="px-3 pb-3">
          <p className="mb-2 text-[var(--color-muted)]">
            {tr(
              "arcpkg.list.help",
              undefined,
              "Paste direct links, one per line: to an archive, to every part of a split one, or to packages. PS5Upload downloads the files to the computer it runs on (Downloads/ps5upload), which needs room for all of them. You can close this page, and the PS5 can be off: PS5Upload goes on once it is back.",
            )}
          </p>
          <textarea
            value={linksText}
            onChange={(e) => setLinksText(e.currentTarget.value)}
            disabled={adding}
            rows={3}
            placeholder={LINKS_PLACEHOLDER}
            className="input w-full! font-mono text-xs"
            data-testid="archive-links"
          />
          <div className="mt-2 flex flex-wrap items-center gap-3">
            <Button
              variant="secondary"
              size="sm"
              loading={adding}
              disabled={links.length === 0}
              onClick={() => void addLinks()}
              data-testid="archive-links-go"
            >
              {tr("arcpkg.links.go", { count: links.length }, "Download {count} file(s)")}
            </Button>
            <Checkbox
              checked={installToo}
              onChange={setInstallToo}
              label={tr("arcpkg.list.install", undefined, "Then unpack and install everything")}
            />
          </div>
          {linksError && (
            <p role="alert" className="mt-2 text-[var(--color-bad)]">
              {linksError}
            </p>
          )}
        </div>
      </details>
      <Aria2RpcCard host={host} collapsible />
      <ArchiveLinkLists host={host} onOpen={(path) => void chooseArchive(host, path)} />
      {!noRar && <SavedArchivePasswords />}
      {st?.inspecting && (
        <div className="mt-2 flex items-center gap-2 text-xs text-[var(--color-muted)]">
          <Spinner size={14} tone="accent" />
          {tr("rarpkg.listing", undefined, "Reading the archive…")}
        </div>
      )}
      {st?.passwordProblem && (
        <RarPasswordPrompt
          problem={st.passwordProblem}
          onSubmit={(pw, remember) => {
            // The engine saves it only if this archive does not refuse it.
            if (remember) void rememberArchivePassword(pw, st.archive);
            void submitArchivePassword(host, pw);
          }}
        />
      )}
      {st?.packages && st.packages.length > 0 && (
        <PackageChoice
          host={host}
          packages={st.packages}
          chosen={st.chosen ?? null}
          target={st.target}
          disabled={busy || removing}
          noRoom={noRoom}
        />
      )}
      {st?.packages && st.packages.length === 0 && (
        <p className="mt-2 text-xs text-[var(--color-warn)]">
          {tr(
            "rarpkg.none",
            undefined,
            "That archive has no .pkg files in it.",
          )}
        </p>
      )}
      {busy && phaseText && (
        <div className="mt-3" role="status">
          <div className="mb-1 flex items-center gap-2 text-xs">
            <Spinner size={14} tone="accent" />
            <span>
              {phaseText}
              {phase?.phase === "unpacking" && phase.total > 0 && (
                <RateFigures id="rarpkg-unpack" done={phase.sent} total={phase.total} prefix=" · " className="text-[var(--color-muted)]" />
              )}
            </span>
          </div>
          {phase?.phase === "unpacking" && phase.total > 0 && (
            <ProgressBar value={phase.sent / phase.total} size="sm" />
          )}
          {(phase?.phase === "reading" || phase?.phase === "installing") &&
            phase.count > 0 && (
              <ProgressBar value={(phase.index - 1) / phase.count} size="sm" />
            )}
          {st?.unpackJob && (
            <Button
              variant="ghost"
              size="sm"
              className="mt-2"
              disabled={st.stopRequested}
              onClick={() => void stopArchiveUnpack(host)}
              data-testid="archive-packages-stop"
            >
              {tr("stop", undefined, "Stop")}
            </Button>
          )}
          <p className="mt-1 text-[11px] text-[var(--color-muted)]">
            {tr(
              "arcpkg.keepsRunning",
              undefined,
              "This keeps running if you open another screen; it also shows in Tasks.",
            )}
          </p>
        </div>
      )}
      {st?.result && (
        <div className="mt-3 text-xs" role="status">
          <p
            className={
              st.result.ok
                ? "text-[var(--color-good)]"
                : "text-[var(--color-warn)]"
            }
          >
            {st.result.space
              ? tr(
                  "arcpkg.space.noRoom",
                  {
                    need: formatBytes(st.result.space.need),
                    room: formatBytes(st.result.space.room ?? 0),
                    drive: st.result.space.drive ?? "",
                  },
                  "Not enough space: needs {need}, only {room} free on {drive}. Free up space, or pick another drive for packages in Volumes.",
                )
              : st.result.message}
          </p>
          <ul className="mt-1 space-y-0.5">
            {st.result.outcomes
              .filter((o) => o.status !== "installed")
              .map((o) => (
                <li key={o.entry} className="text-[var(--color-muted)]">
                  {o.entry}: {o.message}
                </li>
              ))}
          </ul>
        </div>
      )}
      {error && (
        <p role="alert" className="mt-2 text-xs text-[var(--color-bad)]">
          {error}
        </p>
      )}
      {leftovers && leftovers.items.length > 0 && !busy && (
        <div
          className="mt-3 flex flex-wrap items-center gap-2 text-xs text-[var(--color-muted)]"
          data-testid="archive-leftovers"
        >
          <span title={leftovers.items.map((l) => l.path).join("\n")}>
            {tr(
              "arcpkg.leftovers.line",
              {
                count: leftovers.items.length,
                size: formatBytes(leftoverBytes),
              },
              "{count} leftover unpacked folder(s) on the PS5, {size}",
            )}
          </span>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void removeLeftovers()}
            disabled={leftovers.removing}
            data-testid="archive-leftovers-remove"
          >
            {leftovers.removing
              ? tr("arcpkg.leftovers.removing", undefined, "Removing…")
              : tr("arcpkg.leftovers.remove", undefined, "Remove")}
          </Button>
        </div>
      )}
      {leftovers?.error && (
        <p role="alert" className="mt-1 text-xs text-[var(--color-bad)]">
          {tr(
            "arcpkg.leftovers.failed",
            { error: leftovers.error },
            "Could not delete {error}",
          )}
        </p>
      )}
      {confirmDialog}
    </section>
  );
}

/** The archive's packages as chooser rows. */
export function packageRows(packages: readonly RarPackage[]): ArchiveRow[] {
  return packages.map((p) => ({
    path: p.path,
    kind: "package",
    size: p.size,
    files: 1,
    ...(p.info ? { package: p.info } : {}),
  }));
}

/** The ticks a choice shows: the chosen packages, or every one. */
export function packageTicks(packages: readonly RarPackage[], chosen: readonly string[] | null): Set<string> {
  return new Set(chosen ?? packages.map((p) => p.path));
}

/** "Choose files" for an install (#969): every package with its tick (all to start with), select
 *  all / none, where they go, and the run for the ticked ones. */
export function PackageChoice({
  host,
  packages,
  chosen,
  target,
  disabled,
  noRoom,
}: {
  host: string;
  packages: readonly RarPackage[];
  chosen: readonly string[] | null;
  target: ArchiveTarget | null;
  disabled: boolean;
  noRoom: boolean;
}) {
  const tr = useTr();
  const rows = packageRows(packages);
  const ticked = packageTicks(packages, chosen);
  const choice = choiceOf(rows, ticked);
  const set = (next: Set<string>) =>
    void chooseArchivePackages(
      host,
      packages.every((p) => next.has(p.path)) ? null : packages.map((p) => p.path).filter((p) => next.has(p)),
    );
  return (
    <div className="mt-3 flex flex-col gap-2" data-testid="archive-packages-choice">
      {packages.length > 1 && (
        <ChoiceSummary
          choice={choice}
          total={rows.length}
          disabled={disabled}
          onAll={() => set(new Set(packages.map((p) => p.path)))}
          onNone={() => set(new Set())}
        />
      )}
      <ArchiveRowList
        rows={rows}
        ticked={ticked}
        disabled={disabled || packages.length < 2}
        onToggle={(path, on) => {
          const next = new Set(ticked);
          if (on) next.add(path);
          else next.delete(path);
          set(next);
        }}
      />
      <TargetLine target={target} />
      <div>
        <Button
          variant="primary"
          size="sm"
          onClick={() => void runArchiveInstall(host)}
          disabled={disabled || noRoom || choice.count === 0}
          data-testid="archive-packages-run"
        >
          {tr("rarpkg.run", { count: choice.count }, "Unpack and install {count} package(s)")}
        </Button>
      </div>
    </div>
  );
}

/** Where the packages go on the PS5, and whether they fit, shown before the run starts. */
function TargetLine({ target }: { target: ArchiveTarget | null }) {
  const tr = useTr();
  if (!target) return null;
  const { space } = target;
  const sizes = {
    need: formatBytes(space.need),
    room: formatBytes(space.room ?? 0),
    drive: space.drive ?? "",
  };
  return (
    <div className="mb-2 space-y-0.5 text-xs" data-testid="archive-target">
      <p className="text-[var(--color-muted)]">
        {tr("arcpkg.target", undefined, "Unpacks to:")}{" "}
        <span className="break-all font-mono text-[var(--color-text)]">
          {target.dest}
        </span>
      </p>
      {space.kind === "fits" && (
        <p className="text-[var(--color-muted)]">
          {tr("arcpkg.space.fits", sizes, "Needs {need}; {room} free on {drive}.")}
        </p>
      )}
      {space.kind === "tight" && (
        <p className="text-[var(--color-warn)]">
          {tr(
            "arcpkg.space.tight",
            sizes,
            "Needs {need}; {room} free on {drive}. It may not fit.",
          )}
        </p>
      )}
      {space.kind === "no_room" && (
        <p role="alert" className="text-[var(--color-bad)]">
          {tr(
            "arcpkg.space.noRoom",
            sizes,
            "Not enough space: needs {need}, only {room} free on {drive}. Free up space, or pick another drive for packages in Volumes.",
          )}
        </p>
      )}
      {space.kind === "unknown" && (
        <p className="text-[var(--color-muted)]">
          {tr(
            "arcpkg.space.unknown",
            { need: sizes.need },
            "Needs {need}. Free space on the PS5 could not be read.",
          )}
        </p>
      )}
    </div>
  );
}
