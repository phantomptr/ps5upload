// The car's pages (13.1.35): /car, the one bookmark in a car's browser, and /me, "Play from
// another device" (engine join_self.rs, join/selfCode.ts). Both are this join page opened as
// `?go=car` / `?go=me` (site/car/, site/me/ send the short addresses here), so they share its
// player, its languages and its Tesla Full screen (join/tesla.ts).
//
// Made for a car's screen at arm's length: one task per screen, large type and targets (buttons
// at least 64 px), inputs at the top (the on-screen keyboard covers the lower half), one primary
// button, and a plain next step instead of an endless spinner.

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Expand, Gamepad2, Loader2, Users, X } from "lucide-react";

import { useTr } from "../state/lang";
import { LANGUAGE_LIST } from "../lib/languageNames";
import { choosePageLang } from "./pageLangChoice";
import { lookUpCode, type FoundRoom } from "../lib/room/roomCode";
import { parseJoinLink, type InternetInvite } from "../lib/joinProtocol";
import { tokenKey } from "../lib/joinClient";
import { markTabInBrowser } from "../components/OpenInAppGate";
import { hubHttpBase } from "./hubConfig";
import { hubSocketUrl, rtcTransport } from "./rtcTransport";
import { JoinSession, useJoinSession } from "./session";
import { JoinFlow, pageFullscreen } from "./JoinFlow";
import { JoinView, endText } from "./JoinView";
import { roomFragment, type RoomFragment } from "./roomFragment";
import { isTesla, teslaFullscreen, teslaTripWanted } from "./tesla";
import { findSelf } from "./selfFind";
import {
  deviceProof,
  forgetSelfDevice,
  hostProof,
  loadSelfDevice,
  newDeviceSecret,
  normalizeSelfCode,
  saveSelfDevice,
  selfDeviceName,
  typedSelfCode,
  type SelfDevice,
  type SelfTicket,
} from "./selfCode";
import type { JoinStage } from "../lib/joinClient";

type Tr = ReturnType<typeof useTr>;

/** Which screen the page shows; kept in the address's fragment (`#step=…`) so Full screen's trip
 *  in a Tesla comes back to it. No secret ever goes there. */
export type CarScreen = "home" | "me" | "room";

