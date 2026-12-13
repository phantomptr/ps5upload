// The website's two play pages that hold the player: /me, the person's own PS5 (a code from home,
// or straight in once this device is remembered), and /car, the same and friends' rooms for a car's
// screen at arm's length. Both are the join page opened as `?go=me` / `?go=car` (site/me/,
// site/car/ send the short addresses here), so they share its player, its languages and its Tesla
// Full screen (join/tesla.ts). /play, where people start, is its own light page (src/playpage/).
//
// The car's screens: one task each, large type and targets (buttons at least 64 px), inputs at the
// top (the on-screen keyboard covers the lower half), one primary button, and a plain next step
// instead of an endless spinner. The steps into a game look like that on both.

import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Car, Expand, Gamepad2, Loader2, Pencil, Play, Users, X } from "lucide-react";

import { useTr } from "../state/lang";
import { findRoom, type FoundRoom } from "../lib/room/roomCode";
import { readAnyCode, takeHandedCode, typedAnyCode } from "./anyCode";
import { markTabInBrowser } from "../components/OpenInAppGate";
import { hubHttpBase } from "./hubConfig";
import { hubSocketUrl, rtcTransport } from "./rtcTransport";
import { useJoinSession } from "./session";
import { JoinFlow, pageFullscreen } from "./JoinFlow";
import { coarsePointer, JoinView } from "./JoinView";
import { roomFragment, type RoomFragment } from "./roomFragment";
import { barGone, isTesla, noteTried, sizesNow, teslaFullscreen, teslaReturned, teslaTripWanted } from "./tesla";
import { TeslaSteps, TeslaTrouble } from "./TeslaFull";
import { findSelf } from "./selfFind";
import { SelfPlay, targetHost, type SelfStart, type SelfTarget, type Trip } from "./selfSession";
import { beforeJoinProblem, findProblem, problemText, rememberTitle, startText, type Problem } from "./selfWords";
import {
  canCheckCodes,
  forgetSelfDevice,
  lastConsole,
  loadSelfDevice,
  normalizeSelfCode,
  saveDeviceName,
  selfDeviceName,
  type SelfDevice,
} from "./selfCode";
import { LangPicker, SitePageShell } from "./SiteHeader";
import { Ps5Rows } from "./Ps5Rows";

/** Which screen the car's page shows; kept in the address's fragment (`#step=…`) so Full screen's
 *  trip in a Tesla comes back to it. No secret ever goes there. */
export type CarScreen = "home" | "me" | "room";

