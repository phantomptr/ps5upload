import { useState } from "react";

import { useTr } from "../state/lang";
import type { Ps5Target } from "../lib/joinProtocol";
import type { RoomsSource } from "../lib/room/hubRooms";
import { roomCodeOf } from "../lib/room/roomCode";
import { CodeField } from "./CodeBox";
import {
  DEFAULT_HUB,
  SITE_HUB_SOURCE,
  canWatchOnPs5,
  consoleCodeOf,
  freshInvite,
  linkRoom,
  sendByConsoleCode,
  sendCodeToPs5,
  sendToPs5,
  type HandoffResult,
  type SavedInvite,
} from "./ps5Handoff";

type Tr = ReturnType<typeof useTr>;

/** What happened, in words. */
export function resultText(tr: Tr, r: HandoffResult): string {
  switch (r) {
    case "ok":
      return tr("join_ps5_sent", undefined, "Sent. Look at your TV.");
    case "expired":
      return tr("join_ps5_expired", undefined, "That code on your TV has expired. Show it again in PS5Upload Play and scan it.");
    case "refused":
      return tr("join_ps5_refused", undefined, "Your console couldn't take that invite.");
    case "update":
      return tr("join_ps5_update", undefined, "Update PS5Upload Play on your console.");
    case "hint":
      return tr("join_ps5_scan", undefined, "Open PS5Upload Play on your PS5 or PS4 and scan the code on its screen with this phone.");
    case "stale":
      return tr("join_console_stale", undefined, "That code isn't valid anymore. Look at your TV for the current one.");
    case "not_open":
      return tr("join_console_not_open", undefined, "Open PS5Upload Play on your console first.");
    case "busy":
      return tr("join_console_busy", undefined, "Too many tries. Wait a minute, then try again.");
    default:
      return tr("join_ps5_unreachable", undefined, "Couldn't reach your console. Try again.");
  }
}

/** One hand-off at a time, and what it said. */
function useHandoff(): [string | null, boolean, (go: () => Promise<HandoffResult>) => void, HandoffResult | null] {
  const tr = useTr();
  const [res, setRes] = useState<HandoffResult | null>(null);
  const [busy, setBusy] = useState(false);
  const run = (go: () => Promise<HandoffResult>) => {
    if (busy) return;
    setBusy(true);
    setRes(null);
    void go().then((r) => {
      setBusy(false);
      setRes(r);
    });
  };
  return [res ? resultText(tr, res) : null, busy, run, res];
}

const BUTTON = "w-full rounded-full bg-white py-2.5 text-sm font-semibold text-black disabled:opacity-40";
const FIELD = "block w-full rounded-lg border border-white/15 bg-black px-3 py-2 text-base outline-none focus:border-white/50";

/** The look of the console step: the dark join pages, or inside the app. */
const TONES = {
  dark: { button: BUTTON, field: FIELD, muted: "text-sm text-white/60", back: "w-full rounded-full py-2 text-sm text-white/70 hover:text-white" },
  app: {
    button: "w-full rounded-full bg-[var(--color-accent-solid)] py-2.5 text-sm font-semibold text-white disabled:opacity-40",
    field:
      "block w-full rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-base text-[var(--color-text)] outline-none",
    muted: "text-sm text-[var(--color-muted)]",
    back: "w-full rounded-full py-2 text-sm text-[var(--color-muted)]",
  },
} as const;

/**
 * "Play on my PS5 / PS4", the step after the choice: the code PS5Upload Play shows on its home
 * screen, typed here (the room's password too, when it has one, sealed to the console); or the QR
 * code beside it, scanned with this phone's camera (that page then sends the invite opened here).
 */
export function ConsoleStep({
  invite,
  source = SITE_HUB_SOURCE,
  hub = DEFAULT_HUB,
  onBack,
  tone = "dark",
  qr = true,
}: {
  invite: SavedInvite;
  source?: RoomsSource;
  hub?: string;
  onBack?: () => void;
  tone?: keyof typeof TONES;
  /** "Or scan the QR code": the QR code opens the website's page, which has the invite only when
   *  it was opened there (not on a self-hosted page, #1166). */
  qr?: boolean;
}) {
  const tr = useTr();
  const t = TONES[tone];
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [note, busy, send, res] = useHandoff();
  const room = linkRoom(invite.link);
  const needsPw = !!room?.pw;
  // A room found by its code goes as that code (the console finds the room itself); any other
  // link as it is.
  const what = room?.code ? { roomCode: room.code } : { invite };
  const ready = !!consoleCodeOf(code) && (!needsPw || password.length >= 4);
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) send(() => sendByConsoleCode(source, hub, code, what, needsPw ? password : ""));
      }}
      data-testid="console-step"
    >
      <h1 className="text-lg font-semibold">{tr("join_ps5_play", undefined, "Play on my PS5 / PS4")}</h1>
      <p className={tone === "dark" ? "text-sm text-white/80" : t.muted}>
        {tr("join_console_step", undefined, "Open PS5Upload Play on your console and type the code on its screen.")}
      </p>
      {tone === "dark" ? (
        <CodeField value={code} onChange={setCode} label={tr("join_console_code", undefined, "Code on your TV")} testId="console-code" />
      ) : (
        <input
          value={code}
          onChange={(e) => setCode(e.target.value)}
          aria-label={tr("join_console_code", undefined, "Code on your TV")}
          placeholder="7KM-29P"
          autoCapitalize="characters"
          autoComplete="off"
          className={`${t.field} font-mono`}
          data-testid="console-code"
        />
      )}
      {needsPw && (
        <input
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          aria-label={tr("room_password", undefined, "Password")}
          placeholder={tr("room_password", undefined, "Password")}
          autoComplete="off"
          maxLength={64}
          className={t.field}
          data-testid="console-password"
        />
      )}
      <button type="submit" disabled={busy || !ready || res === "ok"} className={t.button} data-testid="console-send">
        {tr("join_ps5_send", undefined, "Send to my console")}
      </button>
      {note && (
        <p className={t.muted} role="status" data-testid="console-note">
          {note}
        </p>
      )}
      {qr && (
        <p className={tone === "dark" ? "text-xs text-white/50" : "text-xs text-[var(--color-muted)]"} data-testid="console-scan">
          {tr("join_console_scan", undefined, "Or scan the QR code on your TV with this phone's camera.")}
        </p>
      )}
      {onBack && (
        <button type="button" onClick={onBack} className={t.back} data-testid="console-back">
          {tr("navigation_back", undefined, "Back")}
        </button>
      )}
    </form>
  );
}

