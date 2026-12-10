import { useEffect, useState, type ReactNode } from "react";

import { keysFor, rebind, PAD_ACTIONS, type KeyAction } from "../../lib/remotePlayStream";
import { useTr } from "../../state/lang";

type Tr = ReturnType<typeof useTr>;

/** A key code as people say it: KeyQ → Q, Digit1 → 1, ArrowUp → ↑. */
export function keyLabel(code: string): string {
  const arrows: Record<string, string> = { ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→" };
  return arrows[code] ?? code.replace(/^Key/, "").replace(/^Digit/, "").replace("Backquote", "`");
}

/** An action's name. The keys are literal so a page that carries only the words it names (the
 *  guest page, vite.pagePlugins.ts keysIn) has them in every language; button symbols stay. */
function actionLabel(tr: Tr, id: string, l: string): string {
  switch (id) {
    case "up": return tr("rp_action_up", undefined, l);
    case "down": return tr("rp_action_down", undefined, l);
    case "left": return tr("rp_action_left", undefined, l);
    case "right": return tr("rp_action_right", undefined, l);
    case "options": return tr("rp_action_options", undefined, l);
    case "create": return tr("rp_action_create", undefined, l);
    case "ps": return tr("rp_action_ps", undefined, l);
    case "touchpad": return tr("rp_action_touchpad", undefined, l);
    case "swipe_up": return tr("rp_action_swipe_up", undefined, l);
    case "swipe_down": return tr("rp_action_swipe_down", undefined, l);
    case "swipe_left": return tr("rp_action_swipe_left", undefined, l);
    case "swipe_right": return tr("rp_action_swipe_right", undefined, l);
    case "ls_up": return tr("rp_action_ls_up", undefined, l);
    case "ls_down": return tr("rp_action_ls_down", undefined, l);
    case "ls_left": return tr("rp_action_ls_left", undefined, l);
    case "ls_right": return tr("rp_action_ls_right", undefined, l);
    case "rs_up": return tr("rp_action_rs_up", undefined, l);
    case "rs_down": return tr("rp_action_rs_down", undefined, l);
    case "rs_left": return tr("rp_action_rs_left", undefined, l);
    case "rs_right": return tr("rp_action_rs_right", undefined, l);
    default: return l;
  }
}

/** One of the list's buttons in the caller's look: the app's Button, or the guest page's own
 *  (which keeps the app's Button and its styles off that page). */
export type KeyRemapButton = (p: { label: string; onClick: () => void; primary?: boolean; testId?: string }) => ReactNode;

/** Change which key does what, saved on this device: the host's Settings › Controls and a Play
 *  Together guest's controller check (join/PadCheck). Esc only cancels: the browser keeps it for
 *  leaving pointer lock and full screen. A key `accepts` refuses is not taken: it keeps listening. */
export function KeyRemap({
  keymap,
  onChange,
  accepts,
  button,
  dark = false,
}: {
  keymap: Record<string, KeyAction>;
  onChange: (k: Record<string, KeyAction> | null) => void;
  accepts?: (e: KeyboardEvent) => boolean;
  button: KeyRemapButton;
  /** On the guest page's dark panel. */
  dark?: boolean;
}) {
  const tr = useTr();
  const [listening, setListening] = useState<string | null>(null);

  useEffect(() => {
    if (!listening) return;
    const action = PAD_ACTIONS.find((a) => a.id === listening)?.action;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.code === "Escape" || !action) return setListening(null);
      if (accepts && !accepts(e)) return;
      setListening(null);
      onChange(rebind(keymap, action, e.code));
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [listening, keymap, onChange, accepts]);

  return (
    <div className="space-y-2">
      <div className="grid grid-cols-1 gap-y-1">
        {PAD_ACTIONS.map((a) => (
          <div key={a.id} className="flex items-center justify-between gap-2">
            <span>{actionLabel(tr, a.id, a.label)}</span>
            <span className="flex items-center gap-2">
              <span className={`font-mono ${dark ? "text-white" : "text-[var(--color-text)]"}`}>
                {keysFor(keymap, a.action).map(keyLabel).join(", ") || "—"}
              </span>
              {button({
                label: listening === a.id ? tr("rp_press_a_key", undefined, "Press a key…") : tr("rp_set_key", undefined, "Set key"),
                onClick: () => setListening(a.id),
              })}
            </span>
          </div>
        ))}
      </div>
      {button({ label: tr("rp_keys_reset", undefined, "Reset to defaults"), onClick: () => onChange(null), primary: true, testId: "key-remap-reset" })}
    </div>
  );
}