/** The screen to start on: `#step=` when it names one, else the home. */
export function carStartScreen(hash: string): CarScreen {
  const step = new URLSearchParams(hash.replace(/^#/, "")).get("step");
  return step === "me" || step === "room" ? step : "home";
}

/** /me opened to play at once (`#start=<the engine's id of the PS5>`, or `1`: the last one). */
export function startWanted(hash: string): { console: string | null } | null {
  const v = new URLSearchParams(hash.replace(/^#/, "")).get("start");
  if (v === null) return null;
  return { console: /^[A-Za-z0-9_-]{8,32}$/.test(v) ? v : null };
}

/** What a code looks like, in its field (letters and digits, never words). */
const SELF_CODE_SHAPE = "XXXXX-XXXXX";
const ROOM_CODE_SHAPE = "K7P-2Q9";

/** At least 64 px, set on the element: the page's own touch rule (44 px on a coarse pointer, with
 *  a selector the utilities can't beat) would otherwise win. */
const BIG = { minHeight: 64 } as const;
const CARD = { minHeight: "10.5rem" } as const;
/** The code as large as fits: all 11 characters on a 320 px phone, 56 px on a car's screen. Set on
 *  the element too (the page has type rules of its own for a language's fields). */
const CODE_TYPE = { fontSize: "clamp(26px, 8.6vw, 56px)", letterSpacing: "0.12em" } as const;
const ME_CODE_TYPE = { fontSize: "clamp(24px, 7.4vw, 34px)", letterSpacing: "0.1em" } as const;

/** A code is not a password: nothing here may look like a sign-in to the browser (a car's showed
 *  its key icon on this page). */
const CODE_FIELD = {
  type: "text",
  autoComplete: "one-time-code",
  autoCapitalize: "characters",
  autoCorrect: "off",
  spellCheck: false,
  inputMode: "text",
  enterKeyHint: "go",
  dir: "ltr",
  "data-1p-ignore": "",
  "data-lpignore": "true",
  "data-bwignore": "",
} as const;

// ── Pieces ─────────────────────────────────────────────────────────────────────────────────────

const RING = "focus-visible:outline focus-visible:outline-4 focus-visible:outline-offset-2 focus-visible:outline-white";
const PRIMARY = `flex min-h-[64px] w-full items-center justify-center gap-3 rounded-2xl bg-white px-6 py-3 text-[24px] font-semibold text-black disabled:opacity-40 ${RING}`;
const SECOND = `flex min-h-[64px] items-center justify-center gap-3 rounded-2xl border border-white/25 px-6 py-3 text-[22px] font-medium text-white hover:bg-white/10 ${RING}`;

/** The page around every car screen: the app's mark small at the top, the screen, a footer. */
function Shell({
  children,
  footer,
  testId,
  wide = false,
}: {
  children: ReactNode;
  footer?: ReactNode;
  testId: string;
  wide?: boolean;
}) {
  return (
    <div
      className="flex min-h-[100dvh] flex-col bg-black text-white"
      data-join-ui=""
      data-testid={testId}
    >
      <header className="flex items-center gap-2 px-6 pt-[max(16px,env(safe-area-inset-top))] text-base text-white/60">
        <img
          src="../app-icon/icon-192.png"
          alt=""
          width={24}
          height={24}
          className="h-6 w-6 rounded-md"
        />
        <span>PS5Upload</span>
      </header>
      <main
        className={`mx-auto flex w-full min-w-0 flex-1 flex-col gap-6 px-6 py-6 ${wide ? "max-w-5xl justify-center" : "max-w-2xl"}`}
      >
        {children}
      </main>
      {footer && (
        <footer className="flex flex-wrap items-center justify-center gap-4 px-6 pb-[max(16px,env(safe-area-inset-bottom))]">
          {footer}
        </footer>
      )}
    </div>
  );
}

/** Full screen: in a Tesla whose bar is there, out through its YouTube trip (the fragment kept on
 *  the device). */
function FullScreenButton({ primary = false }: { primary?: boolean }) {
  const tr = useTr();
  return (
    <button
      type="button"
      className={primary ? `${PRIMARY} sm:w-auto sm:min-w-[16rem]` : SECOND}
      style={BIG}
      onClick={() => {
        if (!teslaTripWanted()) return void pageFullscreen(true);
        noteTried("youtube");
        teslaFullscreen();
      }}
      data-testid="car-full"
    >
      <Expand size={24} aria-hidden />
      {tr("pad_fill", undefined, "Full screen")}
    </button>
  );
}

/** The page's size again after the car changed its bars. */
function useSizes() {
  const [s, setS] = useState(sizesNow);
  useEffect(() => {
    const read = () => setS(sizesNow());
    window.addEventListener("resize", read);
    return () => window.removeEventListener("resize", read);
  }, []);
  return s;
}

const BAR_CARD_KEY = "ps5upload.car.bar";

/** First thing in a Tesla: get the address bar out of the way before a code is typed, since the
 *  way there reloads the page (and may land in a view that remembers nothing). */
function HideTheBar({ onCard }: { onCard: (shown: boolean) => void }) {
  const tr = useTr();
  const sizes = useSizes();
  const back = teslaReturned();
  const [off, setOff] = useState(() => {
    try {
      return sessionStorage.getItem(BAR_CARD_KEY) === "no";
    } catch {
      return false;
    }
  });
  const gone = barGone(sizes);
  const wanted = teslaTripWanted(undefined, sizes);
  const card = wanted && !off;
  useEffect(() => onCard(card), [card, onCard]);
  if (!isTesla()) return null;
  if (!wanted) {
    if (!back) return null;
    // Back in full screen: what this view needs, and how to come here sooner.
    return (
      <div className="space-y-2 rounded-3xl bg-white/10 px-6 py-4 text-[20px] leading-snug" role="status" data-testid="car-back" data-kept={back.kept ? "1" : "0"}>
        {!back.kept && !loadSelfDevice() && (
          <p data-testid="car-lost">
            {tr("car_bar_lost", undefined, "This full-screen view keeps its own memory, so it needs your code once. Choose Remember, and it has it next time.")}
          </p>
        )}
        {gone && <p className="text-white/75">{tr("car_bar_tip", undefined, "Tip: make YouTube's page a favorite. Next time, open it and tap Go to Site to come straight here.")}</p>}
      </div>
    );
  }
  if (off) return null;
  return (
    <section className="grid items-center gap-x-10 gap-y-5 rounded-3xl border border-white/15 bg-[#10284a] p-6 md:grid-cols-[1fr_auto] [@media(min-height:900px)]:p-8" data-testid="car-bar">
      <div className="min-w-0 space-y-3">
        <h2 className="text-[28px] font-semibold leading-tight">
          {back ? tr("car_bar_still", undefined, "The address bar is still there") : tr("car_bar_title", undefined, "First, hide the address bar")}
        </h2>
        <TeslaSteps className="text-[22px] leading-snug" />
        <p className="text-[18px] text-white/75">{tr("car_bar_park", undefined, "The car must be in Park.")}</p>
      </div>
      <div className="flex flex-col gap-3">
        <FullScreenButton primary />
        <button
          type="button"
          className={SECOND}
          style={BIG}
          onClick={() => {
            try {
              sessionStorage.setItem(BAR_CARD_KEY, "no");
            } catch {
              // Shown again: harmless.
            }
            setOff(true);
          }}
          data-testid="car-bar-no"
        >
          {tr("me_remember_no", undefined, "Not now")}
        </button>
      </div>
    </section>
  );
}

/** A sheet over the screen (the controller help, "Remember this device?"). */
function Sheet({
  title,
  children,
  onClose,
  testId,
}: {
  title: string;
  children: ReactNode;
  onClose?: () => void;
  testId: string;
}) {
  const tr = useTr();
  return (
    <div
      className="fixed inset-0 z-[300] flex items-end justify-center bg-black/70 p-4 sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-labelledby={`${testId}-title`}
      data-testid={testId}
    >
      <div className="w-full max-w-xl space-y-5 rounded-3xl border border-white/10 bg-neutral-900 p-6 text-white">
        <div className="flex items-start gap-3">
          <h2
            id={`${testId}-title`}
            className="min-w-0 flex-1 text-[28px] font-semibold leading-tight"
          >
            {title}
          </h2>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              aria-label={tr("close", undefined, "Close")}
              className="flex h-[64px] w-[64px] shrink-0 items-center justify-center rounded-2xl hover:bg-white/10"
              data-testid={`${testId}-close`}
            >
              <X size={28} aria-hidden />
            </button>
          )}
        </div>
        {children}
      </div>
    </div>
  );
}

function PadHelp({ onClose }: { onClose: () => void }) {
  const tr = useTr();
  const steps = [
    tr(
      "car_pad_step1",
      undefined,
      "Put the controller in pairing mode: hold the PS button and Create until its light flashes.",
    ),
    tr(
      "car_pad_step2",
      undefined,
      "Pair it in this screen's Bluetooth settings, or plug it in with a USB cable.",
    ),
    tr(
      "car_pad_step3",
      undefined,
      "Come back here and press any button so the page sees it.",
    ),
  ];
  return (
    <Sheet
      title={tr("car_pad_help", undefined, "Pair a controller")}
      onClose={onClose}
      testId="car-pad-help"
    >
      <ol className="space-y-4">
        {steps.map((s, i) => (
          <li key={i} className="flex gap-4 text-[22px] leading-snug">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-white/15 font-semibold">
              {i + 1}
            </span>
            <span className="min-w-0">{s}</span>
          </li>
        ))}
      </ol>
      <button
        type="button"
        className={PRIMARY}
        style={BIG}
        onClick={onClose}
        autoFocus
        data-testid="car-pad-help-ok"
      >
        {tr("join_guide_ok", undefined, "Got it")}
      </button>
    </Sheet>
  );
}

/** A code not shown as it is typed, without being a password field to the browser. */
const HIDDEN_DIGITS = { WebkitTextSecurity: "disc" } as React.CSSProperties;

/** Between the code and the game: a spinner and one line (the PS5 waking, Play starting), what
 *  the PS5 asks, or why it did not start and what to press. */
export function StepScreen({
  line,
  hint = null,
  start = null,
  checking = false,
  onAgain,
  onTake,
  onPasscode,
  onCancel,
}: {
  line: string;
  hint?: string | null;
  start?: SelfStart | null;
  checking?: boolean;
  onAgain: () => void;
  onTake: () => void;
  onPasscode: (d: string) => void;
  onCancel: () => void;
}) {
  const tr = useTr();
  const [digits, setDigits] = useState("");
  const asked = start?.stage === "passcode";
  const failed = start?.stage === "failed";
  const taking = failed && start.why === "device_playing";
  useEffect(() => {
    if (!checking) setDigits("");
  }, [checking, start]);
  return (
    <Shell testId="me-step">
      <div className="flex flex-1 flex-col items-center justify-center gap-6 text-center" data-stage={start?.stage ?? "connecting"} data-why={start?.why ?? undefined}>
        {!asked && !failed && <Loader2 size={56} className="animate-spin text-white/80 motion-reduce:animate-none" aria-hidden />}
        <p className="max-w-xl text-[28px] font-semibold leading-tight" role="status" aria-live="polite" data-testid="me-step-line">
          {line}
        </p>
        {hint && (
          <p className="max-w-xl text-[22px] leading-snug text-white/70" data-testid="me-step-hint">
            {hint}
          </p>
        )}
        {asked && (
          <form
            className="flex w-full max-w-sm flex-col gap-4"
            autoComplete="off"
            onSubmit={(e) => {
              e.preventDefault();
              if (digits.length === 4 && !checking) onPasscode(digits);
            }}
          >
            <p className={`text-[20px] leading-snug ${start.retry ? "text-amber-300" : "text-white/70"}`}>
              {start.retry
                ? tr("me_pass_wrong", undefined, "That passcode wasn't right. Try again.")
                : tr("me_pass_body", { console: start.console }, `${start.console} asks for the 4 digits you sign in with. They go straight to your PS5 and aren't kept.`)}
            </p>
            <input
              {...CODE_FIELD}
              autoComplete="off"
              inputMode="numeric"
              name="ps5-digits"
              maxLength={4}
              value={digits}
              onChange={(e) => setDigits(e.target.value.replace(/\D/g, "").slice(0, 4))}
              aria-label={tr("me_pass_title", undefined, "Enter your PS5 passcode")}
              autoFocus
              className="block h-20 w-full rounded-2xl border-2 border-white/25 bg-neutral-950 text-center text-[40px] tracking-[0.5em] text-white outline-none focus:border-white"
              style={HIDDEN_DIGITS}
              data-testid="me-passcode"
            />
            <button type="submit" className={PRIMARY} style={BIG} disabled={digits.length !== 4 || checking} data-testid="me-passcode-go">
              {checking && <Loader2 size={26} className="animate-spin" aria-hidden />}
              {tr("me_continue", undefined, "Continue")}
            </button>
          </form>
        )}
        <div className="flex w-full max-w-xl flex-col items-center justify-center gap-3 sm:flex-row">
          {failed && (
            <button type="button" className={`${PRIMARY} sm:w-auto sm:min-w-[14rem]`} style={BIG} autoFocus onClick={taking ? onTake : onAgain} data-testid="me-step-again">
              {taking ? tr("play_mode_mine", undefined, "Play here") : tr("me_retry", undefined, "Try again")}
            </button>
          )}
          <button type="button" className={`${SECOND} w-full sm:w-auto sm:min-w-[14rem]`} style={BIG} onClick={onCancel} data-testid="me-step-cancel">
            {failed ? tr("me_back", undefined, "Back") : tr("join_cancel", undefined, "Cancel")}
          </button>
        </div>
      </div>
    </Shell>
  );
}

/** One wide code field, near the top, with its error under it (the car's screens). */
function CodeEntry({
  title,
  body,
  value,
  onChange,
  placeholder,
  error,
  busy,
  canGo,
  onGo,
  onBack,
  testId,
  label,
  name,
}: {
  title: string;
  body: string;
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
  error: string | null;
  busy: boolean;
  canGo: boolean;
  onGo: () => void;
  onBack: (() => void) | null;
  testId: string;
  label: string;
  name: string;
}) {
  const tr = useTr();
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // The field first: a car's keyboard opens, and the field stays above it.
    field.current?.focus({ preventScroll: true });
    field.current?.scrollIntoView?.({ block: "start" });
  }, []);
  return (
    // In a Tesla, Full screen here too (its trip comes back to this step, #step=…), until it went.
    <Shell testId={testId} footer={isTesla() && teslaTripWanted() ? <FullScreenButton /> : undefined}>
      <form
        className="flex min-w-0 flex-col gap-5"
        autoComplete="off"
        onSubmit={(e) => {
          e.preventDefault();
          if (canGo && !busy) onGo();
        }}
      >
        <h1 className="text-[34px] font-semibold leading-tight">{title}</h1>
        <p className="text-[22px] leading-snug text-white/70">{body}</p>
        <input
          ref={field}
          {...CODE_FIELD}
          name={name}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          aria-label={label}
          aria-invalid={!!error}
          aria-describedby={error ? `${testId}-error` : undefined}
          placeholder={placeholder}
          className="block h-24 w-full min-w-0 rounded-2xl border-2 border-white/25 bg-neutral-950 px-4 text-center font-mono font-semibold uppercase text-white outline-none placeholder:text-white/25 focus:border-white"
          style={CODE_TYPE}
          data-testid={`${testId}-input`}
        />
        {error && (
          <p id={`${testId}-error`} className="text-[22px] leading-snug text-amber-300" role="alert" data-testid={`${testId}-error`}>
            {error}
          </p>
        )}
        <button type="submit" className={PRIMARY} style={BIG} disabled={!canGo || busy} data-testid={`${testId}-go`}>
          {busy && <Loader2 size={26} className="animate-spin" aria-hidden />}
          {busy ? tr("me_checking", undefined, "Checking the code…") : tr("me_continue", undefined, "Continue")}
        </button>
        {onBack && (
          <button type="button" style={BIG} className={`min-h-[64px] self-center rounded-2xl px-6 text-[22px] text-white/70 underline hover:text-white ${RING}`} onClick={onBack} data-testid={`${testId}-back`}>
            {tr("me_back", undefined, "Back")}
          </button>
        )}
      </form>
    </Shell>
  );
}

