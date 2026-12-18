// The person's keys over the touchpad (#1200, lib/keyLayouts.ts), and their editor.

import { useEffect, useRef, useState } from "react";
import { Plus, Trash2, Undo2 } from "lucide-react";

import { onAway } from "../../lib/away";
import { codeName, GRID, KeyHolder, keysFor, MIN_SIZE, MOUSE_CODES, PICK_CODES, placed, type KeyLayout, type LayoutKey, type Way } from "../../lib/keyLayouts";
import { useTr, type Translator } from "../../state/lang";
import { findLayout, useKeyLayouts } from "../../state/keyLayouts";
import { useMedia } from "./immersive";
import type { TouchpadInput } from "./TouchpadOverlay";

export function useWay(): Way {
  return useMedia("(orientation: portrait)") ? "up" : "side";
}

/** Clear of the buttons along the bottom and, over a stream, of the switch at the top. */
const area = (top: string): React.CSSProperties => ({
  left: "max(8px, env(safe-area-inset-left))",
  right: "max(8px, env(safe-area-inset-right))",
  top: `calc(env(safe-area-inset-top) + ${top})`,
  bottom: "calc(max(12px, env(safe-area-inset-bottom)) + 3.5rem)",
});

const box = (k: LayoutKey): React.CSSProperties => ({
  left: `calc(${k.x}% + 2px)`,
  top: `calc(${k.y}% + 2px)`,
  width: `calc(${k.w}% - 4px)`,
  height: `calc(${k.h}% - 4px)`,
  // The layout gives the size: the 44 px touch floor (index.css) made sideways rows taller than
  // their place, so they ran into each other (#1200).
  minHeight: 0,
});

const KEY_LOOK = "absolute flex items-center justify-center overflow-hidden rounded-lg border border-white/25 px-0.5 text-center text-xs font-medium leading-tight text-white";

/** The chosen layout's keys, each held down for as long as a finger is on it. Nothing with none. */
export function KeyLayer({ sink, top = "8px" }: { sink: TouchpadInput | null; top?: string }) {
  const way = useWay();
  const layout = useKeyLayouts((s) => findLayout(s.mine, s.chosen));
  const keys = keysFor(layout, way);
  const holder = useRef<KeyHolder | null>(null);
  const [held, setHeld] = useState<ReadonlyMap<number, number>>(() => new Map());
  // Whatever is held is let go when the PS5, the keys or the page go away: no finger lifting is
  // heard then.
  useEffect(() => {
    if (!sink) return;
    const h = new KeyHolder(sink);
    holder.current = h;
    const letGo = () => {
      h.letGo();
      setHeld(new Map());
    };
    const off = onAway(letGo);
    return () => {
      off();
      letGo();
      holder.current = null;
    };
  }, [sink, layout, way]);
  if (!keys.length || !sink) return null;
  const up = (e: React.PointerEvent) => {
    holder.current?.up(e.pointerId);
    setHeld((m) => {
      const n = new Map(m);
      n.delete(e.pointerId);
      return n;
    });
  };
  return (
    <div className="pointer-events-none absolute" style={area(top)} data-testid="key-layer">
      {keys.map((k, i) => (
        <div
          key={i}
          role="button"
          aria-label={k.press.map(codeName).join(" + ")}
          className={`pointer-events-auto touch-none select-none ${KEY_LOOK} ${[...held.values()].includes(i) ? "bg-white/50" : "bg-white/15"}`}
          style={box(k)}
          onPointerDown={(e) => {
            e.stopPropagation();
            e.preventDefault(); // the phone's keyboard, if open, stays open
            try {
              e.currentTarget.setPointerCapture(e.pointerId);
            } catch {
              // It still lets go when the finger lifts over it.
            }
            holder.current?.down(e.pointerId, k.press);
            setHeld((m) => new Map(m).set(e.pointerId, i));
          }}
          onPointerMove={(e) => e.stopPropagation()}
          onPointerUp={up}
          onPointerCancel={up}
          onLostPointerCapture={up}
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
        >
          {k.label}
        </div>
      ))}
    </div>
  );
}

export function pressName(tr: Translator, code: string): string {
  if (code === "MouseLeft") return tr("kl_mouse_left", undefined, "Left click");
  if (code === "MouseRight") return tr("kl_mouse_right", undefined, "Right click");
  return codeName(code);
}

const snap = (v: number) => Math.round(v / GRID) * GRID;

