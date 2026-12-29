// Esc while the stream fills the screen: a quick press is the game's, holding it leaves.
//
// The web view may not let the page see the key at all (#1414). Chromium ends a pointer lock on
// Esc itself, before the page, unless the page has the browser's own full screen and its keyboard
// lock. Measured in Chromium 161 with real key presses: the lock ends and neither the keydown nor
// the keyup arrives. The desktop app fills the screen with its window, so it has no keyboard lock:
// Esc took the mouse and the keyboard away, and the next Esc, now this computer's, left full
// screen. So a lock that ends by itself in full screen with no Esc seen counts as a quick Esc, and
// whether the keyboard and mouse were the PS5's is decided when Esc goes down, not when it comes
// up.

/** How long Esc is held in full screen to leave it (a shorter press is the game's button). */
export const ESC_HOLD_MS = 700;
/** A lock ended by the web view waits this long for the Esc that ended it, before it counts as
 *  an Esc the page never got. */
export const ESC_GUESS_MS = 120;

export interface EscPress {
  /** The keyboard and mouse were the PS5's when Esc went down. */
  theirs: boolean;
  /** The page never got the key: the web view took it and ended the pointer lock. */
  taken: boolean;
}

export class FullScreenEsc {
  private hold: { timer: ReturnType<typeof setTimeout>; left: boolean; press: EscPress; tap: boolean } | null = null;
  private guess: ReturnType<typeof setTimeout> | null = null;
  private lastDown = -Infinity;

  constructor(
    private on: { quick: (p: EscPress) => void; held: (p: EscPress) => void },
    private now: () => number = () => performance.now(),
  ) {}

  /** Esc went down (or repeats). A repeat without its first press is an Esc the web view took:
   *  holding it still leaves, but letting go is not a second press for the game. */
  down(theirs: boolean, repeat = false): void {
    this.lastDown = this.now();
    if (this.hold) return;
    if (!repeat) this.forgetGuess();
    const press = { theirs, taken: repeat };
    const hold = {
      left: false,
      press,
      tap: !repeat,
      timer: setTimeout(() => {
        hold.left = true;
        this.on.held(press);
      }, ESC_HOLD_MS),
    };
    this.hold = hold;
  }

  up(): void {
    const h = this.hold;
    this.dropHold();
    if (h && !h.left && h.tap) this.on.quick(h.press);
  }

  /** The web view ended the pointer lock, and the keyboard and mouse were the PS5's. */
  lockTaken(): void {
    if (this.hold || this.now() - this.lastDown < ESC_GUESS_MS) return;
    this.forgetGuess();
    this.guess = setTimeout(() => {
      this.guess = null;
      this.on.quick({ theirs: true, taken: true });
    }, ESC_GUESS_MS);
  }

  /** The lock did not end by Esc after all (the window lost the focus, a release). */
  forgetGuess(): void {
    if (this.guess !== null) clearTimeout(this.guess);
    this.guess = null;
  }

  private dropHold(): void {
    if (this.hold) clearTimeout(this.hold.timer);
    this.hold = null;
  }

  /** Full screen was left, or the picture is gone. */
  reset(): void {
    this.dropHold();
    this.forgetGuess();
  }
}

export type EscTo = "ps5_keyboard" | "controller" | "leave" | "nothing";

/** Where a quick Esc goes. */
export function quickEscTo(
  p: Pick<EscPress, "theirs">,
  s: {
    /** The keys go to the PS5's keyboard. */
    nativeKeys: boolean;
    /** Released in Keyboard & mouse or Mixed: the keys are this computer's. */
    keysToApp: boolean;
    running: boolean;
    /** Esc is a button of the controller. */
    padKey: boolean;
  },
): EscTo {
  if (s.nativeKeys) return "ps5_keyboard";
  // Not while the keyboard and mouse were the PS5's a moment ago: that Esc was for the game.
  if (s.keysToApp) return p.theirs && s.running ? "nothing" : "leave";
  return s.running && s.padKey ? "controller" : "leave";
}

/** The log's line for an Esc in full screen, so a report shows who had the keys and what was
 *  done. */
export function escLogLine(p: EscPress, lockHeld: boolean, done: EscTo): string {
  const did = {
    ps5_keyboard: "sent to the PS5's keyboard",
    controller: "sent as the controller's button",
    leave: "left full screen",
    nothing: "nothing sent, full screen kept",
  }[done];
  return (
    `Esc in full screen: ${p.taken ? "taken by the web view, not seen by the page" : "seen by the page"}; ` +
    `the keyboard and mouse were ${p.theirs ? "the PS5's" : "this computer's"}; ` +
    `the mouse is ${lockHeld ? "still captured" : "not captured"}; ${did}`
  );
}
