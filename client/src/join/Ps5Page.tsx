import { useState } from "react";

import { useTr } from "../state/lang";
import type { Ps5Target } from "../lib/joinProtocol";
import { roomCodeOf } from "../lib/room/roomCode";
import { CodeField } from "./CodeBox";
import { canWatchOnPs5, freshInvite, freshTarget, handoffLink, saveInvite, playOnPs5Url, sendCodeToPs5, sendToPs5, SITE, type HandoffResult } from "./ps5Handoff";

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
    default:
      return tr("join_ps5_unreachable", undefined, "Couldn't reach your console. Try again.");
  }
}

/** One hand-off at a time, and what it said. */
function useHandoff(): [string | null, boolean, (go: () => Promise<HandoffResult>) => void, (s: string) => void] {
  const tr = useTr();
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = (go: () => Promise<HandoffResult>) => {
    if (busy) return;
    setBusy(true);
    setNote(null);
    void go().then((r) => {
      setBusy(false);
      setNote(resultText(tr, r));
    });
  };
  return [note, busy, run, setNote];
}

const BUTTON = "w-full rounded-full bg-white py-2.5 text-sm font-semibold text-black disabled:opacity-40";

/** The page a QR code on PS5Upload Play's screen opens (`#ps5=…`), or an invite page on the home
 *  network sends the friend to (`#play=<link>`, its own storage is not this site's). */
export function Ps5Page({ target }: { target: Ps5Target | null }) {
  const tr = useTr();
  const [invite, setInvite] = useState(() => freshInvite());
  const [text, setText] = useState("");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [note, busy, send] = useHandoff();
  const host = invite?.name ?? tr("join_host_fallback", undefined, "your friend");
  return (
    <div className="flex min-h-[100dvh] items-center justify-center bg-black px-6 py-6 text-white" data-testid="ps5-page" data-join-ui="">
      <div className="w-full max-w-sm space-y-4 rounded-2xl border border-white/10 bg-neutral-900 p-6">
        <h1 className="text-lg font-semibold">{tr("join_ps5_play", undefined, "Play on my PS5 / PS4")}</h1>
        {!target ? (
          <p className="text-sm text-white/60">{resultText(tr, "hint")}</p>
        ) : invite ? (
          <>
            <button type="button" disabled={busy} className={BUTTON} onClick={() => send(() => sendToPs5(target, invite))} data-testid="ps5-send">
              {tr("join_ps5_play_game", { host }, `Play ${host}'s game on your console`)}
            </button>
            {/* Watching instead (no seat, no controller): only for a room that takes viewers. */}
            {canWatchOnPs5(invite.link) && (
              <button
                type="button"
                disabled={busy}
                className="w-full rounded-full bg-white/15 py-2.5 text-sm font-semibold text-white disabled:opacity-40"
                onClick={() => send(() => sendToPs5(target, invite, { role: "viewer" }))}
                data-testid="ps5-watch"
              >
                {tr("join_ps5_watch_game", { host }, `Watch ${host}'s game on your console`)}
              </button>
            )}
          </>
        ) : (
          <>
            <p className="text-sm text-white/80" data-testid="ps5-intro">
              {tr("join_ps5_intro", undefined, "This connects your phone to that console for 5 minutes. Send it a room code or an invite link.")}
            </p>
            {/* The main way: the room code a friend read out (the console finds the room itself). */}
            <form
              className="space-y-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (roomCodeOf(code)) send(() => sendCodeToPs5(target, code, password));
              }}
              data-testid="ps5-code-form"
            >
              <h2 className="text-base font-semibold">{tr("join_ps5_type_code", undefined, "Type a room code")}</h2>
              <CodeField value={code} onChange={setCode} label={tr("join_ps5_type_code", undefined, "Type a room code")} testId="ps5-code" />
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                aria-label={tr("join_ps5_code_password", undefined, "Password (only if the room has one)")}
                placeholder={tr("join_ps5_code_password", undefined, "Password (only if the room has one)")}
                autoComplete="off"
                maxLength={64}
                className="block w-full rounded-lg border border-white/15 bg-black px-3 py-2 text-base outline-none focus:border-white/50"
                data-testid="ps5-code-password"
              />
              <button type="submit" disabled={busy || !roomCodeOf(code)} className={BUTTON} data-testid="ps5-code-send">
                {tr("join_ps5_send", undefined, "Send to my console")}
              </button>
            </form>
            <form
              className="space-y-2 border-t border-white/10 pt-4"
              onSubmit={(e) => {
                e.preventDefault();
                const inv = saveInvite(text);
                if (!inv) return;
                setInvite(inv);
                send(() => sendToPs5(target, inv));
              }}
            >
              {/* Play takes only an invite link (no words for a wrong one: the page's size budget). */}
              <label className="block space-y-1.5">
                <span className="block text-sm text-white/60">{tr("join_ps5_paste_link", undefined, "Paste an invite link")}</span>
                <input
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  inputMode="url"
                  className="block w-full rounded-lg border border-white/15 bg-black px-3 py-2 text-base outline-none focus:border-white/50"
                  data-testid="ps5-link"
                />
              </label>
              <button type="submit" disabled={busy || !handoffLink(text)} className="w-full rounded-full bg-white/15 py-2.5 text-sm font-semibold text-white disabled:opacity-40" data-testid="ps5-paste-send">
                {tr("join_ps5_play", undefined, "Play on my PS5 / PS4")}
              </button>
            </form>
            <p className="text-sm text-white/60">
              {tr("join_ps5_open_first", undefined, "Or open your friend's invite on this phone first, then scan again.")}
            </p>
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

/** "Play on my PS5 / PS4" beside Join on an invite page: to the PS5 scanned on this phone, or how to
 *  scan it. A page on the home network (the host's own) goes to the website with the link: the
 *  scanned PS5 is in the website's storage, and only its origin may use the hub. */
export function PlayOnPs5() {
  const tr = useTr();
  const [note, busy, send, setNote] = useHandoff();
  return (
    <>
      <button
        type="button"
        disabled={busy}
        className="w-full rounded-full bg-white/15 px-4 py-2 text-sm"
        data-testid="ps5-play"
        onClick={() => {
          const link = location.href;
          if (location.origin !== SITE) {
            location.href = playOnPs5Url(link);
            return;
          }
          const inv = saveInvite(link);
          const t = freshTarget();
          if (inv && t) send(() => sendToPs5(t, inv));
          else setNote(resultText(tr, "hint"));
        }}
      >
        {tr("join_ps5_play", undefined, "Play on my PS5 / PS4")}
      </button>
      {note && (
        <p className="text-center text-sm text-white/60" data-testid="ps5-note">
          {note}
        </p>
      )}
    </>
  );
}
