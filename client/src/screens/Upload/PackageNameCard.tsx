// "Name on the PS5" for a package picked on Upload & Install (#937): the name the package gives
// its game, in a field. Changing it rewrites the name inside the package file on the engine's
// computer (api/pkgName), before the package is installed. Only a fake package can be changed;
// an official one says why not.

import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { Type } from "lucide-react";

import { readPkgName, setPkgName, setPkgNames } from "../../api/pkgName";
import { Button, Checkbox, Input, SegmentedControl } from "../../components";
import { useLangStore, useTr } from "../../state/lang";
import {
  createNameFlow,
  eachOffered,
  eachRoom,
  languageLabel,
  nameRoom,
  saveBlocked,
  type NameFlowState,
} from "./pkgNameFlow";

/** A line that appears after something was done (the name changed, or is too long) is brought
 *  into view, clear of the sticky actions and the tab bar (the scroll area's
 *  `scroll-padding-bottom`, index.css): on a phone it appeared under them. */
const showWhole = (el: HTMLElement | null) => el?.scrollIntoView?.({ block: "nearest" });

export function PackageNameView({
  state,
  disabled = false,
  onValue,
  onAllLanguages,
  onSave,
  onMode,
  onEachValue,
}: {
  state: NameFlowState;
  /** The package is being sent or checked: nothing here can be changed meanwhile. */
  disabled?: boolean;
  onValue: (value: string) => void;
  onAllLanguages: (all: boolean) => void;
  onSave: () => void;
  /** One name, or "Per language" (#1024); without it only one name is offered. */
  onMode?: (mode: NameFlowState["mode"]) => void;
  onEachValue?: (key: string, value: string) => void;
}) {
  const tr = useTr();
  const uiLang = useLangStore((s) => s.lang);
  const { names } = state;
  // Nothing to show until the name is read, for a package that has none, and for a delta
  // update (its name is the game's).
  if (!names) return null;
  const refusal = names.refusal ?? null;
  if (refusal && (refusal.code === "patch" || refusal.code === "no_name")) return null;
  const title = tr("upload_pkg_name_title", undefined, "Name on the PS5");
  const locked = disabled || state.saving;
  // The package's room for the name, counted as the engine counts it (bytes): shown while the
  // name is being changed, and said here when it does not fit, before anything is sent.
  const room = nameRoom(state);
  const tooLong = room !== null && room.left < 0;
  const editing = room !== null && state.value.trim() !== names.name;
  const canEach = eachOffered(names) && !!onMode && !!onEachValue;
  const perLanguage = canEach && state.mode === "each";
  return (
    <section
      className="rounded-[var(--radius-panel)] border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] shadow-[var(--edge-highlight),var(--shadow-1)] mb-3 grid gap-2 p-4"
      data-testid="pkg-name-card"
    >
      <div className="flex items-center gap-2 text-sm font-medium">
        <Type size={16} className="text-[var(--color-muted)]" aria-hidden />
        <span>{title}</span>
      </div>
      {refusal ? (
        <>
          {names.name && <div className="truncate text-sm">{names.name}</div>}
          <p className="text-xs text-[var(--color-muted)]" data-testid="pkg-name-refusal">
            {refusal.code === "retail"
              ? tr(
                  "upload_pkg_name_retail",
                  undefined,
                  "This is an official package, so its name can't be changed: the name is covered by its publisher's signature.",
                )
              : tr(
                  "upload_pkg_name_refused",
                  { reason: refusal.reason },
                  "This package's name can't be changed: {reason}",
                )}
          </p>
        </>
      ) : (
        <>
          {canEach && (
            <SegmentedControl
              ariaLabel={title}
              value={perLanguage ? "each" : "one"}
              onChange={(v) => !locked && onMode?.(v === "each" ? "each" : "one")}
              segments={[
                { value: "one", label: tr("upload_pkg_name_mode_one", undefined, "One name") },
                { value: "each", label: tr("upload_pkg_name_mode_each", undefined, "Per language") },
              ]}
            />
          )}
          {perLanguage ? (
            <PerLanguageFields
              state={state}
              locked={locked}
              disabled={disabled}
              uiLang={uiLang}
              onEachValue={onEachValue!}
              onSave={onSave}
            />
          ) : (
            <>
              <div className="flex flex-wrap items-start gap-2">
                <div className="min-w-0 flex-1 basis-[14rem]">
                  <Input
                    aria-label={title}
                    // A game's name in its own direction: in Arabic a Latin name showed only its end.
                    dir="auto"
                    data-testid="pkg-name-input"
                    value={state.value}
                    // In characters, so only a first stop: the room is counted in bytes below.
                    maxLength={names.max_bytes}
                    aria-invalid={tooLong || undefined}
                    aria-describedby={room && (tooLong || editing) ? "pkg-name-room" : undefined}
                    disabled={locked}
                    onChange={(e) => onValue(e.currentTarget.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") onSave();
                    }}
                  />
                </div>
                <Button
                  variant="secondary"
                  size="sm"
                  data-testid="pkg-name-save"
                  loading={state.saving}
                  disabled={disabled || saveBlocked(state) !== null}
                  onClick={onSave}
                >
                  {tr("upload_pkg_name_save", undefined, "Change name")}
                </Button>
              </div>
              {room && tooLong ? (
                <p id="pkg-name-room" role="alert" ref={showWhole} className="text-xs text-[var(--color-bad)]" data-testid="pkg-name-too-long">
                  {tr(
                    "upload_pkg_name_too_long",
                    { count: -room.left, limit: room.limit },
                    "This name is too long for this package. Bytes that fit: {limit}. Bytes over: {count}. Make it shorter: letters with accents and non-Latin letters take more room.",
                  )}
                </p>
              ) : (
                room &&
                editing && (
                  <p id="pkg-name-room" className="text-xs tabular-nums text-[var(--color-muted)]" data-testid="pkg-name-room">
                    {tr("upload_pkg_name_left", { count: room.left }, "Bytes left for the name: {count}")}
                  </p>
                )
              )}
              {names.other_names > 0 && (
                <Checkbox
                  checked={state.allLanguages}
                  onChange={onAllLanguages}
                  disabled={locked}
                  label={tr(
                    "upload_pkg_name_all_v2",
                    { count: names.other_names },
                    "Use this name in every language (other names in the package: {count})",
                  )}
                />
              )}
            </>
          )}
          <p className="text-xs text-[var(--color-muted)]">
            {tr(
              "upload_pkg_name_hint",
              undefined,
              "Changes the name in the package file itself, before you install it. A game that is already installed keeps its name until you install it again.",
            )}
          </p>
          {state.saved && state.saved.changed > 0 && (
            <p ref={showWhole} className="text-xs text-[var(--color-good)]" data-testid="pkg-name-saved">
              {tr("upload_pkg_name_saved", undefined, "Name changed.")}
            </p>
          )}
          {state.saved?.warning && (
            <p className="text-xs text-[var(--color-muted)]">{state.saved.warning}</p>
          )}
          {state.error?.during === "save" && (
            <p className="text-xs text-[var(--color-bad)]" data-testid="pkg-name-error">
              {tr(
                "upload_pkg_name_failed",
                { reason: state.error.reason },
                "The name was not changed: {reason}",
              )}
            </p>
          )}
        </>
      )}
    </section>
  );
}

