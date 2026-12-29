// A touch screen as the PS5's mouse and keyboard (native keyboard & mouse with nothing attached):
// the picture is a touchpad (lib/touchpadGestures.ts) and ⌨ opens the phone's keyboard, whose
// characters go to the PS5 as key presses (lib/charToHid.ts). Used over the stream on a phone or
// tablet (TouchpadOverlay) and on the phone link page (pad/PadApp.tsx, Touchpad & keyboard).

import { useEffect, useRef, useState } from "react";
import { Gamepad2, Keyboard, Menu, Mouse, X } from "lucide-react";

import { findLayout, useKeyLayouts } from "../../state/keyLayouts";
import { useTr } from "../../state/lang";
import { KeyLayer } from "./KeyLayer";
import { KeyLayoutSwitch } from "./KeyLayoutSwitch";
import { onAway } from "../../lib/away";
import { PasteTyper, readPaste } from "../../lib/pasteTyper";
import { takeAndroidMouse } from "../../lib/androidMouse";
import { mouseButtons, takeHardwareKeys, wheelPx } from "../../lib/hardwareKbm";
import { isAndroid } from "../../lib/platform";
import { TouchpadGestures, type TouchpadSink } from "../../lib/touchpadGestures";
import { EXTRA_KEYS, namedKey, pressKey, textDiff, typeText, withModifiers, type KeyTarget } from "../../lib/charToHid";

/** Where typed keys go: the PS5's keyboard (KbmSender.key or the phone link's sender). */
export interface KeySink {
  key: (code: string, down: boolean) => void;
  /** Shift already held by the sender (typing then leaves Shift alone). */
  shiftHeld?: () => boolean;
}

export type TouchpadInput = TouchpadSink & KeySink;

/** A real keyboard connected to the phone: its keys go to `sink` while the page is open. */
export function useHardwareKeys(sink: KeySink | null): void {
  useEffect(() => {
    if (!sink) return;
    const keys = takeHardwareKeys((code, down) => sink.key(code, down), isAndroid());
    const off = onAway(keys.letGo);
    return () => {
      off();
      keys.stop();
    };
  }, [sink]);
}

