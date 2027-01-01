import { useCallback, useEffect, useRef, useState } from "react";
import { FilePlus2, Trash2 } from "lucide-react";

import {
  addOwnLibrary,
  lookAtOwnLibrary,
  OWN_LIBRARY_MAX_BYTES,
  ownLibraries,
  ownLibraryReason,
  removeOwnLibrary,
  type OwnLibraries,
  type OwnLibraryLook,
} from "../../api/ownLibraries";
import { Button, Callout, Spinner } from "../../components";
import { useConfirm } from "../../components/ConfirmDialog";
import { formatBytes } from "../../lib/format";
import { humanizeCaught } from "../../lib/humanizeError";
import { useStaleHostGuard } from "../../lib/staleHostGuard";
import { audit } from "../../state/auditLog";
import { useTr, type Translator } from "../../state/lang";
import { withConsolePrefix } from "../../state/roster";

/** Why this game can't take a library, for the engine's reason; null when it can. */
export function ownLibrariesBlocked(tr: Translator, state: OwnLibraries | null): string | null {
  if (!state || state.supported) return null;
  switch (state.reason) {
    case "package":
      return tr(
        "own_libs_no_package",
        undefined,
        "This game is installed from a package, and a package on the PS5 can't be changed.",
      );
    case "image":
      return tr(
        "own_libs_no_image",
        undefined,
        "This game plays from a disk image, which the PS5 only reads. Put the library in the game's fakelib folder before you make the image.",
      );
    case "other_folder":
      return tr(
        "own_libs_other_folder",
        undefined,
        "ShadowMount+ takes this game's libraries from another folder (backports or fakelib2), so one added here would not be used.",
      );
    default:
      return tr("own_libs_no_folder", undefined, "This works only for PS5 games that play from a folder on a drive.");
  }
}

/** Whether the game asks for the library, and that it takes another one's place: what the person
 *  reads before they say yes. */
export function ownLibraryQuestion(tr: Translator, look: OwnLibraryLook): string {
  const file = look.name;
  const asks =
    look.asks === "yes"
      ? tr("own_libs_asks_yes", { file }, "This game asks for {file}.")
      : look.asks === "no"
        ? tr("own_libs_asks_no", { file }, "This game doesn't ask for {file}, so it probably changes nothing.")
        : tr(
            "own_libs_asks_unknown",
            { file },
            "Could not check whether this game asks for {file}: its files can't be read.",
          );
  if (!look.exists) return asks;
  return `${asks} ${tr(
    "own_libs_exists",
    undefined,
    "There already is a library with this name. It's kept, and Remove puts it back.",
  )}`;
}

/** What went wrong, in the person's words; the engine's own text where there are none. */
export function ownLibraryError(tr: Translator, e: unknown, file: string): string {
  switch (ownLibraryReason(e)) {
    case "bad_name":
    case "not_a_library":
    case "too_large":
      return tr(
        "own_libs_bad_file",
        { file },
        "{file} can't be used. It has to be a whole PS5 library (.prx or .sprx), 32 MB at most.",
      );
    case "running":
      return tr("library_close_game_first", undefined, "This game is running. Close it first.");
    case "running_unknown":
      return tr(
        "own_libs_running_unknown",
        undefined,
        "Couldn't tell whether the game is running, so nothing was changed. Try again.",
      );
    case "changed":
      return changedText(tr, file);
    case "package":
    case "image":
    case "not_a_folder":
    case "other_folder":
      return ownLibrariesBlocked(tr, { supported: false, reason: ownLibraryReason(e), libraries: [] }) ?? "";
    default:
      return humanizeCaught(e);
  }
}

function changedText(tr: Translator, file: string): string {
  return tr(
    "own_libs_changed",
    { file },
    "{file} was changed after you added it, maybe by a backport. Undo that first.",
  );
}