/** "Per language" (#1024): one field per name the package holds, labelled with its language and
 *  filled with its name. All of them share the package's room (a PS5 package keeps them in one
 *  place), counted under the fields as the engine counts it; Save is off, with the reason said,
 *  while they do not fit. */
function PerLanguageFields({
  state,
  locked,
  disabled,
  uiLang,
  onEachValue,
  onSave,
}: {
  state: NameFlowState;
  locked: boolean;
  disabled: boolean;
  uiLang: string;
  onEachValue: (key: string, value: string) => void;
  onSave: () => void;
}) {
  const tr = useTr();
  const names = state.names!;
  const room = eachRoom(state);
  const blocked = saveBlocked(state);
  const over = new Set(room?.over.map((o) => o.key));
  const label = (key: string) =>
    languageLabel(
      key,
      uiLang,
      key === "TITLE"
        ? tr("upload_pkg_name_lang_default", undefined, "Default")
        : tr("upload_pkg_name_lang_none", undefined, "Without a language"),
    );
  const firstOver = room?.over[0];
  const tooMany = room?.left != null && room.left < 0 ? -room.left : 0;
  return (
    <div className="grid gap-2" data-testid="pkg-name-each">
      {names.entries.map((e, i) => {
        const id = `pkg-name-each-${i}`;
        return (
          <label key={`${i}-${e.key}`} htmlFor={id} className="grid gap-1 text-xs text-[var(--color-muted)]">
            <span>{label(e.key)}</span>
            <Input
              id={id}
              dir="auto"
              data-testid={`pkg-name-each-${e.key || "none"}`}
              value={state.each[e.key] ?? e.name}
              maxLength={names.max_bytes}
              aria-invalid={over.has(e.key) || undefined}
              aria-describedby="pkg-name-each-room"
              disabled={locked}
              onChange={(ev) => onEachValue(e.key, ev.currentTarget.value)}
              onKeyDown={(ev) => {
                if (ev.key === "Enter") onSave();
              }}
            />
          </label>
        );
      })}
      <div id="pkg-name-each-room" className="grid gap-1 text-xs" aria-live="polite">
        {firstOver ? (
          <p role="alert" ref={showWhole} className="text-[var(--color-bad)]" data-testid="pkg-name-each-over">
            {tr(
              "upload_pkg_name_each_one_too_long",
              { language: label(firstOver.key), limit: firstOver.max },
              "The name for {language} is too long. Bytes that fit: {limit}. Save is off until it is shorter.",
            )}
          </p>
        ) : tooMany > 0 ? (
          <p role="alert" ref={showWhole} className="text-[var(--color-bad)]" data-testid="pkg-name-each-over">
            {tr(
              "upload_pkg_name_each_too_long",
              { count: tooMany },
              "These names don't fit in this package: all languages share the same room. Bytes over: {count}. Save is off until you make one of them shorter.",
            )}
          </p>
        ) : blocked === "empty" ? (
          <p className="text-[var(--color-bad)]" data-testid="pkg-name-each-empty">
            {tr("upload_pkg_name_each_empty", undefined, "A language's name can't be empty. Save is off until every field has a name.")}
          </p>
        ) : (
          room?.left != null && (
            <p className="tabular-nums text-[var(--color-muted)]" data-testid="pkg-name-each-room">
              {tr("upload_pkg_name_each_left", { count: room.left }, "Bytes left for all names: {count}")}
            </p>
          )
        )}
      </div>
      <div>
        <Button
          variant="secondary"
          size="sm"
          data-testid="pkg-name-save"
          loading={state.saving}
          disabled={disabled || blocked !== null}
          onClick={onSave}
        >
          {tr("upload_pkg_name_each_save", undefined, "Save names")}
        </Button>
      </div>
      <p className="text-xs text-[var(--color-muted)]">
        {tr(
          "upload_pkg_name_each_hint",
          undefined,
          "Each language keeps its own name. Only the names you change are written; the others stay as they are.",
        )}
      </p>
    </div>
  );
}