/** The surface: fingers on it move, click and scroll the PS5's mouse, and so does a real mouse. */
export function TouchpadSurface({
  sink,
  speed,
  reverseScroll = false,
  className = "",
  style,
  children,
  testId = "rp-touchpad",
}: {
  sink: TouchpadSink | null;
  speed: number;
  /** Two fingers scroll the other way. */
  reverseScroll?: boolean;
  className?: string;
  style?: React.CSSProperties;
  children?: React.ReactNode;
  testId?: string;
}) {
  const sinkRef = useRef(sink);
  const speedRef = useRef(speed);
  const scrollSign = useRef(1);
  useEffect(() => {
    speedRef.current = speed;
    scrollSign.current = reverseScroll ? -1 : 1;
  });
  // Made on the first touch (it reads the latest sink and speed through the refs).
  const made = useRef<TouchpadGestures | null>(null);
  const gestures = () =>
    (made.current ??= new TouchpadGestures(
      {
        move: (dx, dy) => sinkRef.current?.move(dx, dy),
        button: (b, d) => sinkRef.current?.button(b, d),
        scroll: (dy, dx) => sinkRef.current?.scroll(dy * scrollSign.current, dx * scrollSign.current),
      },
      () => speedRef.current,
    ));
  // Whatever is held is let go, at the sink it went to, when that sink or the surface goes away:
  // the finger lifting later would be told to nobody.
  useEffect(() => {
    sinkRef.current = sink;
    return () => made.current?.cancel();
  }, [sink]);
  // ...and when the page is put away, where a finger lifting is not heard at all.
  useEffect(() => onAway(() => made.current?.cancel()), []);
  // A real mouse moves with no button held, and clicks as it is pressed (#1200).
  const mouse = useRef<{ x: number; y: number; pressed: boolean } | null>(null);
  const held = useRef<ReturnType<typeof mouseButtons> | null>(null);
  const mouseHeld = () => (held.current ??= mouseButtons({ button: (b, d) => sinkRef.current?.button(b, d) }));
  const mouseLetGo = () => {
    held.current?.set(0);
    mouse.current = null;
  };
  const mouseTo = (e: React.PointerEvent, pressed: boolean) => {
    const was = mouse.current;
    mouse.current = { x: e.clientX, y: e.clientY, pressed: pressed || (!!was?.pressed && e.buttons !== 0) };
    if (was) {
      const dx = e.clientX - was.x;
      const dy = e.clientY - was.y;
      if (dx || dy) sinkRef.current?.move(dx, dy);
    }
    // A press that began on a button of the page is that button's.
    if (mouse.current.pressed) mouseHeld().set(e.buttons);
    else held.current?.set(0);
  };
  useEffect(() => {
    if (!sink) return;
    const keys = sink as Partial<KeySink>;
    const native = takeAndroidMouse(sink, (code, down) => keys.key?.(code, down));
    const letGo = () => {
      held.current?.set(0);
      mouse.current = null;
      native.letGo();
    };
    const off = onAway(letGo);
    return () => {
      off();
      held.current?.set(0);
      mouse.current = null;
      native.stop();
    };
  }, [sink]);
  const stop = (e: React.SyntheticEvent) => e.stopPropagation();
  return (
    <div
      className={`touch-none select-none [-webkit-touch-callout:none] ${className}`}
      style={style}
      data-testid={testId}
      onPointerDown={(e) => {
        stop(e);
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // A pointer that cannot be captured still moves while over the surface.
        }
        if (e.pointerType === "mouse") return mouseTo(e, true);
        // The only finger on the screen: one still counted here lifted unheard.
        if (e.isPrimary && e.pointerType === "touch" && gestures().busy) gestures().cancel();
        gestures().down(e.pointerId, e.clientX, e.clientY, e.timeStamp);
      }}
      onPointerMove={(e) => {
        stop(e);
        if (e.pointerType === "mouse") return mouseTo(e, false);
        gestures().move(e.pointerId, e.clientX, e.clientY);
      }}
      onPointerUp={(e) => {
        stop(e);
        if (e.pointerType === "mouse") return mouseTo(e, false);
        gestures().up(e.pointerId, e.timeStamp);
      }}
      onPointerCancel={(e) => {
        stop(e);
        if (e.pointerType === "mouse") return mouseLetGo();
        gestures().cancel();
      }}
      onPointerLeave={(e) => {
        if (e.pointerType === "mouse") mouseLetGo();
      }}
      onWheel={(e) => {
        stop(e);
        sinkRef.current?.scroll(wheelPx(e.deltaY, e.deltaMode), wheelPx(e.deltaX, e.deltaMode));
      }}
      onLostPointerCapture={(e) => made.current?.lost(e.pointerId)}
      onMouseDown={(e) => {
        // A tap on the touchpad leaves the phone's keyboard open.
        if (document.activeElement?.hasAttribute("data-rp-typing")) e.preventDefault();
      }}
      onClick={stop}
      onDoubleClick={stop}
      onContextMenu={(e) => {
        e.preventDefault();
        stop(e);
      }}
    >
      {children}
    </div>
  );
}

/** What the touchpad does, and where a mouse does nothing. */
export function TouchpadTips({ className = "", testId }: { className?: string; testId?: string }) {
  const tr = useTr();
  return (
    <div
      className={`pointer-events-none absolute top-1/2 -translate-y-1/2 space-y-1.5 text-center text-xs leading-5 ${className}`}
      data-testid={testId}
    >
      <p>
        {tr(
          "rp_tp_tips",
          undefined,
          "Drag to move. Tap to click. Two fingers: tap to right-click, drag to scroll. Tap, then touch and drag to select.",
        )}
      </p>
      <p>
        {tr(
          "rp_kbm_menus_no_mouse",
          undefined,
          "The PS5's menus don't use a mouse, so moving or clicking it there does nothing. The mouse works in games that support a mouse. Use the keyboard for the menus: the arrow keys, Enter and Esc.",
        )}
      </p>
    </div>
  );
}

