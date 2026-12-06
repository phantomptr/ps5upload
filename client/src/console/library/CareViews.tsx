/**
 * Library care on the console (R3/R4): a game's duplicate copies ("Choose the copy to keep"), the
 * PS5Upload trash, Organize, Check the copy and Mount. The rules are in care.ts and organize.ts; the
 * helper does each step under a lease (payload/include/webui_care.h).
 *
 * Removing copies is never one press: the confirmation names every file with its size and place,
 * its safe choice (Cancel) has the focus, and the removal itself needs ✕ held for about a second.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Archive, ArchiveRestore, Check, Circle, CircleDot, FolderTree, HardDrive, Square, Trash2, Undo2, X } from "lucide-react";
import { formatBytes } from "../../lib/format";
import { MOUNT_DEFAULT_SUBPATH, MOUNT_PRESETS, resolveMountPath } from "../../lib/mountDest";
import { ApiError } from "../api";
import { errorText, volumeLabel, type Volume } from "../home/Home";
import { jobEndError, watchSmbJob } from "../files/smb";
import { t } from "../strings";
import { Modal } from "../ui/Modal";
import { refocusIfLost } from "../ui/restoreFocus";
import { topModal } from "../nav";
import {
  cancelCheck,
  careErrorText,
  checkVerdict,
  daysLeft,
  deleteShareCopy,
  duplicatesOf,
  emptyTrash,
  keepChoice,
  listTrash,
  loadBound,
  mountImage,
  readCheck,
  removalPlan,
  restoreTrash,
  startCheck,
  trashCopy,
  type Bound,
  type CheckStatus,
  type RemovalItem,
  type SizeOf,
  type TrashItem,
} from "./care";
import { formatText } from "./formatText";
import type { GameGroup, Part } from "./group";
import { CONSOLE_SOURCE, type Entry } from "./model";
import {
  applyOrganize,
  inside,
  lastOrganize,
  planOrganize,
  previewOrganize,
  readOrganize,
  scopeOf,
  undoOrganize,
  type OrgResult,
  type SkipReason,
} from "./organize";

const errText = (e: unknown, name: string) => careErrorText(e, name) ?? errorText(e) ?? (e instanceof ApiError ? e.code : String(e));

// ---- hold to delete ----

export const HOLD_MS = 1000;

/** One frame of a hold: "cancel" (let go too soon), "fire" (held long enough), or how far it is (0..1). */
export function holdStep(startedAt: number, now: number, held: boolean, holdMs = HOLD_MS): "cancel" | "fire" | number {
  const f = (now - startedAt) / holdMs;
  if (f >= 1) return "fire";
  if (!held) return "cancel";
  return Math.max(0, f);
}

/** The controller's ✕ (standard mapping button 0) is down on any pad. */
function padCrossDown(): boolean {
  try {
    const pads = typeof navigator !== "undefined" && typeof navigator.getGamepads === "function" ? navigator.getGamepads() : [];
    for (const p of Array.from(pads ?? [])) if (p && p.mapping === "standard" && p.buttons[0]?.pressed) return true;
  } catch {
    /* no pads */
  }
  return false;
}

type HoldSource = "pad" | "key" | "pointer";

/**
 * A button that acts only after it is held for HOLD_MS: ✕ on the controller, Enter on a keyboard, or
 * the pointer. A press let go early does nothing and says to hold it.
 */