/** The field for the package at `path` (a file on the engine's computer). `onRenamed` runs once
 *  the package holds another name, so the screen reads its details again. */
export function PackageNameCard({
  path,
  disabled,
  onRenamed,
}: {
  path: string;
  disabled?: boolean;
  onRenamed?: (path: string) => void;
}) {
  const flow = useMemo(
    () => createNameFlow({ read: readPkgName, set: setPkgName, setEach: setPkgNames }),
    [],
  );
  const state = useSyncExternalStore(flow.subscribe, flow.get, flow.get);
  useEffect(() => {
    void flow.load(path);
  }, [flow, path]);
  // Told once per change, about the package the change was made to (not one picked since).
  const renamedRef = useRef(onRenamed);
  useEffect(() => {
    renamedRef.current = onRenamed;
  });
  const { saved, path: savedPath } = state;
  useEffect(() => {
    if (saved && saved.changed > 0 && savedPath) renamedRef.current?.(savedPath);
  }, [saved, savedPath]);
  return (
    <PackageNameView
      state={state}
      disabled={disabled}
      onValue={flow.setValue}
      onAllLanguages={flow.setAllLanguages}
      onSave={() => void flow.save()}
      onMode={flow.setMode}
      onEachValue={flow.setEachValue}
    />
  );
}