/** The page a QR code on PS5Upload Play's screen opens (`#ps5=…`), or a page on the home network
 *  sends the friend to (`#play=<link>`, its own storage is not this site's). */
export function Ps5Page({ target }: { target: Ps5Target | null }) {
  const tr = useTr();
  const [invite] = useState(() => freshInvite());
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [roomPw, setRoomPw] = useState("");
  const [note, busy, send] = useHandoff();
  const host = invite?.name ?? tr("join_host_fallback", undefined, "your friend");
  // The room's password asked here only where it goes sealed (PS5Upload Play 13.1.13 on): an
  // older app asks for it on the TV.
  const pwHere = !!invite && !!target?.k && !!linkRoom(invite.link)?.pw;
  const pwOk = !pwHere || roomPw.length >= 4;
  return (
    <div className="flex min-h-[100dvh] items-center justify-center bg-black px-6 py-6 text-white" data-testid="ps5-page" data-join-ui="">
      <div className="w-full max-w-sm space-y-4 rounded-2xl border border-white/10 bg-neutral-900 p-6">
        {!target && invite ? (
          // From a page on the home network: the console's code here.
          <ConsoleStep invite={invite} />
        ) : !target ? (
          <>
            <h1 className="text-lg font-semibold">{tr("join_ps5_play", undefined, "Play on my PS5 / PS4")}</h1>
            <p className="text-sm text-white/80" data-testid="ps5-need-invite">
              {tr("join_ps5_need_invite", undefined, "Scan your friend's room QR code or open their room link first. Then choose Play on my PS5 / PS4.")}
            </p>
          </>
        ) : invite ? (
          <>
            <h1 className="text-lg font-semibold">{tr("join_ps5_play", undefined, "Play on my PS5 / PS4")}</h1>
            {pwHere && (
              <input
                type="password"
                value={roomPw}
                onChange={(e) => setRoomPw(e.target.value)}
                aria-label={tr("room_password", undefined, "Password")}
                placeholder={tr("room_password", undefined, "Password")}
                autoComplete="off"
                maxLength={64}
                className={FIELD}
                data-testid="ps5-room-password"
              />
            )}
            <button type="button" disabled={busy || !pwOk} className={BUTTON} onClick={() => send(() => sendToPs5(target, invite, { password: roomPw }))} data-testid="ps5-send">
              {tr("join_ps5_play_game", { host }, `Play ${host}'s game on your console`)}
            </button>
            {/* Watching instead (no seat, no controller): only for a room that takes viewers. */}
            {canWatchOnPs5(invite.link) && (
              <button
                type="button"
                disabled={busy || !pwOk}
                className="w-full rounded-full bg-white/15 py-2.5 text-sm font-semibold text-white disabled:opacity-40"
                onClick={() => send(() => sendToPs5(target, invite, { role: "viewer", password: roomPw }))}
                data-testid="ps5-watch"
              >
                {tr("join_ps5_watch_game", { host }, `Watch ${host}'s game on your console`)}
              </button>
            )}
          </>
        ) : (
          <>
            <h1 className="text-lg font-semibold">{tr("join_ps5_play", undefined, "Play on my PS5 / PS4")}</h1>
            <p className="text-sm text-white/80" data-testid="ps5-need-invite">
              {tr("join_ps5_need_invite", undefined, "Scan your friend's room QR code or open their room link first. Then choose Play on my PS5 / PS4.")}
            </p>
            {/* Only a room code read out by a friend: the console finds the room itself. */}
            <form
              className="space-y-2 border-t border-white/10 pt-4"
              onSubmit={(e) => {
                e.preventDefault();
                if (roomCodeOf(code)) send(() => sendCodeToPs5(target, code, password));
              }}
              data-testid="ps5-code-form"
            >
              <h2 className="text-sm text-white/60">{tr("join_have_room_code", undefined, "Have a room code?")}</h2>
              <CodeField value={code} onChange={setCode} label={tr("join_ps5_type_code", undefined, "Type a room code")} testId="ps5-code" />
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                aria-label={tr("join_ps5_code_password", undefined, "Password (only if the room has one)")}
                placeholder={tr("join_ps5_code_password", undefined, "Password (only if the room has one)")}
                autoComplete="off"
                maxLength={64}
                className={FIELD}
                data-testid="ps5-code-password"
              />
              <button
                type="submit"
                disabled={busy || !roomCodeOf(code)}
                className="w-full rounded-full bg-white/15 py-2.5 text-sm font-semibold text-white disabled:opacity-40"
                data-testid="ps5-code-send"
              >
                {tr("join_ps5_send", undefined, "Send to my console")}
              </button>
            </form>
          </>
        )}
        {note && (
          <p className="text-sm text-white/60" data-testid="ps5-note">
            {note}
          </p>
        )}
      </div>
    </div>
  );
}