export function HoldButton({ label, onFire, disabled, action }: { label: string; onFire: () => void; disabled?: boolean; action: string }) {
  const [progress, setProgress] = useState(0);
  const [hint, setHint] = useState(false);
  const keyDown = useRef(false);
  const pointerDown = useRef(false);
  const run = useRef<{ src: HoldSource; at: number } | null>(null);
  const frame = useRef(0);
  const fire = useRef(onFire);
  useEffect(() => {
    fire.current = onFire;
  }, [onFire]);

  useEffect(() => {
    const isEnter = (e: KeyboardEvent) => e.key === "Enter" || e.key === " " || e.keyCode === 13;
    const down = (e: KeyboardEvent) => {
      if (isEnter(e)) keyDown.current = true;
    };
    const up = (e: KeyboardEvent) => {
      if (isEnter(e)) keyDown.current = false;
    };
    window.addEventListener("keydown", down, true);
    window.addEventListener("keyup", up, true);
    return () => {
      window.removeEventListener("keydown", down, true);
      window.removeEventListener("keyup", up, true);
      cancelAnimationFrame(frame.current);
    };
  }, []);

  const held = (src: HoldSource) => (src === "pad" ? padCrossDown() : src === "key" ? keyDown.current : pointerDown.current);

  const start = (src: HoldSource) => {
    if (disabled || run.current) return;
    run.current = { src, at: performance.now() };
    setHint(false);
    const tick = () => {
      const r = run.current;
      if (!r) return;
      const step = holdStep(r.at, performance.now(), held(r.src));
      if (step === "cancel") {
        run.current = null;
        setProgress(0);
        setHint(true);
        return;
      }
      if (step === "fire") {
        run.current = null;
        setProgress(0);
        fire.current();
        return;
      }
      setProgress(step);
      frame.current = requestAnimationFrame(tick);
    };
    frame.current = requestAnimationFrame(tick);
  };

  return (
    <span className="cw-hold-wrap">
      <button
        type="button"
        className="cw-focusable cw-button is-danger cw-hold"
        data-action={action}
        disabled={disabled}
        aria-label={`${label}. ${t("cw_care_hold_hint")}`}
        style={{ "--cw-hold": String(progress) } as React.CSSProperties}
        onPointerDown={() => {
          pointerDown.current = true;
          start("pointer");
        }}
        onPointerUp={() => {
          pointerDown.current = false;
        }}
        onPointerLeave={() => {
          pointerDown.current = false;
        }}
        onClick={(ev) => {
          // a pointer press is already running; ✕ or Enter arrive as a click with no pointer detail
          if (ev.detail > 0) return;
          const src: HoldSource | null = padCrossDown() ? "pad" : keyDown.current ? "key" : null;
          if (src) start(src);
          else setHint(true);
        }}
      >
        <Trash2 aria-hidden />
        <span>{label}</span>
      </button>
      {hint ? (
        <span className="cw-dim cw-hold-hint" role="status">
          {t("cw_care_hold_hint")}
        </span>
      ) : null}
    </span>
  );
}

// ---- duplicates ----

function placeOf(e: Entry): string {
  return e.source === CONSOLE_SOURCE ? e.at.replace(/\/[^/]*$/, "") || "/" : `${e.sourceName} · ${e.path.replace(/\/[^/]*$/, "") || "/"}`;
}

/**
 * Duplicate copies on a game page with more than one full copy (#1096). The page never decides on
 * its own which copy stays when the copies differ: "Choose the copy to keep" lists them and the user
 * picks one per release. Only copies known to be the same bytes get "Keep one copy, free N".
 */
export function DuplicatesBox({ g, sizeOf, bound, onRemoved }: { g: GameGroup; sizeOf: SizeOf; bound: Bound | null; onRemoved: (gone: Entry[]) => void }) {
  const d = useMemo(() => duplicatesOf(g, sizeOf), [g, sizeOf]);
  const [picking, setPicking] = useState(false);
  const [plan, setPlan] = useState<{ keep: Entry[]; extra: Entry[] } | null>(null);
  if (d.sets.length === 0) return null;
  return (
    <div className="cw-care-dups" data-care="duplicates">
      <p className="cw-dim">{t("cw_care_dups_note", { n: d.extra.length + d.keep.length })}</p>
      {d.identical ? (
        <button type="button" className="cw-focusable cw-button is-danger" data-action="care-keep-one" onClick={() => setPlan({ keep: d.keep, extra: d.extra })}>
          <Trash2 aria-hidden />
          <span>{t("cw_care_keep_one", { size: formatBytes(d.bytes) })}</span>
        </button>
      ) : (
        <button type="button" className="cw-focusable cw-button" data-action="care-choose-keep" disabled={d.sizing} onClick={() => setPicking(true)}>
          <CircleDot aria-hidden />
          <span>{d.sizing ? t("cw_care_dups_sizing") : t("cw_care_choose_keep")}</span>
        </button>
      )}
      {picking ? (
        <KeepPicker
          title={g.title}
          sets={d.sets}
          sizeOf={sizeOf}
          onClose={() => setPicking(false)}
          onPicked={(picked) => {
            setPicking(false);
            setPlan(keepChoice(d.sets, picked));
          }}
        />
      ) : null}
      {plan ? (
        <RemovalDialog
          title={g.title}
          keep={plan.keep}
          items={removalPlan(plan.extra, sizeOf, bound)}
          onClose={() => setPlan(null)}
          onRemoved={(gone, done) => {
            // Some failed: the dialog stays open and says why (the page says what went).
            if (done) setPlan(null);
            onRemoved(gone);
          }}
        />
      ) : null}
    </div>
  );
}

