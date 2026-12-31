import { DoorOpen, Keyboard, LayoutGrid, ListChecks, LogIn, MonitorPlay, MonitorSmartphone, Type, Users } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router";

import { Button, PageHeader, SegmentedControl } from "../../components";
import { useTr } from "../../state/lang";
import "../../state/playSetup";
import { useRemotePlayStore } from "../../state/remotePlay";
import { useConnectionStore } from "../../state/connection";
import { engineIsOnThisDevice } from "../../state/engine";
import { useRosterStore } from "../../state/roster";
import { useStreamLaunch, waitingAsk } from "./game/streamLaunch";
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
import { AnotherDevice } from "./AnotherDevice";
import { SelfPlayLine } from "./SelfPlayLine";
import { hostOf } from "../../lib/addr";
import { openSendText } from "../../state/sendText";
import { PLAY_TAB_KEY as TAB_KEY } from "../../lib/consoleRoutes";
import { safeGetItem, safeSetItem } from "../../lib/safeStorage";

/** Play here (the PS5 on this screen), Another device (the person's PS5 on another screen of
 *  theirs, or another house's on this one), or Rooms: your room (host friends on it), Find a room,
 *  or Join with a code/link (a friend's game). */
export type PlayMode = "mine" | "device" | "together" | "rooms" | "friend";

