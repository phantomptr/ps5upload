import { useCallback, useEffect, useRef, useState } from "react";
import { Type } from "lucide-react";
import { ApiError } from "../api";
import { t } from "../strings";
import {
  folderOf,
  nameBlocker,
  nameRoom,
  onShare,
  pendingName,
  pkgNameErrorText,
  readPkgNames,
  renamePkg,
  shareRenameOf,
  suggestName,
  type ConsolePkgNames,
} from "./pkgName";

/** What the field holds for one package, and the change Install makes first. */
export interface PkgNameState {
  /** The package's names as read; null until read, or when they can't be (the field then shows nothing). */
  names: ConsolePkgNames | null;
  value: string;
  all: boolean;
  /** The name is being changed. */
  busy: boolean;
  /** Why the last change did not work. */
  error: string | null;
  /** The names could not be read (a package on a share: it then installs with its own name). */
  unread?: boolean;
}

export interface PkgNameField {
  state: PkgNameState;
  setValue: (v: string) => void;
  setAll: (all: boolean) => void;
  /** Install's first step: changes the name when the field asks for it. True to go on with the install. */
  apply: () => Promise<boolean>;
  /** Why Install waits (a name that does not fit), or null. */
  blocker: string | null;
  /** A package on a share (#1140): the name Install carries to the queue, or null (no change). The
   *  file there is not changed: the console installs it with this name. */
  shareRename: { name: string; all: boolean } | null;
}

/**
 * The names of the package at `path` (a fake PS5 package on this console's drives or a share; null:
 * none), read once, and the change the field asks for. On this console Install changes the file
 * first (apply); on a share the name goes with the install instead (shareRename, #1140).
 */
export function usePkgName(path: string | null, fallback: (e: unknown) => string | null): PkgNameField {
  const [state, setState] = useState<PkgNameState>({ names: null, value: "", all: false, busy: false, error: null });
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    setState({ names: null, value: "", all: false, busy: false, error: null });
    if (!path) return;
    readPkgNames(path).then(
      (names) => {
        if (live.current) setState((s) => ({ ...s, names, value: names.name }));
      },
      () => {
        // nothing to offer: the package installs as it is
        if (live.current) setState((s) => ({ ...s, unread: true }));
      },
    );
    return () => {
      live.current = false;
    };
  }, [path]);
  const setValue = useCallback((value: string) => setState((s) => ({ ...s, value, error: null })), []);
  const setAll = useCallback((all: boolean) => setState((s) => ({ ...s, all, error: null })), []);
  const apply = useCallback(async (): Promise<boolean> => {
    const want = pendingName(state.names, state.value, state.all);
    // a share's package is not changed here: the name goes with the install (shareRename)
    if (!path || !want || state.names?.on_share) return true;
    setState((s) => ({ ...s, busy: true, error: null }));
    try {
      const r = await renamePkg(path, want.name, want.all);
      if (live.current)
        setState((s) => ({
          ...s,
          busy: false,
          names: s.names ? { ...s.names, name: r.name, other_names: want.all ? 0 : s.names.other_names } : s.names,
          value: r.name,
        }));
      return true;
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        if (live.current) setState((s) => ({ ...s, busy: false }));
        return false;
      }
      const text = pkgNameErrorText(e, fallback) ?? String(e);
      if (live.current) setState((s) => ({ ...s, busy: false, error: text }));
      return false;
    }
  }, [path, state.names, state.value, state.all, fallback]);
  const shareRename = shareRenameOf(state.names, state.value, state.all);
  return { state, setValue, setAll, apply, blocker: nameBlocker(state.names, state.value, state.all), shareRename };
}

/**
 * "Name on the PS5" in an install dialog (#1140): the name the package gives its game, in a field,
 * with the file's and the folder's name a tap away. Install changes it in the package first, or, for
 * a package on a share, in what the console reads as it installs. A package that can't be changed (a
 * share whose package could not be read, a read-only drive, an official one) says why and installs
 * with the name it has.
 */
