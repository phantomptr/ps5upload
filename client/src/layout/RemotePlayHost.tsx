import { lazy, Suspense, useEffect, useRef } from "react";
import { useLocation } from "react-router";

import { isLive } from "../lib/goLive";
import { closeLeftoverPipPopups } from "../lib/pipPopups";
import { noteConsolePower, noteRefusal } from "../lib/rpRefusals";
import { justFailed, problemText, runSite } from "../screens/Play/goLiveText";
import { RpPasscodeBox } from "../screens/Play/RpPasscodeBox";
import { streamErrorMessage } from "../screens/Play/streamErrors";
import { useConnectionStore } from "../state/connection";
import { useGoLiveStore } from "../state/goLive";
import { log } from "../state/logs";
import { useTr } from "../state/lang";
import { pushNotification } from "../state/notifications";
import { useRemotePlayStore } from "../state/remotePlay";
import { useRosterStore } from "../state/roster";

/** What was already said or noted. Each console has its own copy of the app's shell, whose effects
 *  run when that console is selected: without this every switch said the last error again. */
const toldErrors = new WeakSet<object>();
const notedErrors = new WeakSet<object>();
let toldPasscode: number | null = null;

const RemotePlayAsks = lazy(() => import("./RemotePlayAsks"));

/** How often a Go live run is looked at while the Play screen (which polls it) isn't open. */
const LIVE_POLL_MS = 3000;

/**
 * What a running stream or Go live run needs someone to see, wherever the app is: the Play screen's
 * stage has all of this only while it is what's on show. The passcode the PS5 asks for, friends and
 * phones asking in, why a stream or a broadcast stopped.
 */
export function RemotePlayHost() {
  const tr = useTr();
  const { pathname } = useLocation();
  const onPlay = pathname === "/play";
  const stream = useRemotePlayStore((s) => s.stream);
  const host = useRemotePlayStore((s) => s.target?.host ?? null);
  const pip = useRemotePlayStore((s) => !!s.pip);
  const passcode = useRemotePlayStore((s) => s.passcode);
  const error = useRemotePlayStore((s) => s.error);
  const away = !onPlay || pip;

  // A page reload in the app leaves its always-on-top window with nothing to show.
  useEffect(() => {
    void closeLeftoverPipPopups();
  }, []);

  const passcodeSeq = passcode?.seq ?? null;
  useEffect(() => {
    if (passcodeSeq === null) toldPasscode = null;
    if (passcodeSeq === null || !away || toldPasscode === passcodeSeq) return;
    toldPasscode = passcodeSeq;
    pushNotification("warning", tr("rp_passcode_title", undefined, "Enter this PS5 user's passcode"), { link: "/play" });
    // Once per ask.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [passcodeSeq]);

  // When each console last did not answer, for what a refused start says (#1016).
  useEffect(() => {
    noteConsolePower(useConnectionStore.getState().runtimeByHost);
    return useConnectionStore.subscribe((s, prev) => {
      if (s.runtimeByHost !== prev.runtimeByHost) noteConsolePower(s.runtimeByHost);
    });
  }, []);

  // Each refusal is kept for a bug report, with what the app knew then (no addresses).
  useEffect(() => {
    if (error?.code !== "refused" && error?.code !== "pairing_unknown") return;
    if (notedErrors.has(error)) return;
    notedErrors.add(error);
    const host = useRemotePlayStore.getState().target?.host;
    if (!host) return;
    const r = noteRefusal(
      error.detail,
      host,
      useRosterStore.getState().profiles,
      useConnectionStore.getState().runtimeByHost,
    );
    log.warn(
      "remote-play",
      `start refused: code ${r.code ?? "none"}, helper ${r.helper}, last not answering ${
        r.since_unreachable_s === null ? "not seen" : `${r.since_unreachable_s} s ago`
      }, console ${r.console_id ?? "not saved"}`,
    );
  }, [error]);

  useEffect(() => {
    if (!error || toldErrors.has(error)) return;
    // Seen on Play counts as told.
    toldErrors.add(error);
    if (onPlay) return;
    pushNotification("error", streamErrorMessage(tr, error, useRemotePlayStore.getState().target?.userName), {
      link: "/play",
    });
    // Once per error.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [error]);

  return (
    <>
      <GoLiveWatch polling={!onPlay} />
      {/* On Play the stage has the box, under picture in picture too. */}
      {stream && !onPlay && <RpPasscodeBox placement="screen" />}
      {stream && host && away && (
        <Suspense fallback={null}>
          <RemotePlayAsks host={host} floating={!onPlay} />
        </Suspense>
      )}
    </>
  );
}

/** A broadcast that stopped is said wherever the app is, and full screen: the LIVE chip just going
 *  away tells a streamer nothing. */
function GoLiveWatch({ polling }: { polling: boolean }) {
  const tr = useTr();
  const run = useGoLiveStore((s) => s.status?.live ?? null);
  const refresh = useGoLiveStore((s) => s.refresh);
  const live = isLive(run);
  const wasLive = useRef(false);
  useEffect(() => {
    const failed = justFailed(wasLive.current, run);
    if (failed && run) {
      pushNotification("error", tr("golive_stopped", undefined, "The stream stopped"), {
        body: problemText(tr, failed.code, failed.message, runSite(tr, run)),
        link: "/play",
      });
    }
    wasLive.current = live;
  }, [run, live, tr]);
  useEffect(() => {
    if (!live || !polling) return;
    const t = window.setInterval(() => void refresh(), LIVE_POLL_MS);
    return () => window.clearInterval(t);
  }, [live, polling, refresh]);
  return null;
}