/** Moving, resizing, naming and choosing the keys of one layout, for how the phone is held now. */
export function KeyLayoutEditor({ layout, onSave, onClose }: { layout: KeyLayout; onSave: (l: KeyLayout) => void; onClose: () => void }) {
  const tr = useTr();
  const way = useWay();
  const [draft, setDraft] = useState(layout);
  const [past, setPast] = useState<KeyLayout[]>([]);
  const [at, setAt] = useState<number | null>(null);
  const stage = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; x: number; y: number; from: LayoutKey; size: boolean; before: KeyLayout; moved: boolean } | null>(null);
  const keys = keysFor(draft, way);
  const one = at === null ? null : (keys[at] ?? null);

  const put = (next: LayoutKey[], remember = true) => {
    if (remember) setPast((p) => [...p.slice(-49), draft]);
    setDraft((d) => ({ ...d, [way]: next }));
  };
  const change = (i: number, k: LayoutKey, remember = true) =>
    put(
      keys.map((o, n) => (n === i ? placed(k) : o)),
      remember,
    );
  const undo = () => {
    const last = past[past.length - 1];
    if (!last) return;
    setPast(past.slice(0, -1));
    setDraft(last);
    setAt(null);
  };
  const start = (e: React.PointerEvent, i: number, size: boolean) => {
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    setAt(i);
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, from: keys[i], size, before: draft, moved: false };
  };
  const move = (e: React.PointerEvent, i: number) => {
    const d = drag.current;
    const r = stage.current?.getBoundingClientRect();
    if (!d || d.id !== e.pointerId || !r?.width || !r.height) return;
    const dx = ((e.clientX - d.x) / r.width) * 100;
    const dy = ((e.clientY - d.y) / r.height) * 100;
    const next = placed(
      d.size
        ? { ...d.from, w: Math.min(100 - d.from.x, Math.max(MIN_SIZE, snap(d.from.w + dx))), h: Math.min(100 - d.from.y, Math.max(MIN_SIZE, snap(d.from.h + dy))) }
        : { ...d.from, x: snap(d.from.x + dx), y: snap(d.from.y + dy) },
    );
    const now = keys[i];
    if (next.x === now.x && next.y === now.y && next.w === now.w && next.h === now.h) return;
    if (!d.moved) {
      d.moved = true;
      setPast((p) => [...p.slice(-49), d.before]);
    }
    change(i, next, false);
  };
  const end = (e: React.PointerEvent) => {
    if (drag.current?.id === e.pointerId) drag.current = null;
  };
  const add = () => {
    put([...keys, placed({ label: "A", press: ["KeyA"], x: 40, y: 40, w: way === "up" ? 18 : 10, h: way === "up" ? 8 : 16 })]);
    setAt(keys.length);
  };
  const setPress = (i: number, press: string[]) => {
    const k = keys[i];
    // The text follows what it presses until the person writes their own.
    const auto = (p: string[]) => p.map((c) => (c in MOUSE_CODES ? (c === "MouseLeft" ? "L" : "R") : codeName(c))).join("+");
    change(i, { ...k, press, label: k.label === auto(k.press) ? auto(press).slice(0, 14) : k.label });
  };
  const tool = "flex h-10 items-center gap-1.5 rounded-full border border-white/25 bg-white/10 px-3 text-sm disabled:opacity-40";
  return (
    <div className="absolute inset-0 z-20 bg-neutral-950 text-white" data-testid="key-editor">
      <div ref={stage} className="absolute rounded-lg bg-white/[0.04]" style={area("8px")} onPointerDown={() => setAt(null)}>
        {!one && (
          <p className="pointer-events-none absolute inset-x-4 top-2 text-center text-xs leading-5 text-white/60">
            {tr("kl_edit_tip", undefined, "Drag a key to move it, or its corner to resize it. Tap it to change it. Upright and sideways each keep their own places.")}
          </p>
        )}
        {keys.map((k, i) => (
          <div
            key={i}
            role="button"
            aria-pressed={i === at}
            aria-label={k.label}
            className={`touch-none select-none ${KEY_LOOK} ${i === at ? "z-10 border-white bg-white/35" : "bg-white/15"}`}
            style={box(k)}
            onPointerDown={(e) => start(e, i, false)}
            onPointerMove={(e) => move(e, i)}
            onPointerUp={end}
            onPointerCancel={end}
            data-testid="key-editor-key"
          >
            {k.label}
            {i === at && (
              <span
                aria-hidden
                className="absolute bottom-0 right-0 h-6 w-6 touch-none rounded-ss-lg bg-white"
                onPointerDown={(e) => start(e, i, true)}
                onPointerMove={(e) => {
                  e.stopPropagation();
                  move(e, i);
                }}
                onPointerUp={end}
                onPointerCancel={end}
                data-testid="key-editor-corner"
              />
            )}
          </div>
        ))}
        {one && at !== null && (
          // Beside the key, never over it: on the half of the area the key is not in.
          <div
            className={`absolute inset-x-0 z-20 mx-auto max-h-[50%] w-full max-w-md space-y-2 overflow-y-auto rounded-2xl border border-white/20 bg-neutral-900 p-3 text-sm ${one.y + one.h / 2 > 50 ? "top-0" : "bottom-0"}`}
            onPointerDown={(e) => e.stopPropagation()}
            data-testid="key-editor-panel"
          >
            <label className="flex items-center gap-2">
              <span className="shrink-0">{tr("kl_label", undefined, "Text on it")}</span>
              <input
                type="text"
                value={one.label}
                maxLength={14}
                onChange={(e) => change(at, { ...one, label: e.target.value })}
                className="h-9 min-w-0 flex-1 select-text rounded-lg border border-white/30 bg-black px-2 text-base"
              />
            </label>
            <div className="flex flex-wrap items-center gap-1.5">
              <span>{tr("kl_presses", undefined, "Presses")}</span>
              {one.press.map((c) => (
                <button
                  key={c}
                  type="button"
                  disabled={one.press.length === 1}
                  onClick={() =>
                    setPress(
                      at,
                      one.press.filter((p) => p !== c),
                    )
                  }
                  className="h-8 rounded-full bg-white/15 px-3 text-xs"
                >
                  {pressName(tr, c)}
                  {one.press.length > 1 && " ✕"}
                </button>
              ))}
            </div>
            <div className="grid grid-cols-2 gap-2">
              <PickKey label={tr("kl_change", undefined, "Change to…")} onPick={(c) => setPress(at, [c])} />
              <PickKey
                label={tr("kl_add_press", undefined, "Press together with…")}
                disabled={one.press.length >= 5}
                // Ctrl, Alt, Shift and Win go down first, whatever order they were chosen in.
                onPick={(c) => setPress(at, /^(Control|Alt|Shift|Meta)/.test(c) ? [c, ...one.press.filter((p) => p !== c)] : [...one.press.filter((p) => p !== c), c])}
              />
            </div>
            <button
              type="button"
              className={tool}
              onClick={() => {
                put(keys.filter((_, n) => n !== at));
                setAt(null);
              }}
            >
              <Trash2 size={14} aria-hidden />
              {tr("kl_remove_key", undefined, "Remove this key")}
            </button>
          </div>
        )}
      </div>
      <div className="absolute inset-x-3 flex items-center gap-2" style={{ bottom: "max(12px, env(safe-area-inset-bottom))" }}>
        <button type="button" className={tool} onClick={add} data-testid="key-editor-add">
          <Plus size={14} aria-hidden />
          {tr("kl_add", undefined, "Add key")}
        </button>
        <button type="button" className={tool} onClick={undo} disabled={!past.length} aria-label={tr("kl_undo", undefined, "Undo")} title={tr("kl_undo", undefined, "Undo")}>
          <Undo2 size={16} aria-hidden />
        </button>
        <span className="flex-1" />
        <button type="button" className={tool} onClick={onClose}>
          {tr("cancel", undefined, "Cancel")}
        </button>
        <button
          type="button"
          className="h-10 rounded-full bg-white px-4 text-sm font-medium text-black disabled:opacity-40"
          disabled={!draft.up.length && !draft.side.length}
          onClick={() => onSave(draft)}
          data-testid="key-editor-save"
        >
          {tr("save", undefined, "Save")}
        </button>
      </div>
    </div>
  );
}

function PickKey({ label, onPick, disabled }: { label: string; onPick: (code: string) => void; disabled?: boolean }) {
  const tr = useTr();
  return (
    <select
      aria-label={label}
      value=""
      disabled={disabled}
      onChange={(e) => e.target.value && onPick(e.target.value)}
      className="h-10 min-w-0 rounded-lg border border-white/30 bg-black px-2 text-sm disabled:opacity-40"
    >
      <option value="">{label}</option>
      {[...PICK_CODES, ...Object.keys(MOUSE_CODES)].map((c) => (
        <option key={c} value={c}>
          {pressName(tr, c)}
        </option>
      ))}
    </select>
  );
}