const NO_MODS: ReadonlySet<string> = new Set();
/** An extra key held this long goes again, this often. */
const REPEAT_AFTER_MS = 450;
const REPEAT_EVERY_MS = 70;
/** More characters than this at once are typed one after another (lib/pasteTyper.ts). */
const PASTE_LEN = 8;

/** What the hidden input holds when nothing is typed: a Backspace has something to delete. */
const SENTINEL = "  ";
/** A phone keyboard covers at least this much of the screen's height (CSS px). */
const PHONE_KEYBOARD_MIN_PX = 120;
/** Past this, the hidden input starts again from SENTINEL (between words). */
const RESET_AT = 40;

/**
 * ⌨: opens the phone's keyboard (a hidden text field) and sends what is typed as key presses.
 * `onUntypeable` gets characters the PS5 keyboard has no key for (é, 日本); true when it took
 * them (the PS5's text box was open), else a short hint shows.
 */
export function PhoneKeyboardButton({
  sink,
  onUntypeable,
  remembered = false,
  onRemember,
  className = "",
}: {
  sink: KeySink | null;
  onUntypeable?: (text: string) => boolean;
  /** The keyboard was open last time: the first tap opens it (a phone opens one for a tap only). */
  remembered?: boolean;
  /** It was opened or closed by hand. */
  onRemember?: (open: boolean) => void;
  className?: string;
}) {
  const tr = useTr();
  const input = useRef<HTMLInputElement>(null);
  const last = useRef(SENTINEL);
  const composing = useRef(false);
  const [open, setOpen] = useState(false);
  const [hint, setHint] = useState(false);
  // Ctrl, Alt, Shift and Win from the extra row: down for the next key, then let go.
  const [mods, setMods] = useState<ReadonlySet<string>>(NO_MODS);
  const latched = useRef<ReadonlySet<string>>(NO_MODS);
  const latch = (next: ReadonlySet<string>) => {
    latched.current = next;
    setMods(next);
  };
  const press = (send: (s: KeyTarget) => void) => {
    if (!sink) return;
    const used = withModifiers(sink, latched.current, send);
    if (used && latched.current.size) latch(NO_MODS);
  };
  const [typer] = useState(() => new PasteTyper());
  const [pasteBox, setPasteBox] = useState(false);
  // An extra key held down goes again and again.
  const hold = useRef<{ timer: number; went: boolean }>({ timer: 0, went: false });
  const holdEnd = () => window.clearInterval(hold.current.timer);
  const holdStart = (code: string) => {
    holdEnd();
    const h = { timer: 0, went: false };
    hold.current = h;
    h.timer = window.setTimeout(() => {
      if (!sink) return;
      h.went = true;
      const held = latched.current;
      const go = () => withModifiers(sink, held, (s) => pressKey(s, code));
      go();
      if (held.size) latch(NO_MODS);
      h.timer = window.setInterval(go, REPEAT_EVERY_MS);
    }, REPEAT_AFTER_MS);
  };
  // Nothing goes on by itself once the PS5 is gone, the page is put away or this is closed.
  useEffect(() => {
    const quiet = () => {
      window.clearInterval(hold.current.timer);
      typer.stop();
    };
    const off = onAway(() => {
      quiet();
      latched.current = NO_MODS;
      setMods(NO_MODS);
    });
    return () => {
      off();
      quiet();
    };
  }, [sink, typer]);
  useEffect(() => {
    if (!hint) return;
    const id = window.setTimeout(() => setHint(false), 3000);
    return () => window.clearTimeout(id);
  }, [hint]);

  const resetIfIdle = () => {
    const el = input.current;
    if (!el || composing.current) return;
    if (!el.value.startsWith(SENTINEL) || el.value.length > RESET_AT) {
      el.value = SENTINEL;
      last.current = SENTINEL;
    }
  };
  const apply = () => {
    const el = input.current;
    if (!el || !sink) return;
    const { deleted, inserted } = textDiff(last.current, el.value);
    last.current = el.value;
    let skipped = "";
    if (deleted || inserted) {
      press((s) => {
        for (let i = 0; i < deleted; i++) pressKey(s, "Backspace");
        // A long piece at once is a paste (the phone keyboard's own clipboard).
        if (typer.busy || inserted.length > PASTE_LEN) {
          const p = readPaste(inserted);
          skipped = p.skipped;
          typer.type(sink, p.typed);
        } else skipped = typeText(s, inserted);
      });
    }
    if (skipped && !onUntypeable?.(skipped)) setHint(true);
    resetIfIdle();
  };

  const openKeyboard = () => {
    const el = input.current;
    if (!el) return;
    el.value = SENTINEL;
    last.current = SENTINEL;
    // In the press itself: a phone opens its keyboard only for a focus a tap asked for.
    el.focus({ preventScroll: true });
    el.setSelectionRange(el.value.length, el.value.length);
  };
  const paste = (text: string) => {
    if (!sink) return;
    const { typed, skipped } = readPaste(text);
    typer.type(sink, typed);
    if (skipped) setHint(true);
  };
  /** The clipboard, or (where the app may not read it) a field to paste into. */
  const askPaste = async () => {
    try {
      if (!navigator.clipboard?.readText) throw new Error("no clipboard");
      paste(await navigator.clipboard.readText());
    } catch {
      setPasteBox(true);
    }
  };
  const pasted = (text: string) => {
    setPasteBox(false);
    paste(text);
    openKeyboard();
  };

  // Open last time: the first tap on the touchpad opens it again.
  const ready = !!sink;
  useEffect(() => {
    if (!remembered || !ready) return;
    const tap = (e: MouseEvent) => {
      // Not for the on-screen keys either (#1200): they press their own keys.
      if (e.target instanceof Element && e.target.closest("button, input, a, [role=dialog], [role=button]")) return;
      document.removeEventListener("click", tap, true);
      if (!document.activeElement?.hasAttribute("data-rp-typing")) openKeyboard();
    };
    document.addEventListener("click", tap, true);
    return () => document.removeEventListener("click", tap, true);
  }, [remembered, ready]);
  // When the screen was last pressed: the keyboard closing with no press was closed by its own
  // button (Done), and stays closed next time.
  const pressedAt = useRef(-Infinity);
  useEffect(() => {
    const down = (e: PointerEvent) => {
      pressedAt.current = e.timeStamp;
    };
    document.addEventListener("pointerdown", down, true);
    return () => document.removeEventListener("pointerdown", down, true);
  }, []);
  // The phone put its keyboard away with its own control (Back, a swipe down): the field lets go
  // too. A field that keeps the focus has the phone bring its keyboard back at the next touch
  // anywhere, an on-screen key included (#1200). The keyboard shows as the visible area getting
  // shorter and goes as it grows back.
  useEffect(() => {
    const vv = typeof window === "undefined" ? undefined : window.visualViewport;
    if (!open || !vv) return;
    const base = { w: vv.width, h: vv.height };
    let up = false;
    const resized = () => {
      if (Math.abs(vv.width - base.w) > 1) {
        // Turned or split: measured again from here.
        base.w = vv.width;
        base.h = vv.height;
        up = false;
        return;
      }
      const covered = base.h - vv.height;
      if (covered > PHONE_KEYBOARD_MIN_PX) up = true;
      else if (up && covered < PHONE_KEYBOARD_MIN_PX / 2) input.current?.blur();
    };
    vv.addEventListener("resize", resized);
    return () => vv.removeEventListener("resize", resized);
  }, [open]);

  return (
    <>
      <button
        type="button"
        aria-label={tr("rp_tp_keyboard", undefined, "Keyboard")}
        title={tr("rp_tp_keyboard", undefined, "Keyboard")}
        aria-pressed={open}
        disabled={!sink}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          onRemember?.(!open);
          if (open) input.current?.blur();
          else openKeyboard();
        }}
        className={`flex h-11 w-11 items-center justify-center rounded-full border border-white/25 bg-black/45 text-white backdrop-blur-sm disabled:opacity-40 ${open ? "bg-white/30" : ""} ${className}`}
        data-testid="rp-tp-keyboard"
      >
        <Keyboard size={18} aria-hidden />
      </button>
      <input
        ref={input}
        type="text"
        defaultValue={SENTINEL}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        enterKeyHint="send"
        aria-label={tr("rp_tp_keyboard", undefined, "Keyboard")}
        // Kept on screen (a field off screen may not open a keyboard) but invisible and tiny.
        className="pointer-events-none fixed bottom-0 left-1/2 h-px w-px opacity-0"
        data-testid="rp-tp-keyboard-input"
        data-rp-typing=""
        data-rp-keys=""
        onFocus={() => setOpen(true)}
        onBlur={(e) => {
          setOpen(false);
          latch(NO_MODS);
          holdEnd();
          if (ready && document.hasFocus() && e.timeStamp - pressedAt.current > 700) onRemember?.(false);
        }}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (!sink || e.nativeEvent.isComposing) return;
          // Keys that type nothing: sent as they are (a phone keyboard that only edits the text
          // reports "Unidentified", and its Backspace shows up in the text instead).
          const code = namedKey(e.key);
          if (!code) return;
          e.preventDefault();
          press((s) => pressKey(s, code));
        }}
        onKeyUp={(e) => e.stopPropagation()}
        onCompositionStart={() => {
          composing.current = true;
        }}
        onCompositionEnd={() => {
          composing.current = false;
          apply();
        }}
        onInput={apply}
      />
      {open && sink && (
        // At the top: the phone's own keyboard covers the bottom.
        <div
          role="toolbar"
          aria-label={tr("rp_tp_extra_keys", undefined, "More keys")}
          className="fixed inset-x-0 z-[290] flex gap-1 overflow-x-auto bg-black/70 px-2 py-1.5 backdrop-blur-sm"
          style={{ top: "env(safe-area-inset-top)", touchAction: "pan-x" }}
          data-testid="rp-tp-extra-keys"
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          // Kept from the touchpad under it; the keyboard stays open (the field keeps the focus).
          onPointerDown={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.preventDefault()}
          onContextMenu={(e) => e.preventDefault()}
        >
          <button
            type="button"
            tabIndex={-1}
            onClick={() => void askPaste()}
            className="h-10 shrink-0 rounded-lg bg-white/15 px-2.5 text-xs font-medium text-white"
            data-testid="rp-tp-paste"
          >
            {tr("rp_tp_paste", undefined, "Paste")}
          </button>
          {EXTRA_KEYS.map((k) => {
            const down = mods.has(k.code);
            return (
              <button
                key={k.code}
                type="button"
                tabIndex={-1}
                aria-pressed={k.modifier ? down : undefined}
                onPointerDown={k.repeats ? () => holdStart(k.code) : undefined}
                onPointerUp={holdEnd}
                onPointerCancel={holdEnd}
                onPointerLeave={holdEnd}
                onClick={() => {
                  const went = hold.current.went;
                  hold.current.went = false;
                  if (went && k.repeats) return; // it repeated while held
                  if (!k.modifier) return press((s) => pressKey(s, k.code));
                  const next = new Set(mods);
                  if (down) next.delete(k.code);
                  else next.add(k.code);
                  latch(next);
                }}
                className={`h-10 min-w-10 shrink-0 rounded-lg px-2.5 text-xs font-medium ${down ? "bg-white text-black" : "bg-white/15 text-white"}`}
              >
                {k.label}
              </button>
            );
          })}
        </div>
      )}
      {pasteBox && sink && (
        <div
          className="fixed inset-x-0 z-[291] flex gap-2 bg-black/90 px-2 py-1.5"
          style={{ top: "env(safe-area-inset-top)" }}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.stopPropagation()}
        >
          <input
            type="text"
            // The long press that pastes is here.
            autoFocus
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            enterKeyHint="send"
            aria-label={tr("rp_tp_paste_here", undefined, "Paste your text here")}
            placeholder={tr("rp_tp_paste_here", undefined, "Paste your text here")}
            className="h-10 min-w-0 flex-1 select-text rounded-lg border border-white/30 bg-black px-3 text-base text-white [-webkit-touch-callout:default]"
            data-testid="rp-tp-paste-box"
            data-rp-typing=""
            onPaste={(e) => {
              e.preventDefault();
              pasted(e.clipboardData.getData("text"));
            }}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Enter") pasted(e.currentTarget.value);
              if (e.key === "Escape") setPasteBox(false);
            }}
            onKeyUp={(e) => e.stopPropagation()}
          />
          <button
            type="button"
            onClick={() => setPasteBox(false)}
            aria-label={tr("close", undefined, "Close")}
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-white/15 text-white"
          >
            <X size={18} aria-hidden />
          </button>
        </div>
      )}
      {hint && (
        <div
          className="pointer-events-none fixed bottom-20 left-1/2 z-[300] w-max max-w-[min(22rem,calc(100%-2rem))] -translate-x-1/2 rounded-full bg-black/80 px-3 py-1.5 text-center text-xs text-white"
          data-testid="rp-tp-untypeable"
        >
          {tr(
            "rp_tp_untypeable",
            undefined,
            "Only English letters, numbers and symbols can be typed here. Use a text field on the PS5 for others.",
          )}
        </div>
      )}
    </>
  );
}