// ── The person's own PS5: from a code, or remembered, to the game ────────────────────────────────

const TRIP_KEY = "ps5upload.self.trip";

function loadTrip(): Trip | null {
  try {
    const v = JSON.parse(sessionStorage.getItem(TRIP_KEY) ?? "null") as Trip | null;
    return v && typeof v.room === "string" && typeof v.hub === "string" && typeof v.fp === "string" ? { ...v, host: String(v.host ?? "") } : null;
  } catch {
    return null;
  }
}
function saveTrip(t: Trip | null): void {
  try {
    if (t) sessionStorage.setItem(TRIP_KEY, JSON.stringify(t));
    else sessionStorage.removeItem(TRIP_KEY);
  } catch {
    // A reload asks for the code again.
  }
}

/** How long "Connecting…" may last before it says what to do instead. */
export const CONNECT_GIVE_UP_MS = 30_000;

/** What both pages do with a code and a way in. `first`: what to start on, once. */
function useOwnPs5(hub: string | null, first: () => SelfTarget | null) {
  const [text, setText] = useState(() => {
    const c = takeHandedCode();
    return c ? typedAnyCode(c) : "";
  });
  const [problem, setProblem] = useState<Problem | null>(null);
  const [checking, setChecking] = useState(false);
  const [target, setTarget] = useState<SelfTarget | null>(first);
  const [round, setRound] = useState(0);
  const play = (t: SelfTarget) => {
    setProblem(null);
    setTarget(t);
    setRound((n) => n + 1);
  };
  const check = async (code: string = text) => {
    if (!hub) return setProblem({ k: "no_hub" });
    if (!canCheckCodes()) return setProblem({ k: "no_crypto" });
    setChecking(true);
    setProblem(null);
    const r = await findSelf(code, hubHttpBase(hub, location)).finally(() => setChecking(false));
    if (r.kind === "found") return play({ kind: "code", ticket: r.ticket, hub: r.ticket.hub ?? hub });
    setProblem(findProblem(r));
  };
  const done = (p: Problem | null) => {
    saveTrip(null);
    if (p?.k === "forgotten") forgetSelfDevice();
    if (target?.kind === "code" && p === null) setText("");
    setTarget(null);
    setProblem(p);
  };
  const type = (v: string) => {
    setText(typedAnyCode(v));
    setProblem(null);
  };
  return { text, type, problem, setProblem, checking, check, target, round, play, done };
}