/** One pick per set: the copy to keep. Nothing is picked at first; Next opens the removal list. */
export function KeepPicker({
  title,
  sets,
  sizeOf,
  onClose,
  onPicked,
}: {
  title: string;
  sets: Part[][];
  sizeOf: SizeOf;
  onClose: () => void;
  onPicked: (picked: Entry[]) => void;
}) {
  const [picked, setPicked] = useState<(Entry | null)[]>(() => sets.map(() => null));
  const ready = picked.every((e) => e != null);
  return (
    <Modal label={t("cw_care_pick_title", { name: title })} className="cw-sheet cw-care-remove" onBack={onClose}>
      <h2 className="cw-sheet-title">{t("cw_care_pick_title", { name: title })}</h2>
      <p className="cw-dim">{t("cw_care_pick_note")}</p>
      {sets.map((set, s) => (
        <ul key={s} className="cw-care-list" data-care="keep-list" role="radiogroup" aria-label={t("cw_care_pick_title", { name: title })}>
          {set.map((p) => {
            const on = picked[s] === p.entry;
            const size = sizeOf(p.entry);
            return (
              <li key={p.entry.key}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={on}
                  className="cw-focusable cw-button cw-care-item"
                  data-care-keep={p.entry.at}
                  onClick={() => setPicked(picked.map((x, k) => (k === s ? p.entry : x)))}
                >
                  {on ? <CircleDot aria-hidden /> : <Circle aria-hidden />}
                  <span className="cw-care-item-text">
                    <span dir="auto">{p.entry.name}</span>
                    <span className="cw-dim">
                      {[formatText(p.format), size != null ? formatBytes(size) : t("cw_care_size_unknown"), placeOf(p.entry)].join(" · ")}
                    </span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      ))}
      <div className="cw-dialog-buttons">
        <button type="button" className="cw-focusable cw-button" data-nav-default="" data-action="care-pick-cancel" onClick={onClose}>
          <X aria-hidden />
          <span>{t("cw_care_keep_all")}</span>
        </button>
        <button
          type="button"
          className="cw-focusable cw-button is-primary"
          data-action="care-pick-next"
          disabled={!ready}
          onClick={() => onPicked(picked.filter((e): e is Entry => e != null))}
        >
          <Check aria-hidden />
          <span>{t("cw_care_pick_next")}</span>
        </button>
      </div>
    </Modal>
  );
}

/** Removes each copy in turn: what went, and each failure in words ("name: why"). */
export async function runRemoval(
  chosen: RemovalItem[],
  title: string,
  remove: (i: RemovalItem, title: string) => Promise<void>,
): Promise<{ gone: Entry[]; failed: string[] }> {
  const gone: Entry[] = [];
  const failed: string[] = [];
  for (const i of chosen) {
    try {
      await remove(i, title);
      gone.push(i.entry);
    } catch (e) {
      failed.push(`${i.entry.name}: ${errText(e, i.entry.name)}`);
    }
  }
  return { gone, failed };
}

/** What the removal of `items` frees, ticked ones only. */
export function removalBytes(items: RemovalItem[]): number {
  return items.reduce((n, i) => n + (i.selected && i.size ? i.size : 0), 0);
}

/** Organize's plan for `root`. What the console uses is read first when it is not known yet (Organize
 *  opened from the grid, before any game page), so the preview never lists a move of a registered
 *  game or a mounted image (the helper would skip it anyway). */
export async function organizePlan(
  entries: Entry[],
  root: string,
  bound: Bound | null,
  load: () => Promise<Bound | null> = () => loadBound(),
): Promise<ReturnType<typeof planOrganize>> {
  return planOrganize(entries, root, bound ?? (await load()));
}

export function RemovalDialog({
  title,
  keep,
  items: initial,
  onClose,
  onRemoved,
  remove = removeOne,
}: {
  title: string;
  keep: Entry[];
  items: RemovalItem[];
  onClose: () => void;
  /** `done`: nothing failed (the dialog may close); otherwise it stays open with the failures. */
  onRemoved: (gone: Entry[], done: boolean) => void;
  /** One copy's removal (tests pass their own). */
  remove?: (i: RemovalItem, title: string) => Promise<void>;
}) {
  const [items, setItems] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  const chosen = items.filter((i) => i.selected);
  const anyFinal = chosen.some((i) => i.final);
  const anyTrash = chosen.some((i) => !i.final);
  const go = async () => {
    setBusy(true);
    const { gone, failed } = await runRemoval(chosen, title, remove);
    setBusy(false);
    setErrors(failed);
    // what went leaves the list: a second hold only retries what failed
    if (gone.length) setItems((now) => now.filter((i) => !gone.includes(i.entry)));
    if (gone.length) onRemoved(gone, failed.length === 0);
    else if (!failed.length) onClose();
  };
  return (
    <Modal label={t("cw_care_remove_title", { name: title })} className="cw-sheet cw-care-remove" onBack={onClose}>
      <h2 className="cw-sheet-title">{t("cw_care_remove_title", { name: title })}</h2>
      <p className="cw-dim">{t("cw_care_keeps", { list: keep.map((e) => `${e.name} (${placeOf(e)})`).join(", ") })}</p>
      <ul className="cw-care-list" data-care="removal-list">
        {items.map((i, n) => (
          <li key={i.entry.key}>
            <button
              type="button"
              role="checkbox"
              aria-checked={i.selected}
              className="cw-focusable cw-button cw-care-item"
              data-care-item={i.entry.at}
              disabled={i.inUse != null || busy}
              onClick={() => setItems(items.map((x, k) => (k === n ? { ...x, selected: !x.selected } : x)))}
            >
              {i.selected ? <Check aria-hidden /> : <Square aria-hidden />}
              <span className="cw-care-item-text">
                <span dir="auto">{i.entry.name}</span>
                <span className="cw-dim">
                  {[i.size != null ? formatBytes(i.size) : t("cw_care_size_unknown"), placeOf(i.entry)].join(" · ")}
                </span>
                <span className={i.final ? "cw-field-error" : "cw-dim"}>
                  {i.inUse === "registered"
                    ? t("cw_care_in_use_registered")
                    : i.inUse === "mounted"
                      ? t("cw_care_in_use_mounted")
                      : i.final
                        ? t("cw_care_share_final")
                        : t("cw_care_to_trash")}
                </span>
              </span>
            </button>
          </li>
        ))}
      </ul>
      {anyTrash ? <p className="cw-dim">{t("cw_care_trash_note")}</p> : null}
      {anyFinal ? <p className="cw-msg is-error">{t("cw_care_final_note")}</p> : null}
      {errors.length ? (
        <p className="cw-msg is-error" role="alert">
          {errors.join(" · ")}
        </p>
      ) : null}
      <div className="cw-dialog-buttons">
        <button type="button" className="cw-focusable cw-button" data-nav-default="" data-action="care-remove-cancel" onClick={onClose} disabled={busy}>
          <X aria-hidden />
          <span>{t("cw_care_keep_all")}</span>
        </button>
        <HoldButton
          action="care-remove-go"
          disabled={busy || chosen.length === 0}
          label={
            busy
              ? t("cw_care_removing")
              : anyFinal && !anyTrash
                ? t("cw_care_delete_n", { n: chosen.length, size: formatBytes(removalBytes(items)) })
                : t("cw_care_remove_n", { n: chosen.length, size: formatBytes(removalBytes(items)) })
          }
          onFire={() => void go()}
        />
      </div>
    </Modal>
  );
}

async function removeOne(i: RemovalItem, title: string): Promise<void> {
  if (!i.final) {
    await trashCopy(i.entry, title);
    return;
  }
  const job = await deleteShareCopy(i.entry);
  const end = await watchSmbJob(job, { stopped: () => false });
  if (end.end !== "done") throw jobEndError(end);
}

// ---- the trash ----

export function TrashSheet({ onClose, onRestored }: { onClose: () => void; onRestored: () => void }) {
  const [items, setItems] = useState<TrashItem[] | null>(null);
  const [message, setMessage] = useState<{ tone: "error" | "info"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const reload = useCallback(() => {
    listTrash().then(setItems, (e: unknown) => {
      setItems([]);
      setMessage({ tone: "error", text: errText(e, "") });
    });
  }, []);
  useEffect(reload, [reload]);
  const [now] = useState(() => Math.floor(Date.now() / 1000));
  const drives = [...new Set((items ?? []).map((i) => i.drive))];
  const act = async (fn: () => Promise<unknown>, done: string) => {
    setBusy(true);
    try {
      await fn();
      setMessage({ tone: "info", text: done });
    } catch (e) {
      setMessage({ tone: "error", text: errText(e, "") });
    }
    setBusy(false);
    reload();
  };
  return (
    <Modal label={t("cw_care_trash_title")} className="cw-sheet cw-care-trash" onBack={onClose}>
      <h2 className="cw-sheet-title">{t("cw_care_trash_title")}</h2>
      <p className="cw-dim">{t("cw_care_trash_about")}</p>
      {message ? (
        <p className={`cw-msg ${message.tone === "error" ? "is-error" : "is-info"}`} role="status">
          {message.text}
        </p>
      ) : null}
      {items == null ? (
        <p className="cw-dim">{t("cw_games_loading")}</p>
      ) : items.length === 0 ? (
        <p className="cw-dim">{t("cw_care_trash_empty")}</p>
      ) : (
        <ul className="cw-care-list" data-care="trash-list">
          {items.map((i, n) => (
            <li key={`${i.drive}/${i.id}`} className="cw-care-trash-item">
              <span className="cw-care-item-text">
                <span dir="auto">{i.title || i.name}</span>
                <span className="cw-dim cw-mono">{i.origin}</span>
                <span className="cw-dim">{[formatBytes(i.size), t("cw_care_trash_days", { n: daysLeft(i, now) })].join(" · ")}</span>
              </span>
              <button
                type="button"
                className="cw-focusable cw-button"
                data-nav-default={n === 0 ? "" : undefined}
                data-action="care-restore"
                disabled={busy}
                onClick={() =>
                  void act(async () => {
                    await restoreTrash(i);
                    onRestored();
                  }, t("cw_care_restored", { name: i.name }))
                }
              >
                <ArchiveRestore aria-hidden />
                <span>{t("cw_care_restore")}</span>
              </button>
              <HoldButton action="care-trash-remove" label={t("cw_care_remove_now")} disabled={busy} onFire={() => void act(() => emptyTrash(i.drive, i.id), t("cw_care_removed_now", { name: i.name }))} />
            </li>
          ))}
        </ul>
      )}
      <div className="cw-dialog-buttons">
        <button type="button" className="cw-focusable cw-button" data-action="care-trash-close" onClick={onClose}>
          <X aria-hidden />
          <span>{t("cw_files_close")}</span>
        </button>
        {drives.length ? (
          <HoldButton
            action="care-trash-empty"
            label={t("cw_care_trash_empty_all")}
            disabled={busy}
            onFire={() =>
              void act(async () => {
                for (const d of drives) await emptyTrash(d);
              }, t("cw_care_trash_emptied"))
            }
          />
        ) : null}
      </div>
    </Modal>
  );
}

// ---- organize ----

/** The folders an organize can tidy: each top folder below a drive or a share that holds games. */
export function organizeRoots(entries: Entry[]): { root: string; label: string; count: number }[] {
  const counts = new Map<string, { label: string; count: number }>();
  for (const e of entries) {
    let root: string | null = null;
    let label = "";
    if (e.source === CONSOLE_SOURCE) {
      const m = /^(\/data|\/mnt\/(?:usb|ext)\d{1,2})\/([^/]+)\//.exec(e.at);
      if (m) {
        root = `${m[1]}/${m[2]}`;
        label = root;
      }
    } else {
      const m = /^(smb:\/\/[^/]+)\/([^/]+)\//.exec(e.at);
      if (m) {
        root = `${m[1]}/${m[2]}`;
        label = `${e.sourceName} · /${m[2]}`;
      }
    }
    if (!root) continue;
    const c = counts.get(root) ?? { label, count: 0 };
    c.count++;
    counts.set(root, c);
  }
  return [...counts.entries()].map(([root, c]) => ({ root, ...c })).sort((a, b) => b.count - a.count || (a.root < b.root ? -1 : 1));
}

function skipText(r: SkipReason | string): string {
  switch (r) {
    case "no_id":
      return t("cw_org_skip_no_id");
    case "archive":
      return t("cw_org_skip_archive");
    case "in_use":
    case "bound":
      return t("cw_org_skip_in_use");
    case "in_place":
      return t("cw_org_skip_in_place");
    case "too_many":
      return t("cw_org_skip_too_many");
    case "taken":
      return t("cw_org_skip_taken");
    case "missing":
      return t("cw_org_skip_missing");
    case "changed":
      return t("cw_org_skip_changed");
    case "cross_device":
      return t("cw_care_err_cross");
    default:
      return t("cw_org_skip_other", { why: r });
  }
}

const shortPath = (root: string, p: string) => (inside(root, p) ? p.slice(root.length + 1) : p);

export function OrganizeSheet({ entries, bound, onClose, onChanged }: { entries: Entry[]; bound: Bound | null; onClose: () => void; onChanged: (root: string) => void }) {
  const roots = useMemo(() => organizeRoots(entries), [entries]);
  const [root, setRoot] = useState<string | null>(null);
  const [preview, setPreview] = useState<OrgResult | null>(null);
  const [localSkips, setLocalSkips] = useState<{ name: string; reason: SkipReason }[]>([]);
  const [busy, setBusy] = useState<"preview" | "apply" | "undo" | null>(null);
  const [result, setResult] = useState<OrgResult | null>(null);
  const [last, setLast] = useState<OrgResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    lastOrganize().then(
      (l) => live.current && setLast(l),
      () => {},
    );
    return () => {
      live.current = false;
    };
  }, []);

  const look = async (r: string) => {
    setRoot(r);
    setPreview(null);
    setResult(null);
    setError(null);
    setBusy("preview");
    const plan = await organizePlan(entries, r, bound);
    if (!live.current) return;
    setLocalSkips(plan.skipped.filter((s) => s.reason !== "in_place").map((s) => ({ name: s.entry.name, reason: s.reason })));
    if (!plan.moves.length) {
      setPreview({ token: "", scope: scopeOf(r), when: 0, total: 0, done: 0, undone: 0, skipped: 0, moves: [] });
      setBusy(null);
      return;
    }
    try {
      const p = await previewOrganize(scopeOf(r), plan.moves);
      if (live.current) setPreview(p);
    } catch (e) {
      if (live.current) setError(errText(e, ""));
    }
    if (live.current) setBusy(null);
  };

  const follow = async (kind: "apply" | "undo") => {
    setBusy(kind);
    setError(null);
    try {
      if (kind === "apply") await applyOrganize(preview?.token ?? "");
      else await undoOrganize();
      for (;;) {
        await new Promise((res) => setTimeout(res, 1000));
        const st = await readOrganize();
        if (!st.running) {
          if (live.current) {
            setResult(st.result);
            setPreview(null);
            setLast(st.result);
          }
          break;
        }
      }
      onChanged(root ?? last?.scope ?? "");
    } catch (e) {
      if (live.current) setError(errText(e, ""));
    }
    if (live.current) setBusy(null);
  };

  const planned = preview?.moves.filter((m) => m.state === "P") ?? [];
  const refused = preview?.moves.filter((m) => m.state === "S") ?? [];
  const canUndo = !!last && last.done > 0 && busy == null;
  // The folder buttons go once one is picked, and Apply once it ran: focus follows instead of
  // falling out of the sheet.
  const showsApply = planned.length > 0 && !result;
  useEffect(() => {
    refocusIfLost(topModal(), ['[data-action="org-apply"]', '[data-action="org-close"]']);
  }, [root, showsApply, busy]);
  return (
    <Modal label={t("cw_org_title")} className="cw-sheet cw-care-org" onBack={onClose}>
      <h2 className="cw-sheet-title">{t("cw_org_title")}</h2>
      <p className="cw-dim">{t("cw_org_about")}</p>
      {!root ? (
        roots.length === 0 ? (
          <p className="cw-dim">{t("cw_org_no_roots")}</p>
        ) : (
          <div className="cw-sheet-items" data-care="org-roots">
            {roots.map((r, i) => (
              <button key={r.root} type="button" className="cw-focusable cw-sheet-item" data-nav-default={i === 0 ? "" : undefined} data-org-root={r.root} onClick={() => void look(r.root)}>
                <FolderTree aria-hidden />
                <span>{t("cw_org_root", { place: r.label, n: r.count })}</span>
              </button>
            ))}
          </div>
        )
      ) : (
        <>
          <p className="cw-mono cw-dim">{root}</p>
          {busy === "preview" ? <p className="cw-dim">{t("cw_org_previewing")}</p> : null}
          {preview && planned.length === 0 && !result ? <p className="cw-dim">{t("cw_org_nothing")}</p> : null}
          {planned.length ? (
            <>
              <p>{t("cw_org_moves", { n: planned.length })}</p>
              <ul className="cw-care-list cw-org-moves" data-care="org-moves">
                {planned.map((m) => (
                  <li key={m.from} className="cw-org-move">
                    <span className="cw-mono cw-dim" dir="auto">
                      {shortPath(root, m.from)}
                    </span>
                    <span className="cw-mono" dir="auto">
                      → {shortPath(root, m.to)}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          ) : null}
          {refused.length || localSkips.length ? (
            <details className="cw-org-skips">
              <summary className="cw-focusable">{t("cw_org_skipped", { n: refused.length + localSkips.length })}</summary>
              <ul className="cw-care-list">
                {localSkips.map((s) => (
                  <li key={`l:${s.name}`}>
                    <span dir="auto">{s.name}</span> <span className="cw-dim">· {skipText(s.reason)}</span>
                  </li>
                ))}
                {refused.map((m) => (
                  <li key={`r:${m.from}`}>
                    <span dir="auto">{shortPath(root, m.from)}</span> <span className="cw-dim">· {skipText(m.why)}</span>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
          {result ? (
            <p className="cw-msg is-info" role="status" data-care="org-result">
              {result.undone > 0 && result.done === 0
                ? t("cw_org_undone", { n: result.undone })
                : t("cw_org_done", { n: result.done, skipped: result.moves.filter((m) => m.state === "S").length })}
            </p>
          ) : null}
        </>
      )}
      {error ? (
        <p className="cw-msg is-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="cw-dialog-buttons">
        <button type="button" className="cw-focusable cw-button" data-action="org-close" onClick={onClose} disabled={busy === "apply" || busy === "undo"}>
          <X aria-hidden />
          <span>{t("cw_files_close")}</span>
        </button>
        {planned.length && !result ? (
          <button type="button" className="cw-focusable cw-button is-primary" data-action="org-apply" disabled={busy != null} onClick={() => void follow("apply")}>
            <FolderTree aria-hidden />
            <span>{busy === "apply" ? t("cw_org_applying") : t("cw_org_apply", { n: planned.length })}</span>
          </button>
        ) : null}
        {canUndo ? (
          <button type="button" className="cw-focusable cw-button" data-action="org-undo" onClick={() => void follow("undo")}>
            <Undo2 aria-hidden />
            <span>{t("cw_org_undo_last")}</span>
          </button>
        ) : busy === "undo" ? (
          <span className="cw-dim">{t("cw_org_undoing")}</span>
        ) : null}
      </div>
    </Modal>
  );
}

// ---- check the copy ----

/**
 * Starts the check of `e` and reads how it goes every second until it ends. The returned stop
 * (the dialog closing) also stops the check on the PS5 while it still runs: the helper runs one
 * check at a time, and one left running would refuse the next ("another copy is being checked")
 * with nothing on the page to stop it.
 */
export function followCheck(
  e: Entry,
  on: { onStatus: (s: CheckStatus) => void; onError: (err: unknown) => void },
  api: { start: (e: Entry) => Promise<void>; read: () => Promise<CheckStatus>; cancel: () => Promise<void> } = {
    start: startCheck,
    read: readCheck,
    cancel: cancelCheck,
  },
): () => void {
  let live = true;
  // started and not seen to end
  let going = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const poll = async () => {
    try {
      const s = await api.read();
      going = s.state === "running";
      if (!live) return;
      on.onStatus(s);
      if (going) timer = setTimeout(() => void poll(), 1000);
    } catch (err) {
      if (live) on.onError(err);
    }
  };
  api.start(e).then(
    () => {
      going = true;
      if (live) void poll();
      else void api.cancel().catch(() => {});
    },
    (err: unknown) => live && on.onError(err),
  );
  return () => {
    live = false;
    clearTimeout(timer);
    if (going) void api.cancel().catch(() => {});
  };
}

export function CheckDialog({ e, onClose }: { e: Entry; onClose: () => void }) {
  const [st, setSt] = useState<CheckStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(
    () =>
      followCheck(e, {
        onStatus: setSt,
        onError: (err) => setError(errText(err, e.name)),
      }),
    [e],
  );
  const running = st?.state === "running";
  const pct = st && st.bytesTotal > 0 ? Math.min(100, Math.floor((st.bytesDone / st.bytesTotal) * 100)) : null;
  const verdict = st && st.state === "done" ? checkVerdict(st, formatBytes) : null;
  return (
    <Modal label={t("cw_check_title", { name: e.name })} className="cw-sheet cw-care-check" onBack={onClose}>
      <h2 className="cw-sheet-title">{t("cw_check_title", { name: e.name })}</h2>
      <p className="cw-mono cw-dim">{e.at}</p>
      {error ? (
        <p className="cw-msg is-error" role="alert">
          {error}
        </p>
      ) : !st || running ? (
        <p role="status">{pct != null ? t("cw_check_running_pct", { pct, done: formatBytes(st?.bytesDone ?? 0), total: formatBytes(st?.bytesTotal ?? 0) }) : t("cw_check_running")}</p>
      ) : st.state === "cancelled" ? (
        <p className="cw-dim">{t("cw_check_cancelled")}</p>
      ) : st.state === "failed" ? (
        <p className="cw-msg is-error">{t("cw_check_failed", { why: st.error || "?" })}</p>
      ) : verdict ? (
        <div data-care="check-verdict" data-ok={verdict.ok ? "1" : "0"}>
          <p className={`cw-msg ${verdict.ok ? "is-info" : "is-error"}`}>{verdict.text}</p>
          {verdict.fix ? <p className="cw-dim">{verdict.fix}</p> : null}
          {st.problems.length ? (
            <ul className="cw-care-list">
              {st.problems.map((p, i) => (
                <li key={i} className="cw-dim">
                  {p.file ? <span className="cw-mono">{p.file}: </span> : null}
                  {p.what}
                </li>
              ))}
            </ul>
          ) : null}
          <p className="cw-dim">{t("cw_check_console_note")}</p>
        </div>
      ) : null}
      <div className="cw-dialog-buttons">
        {running ? (
          <button type="button" className="cw-focusable cw-button is-danger" data-action="check-stop" onClick={() => void cancelCheck()}>
            <Square aria-hidden />
            <span>{t("cw_lib_stop")}</span>
          </button>
        ) : null}
        <button type="button" className="cw-focusable cw-button" data-nav-default="" data-action="check-close" onClick={onClose}>
          <X aria-hidden />
          <span>{t("cw_files_close")}</span>
        </button>
      </div>
    </Modal>
  );
}

// ---- mount ----

/** The image's name without its extension, for its mount folder. */
export function mountName(name: string): string {
  return name.replace(/\.(exfat|ffpkg|ffpfsc?)$/i, "") || name;
}

/** The app's Mount dialog on the console: which drive and which folder (the same presets), read-only or not. */
export function MountDialog({ e, drives, onClose, onMounted }: { e: Entry; drives: Volume[] | null; onClose: () => void; onMounted: (at: string) => void }) {
  const [volume, setVolume] = useState<string | null>(null);
  const [subpath, setSubpath] = useState(MOUNT_DEFAULT_SUBPATH);
  const [readOnly, setReadOnly] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const vol = volume ?? drives?.[0]?.path ?? null;
  const target = vol ? resolveMountPath(vol, subpath, mountName(e.name)) : null;
  const go = async () => {
    if (!target) return;
    setBusy(true);
    setError(null);
    try {
      const r = await mountImage(e.at, target, readOnly);
      onMounted(r.mountPoint);
    } catch (err) {
      setError(errText(err, e.name));
      setBusy(false);
    }
  };
  return (
    <Modal label={t("cw_mount_title", { name: e.name })} className="cw-sheet cw-care-mount" onBack={onClose}>
      <h2 className="cw-sheet-title">{t("cw_mount_title", { name: e.name })}</h2>
      <p className="cw-dim">{t("cw_mount_volume")}</p>
      <div className="cw-toolbar" role="group" aria-label={t("cw_mount_volume")}>
        {(drives ?? []).map((d, i) => (
          <button key={d.path} type="button" className="cw-focusable cw-button" aria-pressed={vol === d.path} data-nav-default={i === 0 ? "" : undefined} onClick={() => setVolume(d.path)}>
            <HardDrive aria-hidden />
            <span>{`${volumeLabel(d)} (${t("cw_mount_free", { size: formatBytes(d.free_bytes) })})`}</span>
          </button>
        ))}
      </div>
      <p className="cw-dim">{t("cw_mount_folder")}</p>
      <div className="cw-toolbar" role="group" aria-label={t("cw_mount_folder")}>
        {MOUNT_PRESETS.map((p) => (
          <button key={p.subpath} type="button" className="cw-focusable cw-button" aria-pressed={subpath === p.subpath} onClick={() => setSubpath(p.subpath)}>
            <span>{p.label}</span>
          </button>
        ))}
      </div>
      <button type="button" role="checkbox" aria-checked={readOnly} className="cw-focusable cw-button" onClick={() => setReadOnly(!readOnly)}>
        {readOnly ? <Check aria-hidden /> : <Square aria-hidden />}
        <span>{t("cw_mount_read_only")}</span>
      </button>
      {target ? <p className="cw-mono cw-dim" data-care="mount-target">{t("cw_mount_at", { path: target })}</p> : null}
      {error ? (
        <p className="cw-msg is-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="cw-dialog-buttons">
        <button type="button" className="cw-focusable cw-button" onClick={onClose} disabled={busy}>
          <X aria-hidden />
          <span>{t("cw_dialog_cancel")}</span>
        </button>
        <button type="button" className="cw-focusable cw-button is-primary" data-action="mount-go" disabled={!target || busy} onClick={() => void go()}>
          <Archive aria-hidden />
          <span>{busy ? t("cw_mount_busy") : t("cw_mount_go")}</span>
        </button>
      </div>
    </Modal>
  );
}

/** What a game page offers for a copy, by kind and place (pure: tested directly). */
export function careActions(e: Pick<Entry, "kind" | "source" | "at" | "name">, mounted: string | null): ("check" | "mount" | "unmount" | "extract" | "copy-extract" | "compress")[] {
  const out: ("check" | "mount" | "unmount" | "extract" | "copy-extract" | "compress")[] = [];
  const onConsole = e.source === CONSOLE_SOURCE;
  if (onConsole) out.push("check");
  if (onConsole && e.kind === "image") out.push(mounted ? "unmount" : "mount");
  if (e.kind === "archive") {
    if (onConsole) out.push("extract");
    // a split set is unpacked where all its volumes are: on the console
    else if (!/\.(7z|zip)\.\d{3}$|\.part0*1\.rar$/i.test(e.name)) out.push("copy-extract");
  }
  if (onConsole && e.kind === "folder") out.push("compress");
  return out;
}

