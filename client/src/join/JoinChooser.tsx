// "How do you want to play?": the first screen of a room or invite link opened in a browser (the
// host's QR code, their link, a room from the website's Rooms page). Open it in the PS5Upload app,
// play in this browser, play on the friend's own PS5 / PS4 (PS5Upload Play, Ps5Page's
// ConsoleStep), or watch when the room takes viewers. It replaces the "Open in the PS5Upload
// app?" question on these pages (OpenInAppGate stays for the controller and watch links), and
// keeps its remembered choice: "browser" goes straight on, "app" opens the app at once.

import { useEffect, useState } from "react";

import { useTr } from "../state/lang";
import { safeGetItem, safeRemoveItem, safeSetItem } from "../lib/safeStorage";
import { OPEN_IN_KEY, markTabInBrowser, tabInBrowser } from "../components/OpenInAppGate";
import { SITE } from "./ps5Handoff";

export type Choice = "browser" | "ps5" | "watch";

/** Whether the page starts on the choice: not after this tab went on in the browser (a reload
 *  mid-game), nor when "browser" was remembered on this device. */
export function choiceNeeded(): boolean {
  // (No window: drawn ahead of time, or a test; nothing to choose there.)
  return typeof window !== "undefined" && !tabInBrowser() && safeGetItem(OPEN_IN_KEY) !== "browser";
}

const PRIMARY = "w-full rounded-full bg-white py-2.5 text-sm font-semibold text-black";
const SECOND = "w-full rounded-full border border-white/20 py-2.5 text-sm font-semibold text-white hover:bg-white/10";

export function JoinChooser({ appLink, canWatch, onChoose }: { appLink: string; canWatch: boolean; onChoose: (c: Choice) => void }) {
  const tr = useTr();
  const [remember, setRemember] = useState(false);
  const [opening, setOpening] = useState(false);
  // A remembered "app": straight to it, once (the choices stay for when nothing opened).
  useEffect(() => {
    if (safeGetItem(OPEN_IN_KEY) === "app") {
      setOpening(true);
      location.href = appLink;
    }
    // Once, on load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const toApp = () => {
    if (remember) safeSetItem(OPEN_IN_KEY, "app");
    setOpening(true);
    location.href = appLink;
  };
  const pick = (c: Choice) => {
    // After the app didn't open: forget a remembered "app", so the next link asks again.
    if (opening && safeGetItem(OPEN_IN_KEY) === "app") safeRemoveItem(OPEN_IN_KEY);
    else if (remember && c === "browser") safeSetItem(OPEN_IN_KEY, "browser");
    if (c !== "ps5") markTabInBrowser();
    onChoose(c);
  };
  return (
    <div className="flex min-h-[100dvh] items-center justify-center bg-black px-6 py-6 text-white" data-testid="join-chooser" data-join-ui="">
      <div className="w-full max-w-sm space-y-3 rounded-2xl border border-white/10 bg-neutral-900 p-6">
        <h1 className="text-lg font-semibold">{tr("join_choose_title", undefined, "How do you want to play?")}</h1>
        <button
          type="button"
          onClick={toApp}
          // The first thing to press, for a TV's remote or a keyboard (#926).
          autoFocus
          className={PRIMARY}
          data-testid="open-in-app"
        >
          {tr("join_choose_app", undefined, "Open in the PS5Upload app")}
        </button>
        {/* The download link sits last: a TV remote goes from the app straight to this browser. */}
        {opening && (
          <p className="text-center text-xs text-white/60" data-testid="open-in-not-opened">
            {tr("open_in_not_opened", undefined, "Nothing happened? The app may not be on this device.")}
          </p>
        )}
        <button type="button" onClick={() => pick("browser")} className={SECOND} data-testid="open-in-browser">
          {tr("join_choose_browser", undefined, "Play in this browser")}
        </button>
        <button type="button" onClick={() => pick("ps5")} className={SECOND} data-testid="choose-ps5">
          {tr("join_ps5_play", undefined, "Play on my PS5 / PS4")}
        </button>
        {canWatch && (
          <button type="button" onClick={() => pick("watch")} className={SECOND} data-testid="choose-watch">
            {tr("join_choose_watch", undefined, "Watch")}
          </button>
        )}
        <a href={`${SITE}/#download`} target="_blank" rel="noopener noreferrer" className="block text-center text-xs text-white/60 underline" data-testid="choose-download">
          {tr("join_choose_download", undefined, "Don't have it? Download")}
        </a>
        <label className="flex items-center justify-center gap-2 text-xs text-white/60">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} data-testid="open-in-remember" />
          {tr("open_in_remember", undefined, "Remember my choice on this device")}
        </label>
      </div>
    </div>
  );
}