/** The on-screen controller or the touchpad: a small switch over the picture. Off (with why)
 *  when the console has no native mouse. */
export function TouchModeToggle({
  mode,
  onChange,
  blocked,
  style,
  tight = false,
  hidden = false,
}: {
  /** Faded out and out of the way (full screen, with the stream's controls hidden). */
  hidden?: boolean;
  /** Between the shoulder buttons on an upright phone: only the chosen one has its name. */
  tight?: boolean;
  mode: "controller" | "touchpad";
  onChange: (m: "controller" | "touchpad") => void;
  /** Why the touchpad cannot be used here, or null. */
  blocked: string | null;
  style?: React.CSSProperties;
}) {
  const tr = useTr();
  // A tap on it while it can't be used says why (a phone shows no tooltip).
  const [why, setWhy] = useState(false);
  useEffect(() => {
    if (!why) return;
    const id = window.setTimeout(() => setWhy(false), 5000);
    return () => window.clearTimeout(id);
  }, [why]);
  const item = (m: "controller" | "touchpad", icon: React.ReactNode, label: string) => {
    const off = m === "touchpad" && !!blocked;
    return (
      <button
        type="button"
        role="radio"
        aria-checked={mode === m}
        aria-disabled={off || undefined}
        aria-label={tight && mode !== m ? label : undefined}
        title={off ? blocked! : label}
        onClick={(e) => {
          e.stopPropagation();
          if (off) setWhy(true);
          else onChange(m);
        }}
        onPointerDown={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
        className={`flex h-8 items-center gap-1 rounded-full px-2.5 text-xs ${mode === m ? "bg-white text-black" : "text-white"} ${off ? "opacity-40" : ""}`}
        data-testid={`rp-touch-mode-${m}`}
      >
        {icon}
        {(!tight || mode === m) && <span>{label}</span>}
      </button>
    );
  };
  return (
    <div
      role="radiogroup"
      aria-label={tr("rp_tp_mode", undefined, "Touch controls")}
      aria-hidden={hidden || undefined}
      className={`absolute left-1/2 z-30 flex -translate-x-1/2 gap-0.5 rounded-full border border-white/20 bg-black/50 p-0.5 backdrop-blur-sm transition-opacity duration-200 ${
        hidden ? "pointer-events-none opacity-0" : "pointer-events-auto opacity-100"
      }`}
      style={style}
      data-testid="rp-touch-mode"
    >
      {item("controller", <Gamepad2 size={14} aria-hidden />, tr("rp_kbm_controller", undefined, "Controller"))}
      {item("touchpad", <Mouse size={14} aria-hidden />, tr("pad_touchpad_tab", undefined, "Touchpad & keyboard"))}
      {why && blocked && (
        <p
          role="status"
          className="absolute left-1/2 top-full mt-2 w-max max-w-[min(20rem,calc(100vw-2rem))] -translate-x-1/2 rounded-xl bg-black/80 px-3 py-2 text-center text-xs text-white"
          data-testid="rp-touch-mode-why"
        >
          {blocked}
        </p>
      )}
    </div>
  );
}

/** The touchpad over the stream: the whole picture (or the deck below it, upright), with ⌨ and
 *  the menu. */
export function TouchpadOverlay({
  input,
  speed,
  reverseScroll,
  keyboardOpen,
  onKeyboardOpen,
  problem,
  deck,
  deckTop,
  onMenu,
  onUntypeable,
}: {
  input: TouchpadInput | null;
  speed: number;
  reverseScroll: boolean;
  /** The keyboard was open last time, and a change of that. */
  keyboardOpen: boolean;
  onKeyboardOpen: (open: boolean) => void;
  /** Why the mouse does nothing right now (the PS5 says), or null. */
  problem: string | null;
  /** Upright full screen: the area under the picture is the touchpad. */
  deck: boolean;
  deckTop: string;
  onMenu?: () => void;
  onUntypeable?: (text: string) => boolean;
}) {
  const tr = useTr();
  const [tips, setTips] = useState(true);
  // The keys stand where the tips would.
  const keysOn = useKeyLayouts((s) => findLayout(s.mine, s.chosen) !== null);
  useEffect(() => {
    const id = window.setTimeout(() => setTips(false), 8000);
    return () => window.clearTimeout(id);
  }, []);
  return (
    <>
      <TouchpadSurface
        sink={input}
        speed={speed}
        reverseScroll={reverseScroll}
        className={`absolute z-10 ${deck ? "inset-x-0 bottom-0 border-t border-white/10 bg-white/[0.03]" : "inset-0"}`}
        style={deck ? { top: deckTop } : undefined}
      >
        {problem ? (
          <p
            role="status"
            className="pointer-events-none absolute left-1/2 top-1/2 w-max max-w-[min(22rem,calc(100%-2rem))] -translate-x-1/2 -translate-y-1/2 rounded-xl bg-black/75 px-3 py-2 text-center text-xs leading-5 text-white"
            data-testid="rp-touchpad-problem"
          >
            {problem}
          </p>
        ) : (
          tips &&
          !keysOn && (
            <TouchpadTips
              className="left-1/2 w-max max-w-[min(30rem,calc(100%-2rem))] -translate-x-1/2 rounded-xl bg-black/60 px-3 py-2 text-white/85"
              testId="rp-touchpad-tips"
            />
          )
        )}
        {/* The person's own keys (#1200), chosen on the Touchpad & keyboard page. */}
        <KeyLayer sink={problem ? null : input} top="3rem" />
        <div
          className="absolute flex items-center gap-2"
          style={{ right: "max(12px, env(safe-area-inset-right))", bottom: "max(12px, env(safe-area-inset-bottom))" }}
        >
          <PhoneKeyboardButton
            sink={input}
            onUntypeable={onUntypeable}
            remembered={keyboardOpen}
            onRemember={onKeyboardOpen}
          />
        </div>
        {onMenu && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onMenu();
            }}
            onPointerDown={(e) => e.stopPropagation()}
            aria-label={tr("rp_menu", undefined, "Menu")}
            aria-haspopup="dialog"
            className="absolute left-1/2 flex h-[26px] w-[44px] -translate-x-1/2 items-center justify-center rounded-full border border-white/40 bg-black/40 text-white"
            style={{ bottom: "max(12px, env(safe-area-inset-bottom))" }}
            data-testid="rp-menu-handle"
          >
            <Menu size={15} strokeWidth={2} aria-hidden />
          </button>
        )}
      </TouchpadSurface>
      <KeyLayoutSwitch on={!!input && !problem} side="right" past="3.25rem" />
    </>
  );
}
