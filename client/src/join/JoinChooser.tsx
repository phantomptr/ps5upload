// The other ways into a room or an invite opened in a browser (the host's QR code, their link, a room
// from the website's Rooms page), under the page's own name and Play here (JoinFlow): the PS5Upload
// app, or the friend's own PS5 / PS4 (PS5Upload Play, Ps5Page's ConsoleStep). One screen: a new
// friend mostly has no app, so nothing asks about it first. (OpenInAppGate still asks on the
// controller and watch links.)

import { useEffect, useState } from "react";

import { useTr } from "../state/lang";
import { safeGetItem } from "../lib/safeStorage";
import { OPEN_IN_KEY, tabInBrowser } from "../components/OpenInAppGate";
import { SITE } from "./ps5Handoff";
import { isTesla } from "./tesla";

/** Whether the app is offered: not once this tab or this device plays in the browser (a join here
 *  that worked is remembered), nor where there is no app to open (a Tesla). */
export function appOffered(): boolean {
  // (No window: drawn ahead of time, or a test; nothing to offer there.)
  return typeof window !== "undefined" && !tabInBrowser() && safeGetItem(OPEN_IN_KEY) !== "browser" && !isTesla();
}

const SECOND = "w-full rounded-full border border-white/20 py-2.5 text-sm font-semibold text-white hover:bg-white/10";

export function OtherWays({ appLink, app, onPs5 }: { appLink: string; app: boolean; onPs5: () => void }) {
  const tr = useTr();
  const [opening, setOpening] = useState(false);
  // A device that always opens links in the app (chosen on an earlier version of this page): straight
  // to it, once. A join in this browser that works ends that.
  useEffect(() => {
    if (app && safeGetItem(OPEN_IN_KEY) === "app") {
      setOpening(true);
      location.href = appLink;
    }
    // Once, on load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div className="space-y-3" data-testid="join-other-ways">
      {app && (
        <button
          type="button"
          onClick={() => {
            setOpening(true);
            location.href = appLink;
          }}
          className={SECOND}
          data-testid="open-in-app"
        >
          {tr("join_choose_app", undefined, "Open in the PS5Upload app")}
        </button>
      )}
      {opening && (
        <p className="text-center text-xs text-white/60" data-testid="open-in-not-opened">
          {tr("open_in_not_opened", undefined, "Nothing happened? The app may not be on this device.")}
        </p>
      )}
      {app && (
        <a href={`${SITE}/#download`} target="_blank" rel="noopener noreferrer" className="block text-center text-xs text-white/60 underline" data-testid="choose-download">
          {tr("join_choose_download", undefined, "Don't have it? Download")}
        </a>
      )}
      <button type="button" onClick={onPs5} className={SECOND} data-testid="choose-ps5">
        {tr("join_ps5_play", undefined, "Play on my PS5 / PS4")}
      </button>
    </div>
  );
}