/** The screen to start on: `#step=` when it names one, else /me's own or /car's home. */
export function carStartScreen(go: "car" | "me", hash: string): CarScreen {
  const step = new URLSearchParams(hash.replace(/^#/, "")).get("step");
  if (step === "me" || step === "room" || step === "home") return step;
  return go === "me" ? "me" : "home";
}

/** Where "Play my PS5" goes: straight in on a remembered device, else to the code. */
export function playMineRoute(dev: SelfDevice | null): "remembered" | "code" {
  return dev ? "remembered" : "code";
}

/** A room code as it is typed into the big field: its characters upper case, a dash after the
 *  third (6 at most). */
export function typedRoomCode(text: string): string {
  const c = text
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 6);
  return c.length > 3 ? `${c.slice(0, 3)}-${c.slice(3)}` : c;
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

// ── Pieces ─────────────────────────────────────────────────────────────────────────────────────

const PRIMARY =
  "flex min-h-[64px] w-full items-center justify-center gap-3 rounded-2xl bg-white px-6 py-3 text-[24px] font-semibold text-black disabled:opacity-40 focus-visible:outline focus-visible:outline-4 focus-visible:outline-offset-2 focus-visible:outline-white";
const SECOND =
  "flex min-h-[64px] items-center justify-center gap-3 rounded-2xl border border-white/25 px-6 py-3 text-[22px] font-medium text-white hover:bg-white/10 focus-visible:outline focus-visible:outline-4 focus-visible:outline-offset-2 focus-visible:outline-white";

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

/** Full screen: in a Tesla out through its YouTube trip (the fragment kept on the device). */
function FullScreenButton() {
  const tr = useTr();
  return (
    <button
      type="button"
      className={SECOND}
      style={BIG}
      onClick={() =>
        teslaTripWanted() ? teslaFullscreen() : void pageFullscreen(true)
      }
      data-testid="car-full"
    >
      <Expand size={24} aria-hidden />
      {tr("pad_fill", undefined, "Full screen")}
    </button>
  );
}

function LangSelect() {
  const tr = useTr();
  return (
    <select
      style={{ ...BIG, height: 64 }}
      className="min-w-0 max-w-[16rem] rounded-2xl border border-white/25 bg-black px-4 text-[20px] text-white"
      aria-label={tr("room_language", undefined, "Language")}
      value={
        typeof document === "undefined"
          ? "en"
          : document.documentElement.lang || "en"
      }
      onChange={(e) => choosePageLang(e.target.value)}
      data-testid="car-lang"
    >
      {LANGUAGE_LIST.map((l) => (
        <option key={l.code} value={l.code} lang={l.code}>
          {l.label}
        </option>
      ))}
    </select>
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

/** Spinner and one line, with Cancel (and the next step when there is one). */
function Status({
  line,
  hint,
  onCancel,
  testId,
}: {
  line: string;
  hint?: string | null;
  onCancel: () => void;
  testId: string;
}) {
  const tr = useTr();
  return (
    <Shell testId={testId}>
      <div
        className="flex flex-1 flex-col items-center justify-center gap-6 text-center"
        role="status"
        aria-live="polite"
      >
        <Loader2 size={56} className="animate-spin text-white/80" aria-hidden />
        <p
          className="max-w-xl text-[28px] font-semibold leading-tight"
          data-testid={`${testId}-line`}
        >
          {line}
        </p>
        {hint && (
          <p
            className="max-w-xl text-[22px] text-white/70"
            data-testid={`${testId}-hint`}
          >
            {hint}
          </p>
        )}
        <button
          type="button"
          className={`${SECOND} min-w-[14rem]`}
          style={BIG}
          onClick={onCancel}
          data-testid={`${testId}-cancel`}
        >
          {tr("join_cancel", undefined, "Cancel")}
        </button>
      </div>
    </Shell>
  );
}

/** One wide code field, near the top, with its error under it. */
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
  retry = null,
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
  /** Beside the error: try the same way again (a remembered device that wasn't reached). */
  retry?: { label: string; onClick: () => void } | null;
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
        onSubmit={(e) => {
          e.preventDefault();
          if (canGo && !busy) onGo();
        }}
      >
        <h1 className="text-[34px] font-semibold leading-tight">{title}</h1>
        <p className="text-[22px] leading-snug text-white/70">{body}</p>
        <input
          ref={field}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          aria-label={label}
          aria-invalid={!!error}
          aria-describedby={error ? `${testId}-error` : undefined}
          placeholder={placeholder}
          autoCapitalize="characters"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          inputMode="text"
          enterKeyHint="go"
          dir="ltr"
          className="block h-24 w-full min-w-0 rounded-2xl border-2 border-white/25 bg-neutral-950 px-4 text-center font-mono font-semibold uppercase text-white outline-none placeholder:text-white/25 focus:border-white"
          style={CODE_TYPE}
          data-testid={`${testId}-input`}
        />
        {error && (
          <p
            id={`${testId}-error`}
            className="text-[22px] leading-snug text-amber-300"
            role="alert"
            data-testid={`${testId}-error`}
          >
            {error}
          </p>
        )}
        {retry && (
          <button
            type="button"
            className={PRIMARY}
            style={BIG}
            onClick={retry.onClick}
            data-testid={`${testId}-retry`}
          >
            {retry.label}
          </button>
        )}
        <button
          type="submit"
          className={retry ? `${SECOND} w-full` : PRIMARY}
          style={BIG}
          disabled={!canGo || busy}
          data-testid={`${testId}-go`}
        >
          {busy && <Loader2 size={26} className="animate-spin" aria-hidden />}
          {busy
            ? tr("me_checking", undefined, "Checking the code…")
            : tr("me_continue", undefined, "Continue")}
        </button>
        {onBack && (
          <button
            type="button"
            style={BIG}
            className="min-h-[64px] self-center px-6 text-[22px] text-white/70 underline hover:text-white"
            onClick={onBack}
            data-testid={`${testId}-back`}
          >
            {tr("me_back", undefined, "Back")}
          </button>
        )}
      </form>
    </Shell>
  );
}

// ── /car ───────────────────────────────────────────────────────────────────────────────────────

function CarHome({
  onMine,
  onRoom,
}: {
  onMine: () => void;
  onRoom: () => void;
}) {
  const tr = useTr();
  const [help, setHelp] = useState(false);
  const dev = loadSelfDevice();
  const card =
    "flex min-h-[10.5rem] min-w-0 flex-col items-start justify-start gap-3 rounded-3xl border border-white/10 bg-neutral-900 p-6 text-start hover:bg-neutral-800 focus-visible:outline focus-visible:outline-4 focus-visible:outline-offset-2 focus-visible:outline-white sm:p-8";
  return (
    <Shell
      testId="car-home"
      wide
      footer={
        <>
          <FullScreenButton />
          <button
            type="button"
            className={SECOND}
            style={BIG}
            onClick={() => setHelp(true)}
            data-testid="car-pad"
          >
            <Gamepad2 size={24} aria-hidden />
            {tr("car_pad_help", undefined, "Pair a controller")}
          </button>
          <LangSelect />
        </>
      }
    >
      <h1 className="sr-only">
        {tr("car_title", undefined, "What would you like to play?")}
      </h1>
      <div className="grid min-w-0 grid-cols-1 gap-6 sm:grid-cols-2">
        <button
          type="button"
          className={card}
          style={CARD}
          onClick={onMine}
          autoFocus
          data-testid="car-mine"
        >
          <Gamepad2 size={44} aria-hidden className="text-white/80" />
          <span className="text-[32px] font-semibold leading-tight">
            {tr("car_play_mine", undefined, "Play my PS5")}
          </span>
          <span
            className="text-[22px] leading-snug text-white/70"
            data-testid="car-mine-sub"
          >
            {dev
              ? tr(
                  "car_play_mine_ready",
                  { host: dev.host || "PS5" },
                  `Ready on ${dev.host}. Tap to play.`,
                )
              : tr("car_play_mine_sub", undefined, "Your own PS5, as you")}
          </span>
        </button>
        <button
          type="button"
          className={card}
          style={CARD}
          onClick={onRoom}
          data-testid="car-room"
        >
          <Users size={44} aria-hidden className="text-white/80" />
          <span className="text-[32px] font-semibold leading-tight">
            {tr("car_join_room", undefined, "Join a room")}
          </span>
          <span className="text-[22px] leading-snug text-white/70">
            {tr(
              "car_join_room_sub",
              undefined,
              "Play with a friend using their room code",
            )}
          </span>
        </button>
      </div>
      {help && <PadHelp onClose={() => setHelp(false)} />}
    </Shell>
  );
}

function RoomCode({
  hub,
  onRoom,
  onBack,
}: {
  hub: string;
  onRoom: (r: FoundRoom, code: string) => void;
  onBack: () => void;
}) {
  const tr = useTr();
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    setError(null);
    const r = await lookUpCode(
      text,
      { base: hubHttpBase(hub, location), viaEngine: false },
      (t) => !!parseJoinLink(t),
    ).finally(() => setBusy(false));
    if ("room" in r) return onRoom(r.room, r.code);
    if ("link" in r)
      return setError(
        tr(
          "join_code_no_room",
          undefined,
          "No open room has that room code. Check it with your friend.",
        ),
      );
    setError(
      r.miss === "busy"
        ? tr(
            "join_refused_slow_down",
            undefined,
            "Too many wrong room codes. Wait a minute, then try again.",
          )
        : r.miss === "unreachable"
          ? tr("try_again", undefined, "Try again in a moment.")
          : tr(
              "join_code_no_room",
              undefined,
              "No open room has that room code. Check it with your friend.",
            ),
    );
  };
  return (
    <CodeEntry
      testId="car-room-code"
      title={tr("car_room_title", undefined, "Enter the room code")}
      body={tr(
        "car_room_body",
        undefined,
        "Ask your friend for the code their room shows.",
      )}
      label={tr("rooms_code_field", undefined, "Room code or link")}
      value={text}
      onChange={(v) => {
        setText(typedRoomCode(v));
        setError(null);
      }}
      placeholder={ROOM_CODE_SHAPE}
      error={error}
      busy={busy}
      canGo={text.replace("-", "").length === 6}
      onGo={() => void go()}
      onBack={onBack}
    />
  );
}

// ── /me ────────────────────────────────────────────────────────────────────────────────────────

/** How the page goes in: a code's ticket, this device remembered, or back after a reload (the
 *  same code's connection, its place kept by the resume token). */
type Target =
  | { kind: "code"; ticket: SelfTicket; hub: string }
  | { kind: "device"; dev: SelfDevice }
  | { kind: "trip"; trip: Trip };

/** A code's connection kept for this tab while it plays (Full screen's trip in a Tesla reloads
 *  the page): no secret, the place is the resume token's. */
interface Trip {
  room: string;
  hub: string;
  fp: string;
  host: string;
}
const TRIP_KEY = "ps5upload.self.trip";

function loadTrip(): Trip | null {
  try {
    const v = JSON.parse(
      sessionStorage.getItem(TRIP_KEY) ?? "null",
    ) as Trip | null;
    return v &&
      typeof v.room === "string" &&
      typeof v.hub === "string" &&
      typeof v.fp === "string"
      ? { ...v, host: String(v.host ?? "") }
      : null;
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

/** Why the page is back on the code (or stopped), in words. */
type Problem =
  | { k: "wrong"; triesLeft: number | null }
  | { k: "expired" }
  | { k: "forgotten" }
  | { k: "busy"; s: number }
  | { k: "old_hub" }
  | { k: "unreachable" }
  | { k: "not_verified" }
  | { k: "off" }
  | { k: "cant_reach"; host: string }
  | { k: "no_hub" }
  | { k: "no_crypto" }
  | { k: "ended"; text: string };

export function problemText(tr: Tr, p: Problem): string {
  switch (p.k) {
    case "wrong":
      return p.triesLeft == null
        ? tr("me_wrong", undefined, "That code didn't work.")
        : p.triesLeft === 1
          ? tr("me_wrong_one", undefined, "That code didn't work. 1 try left.")
          : tr(
              "me_wrong_n",
              { n: p.triesLeft },
              `That code didn't work. ${p.triesLeft} tries left.`,
            );
    case "expired":
      return tr(
        "me_expired",
        undefined,
        "This code has expired or was already used. Make a new one at home.",
      );
    case "forgotten":
      return tr(
        "me_forgotten",
        undefined,
        "Your PS5 no longer remembers this device. Enter a new code.",
      );
    case "busy":
      return tr(
        "me_busy",
        { s: p.s },
        `Too many tries. Wait ${p.s} seconds, then try again.`,
      );
    case "old_hub":
      return tr(
        "me_hub_old",
        undefined,
        "Codes aren't available right now. Try again later.",
      );
    case "unreachable":
      return tr(
        "me_unreachable",
        undefined,
        "Couldn't reach the PS5Upload service. Check this screen's internet connection.",
      );
    case "not_verified":
      return tr(
        "me_not_verified",
        undefined,
        "Couldn't make sure this is your PS5, so nothing was sent. Enter a new code from home.",
      );
    case "off":
      return tr(
        "me_off",
        undefined,
        "Playing from another device is turned off in PS5Upload at home.",
      );
    case "cant_reach":
      return tr(
        "me_cant_reach",
        { host: p.host },
        `Couldn't reach ${p.host}'s PS5Upload. Make sure it's open and online at home, then try again.`,
      );
    case "no_hub":
      return tr(
        "me_no_hub",
        undefined,
        "This page can't look codes up. Open ps5upload.phantomptr.com/me instead.",
      );
    case "no_crypto":
      return tr(
        "me_no_crypto",
        undefined,
        "This browser can't check codes. Try another browser.",
      );
    case "ended":
      return p.text;
  }
}

/** The /me flow: the code (or straight in when remembered), then the game. */
function MeFlow({
  hub,
  onBack,
}: {
  hub: string | null;
  onBack: (() => void) | null;
}) {
  const tr = useTr();
  const [text, setText] = useState("");
  const [problem, setProblem] = useState<Problem | null>(null);
  const [checking, setChecking] = useState(false);
  const [target, setTarget] = useState<Target | null>(() => {
    const dev = loadSelfDevice();
    if (dev) return { kind: "device", dev };
    const trip = loadTrip();
    return trip ? { kind: "trip", trip } : null;
  });
  const [round, setRound] = useState(0);
  const check = async () => {
    if (!hub) return setProblem({ k: "no_hub" });
    if (!globalThis.crypto?.subtle) return setProblem({ k: "no_crypto" });
    setChecking(true);
    setProblem(null);
    const r = await findSelf(text, hubHttpBase(hub, location)).finally(() =>
      setChecking(false),
    );
    switch (r.kind) {
      case "found":
        setTarget({ kind: "code", ticket: r.ticket, hub: r.ticket.hub ?? hub });
        setRound((n) => n + 1);
        return;
      case "wrong":
        return setProblem({ k: "wrong", triesLeft: r.triesLeft });
      case "busy":
        return setProblem({ k: "busy", s: r.retryS });
      case "old_hub":
        return setProblem({ k: "old_hub" });
      case "invalid":
        return setProblem({ k: "wrong", triesLeft: null });
      default:
        return setProblem({ k: "unreachable" });
    }
  };
  if (target) {
    return (
      <SelfSession
        key={round}
        target={target}
        onDone={(p) => {
          saveTrip(null);
          if (target.kind === "device" && p?.k === "forgotten")
            forgetSelfDevice();
          setTarget(null);
          setProblem(p);
        }}
        onRetry={() => setRound((n) => n + 1)}
        onBack={() => {
          saveTrip(null);
          setTarget(null);
          setProblem(null);
          if (target.kind === "device") onBack?.();
        }}
      />
    );
  }
  return (
    <CodeEntry
      testId="me-code"
      title={tr("me_code_title", undefined, "Enter your code")}
      body={tr(
        "me_code_body",
        undefined,
        "In PS5Upload at home, open Play and choose Get a code under Play from another device.",
      )}
      label={tr("me_code_label", undefined, "Code")}
      value={text}
      onChange={(v) => {
        setText(typedSelfCode(v));
        setProblem(null);
      }}
      placeholder={SELF_CODE_SHAPE}
      error={problem ? problemText(tr, problem) : null}
      busy={checking}
      canGo={!!normalizeSelfCode(text)}
      onGo={() => void check()}
      onBack={onBack}
      retry={
        problem?.k === "cant_reach" && loadSelfDevice()
          ? {
              label: tr("me_retry", undefined, "Try again"),
              onClick: () => {
                const dev = loadSelfDevice();
                if (!dev) return;
                setProblem(null);
                setTarget({ kind: "device", dev });
                setRound((n) => n + 1);
              },
            }
          : null
      }
    />
  );
}

/** How long "Connecting…" may last before it says what to do instead. */
export const CONNECT_GIVE_UP_MS = 30_000;
/** Waiting for the host this long: the hint says what to do at home. */
const WAIT_HINT_MS = 20_000;

/** One way in, from the first connection to the game (JoinView) and its "Remember this device?". */
function SelfSession({
  target,
  onDone,
  onRetry,
  onBack,
}: {
  target: Target;
  onDone: (p: Problem | null) => void;
  onRetry: () => void;
  onBack: () => void;
}) {
  const tr = useTr();
  // The session and where its `self` messages go (this render's handler, set below).
  const [{ session, relay }] = useState(() => {
    const relay: { fn: (m: Record<string, unknown>) => void } = {
      fn: () => {},
    };
    return { relay, session: startSelf(target, (m) => relay.fn(m)) };
  });
  const snap = useJoinSession(session);
  const host =
    snap.host || hostOf(target) || tr("me_your_ps5", undefined, "your PS5");
  const [joinedOnce, setJoinedOnce] = useState(false);
  const [remember, setRemember] = useState<"ask" | "saving" | "done" | "no">(
    () =>
      target.kind === "code" && !!globalThis.crypto?.subtle ? "ask" : "no",
  );
  const [givenUp, setGivenUp] = useState(false);
  const [waitLong, setWaitLong] = useState(false);
  const info = useRef<{
    room: string | null;
    hub: string | null;
    host: string | null;
  }>({ room: null, hub: null, host: null });
  const pendingSecret = useRef<string | null>(null);
  const handleSelf = (m: Record<string, unknown>) => {
    if (m.self && typeof m.self === "object") {
      const s = m.self as Record<string, unknown>;
      const str = (x: unknown) => (typeof x === "string" && x ? x : null);
      info.current = { room: str(s.room), hub: str(s.hub), host: str(s.host) };
      if (target.kind === "device") {
        // The engine proves it is the one that remembers this device, for the certificate this
        // connection has: nothing goes on unless it does.
        const proof = str(s.proof);
        const fp = proofFp.get(session) ?? "";
        void hostProof(target.dev.secret, fp).then((want) => {
          if (!proof || proof !== want) {
            session.stop();
            onDone({ k: "not_verified" });
          }
        });
      }
      return;
    }
    if (m.self_remembered && typeof m.self_remembered === "object") {
      const d = (m.self_remembered as Record<string, unknown>).device;
      const secret = pendingSecret.current;
      if (typeof d === "string" && secret && target.kind === "code") {
        saveSelfDevice({
          room: info.current.room ?? target.ticket.room,
          hub: info.current.hub ?? target.hub,
          device: d,
          secret,
          host: info.current.host ?? target.ticket.host,
          saved: Math.floor(Date.now() / 1000),
        });
        setRemember("done");
      }
    }
  };
  // Before the session starts (effects run in order): its messages reach this render's handler.
  useEffect(() => {
    relay.fn = handleSelf;
  });
  useEffect(() => {
    session.start();
    return () => session.stop();
  }, [session]);
  const stage = snap.stage;
  useEffect(() => {
    if (stage.kind === "joined") {
      setJoinedOnce(true);
      if (target.kind === "code")
        saveTrip({
          room: target.ticket.room,
          hub: target.hub,
          fp: target.ticket.fp,
          host: target.ticket.host,
        });
    }
  }, [stage.kind, target]);
  // Never an endless spinner: connecting this long turns into what to do.
  useEffect(() => {
    if (joinedOnce || stage.kind !== "connecting") return;
    const t = setTimeout(() => setGivenUp(true), CONNECT_GIVE_UP_MS);
    return () => clearTimeout(t);
  }, [stage.kind, joinedOnce]);
  const waiting =
    !joinedOnce && stage.kind === "reconnecting" && !!stage.hostStopped;
  useEffect(() => {
    if (!waiting) return;
    const t = setTimeout(() => setWaitLong(true), WAIT_HINT_MS);
    return () => clearTimeout(t);
  }, [waiting]);
  // Before it got in: refusals and failures go back to the code, said plainly.
  useEffect(() => {
    if (joinedOnce) return;
    const p = beforeJoinProblem(tr, stage, host, target.kind);
    if (p) onDone(p);
    // (Once per stage.)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stage, joinedOnce]);
  useEffect(() => {
    if (!givenUp) return;
    session.stop();
    onDone({ k: "cant_reach", host });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [givenUp]);

  if (joinedOnce) {
    return (
      <>
        <JoinView
          session={session}
          onLeave={onBack}
          onAgain={onRetry}
          onFullscreen={pageFullscreen}
        />
        {remember === "ask" && stage.kind === "joined" && (
          <Sheet
            title={
              isTesla()
                ? tr("me_remember_car", undefined, "Remember this car?")
                : tr("me_remember_title", undefined, "Remember this device?")
            }
            testId="me-remember"
          >
            <p className="text-[22px] leading-snug text-white/80">
              {tr(
                "me_remember_body",
                undefined,
                "Next time this screen goes straight to your PS5, no code needed. You can forget it any time in PS5Upload at home.",
              )}
            </p>
            <div className="flex flex-col gap-3 sm:flex-row">
              <button
                type="button"
                className={PRIMARY}
                style={BIG}
                autoFocus
                onClick={() => {
                  const secret = newDeviceSecret();
                  pendingSecret.current = secret;
                  setRemember("saving");
                  session.client.sendJson({
                    self_remember: { secret, name: selfDeviceName() },
                  });
                }}
                data-testid="me-remember-yes"
              >
                {tr("me_remember_yes", undefined, "Remember")}
              </button>
              <button
                type="button"
                className={`${SECOND} w-full`}
                style={BIG}
                onClick={() => setRemember("no")}
                data-testid="me-remember-no"
              >
                {tr("me_remember_no", undefined, "Not now")}
              </button>
            </div>
          </Sheet>
        )}
      </>
    );
  }
  const cancel = () => {
    session.stop();
    onBack();
  };
  if (waiting) {
    return (
      <Status
        testId="me-waiting"
        line={tr(
          "join_owner_waiting",
          { host },
          `Waiting for ${host} to start Play`,
        )}
        hint={
          waitLong
            ? tr(
                "me_waiting_hint",
                undefined,
                "Start Play in PS5Upload at home. This screen joins by itself.",
              )
            : null
        }
        onCancel={cancel}
      />
    );
  }
  return (
    <Status
      testId="me-connecting"
      line={
        hostOf(target)
          ? tr("me_connecting_named", { host }, `Connecting to ${host}…`)
          : tr("me_connecting", undefined, "Connecting to your PS5…")
      }
      onCancel={cancel}
    />
  );
}

function hostOf(t: Target): string {
  return t.kind === "code"
    ? t.ticket.host
    : t.kind === "device"
      ? t.dev.host
      : t.trip.host;
}

/** A refusal or failure before the game started, as what to tell (null: not one). */
export function beforeJoinProblem(
  tr: Tr,
  stage: JoinStage,
  host: string,
  via: Target["kind"],
): Problem | null {
  if (stage.kind === "refused") {
    switch (stage.why) {
      case "code":
        return { k: "expired" };
      case "device":
        return { k: "forgotten" };
      case "busy":
      case "slow_down":
        return { k: "busy", s: Math.max(1, Math.round(stage.waitS ?? 60)) };
      case "internet_off":
        return { k: "off" };
      case "expired":
        // A trip's place is gone: the code was used, so a new one.
        return via === "trip"
          ? { k: "expired" }
          : {
              k: "ended",
              text: endText(tr, stage, host, true, false, false, true),
            };
      default:
        return {
          k: "ended",
          text: endText(tr, stage, host, true, false, false, true),
        };
    }
  }
  if (stage.kind === "ended") {
    if (stage.why === "mismatch") return { k: "not_verified" };
    if (
      stage.why === "no_room" ||
      stage.why === "no_hub" ||
      stage.why === "gave_up" ||
      stage.why === "lost"
    )
      return { k: "cant_reach", host };
    return {
      k: "ended",
      text: endText(tr, stage, host, true, false, false, true),
    };
  }
  return null;
}

/** The engine certificate each session's last answer carried (for the remembered proof). */
const proofFp = new WeakMap<JoinSession, string>();

/** The session for a way in: the engine's hub room, checked against its certificate, with the
 *  `self` part of every hello. */
function startSelf(
  t: Target,
  onSelf: (m: Record<string, unknown>) => void,
): JoinSession {
  // A code or a remembered device takes a fresh place; only a trip back resumes the one it had.
  if (t.kind !== "trip") {
    try {
      sessionStorage.removeItem(tokenKey(null));
    } catch {
      // Nothing kept.
    }
  }
  const hub =
    t.kind === "code" ? t.hub : t.kind === "device" ? t.dev.hub : t.trip.hub;
  const inv: InternetInvite = {
    room:
      t.kind === "code"
        ? t.ticket.room
        : t.kind === "device"
          ? t.dev.room
          : t.trip.room,
    key: "",
    // A remembered device takes the certificate the answer has, and proves itself for exactly
    // that one (the engine's answer proves it back).
    fp: t.kind === "code" ? t.ticket.fp : t.kind === "trip" ? t.trip.fp : "",
    hub,
  };
  const proof = { p: "" };
  let session: JoinSession | null = null;
  const transport = rtcTransport(inv, {
    video: true,
    log: (m) => console.info(`[me] ${m}`),
    ...(t.kind === "device"
      ? {
          onAnswerFp: async (fp: string) => {
            if (session) proofFp.set(session, fp);
            proof.p = await deviceProof(t.dev.secret, fp).catch(() => "");
          },
        }
      : {}),
  });
  session = new JoinSession({
    url: hubSocketUrl(hub),
    invite: null,
    name: selfDeviceName(),
    host: hostOf(t) || null,
    transport,
    owner: true,
    internet: true,
    selfPlay: {
      hello: () =>
        t.kind === "code"
          ? { self: { k: t.ticket.key } }
          : t.kind === "device"
            ? { self: { d: t.dev.device, p: proof.p } }
            : {},
      onMessage: onSelf,
    },
  });
  return session;
}

/** Cancel on a room opened from here: the car's home again, not the website's Rooms list. */
export function backToCar(): void {
  location.assign(new URL("../car/", location.href).href);
}

/** The room's own join (JoinFlow, JoinView) is made for a phone in the hand or a desk: opened from
 *  the car's page on a wide screen, its type and buttons grow to the same size as these
 *  screens'. /join itself is untouched (this runs for `?go=` only). */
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

// ── The page ───────────────────────────────────────────────────────────────────────────────────

/** The address's `#step=` for a screen (none for /me's own start). */
function stepHash(s: CarScreen): string {
  return s === "home" ? "" : `#step=${s}`;
}

/** /car and /me: home, "Play my PS5" (code or straight in), "Join a room" (room code, then the
 *  room's own join). `hub`: where codes are looked up (null: this page has none). */
export function CarApp({ go, hub }: { go: "car" | "me"; hub: string | null }) {
  const tr = useTr();
  const [screen, setScreen] = useState<CarScreen>(() =>
    carStartScreen(go, typeof location === "undefined" ? "" : location.hash),
  );
  const [room, setRoom] = useState<RoomFragment | null>(null);
  useEffect(() => {
    if (room) return;
    const h = go === "me" && screen === "me" ? "" : stepHash(screen);
    history.replaceState(
      history.state,
      "",
      `${location.pathname}${location.search}${h}`,
    );
  }, [screen, go, room]);
  const back = go === "car" || screen !== "me" ? () => setScreen("home") : null;
  if (room && hub) {
    return (
      <JoinFlow
        url={hubSocketUrl(hub)}
        invite={null}
        host={null}
        room={room}
        onCancel={backToCar}
      />
    );
  }
  if (screen === "me") return <MeFlow hub={hub} onBack={back} />;
  if (screen === "room") {
    if (!hub)
      return (
        <MeProblem
          text={problemText(tr, { k: "no_hub" })}
          onBack={() => setScreen("home")}
        />
      );
    return (
      <RoomCode
        hub={hub}
        onBack={() => setScreen("home")}
        onRoom={(r, code) => {
          const frag: RoomFragment = {
            lobby: r.lobby,
            hub,
            host: null,
            tag: "",
            pw: r.pw,
            via: "rooms",
            code,
            ...(r.viewersMax > 0 ? { watch: "ask" as const } : {}),
          };
          // In this browser, not the app or a PS5: the car is the screen.
          markTabInBrowser();
          history.replaceState(
            history.state,
            "",
            `${location.pathname}${location.search}${roomFragment(frag)}`,
          );
          setRoom(frag);
        }}
      />
    );
  }
  return (
    <CarHome onMine={() => setScreen("me")} onRoom={() => setScreen("room")} />
  );
}

function MeProblem({ text, onBack }: { text: string; onBack: () => void }) {
  const tr = useTr();
  return (
    <Shell testId="car-problem">
      <p className="text-[24px] leading-snug" role="alert">
        {text}
      </p>
      <button type="button" className={PRIMARY} style={BIG} onClick={onBack}>
        {tr("me_back", undefined, "Back")}
      </button>
    </Shell>
  );
}