const MODES: readonly PlayMode[] = ["mine", "device", "together", "rooms", "friend"];
const modeOf = (v: string | null): PlayMode | null => (MODES as readonly (string | null)[]).includes(v) ? (v as PlayMode) : null;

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
  // /play?mode=…: that tab (friend: the form empty, the TV's Join Play Together card, #926; rooms:
  // the Rooms list; mine: Play here; device: Another device; together: your room).
  const modeParam = modeOf(params.get("mode"));
  // The person's own PS5 played here from their other PS5Upload: Another device shows it.
  const selfJoined = useJoinStore((s) => !!s.self);
  // No PS5 in the app: joining a friend's room or watching needs none, so Play opens on Rooms.
  const hasConsole = useRosterStore((s) => s.profiles.length > 0);
  const [mode, setModeNow] = useState<PlayMode>(() => {
    if (joinParam) return "friend";
    if (selfJoined) return "device";
    if (joined) return "friend";
    if (modeParam) return modeParam;
    if (!hasConsole) return "rooms";
    if (streaming) return "mine";
    const last = modeOf(safeGetItem(TAB_KEY));
    // (A form for a friend's code is not a place to come back to.)
    return last && last !== "friend" ? last : "mine";
  });
  const setMode = useCallback((m: PlayMode | ((was: PlayMode) => PlayMode)) => {
    setModeNow((was) => {
      const next = typeof m === "function" ? m(was) : m;
      safeSetItem(TAB_KEY, next);
      return next;
    });
  }, []);
  // A stream (or a game on it) asked for on another screen plays on Play here, whatever tab was
  // open last: only that tab takes the request, and "Your room" is about opening a room. A room's
  // own stream on that console keeps its tab.
  const askedAt = useStreamLaunch((s) => waitingAsk(s)?.at ?? 0);
  const [askSeen, setAskSeen] = useState(0);
  if (askedAt && askedAt !== askSeen) {
    setAskSeen(askedAt);
    const rp = useRemotePlayStore.getState();
    const roomsOwn =
      mode === "together" && streaming && hostOf(rp.target?.host ?? "") === waitingAsk(useStreamLaunch.getState())?.host;
    if (mode !== "mine" && !roomsOwn) setModeNow("mine");
  }
  // Another PS5 picked at the top while on Another device (lib/consoleRoutes staysOnConsoleSwitch):
  // that PS5's own Play shows the same tab. Each PS5 keeps its screens, and this runs whenever
  // they come on show.
  useEffect(() => {
    if (safeGetItem(TAB_KEY) === "device" && !useJoinStore.getState().session) setModeNow("device");
  }, []);
  // A code typed on the tab for the other kind of code opens the right one, filled in.
  const [selfCode, setSelfCode] = useState<string | null>(null);
  // Back from the stream: TV mode's home (Resume is there). Not on Join a friend, whose game
  // takes Back step by step itself (buttons, then full screen) and then leaves by the history.
  useScreenBack(tv && mode !== "friend", () => navigate("/tv", { replace: true }));
  useEffect(() => {
    if (!modeParam) return;
    setMode(modeParam);
    setParams({}, { replace: true });
  }, [modeParam, setParams, setMode]);
  // /play?share=1 (a "Share your screen" button elsewhere): Play here with that panel open. Nothing is
  // started or shared by it: its two choices do that.
  const shareParam = params.get("share") === "1";
  const [shareAsked, setShareAsked] = useState(0);
  useEffect(() => {
    if (!shareParam) return;
    setMode("mine");
    setShareAsked((n) => n + 1);
    setParams({}, { replace: true });
  }, [shareParam, setParams, setMode]);
  // Seen there: coming back to Play here later doesn't open it again.
  const modeWas = useRef(mode);
  useEffect(() => {
    if (modeWas.current === "mine" && mode !== "mine") setShareAsked(0);
    modeWas.current = mode;
  }, [mode]);
  // Play together is the same stream as Play my PS5 with its invite panel (StreamPanel stays
  // mounted between the two, so switching never touches the stream). The stream bar's button
  // and the menu switch here and back.
  const onTogether = useCallback((open: boolean) => setMode(open ? "together" : "mine"), [setMode]);
  const [pendingJoin, setPendingJoin] = useState<string | null>(joinParam);
  useEffect(() => {
    if (!joinParam) return;
    setPendingJoin(joinParam);
    setMode("friend");
    setParams({}, { replace: true });
  }, [joinParam, setParams, setMode]);
  const host = useConnectionStore((s) => s.host)?.trim() ?? "";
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
    setMode((m) => (m === "friend" || m === "device" ? "mine" : m));
    useStreamLaunch.getState().request(host, { titleId: launch, titleName: launchName || launch });
  }, [launch, launchName, host, paired, navigate, setParams, setMode]);
  // On a phone the picture and its controller need the height: while playing, the header is
  // just the title. Only while the stream on screen is the one running: on Join a friend with
  // your own Play running (a link opened, then the switch declined), the switch stays to go back.
  const lean = compact && ((streaming && mode === "mine") || (joined && mode === (selfJoined ? "device" : "friend")));
  const tab = mode === "mine" || mode === "device" ? mode : "room";
  /** What was typed where a room code goes: a device's code opens Another device with it. */
  const onSelfCode = (text: string) => {
    setSelfCode(text);
    setMode("device");
  };
  return (
    <div className="app-page space-y-4">
      <PageHeader
        icon={MonitorPlay}
        title={tr("play_title", undefined, "Play")}
        description={
          // (It is about the stream here: the other tabs say what they are themselves.)
          lean || tv || tab !== "mine"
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
            {/* For a PS5 on its TV; over a stream its own box does it. */}
            {hasConsole && host && !tv && !streaming && tab === "mine" && (
              <Button
                variant="secondary"
                size="md"
                leftIcon={<Type size={16} />}
                onClick={() => openSendText(host)}
                data-testid="play-send-text"
              >
                {tr("send_text_short", undefined, "Send text")}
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
            fit
            className="max-md:basis-full"
            ariaLabel={tr("play_mode_label", undefined, "What to play")}
            value={tab}
            onChange={(v) => setMode(v === "mine" || v === "device" ? v : joined && !selfJoined ? "friend" : hasConsole ? "together" : "rooms")}
            segments={[
              { value: "mine", label: tr("play_mode_mine", undefined, "Play here"), icon: MonitorPlay },
              { value: "device", label: tr("ad_tab", undefined, "Another device"), icon: MonitorSmartphone },
              // The stream bar's Play Together button has the same icon.
              { value: "room", label: tr("rooms_title", undefined, "Rooms"), icon: Users },
            ]}
          />
        {/* Rooms: your room, the list of open ones, or a code/link (design 7.1). */}
        {tab === "room" && (
          <SegmentedControl
            ariaLabel={tr("rooms_title", undefined, "Rooms")}
            value={mode}
            onChange={(v) => setMode(v as PlayMode)}
            segments={[
              { value: "together", label: tr("room_your_room", undefined, "Your room"), icon: DoorOpen },
              { value: "rooms", label: tr("noconsole_find_room", undefined, "Find a room"), icon: LayoutGrid },
              { value: "friend", label: tr("rooms_code_link", undefined, "Join with a code/link"), icon: LogIn },
            ]}
          />
        )}
        </div>
      )}
      {/* Rooms open now, a link to them: not on Rooms itself, nor while the game needs the room. */}
      {!lean && !tv && mode !== "rooms" && mode !== "device" && <RoomsOpenLine testId="play-rooms-open" />}
      {/* Their own device plays from elsewhere: one line, here where they would press Start. */}
      {tab !== "device" && <SelfPlayLine watch={hasConsole} />}
      {mode === "device" ? (
        <AnotherDevice
          code={selfCode}
          onRoomCode={(text) => {
            setPendingJoin(text);
            setMode("friend");
          }}
        />
      ) : mode === "rooms" ? (
        <RoomsTab onJoined={() => setMode("friend")} onCode={() => setMode("friend")} onCreate={() => setMode("together")} />
      ) : mode === "friend" ? (
        <JoinAFriend pending={pendingJoin} onPendingDone={() => setPendingJoin(null)} onSelfCode={onSelfCode} />
      ) : !hasConsole && !tv && mode === "together" ? (
        // Hosting a room needs a PS5; joining and watching do not.
        <NoPs5Card onRooms={() => setMode("rooms")} onCode={() => setMode("friend")} />
      ) : (
        <>
          {/* Play my PS5 with none added: say what works without one. Its Settings (controller,
              sound) stay below for a guest to set up. */}
          {!hasConsole && !tv && <NoPs5Card onRooms={() => setMode("rooms")} onCode={() => setMode("friend")} />}
          <StreamPanel together={mode === "together"} onTogether={onTogether} tvFull={tv} shareAsked={shareAsked} />
        </>
      )}
    </div>
  );
}