export function PkgNameView({
  path,
  field,
}: {
  /** The package (its file and folder name are offered as names). */
  path: string;
  field: PkgNameField;
}) {
  const { state, setValue, setAll } = field;
  const { names } = state;
  const title = t("cw_pkg_name_title");
  if (onShare(path) && !names && state.unread)
    return (
      <section className="cw-pkgname" data-pkg-name="share">
        <h3 className="cw-pkgname-title">
          <Type aria-hidden />
          <span>{title}</span>
        </h3>
        <p className="cw-dim">{t("cw_pkg_name_share")}</p>
      </section>
    );
  if (!names) return null;
  const refusal = names.refusal ?? null;
  // a delta update (its name is the game's) and a package with no name have nothing to show
  if (refusal && (refusal.code === "patch" || refusal.code === "no_name")) return null;
  if (refusal || names.writable === false)
    return (
      <section className="cw-pkgname" data-pkg-name="refused">
        <h3 className="cw-pkgname-title">
          <Type aria-hidden />
          <span>{title}</span>
        </h3>
        {names.name ? <p dir="auto">{names.name}</p> : null}
        <p className="cw-dim" data-pkg-name-refusal="">
          {refusal?.code === "retail"
            ? t("cw_pkg_name_retail")
            : refusal
              ? t("cw_pkg_name_refused", { reason: refusal.reason })
              : t("cw_pkg_name_read_only")}
        </p>
      </section>
    );
  const room = nameRoom(names, state.value, state.all);
  const tooLong = room !== null && room.left < 0;
  const editing = state.value.trim() !== names.name;
  const fromFile = suggestName(path);
  const folder = folderOf(path);
  const fromFolder = folder ? suggestName(folder) : "";
  const offer = (label: string, v: string, action: string) =>
    v && v !== state.value.trim() ? (
      <button type="button" className="cw-focusable cw-button cw-pkgname-offer" data-action={action} disabled={state.busy} onClick={() => setValue(v)}>
        <span>{label}</span>
        <span className="cw-dim" dir="auto">
          {v}
        </span>
      </button>
    ) : null;
  return (
    <section className="cw-pkgname" data-pkg-name="">
      <label className="cw-field">
        <span className="cw-pkgname-title">
          <Type aria-hidden />
          <span>{title}</span>
        </span>
        <input
          className="cw-focusable cw-input"
          type="text"
          dir="auto"
          value={state.value}
          maxLength={names.max_bytes}
          aria-invalid={tooLong || undefined}
          disabled={state.busy}
          autoComplete="off"
          spellCheck={false}
          data-pkg-name-input=""
          onChange={(e) => setValue(e.target.value)}
        />
      </label>
      <div className="cw-pkgname-offers">
        {offer(t("cw_pkg_name_use_file"), fromFile, "pkg-name-file")}
        {fromFolder !== fromFile ? offer(t("cw_pkg_name_use_folder"), fromFolder, "pkg-name-folder") : null}
      </div>
      {room && tooLong ? (
        <p className="cw-field-error" role="alert" data-pkg-name-too-long="">
          {t("cw_pkg_name_too_long", { limit: room.limit, count: -room.left })}
        </p>
      ) : room && editing ? (
        <p className="cw-dim" data-pkg-name-left="">
          {t("cw_pkg_name_left", { count: room.left })}
        </p>
      ) : null}
      {names.other_names > 0 ? (
        <button
          type="button"
          role="checkbox"
          aria-checked={state.all}
          className="cw-focusable cw-button"
          data-action="pkg-name-all"
          disabled={state.busy}
          onClick={() => setAll(!state.all)}
        >
          <span>{t("cw_pkg_name_all", { count: names.other_names })}</span>
          <span className={`cw-tag${state.all ? " is-on" : ""}`}>{t(state.all ? "cw_settings_on" : "cw_settings_off")}</span>
        </button>
      ) : null}
      <p className="cw-dim">{t(names.on_share ? "cw_pkg_name_share_hint" : "cw_pkg_name_hint")}</p>
      {state.busy ? (
        <p className="cw-dim" role="status">
          {t("cw_pkg_name_saving")}
        </p>
      ) : null}
      {state.error ? (
        <p className="cw-field-error" role="alert" data-pkg-name-error="">
          {state.error}
        </p>
      ) : null}
    </section>
  );
}
