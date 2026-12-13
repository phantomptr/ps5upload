import { DoorOpen, Keyboard, LayoutGrid, ListChecks, LogIn, MonitorPlay, Users } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router";

import { Button, PageHeader, SegmentedControl } from "../../components";
import { useTr } from "../../state/lang";
import "../../state/playSetup";
import { useRemotePlayStore } from "../../state/remotePlay";
import { useConnectionStore } from "../../state/connection";
import { engineIsOnThisDevice } from "../../state/engine";
import { useRosterStore } from "../../state/roster";
import { useStreamLaunch } from "./game/streamLaunch";
import { usePlaySetup } from "./setup/usePlaySetup";
import { COARSE_QUERY, COMPACT_QUERY, useMedia } from "./immersive";
import { StreamPanel } from "./StreamPanel";
import { JoinAFriend } from "./JoinAFriend";
import { useJoinStore } from "../../state/joinSession";
import { useTvMode } from "../../state/tvMode";
import { TvHomeButton } from "../../layout/TvModeFrame";
import { useScreenBack } from "../../lib/systemBack";
import { RoomsTab } from "./PlayRoom/RoomsTab";
import { NoPs5Card } from "./NoPs5";
import { RoomsOpenLine } from "../../components/RoomsOpenLine";
import { PlayFromDevice } from "./PlayFromDevice";

/** Play my PS5 (Remote Play), or Play Room: your room (host friends on it), Rooms (find one to
 *  join), or Join with a code/link (a friend's game). */
export type PlayMode = "mine" | "together" | "rooms" | "friend";

/**
 * Play (was "Remote Play" before 10.0.0): a console's screen streamed into the app, played with a
 * controller or the keyboard (the engine's Remote Play stream, rp_stream). Getting a console ready is
 * Play › Set up (setup/); pairing Sony's own PS Remote Play app is in Accounts.
 */