/** The panel, from what is known. */
export function OwnLibrariesView({
  tr,
  open,
  state,
  busy,
  running,
  note,
  error,
  done,
  onChoose,
  onRemove,
}: {
  tr: Translator;
  /** The person opened it; otherwise only what they added is shown. */
  open: boolean;
  /** Null until the PS5 answered. */
  state: OwnLibraries | null;
  /** What is being done: "add", or the name of the library going out. */
  busy: string | null;
  running: boolean;
  /** Why an added library would not be used now (libraries are off for this game). */
  note?: string;
  error: string | null;
  done: string | null;
  onChoose: () => void;
  onRemove: (name: string) => void;
}) {
  const added = state?.libraries ?? [];
  if (!open && added.length === 0) return null;
  const blocked = ownLibrariesBlocked(tr, state);
  const close = running ? tr("library_close_game_first", undefined, "This game is running. Close it first.") : undefined;
  return (
    <div
      className="mt-3 flex flex-col gap-2 rounded-[var(--radius-field)] border border-[var(--color-border)] p-3 text-sm"
      data-testid="own-libraries"
    >
      {open && (
        <>
          <p>
            {tr(
              "own_libs_intro",
              undefined,
              "Give this one game a system library that your PS5's firmware doesn't have. It has to be your own file: PS5Upload includes none and can't tell you where to get one.",
            )}
          </p>
          <p className="text-xs text-[var(--color-muted)]">
            {tr(
              "own_libs_honest",
              undefined,
              "Not tried with a real game yet. The picture may change, or it may not. If the game doesn't start, remove the library again.",
            )}
          </p>
        </>
      )}
      {error && <Callout tone="error" title={error} />}
      {done && <Callout tone="success" title={done} />}
      {note && <p className="text-xs text-[var(--color-warn)]">{note}</p>}
      {open && !state && !error && <Spinner size={16} />}
      {open && blocked && (
        <p className="text-xs" data-testid="own-libraries-blocked">
          {blocked}
        </p>
      )}
      {open && state?.supported && (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="secondary"
            leftIcon={<FilePlus2 size={13} />}
            loading={busy === "add"}
            disabled={busy !== null || running}
            title={close}
            onClick={onChoose}
            data-testid="own-libraries-choose"
          >
            {tr("first_run_choose_file", undefined, "Choose file…")}
          </Button>
          {close && <span className="text-xs text-[var(--color-muted)]">{close}</span>}
        </div>
      )}
      {added.length > 0 && (
        <div>
          <h3 className="text-xs font-medium">{tr("own_libs_list", undefined, "Libraries you added")}</h3>
          <ul>
            {added.map((l) => (
              <li key={l.name} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1">
                <span className="break-all font-mono text-xs">{l.name}</span>
                <span className="text-xs text-[var(--color-muted)]">{formatBytes(l.size)}</span>
                <Button
                  size="sm"
                  variant="ghost"
                  leftIcon={<Trash2 size={13} />}
                  loading={busy === l.name}
                  disabled={busy !== null || running}
                  title={close}
                  onClick={() => onRemove(l.name)}
                >
                  {tr("activity_remove", undefined, "Remove")}
                </Button>
                {l.changed && (
                  <span className="text-xs text-[var(--color-warn)]">{changedText(tr, l.name)}</span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/** "Add a system library" on a game's page: the person's own .prx/.sprx file, for this one game,
 *  and the ones they added before with Remove. Nothing is started or closed from here. */
export function OwnLibrariesPanel({
  host,
  titleId,
  name,
  open,
  running,
  note,
  onAdded,
}: {
  host: string;
  titleId: string;
  name: string;
  open: boolean;
  running: boolean;
  note?: string;
  onAdded: () => void;
}) {
  const tr = useTr();
  const guard = useStaleHostGuard();
  const { confirm, dialog } = useConfirm();
  const input = useRef<HTMLInputElement>(null);
  const [state, setState] = useState<OwnLibraries | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const load = useCallback(() => ownLibraries(host, titleId).then(setState), [host, titleId]);
  useEffect(() => {
    // Closed, it only adds the list: a PS5 that doesn't answer is no news there.
    load().catch((e) => {
      if (open) setError(humanizeCaught(e));
    });
  }, [load, open]);

  const act = async (what: string, file: string, work: (at: string, stale: () => boolean) => Promise<void>) => {
    const probe = guard.capture();
    setBusy(what);
    setError(null);
    setDone(null);
    try {
      await work(probe.host, probe.isStale);
    } catch (e) {
      setError(ownLibraryError(tr, e, file));
    } finally {
      setBusy(null);
      // After a failure too: what is there now is what counts.
      if (!probe.isStale()) await load().catch(() => {});
    }
  };

  const add = (file: File) =>
    act("add", file.name, async (at, stale) => {
      if (file.size > OWN_LIBRARY_MAX_BYTES) throw Object.assign(new Error("too large"), { reason: "too_large" });
      const look = await lookAtOwnLibrary(at, titleId, file);
      if (stale()) return;
      const yes = await confirm({
        title: tr("own_libs_confirm_title", { file: look.name, name }, "Add {file} to {name}?"),
        message: ownLibraryQuestion(tr, look),
        confirmLabel: tr("cs_add_add", undefined, "Add"),
        // Nothing says that it helps: Enter must not add it by habit.
        destructive: look.asks !== "yes",
      });
      if (!yes || stale()) return;
      await addOwnLibrary(at, titleId, file, look.exists);
      audit("game_library_add", withConsolePrefix(at, name), { context: `${titleId} ${look.name}` });
      setDone(
        tr("own_libs_added", { file: look.name }, "{file} is added. The game uses it from its next start."),
      );
      onAdded();
    });

  const remove = (library: string) =>
    act(library, library, async (at) => {
      await removeOwnLibrary(at, titleId, library);
      audit("game_library_remove", withConsolePrefix(at, name), { context: `${titleId} ${library}` });
    });

  return (
    <>
      {dialog}
      <input
        ref={input}
        type="file"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          // The same file can be picked again after a failure.
          e.target.value = "";
          if (file) void add(file);
        }}
      />
      <OwnLibrariesView
        tr={tr}
        open={open}
        state={state}
        busy={busy}
        running={running}
        note={note}
        error={error}
        done={done}
        onChoose={() => input.current?.click()}
        onRemove={(l) => void remove(l)}
      />
    </>
  );
}