/** One way in, from the first connection to the game (JoinView) and its "Remember this device?". */
function SelfRun({ target, onDone, onRetry }: { target: SelfTarget; onDone: (p: Problem | null) => void; onRetry: () => void }) {
  const tr = useTr();
  const [self] = useState(
    () =>
      new SelfPlay({
        target,
        transport: (inv, onAnswerFp) => rtcTransport(inv, { video: true, log: (m) => console.info(`[me] ${m}`), onAnswerFp }),
      }),
  );
  const session = self.session;
  const snap = useSyncExternalStore(self.subscribe, () => self.snapshot);
  const { stage, host: said } = useJoinSession(session);
  const host = said || targetHost(target) || tr("me_your_ps5", undefined, "your PS5");
  useEffect(() => {
    self.start();
    return () => self.stop();
  }, [self]);
  const { joinedOnce, notVerified } = snap;
  useEffect(() => {
    if (joinedOnce && target.kind === "code") saveTrip({ room: target.ticket.room, hub: target.hub, fp: target.ticket.fp, host: target.ticket.host });
  }, [joinedOnce, target]);
  // Before it got in: refusals and failures go back to the code, said plainly.
  useEffect(() => {
    if (notVerified) return onDone({ k: "not_verified" });
    if (joinedOnce) return;
    const p = beforeJoinProblem(tr, stage, host, target.kind);
    if (p) onDone(p);
    // (Once per stage.)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stage, joinedOnce, notVerified]);
  // Never an endless spinner: connecting this long turns into what to do.
  useEffect(() => {
    if (joinedOnce || stage.kind !== "connecting") return;
    const t = setTimeout(() => onDone({ k: "cant_reach", host }), CONNECT_GIVE_UP_MS);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stage.kind, joinedOnce]);
  if (!joinedOnce) {
    // Home is there and said nothing of starting: it is from before 13.1.36, or set to wait.
    const waits = stage.kind === "reconnecting" && !snap.start;
    const name = snap.console ?? (target.kind === "device" ? lastConsole(target.dev)?.name : null);
    return (
      <StepScreen
        line={
          snap.start
            ? startText(tr, snap.start)
            : waits
              ? tr("join_owner_waiting", { host }, `Waiting for ${host} to start Play`)
              : name || targetHost(target)
                ? tr("me_connecting_named", { host: name || host }, `Connecting to ${name || host}…`)
                : tr("me_connecting", undefined, "Connecting to your PS5…")
        }
        hint={waits ? tr("me_waiting_old", undefined, "Start Play in PS5Upload there, or update it: then Play starts from here by itself.") : null}
        start={snap.start}
        checking={snap.checking}
        onAgain={() => self.again()}
        onTake={() => self.take()}
        onPasscode={(d) => self.passcode(d)}
        onCancel={() => {
          session.leave();
          onDone(null);
        }}
      />
    );
  }
  return (
    <>
      <JoinView session={session} onLeave={() => onDone(null)} onAgain={onRetry} onFullscreen={pageFullscreen} ownPs5={snap.console} />
      {snap.remember === "ask" && stage.kind === "joined" && (
        <Sheet title={rememberTitle(tr)} testId="me-remember">
          <p className="text-[22px] leading-snug text-white/80">
            {tr("me_remember_body", undefined, "Next time it goes straight to your PS5, no code needed. You can forget it any time in PS5Upload at home.")}
          </p>
          <div className="flex flex-col gap-3 sm:flex-row">
            <button type="button" className={PRIMARY} style={BIG} autoFocus onClick={() => self.remember(true)} data-testid="me-remember-yes">
              {tr("me_remember_yes", undefined, "Remember")}
            </button>
            <button type="button" className={`${SECOND} w-full`} style={BIG} onClick={() => self.remember(false)} data-testid="me-remember-no">
              {tr("me_remember_no", undefined, "Not now")}
            </button>
          </div>
        </Sheet>
      )}
    </>
  );
}

const deviceTarget = (dev: SelfDevice, console?: string | null): SelfTarget => ({ kind: "device", dev, console: console ?? lastConsole(dev)?.id ?? null });

// ── /me ────────────────────────────────────────────────────────────────────────────────────────

const ME_CARD = "min-w-0 rounded-2xl border border-white/10 bg-neutral-900 p-5 sm:p-7";
const ME_RING = "focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-white";
const ME_PRIMARY = `inline-flex min-h-[52px] max-w-full items-center justify-center gap-2 rounded-xl bg-white px-6 text-[17px] font-semibold text-black disabled:opacity-40 ${ME_RING}`;
const ME_SECOND = `inline-flex min-h-[44px] max-w-full items-center justify-center gap-2 rounded-xl border border-white/20 px-4 text-[15px] font-medium hover:bg-white/10 disabled:opacity-40 ${ME_RING}`;

/** The address without a step or a start: what a reload opens. */
function plainAddress(): void {
  history.replaceState(history.state, "", `${location.pathname}${location.search}`);
}

export function MeApp({ hub }: { hub: string | null }) {
  const tr = useTr();
  const [dev, setDev] = useState(() => loadSelfDevice());
  const own = useOwnPs5(hub, () => {
    const want = typeof location === "undefined" ? null : startWanted(location.hash);
    const d = loadSelfDevice();
    if (want && d) return deviceTarget(d, want.console);
    const trip = loadTrip();
    return trip ? { kind: "trip", trip } : null;
  });
  const [newCode, setNewCode] = useState(false);
  if (own.target) {
    const t = own.target;
    return (
      <SelfRun
        key={own.round}
        target={t}
        onDone={(p) => {
          plainAddress();
          own.done(p);
          setDev(loadSelfDevice());
          setNewCode(false);
        }}
        onRetry={() => {
          const d = loadSelfDevice();
          if (d) return own.play(deviceTarget(d));
          own.done(null);
        }}
      />
    );
  }
  const go = () => {
    const any = readAnyCode(own.text);
    if (any.kind === "link") return location.assign(any.href);
    if (any.kind === "room") return openRoomCode(hub, any.code, own.setProblem);
    void own.check();
  };
  const entry = !dev || newCode;
  return (
    <SitePageShell page="me" testId="me-home">
      {isTesla() && <CarViewOffer />}
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]">
        <section className={ME_CARD} data-testid={entry ? "me-code" : "me-mine"}>
          {entry ? (
            <MeCodeForm
              text={own.text}
              onText={own.type}
              error={own.problem ? problemText(tr, own.problem) : null}
              busy={own.checking}
              onGo={go}
              onBack={dev ? () => setNewCode(false) : null}
            />
          ) : (
            <MeMine
              dev={dev}
              problem={own.problem ? problemText(tr, own.problem) : null}
              retry={own.problem?.k === "cant_reach"}
              onPlay={(c) => {
                history.replaceState(history.state, "", `${location.pathname}${location.search}#start=${c ?? "1"}`);
                own.play(deviceTarget(dev, c));
              }}
              onNewCode={() => setNewCode(true)}
            />
          )}
        </section>
        <div className="grid min-w-0 content-start gap-4">
          {entry && <WhereIsTheCode />}
          <ThisDevice
            dev={dev}
            onForget={() => {
              forgetSelfDevice();
              setDev(null);
              own.setProblem(null);
            }}
          />
        </div>
      </div>
      <p className="mt-5 text-[15px] text-white/65">
        {tr("ph_in_a_car", undefined, "In a car?")}{" "}
        <a href="../car/" className={`inline-flex min-h-11 items-center rounded-lg text-white underline ${ME_RING}`} data-testid="me-car">
          {tr("ph_car_open", undefined, "Open the car view")}
        </a>
      </p>
    </SitePageShell>
  );
}

/** A room code typed on /me: looked up, and opened as a room. */
function openRoomCode(hub: string | null, code: string, say: (p: Problem | null) => void): void {
  if (!hub) return say({ k: "no_hub" });
  void findRoom({ base: hubHttpBase(hub, location), viaEngine: false }, code).then((a) => {
    if (a.kind === "found") return location.assign(`../join/${roomFragment(roomFrag(a.room, hub, code))}`);
    say(a.kind === "busy" ? { k: "busy", s: a.retryS } : a.kind === "unreachable" ? { k: "unreachable" } : { k: "wrong", triesLeft: null });
  });
}

function roomFrag(r: FoundRoom, hub: string, code: string): RoomFragment {
  return { lobby: r.lobby, hub, host: null, tag: "", pw: r.pw, via: "rooms", code, ...(r.viewersMax > 0 ? { watch: "ask" as const } : {}) };
}

function MeCodeForm({ text, onText, error, busy, onGo, onBack }: { text: string; onText: (v: string) => void; error: string | null; busy: boolean; onGo: () => void; onBack: (() => void) | null }) {
  const tr = useTr();
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => field.current?.focus({ preventScroll: true }), []);
  return (
    <form
      className="space-y-4"
      autoComplete="off"
      onSubmit={(e) => {
        e.preventDefault();
        if (!busy && text.trim()) onGo();
      }}
    >
      <h1 className="text-[26px] font-semibold leading-tight sm:text-[30px]">{tr("me_code_title", undefined, "Enter your code")}</h1>
      <p className="text-[16px] leading-snug text-white/70">{tr("me_code_why", undefined, "It plays your own PS5 on this screen, as you.")}</p>
      <input
        ref={field}
        {...CODE_FIELD}
        name="play-code"
        value={text}
        onChange={(e) => onText(e.target.value)}
        aria-label={tr("me_code_label", undefined, "Code")}
        aria-invalid={!!error}
        aria-describedby={error ? "me-code-error" : undefined}
        placeholder={SELF_CODE_SHAPE}
        className="block h-[72px] w-full min-w-0 rounded-xl border-2 border-white/25 bg-black px-3 text-center font-mono font-semibold text-white outline-none placeholder:text-white/25 focus:border-white"
        style={ME_CODE_TYPE}
        data-testid="me-code-input"
      />
      {error && (
        <p id="me-code-error" className="text-[16px] leading-snug text-amber-300" role="alert" data-testid="me-code-error">
          {error}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <button type="submit" className={`${ME_PRIMARY} w-full sm:w-auto sm:min-w-[12rem]`} disabled={busy || readAnyCode(text).kind === "none"} data-testid="me-code-go">
          {busy ? <Loader2 size={18} className="animate-spin" aria-hidden /> : <Play size={18} fill="currentColor" aria-hidden />}
          {busy ? tr("me_checking", undefined, "Checking the code…") : tr("play_title", undefined, "Play")}
        </button>
        {onBack && (
          <button type="button" className={`${ME_SECOND} min-h-[52px]`} onClick={onBack} data-testid="me-code-back">
            {tr("me_back", undefined, "Back")}
          </button>
        )}
      </div>
    </form>
  );
}

/** Where a person finds the code at home. */
function WhereIsTheCode() {
  const tr = useTr();
  const steps = [
    tr("me_where_1", undefined, "Open PS5Upload on your computer at home."),
    tr("me_where_2", undefined, "Choose Play, then Another device."),
    tr("me_where_3", undefined, "Press Get a code. It works once, for 10 minutes."),
  ];
  return (
    <section className={ME_CARD} data-testid="me-where">
      <h2 className="text-[17px] font-semibold">{tr("me_where", undefined, "Where is the code?")}</h2>
      <ol className="mt-3 space-y-2 text-[15px] leading-snug text-white/80">
        {steps.map((s, i) => (
          <li key={i} className="flex gap-3">
            <span className="w-4 shrink-0 text-end tabular-nums text-white/60">{i + 1}</span>
            <span className="min-w-0">{s}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}

/** The PS5s this device can play, with Play. */
function MeMine({ dev, problem, retry, onPlay, onNewCode }: { dev: SelfDevice; problem: string | null; retry: boolean; onPlay: (console: string | null) => void; onNewCode: () => void }) {
  const tr = useTr();
  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-[26px] font-semibold leading-tight sm:text-[30px]">{tr("me_title", undefined, "My PS5")}</h1>
        {dev.host && lastConsole(dev) && (
          <p className="mt-1 text-[15px] text-white/65" data-testid="me-host">
            {tr("me_at", { host: dev.host }, `PS5Upload at home: ${dev.host}`)}
          </p>
        )}
      </div>
      {problem && (
        <p className="rounded-xl bg-amber-300/10 px-4 py-3 text-[16px] leading-snug text-amber-200" role="alert" data-testid="me-problem">
          {problem}
        </p>
      )}
      <Ps5Rows dev={dev} retry={retry} focusFirst={!coarsePointer()} onPlay={onPlay} />
      <button type="button" className={ME_SECOND} onClick={onNewCode} data-testid="me-new-code">
        {tr("me_new_code", undefined, "Use a new code")}
      </button>
    </div>
  );
}

/** What this device is called at home, and forgetting the PS5 here. */
function ThisDevice({ dev, onForget }: { dev: SelfDevice | null; onForget: () => void }) {
  const tr = useTr();
  const [name, setName] = useState(() => selfDeviceName());
  const [edit, setEdit] = useState<string | null>(null);
  const [sure, setSure] = useState(false);
  return (
    <section className={ME_CARD} data-testid="me-device">
      <h2 className="text-[17px] font-semibold">{tr("me_this_device", undefined, "This device")}</h2>
      {edit !== null ? (
        <form
          className="mt-3 flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            saveDeviceName(edit);
            setName(selfDeviceName());
            setEdit(null);
          }}
        >
          <input
            type="text"
            value={edit}
            maxLength={32}
            autoFocus
            autoComplete="off"
            name="device-name"
            onChange={(e) => setEdit(e.target.value)}
            aria-label={tr("ad_rename_label", undefined, "Name")}
            className="block h-11 min-w-0 flex-[1_1_9rem] rounded-xl border border-white/20 bg-black px-3 text-[16px] outline-none focus:border-white"
            data-testid="me-name-input"
          />
          <button type="submit" className={ME_SECOND} data-testid="me-name-save">
            {tr("save", undefined, "Save")}
          </button>
        </form>
      ) : (
        <p className="mt-2 flex min-w-0 items-center gap-2 text-[16px]">
          <span className="min-w-0 break-words" data-testid="me-name">
            {name}
          </span>
          <button
            type="button"
            className={`inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-xl hover:bg-white/10 ${ME_RING}`}
            aria-label={tr("ad_rename", { device: name }, `Rename ${name}`)}
            onClick={() => setEdit(name)}
            data-testid="me-rename"
          >
            <Pencil size={16} aria-hidden />
          </button>
        </p>
      )}
      <p className="mt-1 text-[14px] leading-snug text-white/65">{tr("me_name_hint", undefined, "PS5Upload at home lists it under this name when you choose Remember.")}</p>
      {dev && (
        <div className="mt-4 border-t border-white/10 pt-4">
          {sure ? (
            <div className="space-y-3">
              <p className="text-[15px] leading-snug">{tr("me_forget_confirm", undefined, "Forget this PS5 here? You need a new code to play it from this device again.")}</p>
              <div className="flex flex-wrap gap-2">
                <button type="button" className={ME_SECOND} onClick={onForget} data-testid="me-forget-yes">
                  {tr("pfd_forget", undefined, "Forget")}
                </button>
                <button type="button" className={ME_SECOND} onClick={() => setSure(false)} autoFocus>
                  {tr("join_cancel", undefined, "Cancel")}
                </button>
              </div>
            </div>
          ) : (
            <button type="button" className={ME_SECOND} onClick={() => setSure(true)} data-testid="me-forget">
              {tr("me_forget", undefined, "Forget my PS5 here")}
            </button>
          )}
        </div>
      )}
    </section>
  );
}

function CarViewOffer() {
  const tr = useTr();
  const [show, setShow] = useState(() => {
    try {
      return localStorage.getItem("ps5upload.car.offer") !== "no";
    } catch {
      return true;
    }
  });
  if (!show) return null;
  return (
    <div className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-3 rounded-2xl border border-white/10 bg-[#10284a] px-5 py-4" data-testid="car-offer">
      <Car size={24} aria-hidden className="shrink-0" />
      <p className="min-w-[14rem] flex-1 text-[17px]">{tr("ph_car_offer", undefined, "The car view has bigger buttons and full screen.")}</p>
      <a href="../car/" className={`${ME_PRIMARY} min-h-[56px]`} data-testid="car-offer-go">
        {tr("ph_car_open", undefined, "Open the car view")}
      </a>
      <button
        type="button"
        className={`${ME_SECOND} min-h-[56px]`}
        onClick={() => {
          try {
            localStorage.setItem("ps5upload.car.offer", "no");
          } catch {
            // Offered again next time: harmless.
          }
          setShow(false);
        }}
        data-testid="car-offer-no"
      >
        {tr("me_remember_no", undefined, "Not now")}
      </button>
    </div>
  );
}

// ── /car ───────────────────────────────────────────────────────────────────────────────────────

function CarHome({ onMine, onRoom }: { onMine: (console?: string) => void; onRoom: () => void }) {
  const tr = useTr();
  const [help, setHelp] = useState(false);
  // The first-step card has Full screen itself: one of them at a time.
  const [barCard, setBarCard] = useState(false);
  const dev = loadSelfDevice();
  const now = dev ? lastConsole(dev) : null;
  const others = (dev?.consoles ?? []).filter((c) => c.id !== now?.id);
  const card = `flex min-h-[10.5rem] min-w-0 flex-col items-start justify-start gap-3 rounded-3xl border border-white/10 bg-neutral-900 p-6 text-start hover:bg-neutral-800 sm:p-8 ${RING}`;
  return (
    <Shell
      testId="car-home"
      wide
      footer={
        <>
          {!barCard && <FullScreenButton />}
          <button type="button" className={SECOND} style={BIG} onClick={() => setHelp(true)} data-testid="car-pad">
            <Gamepad2 size={24} aria-hidden />
            {tr("car_pad_help", undefined, "Pair a controller")}
          </button>
          <div className="[&_select]:h-16 [&_select]:rounded-2xl [&_select]:px-4 [&_select]:text-[20px]" style={BIG}>
            <LangPicker testId="car-lang" className="!max-w-[16rem]" />
          </div>
        </>
      }
    >
      <h1 className="sr-only">{tr("car_title", undefined, "What would you like to play?")}</h1>
      <HideTheBar onCard={setBarCard} />
      <div className="grid min-w-0 grid-cols-1 gap-6 sm:grid-cols-2">
        <button type="button" className={card} style={CARD} onClick={() => onMine()} autoFocus data-testid="car-mine">
          <Gamepad2 size={44} aria-hidden className="text-white/80" />
          <span className="text-[32px] font-semibold leading-tight">{tr("car_play_mine", undefined, "Play my PS5")}</span>
          <span className="text-[22px] leading-snug text-white/70" data-testid="car-mine-sub">
            {dev
              ? now?.name ?? dev.host
              : tr("ph_mine_code", undefined, "Use a code from PS5Upload at home")}
          </span>
        </button>
        <button type="button" className={card} style={CARD} onClick={onRoom} data-testid="car-room">
          <Users size={44} aria-hidden className="text-white/80" />
          <span className="text-[32px] font-semibold leading-tight">{tr("car_join_room", undefined, "Join a room")}</span>
          <span className="text-[22px] leading-snug text-white/70">{tr("car_join_room_sub", undefined, "Play with a friend using their room code")}</span>
        </button>
      </div>
      {others.length > 0 && (
        <div className="flex flex-wrap gap-4" data-testid="car-others">
          {others.map((c) => (
            <button key={c.id} type="button" className={`${SECOND} max-w-full`} style={BIG} onClick={() => onMine(c.id)} data-testid="car-other-ps5">
              <Play size={22} aria-hidden />
              <span className="min-w-0 truncate">{c.name}</span>
            </button>
          ))}
        </div>
      )}
      {isTesla() && <TeslaTrouble className="text-[18px]" />}
      {help && <PadHelp onClose={() => setHelp(false)} />}
    </Shell>
  );
}

/** A friend's room by its code; a code from home typed here goes to Play my PS5, a link opens. */
function RoomCode({ hub, onRoom, onSelf, onBack }: { hub: string; onRoom: (r: FoundRoom, code: string) => void; onSelf: (code: string) => void; onBack: () => void }) {
  const tr = useTr();
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const any = readAnyCode(text);
  const go = async () => {
    if (any.kind === "link") return location.assign(any.href);
    if (any.kind === "self") return onSelf(any.code);
    if (any.kind !== "room") return;
    setBusy(true);
    setError(null);
    const a = await findRoom({ base: hubHttpBase(hub, location), viaEngine: false }, any.code).finally(() => setBusy(false));
    if (a.kind === "found") return onRoom(a.room, any.code);
    setError(
      a.kind === "busy"
        ? tr("join_refused_slow_down", undefined, "Too many wrong room codes. Wait a minute, then try again.")
        : a.kind === "unreachable"
          ? tr("try_again", undefined, "Try again in a moment.")
          : tr("join_code_no_room", undefined, "No open room has that room code. Check it with your friend."),
    );
  };
  return (
    <CodeEntry
      testId="car-room-code"
      name="room-code"
      title={tr("car_room_title", undefined, "Enter the room code")}
      body={tr("car_room_body", undefined, "Ask your friend for the code their room shows.")}
      label={tr("rooms_code_field", undefined, "Room code or link")}
      value={text}
      onChange={(v) => {
        setText(typedAnyCode(v));
        setError(null);
      }}
      placeholder={ROOM_CODE_SHAPE}
      error={error}
      busy={busy}
      canGo={any.kind !== "none"}
      onGo={() => void go()}
      onBack={onBack}
    />
  );
}

/** Play my PS5 in the car: straight in when remembered, else the code. */
function CarMine({ hub, pick, code, onBack }: { hub: string | null; pick: string | null; code: string | null; onBack: () => void }) {
  const tr = useTr();
  const own = useOwnPs5(hub, () => {
    const dev = loadSelfDevice();
    if (dev && !code) return deviceTarget(dev, pick);
    const trip = code ? null : loadTrip();
    return trip ? { kind: "trip", trip } : null;
  });
  const { type, check } = own;
  useEffect(() => {
    if (!code) return;
    type(code);
    void check(code);
    // Once, for the code typed on the room's screen.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [code]);
  if (own.target)
    return (
      <SelfRun
        key={own.round}
        target={own.target}
        onDone={(p) => {
          own.done(p);
          if (p === null) onBack();
        }}
        onRetry={() => {
          const d = loadSelfDevice();
          if (d) return own.play(deviceTarget(d));
          own.done(null);
        }}
      />
    );
  const dev = loadSelfDevice();
  // Remembered, and home wasn't reached (or said why not): again, or back. Not the code's field.
  if (dev && own.problem && !code)
    return (
      <Shell testId="car-mine-problem">
        <div className="flex flex-1 flex-col items-center justify-center gap-8 text-center">
          <p className="max-w-xl text-[28px] font-semibold leading-tight" role="alert" data-testid="me-problem">
            {problemText(tr, own.problem)}
          </p>
          <div className="flex w-full max-w-xl flex-col justify-center gap-3 sm:flex-row">
            <button type="button" className={`${PRIMARY} sm:w-auto sm:min-w-[14rem]`} style={BIG} autoFocus onClick={() => own.play(deviceTarget(dev, pick))} data-testid="me-retry">
              {tr("me_retry", undefined, "Try again")}
            </button>
            <button type="button" className={`${SECOND} w-full sm:w-auto sm:min-w-[14rem]`} style={BIG} onClick={onBack}>
              {tr("me_back", undefined, "Back")}
            </button>
          </div>
        </div>
      </Shell>
    );
  const any = readAnyCode(own.text);
  return (
    <CodeEntry
      testId="me-code"
      name="play-code"
      title={tr("me_code_title", undefined, "Enter your code")}
      body={tr("me_code_body", undefined, "In PS5Upload at home: Play › Another device › Get a code.")}
      label={tr("me_code_label", undefined, "Code")}
      value={own.text}
      onChange={own.type}
      placeholder={SELF_CODE_SHAPE}
      error={own.problem ? problemText(tr, own.problem) : null}
      busy={own.checking}
      canGo={!!normalizeSelfCode(own.text) || any.kind === "room" || any.kind === "link"}
      onGo={() => {
        if (any.kind === "link") return location.assign(any.href);
        if (any.kind === "room") return openRoomCode(hub, any.code, own.setProblem);
        void own.check();
      }}
      onBack={onBack}
    />
  );
}

/** Cancel on a room opened from here: the car's home again, not the website's Rooms list. */
export function backToCar(): void {
  location.assign(new URL("../car/", location.href).href);
}

/** The room's own join (JoinFlow, JoinView) is made for a phone in the hand or a desk: opened from
 *  the car's page on a wide screen, its type and buttons grow to the same size as these
 *  screens'. /join itself is untouched. */
export function growJoinForCar(doc: Document = document): void {
  const big = ["join-waiting", "join-ended"]
    .map((t) => `[data-testid="${t}"]`)
    .concat('[data-testid="join-name-step"]>form')
    .join(",");
  const st = doc.createElement("style");
  // The game's bar too, when it is the host's own game: in a room the banners beside it need
  // their place. (A rule of its own: a browser without :has drops only it.)
  const bar = '[data-testid="join-bar"]:has([data-testid="join-owner"])';
  st.textContent = `@media (min-width:1000px){${big}{zoom:1.6}}@media (min-width:1000px){${bar}{zoom:1.4}}`;
  doc.head.append(st);
}

/** /car: home, "Play my PS5" (code or straight in), "Join a room" (room code, then the room's own
 *  join). `hub`: where codes are looked up (null: this page has none). */
export function CarApp({ hub }: { hub: string | null }) {
  const tr = useTr();
  const [screen, setScreen] = useState<CarScreen>(() => carStartScreen(typeof location === "undefined" ? "" : location.hash));
  const [pick, setPick] = useState<string | null>(null);
  const [code, setCode] = useState<string | null>(null);
  const [room, setRoom] = useState<RoomFragment | null>(null);
  useEffect(() => {
    if (room) return;
    history.replaceState(history.state, "", `${location.pathname}${location.search}${screen === "home" ? "" : `#step=${screen}`}`);
  }, [screen, room]);
  const home = () => {
    setPick(null);
    setCode(null);
    setScreen("home");
  };
  if (room && hub) return <JoinFlow url={hubSocketUrl(hub)} invite={null} host={null} room={room} onCancel={backToCar} />;
  if (screen === "me") return <CarMine hub={hub} pick={pick} code={code} onBack={home} />;
  if (screen === "room") {
    if (!hub)
      return (
        <Shell testId="car-problem">
          <p className="text-[24px] leading-snug" role="alert">
            {problemText(tr, { k: "no_hub" })}
          </p>
          <button type="button" className={PRIMARY} style={BIG} onClick={home}>
            {tr("me_back", undefined, "Back")}
          </button>
        </Shell>
      );
    return (
      <RoomCode
        hub={hub}
        onBack={home}
        onSelf={(c) => {
          setCode(c);
          setScreen("me");
        }}
        onRoom={(r, c) => {
          const frag = roomFrag(r, hub, c);
          // In this browser, not the app or a PS5: the car is the screen.
          markTabInBrowser();
          history.replaceState(history.state, "", `${location.pathname}${location.search}${roomFragment(frag)}`);
          setRoom(frag);
        }}
      />
    );
  }
  return (
    <CarHome
      onMine={(c) => {
        setPick(c ?? null);
        setScreen("me");
      }}
      onRoom={() => setScreen("room")}
    />
  );
}