export default function PlayScreen() {
  const tr = useTr();
  const navigate = useNavigate();
  const compact = useMedia(COMPACT_QUERY);
  const coarse = useMedia(COARSE_QUERY);
  // TV mode (#976): Play is the game and little else. Back goes to TV mode's home, where Resume
  // brings the stream back; the stream fills the screen as it starts.
  const tv = useTvMode();
  const streaming = useRemotePlayStore(
    (s) => !!s.stream && s.phase !== null && s.phase !== "ended",
  );
  // Play Together (#641): Play my PS5 (Remote Play) or Join a friend's game, one at a time.
  const joined = useJoinStore((s) => !!s.session);
  // /play?launch=<TITLE>[&name=…] (search, links): start that game and stream it; a console not
  // set up for Play goes to its setup instead.
  const [params, setParams] = useSearchParams();
  const launch = params.get("launch")?.trim().toUpperCase() ?? "";
  const launchName = params.get("name")?.trim() ?? "";
  // /play?join=<a friend's Play Together link>: Join a friend, with that link.
  const joinParam = params.get("join")?.trim() || null;
  // /play?receive=<a friend's Share link> (before 12.3): Share has it now.
  const receiveParam = params.get("receive")?.trim() || null;
  useEffect(() => {
    if (receiveParam) navigate(`/share?receive=${encodeURIComponent(receiveParam)}`, { replace: true });
  }, [receiveParam, navigate]);
  // /play?mode=friend: Join a friend, the form empty (the TV's Join Play Together card, #926);
  // /play?mode=rooms: the Rooms list.
  const friendParam = params.get("mode") === "friend";
  const roomsParam = params.get("mode") === "rooms";
  // No PS5 in the app: joining a friend's room or watching needs none, so Play opens on Rooms.
  const hasConsole = useRosterStore((s) => s.profiles.length > 0);
  const [mode, setMode] = useState<PlayMode>(() =>
    joined || joinParam || friendParam ? "friend" : roomsParam || !hasConsole ? "rooms" : "mine",
  );
  // Back from the stream: TV mode's home (Resume is there). Not on Join a friend, whose game
  // takes Back step by step itself (buttons, then full screen) and then leaves by the history.
  useScreenBack(tv && mode !== "friend", () => navigate("/tv", { replace: true }));
  useEffect(() => {
    if (!friendParam && !roomsParam) return;
    setMode(friendParam ? "friend" : "rooms");
    setParams({}, { replace: true });
  }, [friendParam, roomsParam, setParams]);
  // Play together is the same stream as Play my PS5 with its invite panel (StreamPanel stays
  // mounted between the two, so switching never touches the stream). The stream bar's button
  // and the menu switch here and back.
  const onTogether = useCallback((open: boolean) => setMode(open ? "together" : "mine"), []);
  const [pendingJoin, setPendingJoin] = useState<string | null>(joinParam);
  useEffect(() => {
    if (!joinParam) return;
    setPendingJoin(joinParam);
    setMode("friend");
    setParams({}, { replace: true });
  }, [joinParam, setParams]);
  const host = useConnectionStore((s) => s.host)?.trim() ?? "";
  // The console the stream plays, else the one picked: where "Play from another device" plays.
  const streamHost = useRemotePlayStore((s) => (s.stream && s.phase !== "ended" ? (s.target?.host ?? null) : null));
  const paired = useRosterStore((s) => {
    const p = s.profiles.find((x) => x.host === host);
    return !!(p?.wake_regist_key && p?.wake_rp_key);
  });
  // The header's Set up button shows how far along a console is until it's paired.
  const setup = usePlaySetup({ poll: !paired });
  const setupDone = setup.ready;
  useEffect(() => {
    if (!/^[A-Z]{4}\d{5}$/.test(launch)) return;
    setParams({}, { replace: true });
    if (!host || !paired) {
      navigate("/play/setup");
      return;
    }
    // The launch plays on the stream (StreamPanel), not on Join a friend.
    setMode((m) => (m === "friend" ? "mine" : m));
    useStreamLaunch.getState().request(host, { titleId: launch, titleName: launchName || launch });
  }, [launch, launchName, host, paired, navigate, setParams]);
  // On a phone the picture and its controller need the height: while playing, the header is
  // just the title. Only while the stream on screen is the one running: on Join a friend with
  // your own Play running (a link opened, then the switch declined), the switch stays to go back.
  const lean = compact && ((streaming && mode === "mine") || (joined && mode === "friend"));
  return (
    <div className="app-page space-y-4">
      <PageHeader
        icon={MonitorPlay}
        title={tr("play_title", undefined, "Play")}
        description={
          lean || tv
            ? undefined
            : tr(
                "rp_play_description2",
                undefined,
                "Stream a PS5 into this app and play it with a controller, the keyboard or touch. It wakes a console in rest mode on its own, and keeps playing while you use other screens.",
              )
        }
        right={
          <div className="flex flex-wrap items-center gap-2">
            {/* TV mode (#976): the way back to its home on a screen with no navigation. */}
            <TvHomeButton />
            {coarse && hasConsole && !tv && !lean && engineIsOnThisDevice() && (
              <Button
                variant="secondary"
                size="md"
                leftIcon={<Keyboard size={16} />}
                onClick={() => navigate("/play/keyboard")}
                data-testid="play-keyboard-mouse"
              >
                {tr("pad_touchpad_tab", undefined, "Touchpad & keyboard")}
              </Button>
            )}
            {/* Easy to find (10.0.1): a filled button with the progress while setup isn't done. */}
            <Button
              variant={setupDone || !hasConsole ? "secondary" : "primary"}
              size="md"
              leftIcon={<ListChecks size={16} />}
              onClick={() => navigate("/play/setup")}
              data-testid="play-setup-button"
            >
              {setupDone || !hasConsole
                ? tr("play_setup_short", undefined, "Set up")
                : tr("play_setup_button_progress", { done: setup.progress.done, total: setup.progress.total }, `Set up Play · ${setup.progress.done}/${setup.progress.total}`)}
            </Button>
          </div>
        }
      />
      {/* Both rows of choices in one wrapping line, a gap between them: side by side they were
          two inline groups with nothing between "Play Room" and "Your room". */}
      {!lean && !tv && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2" data-testid="play-modes">
          <SegmentedControl
            ariaLabel={tr("play_mode_label", undefined, "What to play")}
            value={mode === "mine" ? "mine" : "room"}
            onChange={(v) => setMode(v === "mine" ? "mine" : joined ? "friend" : "together")}
            segments={[
              { value: "mine", label: tr("play_mode_mine", undefined, "Play my PS5"), icon: MonitorPlay },
              // The stream bar's Play Together button has the same icon.
              { value: "room", label: tr("room_title", undefined, "Play Room"), icon: Users },
            ]}
          />
        {/* Play Room: your room, the Rooms list, or a code/link (design 7.1). */}
        {mode !== "mine" && (
          <SegmentedControl
            ariaLabel={tr("room_title", undefined, "Play Room")}
            value={mode}
            onChange={(v) => setMode(v as PlayMode)}
            segments={[
              { value: "together", label: tr("room_your_room", undefined, "Your room"), icon: DoorOpen },
              { value: "rooms", label: tr("rooms_title", undefined, "Rooms"), icon: LayoutGrid },
              { value: "friend", label: tr("rooms_code_link", undefined, "Join with a code/link"), icon: LogIn },
            ]}
          />
        )}
        </div>
      )}
      {/* Rooms open now, a link to them: not on Rooms itself, nor while the game needs the room. */}
      {!lean && !tv && mode !== "rooms" && <RoomsOpenLine testId="play-rooms-open" />}
      {mode === "rooms" ? (
        <RoomsTab onJoined={() => setMode("friend")} onCode={() => setMode("friend")} onCreate={() => setMode("together")} />
      ) : mode === "friend" ? (
        <JoinAFriend pending={pendingJoin} onPendingDone={() => setPendingJoin(null)} />
      ) : !hasConsole && !tv && mode === "together" ? (
        // Hosting a room needs a PS5; joining and watching do not.
        <NoPs5Card onRooms={() => setMode("rooms")} onCode={() => setMode("friend")} />
      ) : (
        <>
          {/* Play my PS5 with none added: say what works without one. Its Settings (controller,
              sound) stay below for a guest to set up. */}
          {!hasConsole && !tv && <NoPs5Card onRooms={() => setMode("rooms")} onCode={() => setMode("friend")} />}
          <StreamPanel together={mode === "together"} onTogether={onTogether} tvFull={tv} />
          {/* Play from another device: its own card under Play, apart from the Play Room. */}
          {mode === "mine" && hasConsole && !tv && !lean && (streamHost || host) && (
            <PlayFromDevice addr={streamHost || host} playing={!!streamHost} />
          )}
        </>
      )}
    </div>
  );
}
