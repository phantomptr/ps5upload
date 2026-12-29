// The app as a Play Together guest (#641): the friend's game this app joined, if any. Like the
// app's own Remote Play session (state/remotePlay), it belongs to the app, not to a screen:
// leaving Play keeps playing (the controller keeps sending) and coming back shows it again.
//
// One thing at a time, app-wide: the app holds at most one stream, its own Remote Play or a
// friend's game. The Play screen asks before switching (screens/Play/JoinAFriend.tsx).

import { create } from "zustand";

import { joinSocketUrl, type JoinLink } from "../lib/joinProtocol";
import { bridgeSocket } from "../join/bridgeSocket";
import { urlPath } from "../join/netPath";
import { joinTries, raceTransport } from "../join/pathRace";
import { holdWhileJoined, JoinSession } from "../join/session";
import "../lib/padTouchpadNative";
import { hubSocketUrl, rtcTransport, type JoinSocket } from "../join/rtcTransport";
import { knockPlan } from "../lib/room/knock";
import { myNetTier } from "../lib/room/myNet";
import { isTauriEnv } from "../lib/tauriEnv";
import { SelfPlay, type SelfTarget } from "../join/selfSession";
import { deviceId, dropPass, friendKeys, passFor } from "../lib/room/played";
import { APP_VERSION } from "../lib/room/version";
import { getEngineUrl } from "./engine";
import { useJoinPresence } from "./joinPresence";
import { setDeviceVideo } from "../pad/watchPlayer";
import { deviceVideoForGuests } from "../lib/androidVideo";

// The Android app's WebView may have no H.264 (the PlayStation Portal's): the device shows the picture.
setDeviceVideo(deviceVideoForGuests);

/** The app reaches the friend's engine through its own (an app page may not open a plain ws://
 *  to another machine: Android blocks cleartext, iOS ATS; its own loopback it may), the way the
 *  phone app reaches a pad socket (pad_link.rs relay). */
export function joinRelayUrl(engineUrl: string, target: string): string {
  const base = engineUrl.replace(/^http/, "ws").replace(/\/$/, "");
  return `${base}/api/join/relay?url=${encodeURIComponent(target)}`;
}

interface JoinStoreState {
  session: JoinSession | null;
  link: JoinLink | null;
  /** The session is the person's own PS5, hosted by their other PS5Upload ("Play on this
   *  device"), not a friend's game. */
  self: SelfPlay | null;
  /** Plays it (whatever was joined before is left first). */
  joinSelf: (target: SelfTarget) => SelfPlay;
  /** A new session for `link` (whatever was joined before is left first). */
  join: (link: JoinLink, name: string) => JoinSession;
  /** Leave the friend's game (says so to their engine). */
  leave: () => void;
  /** The session ended on its own (refused, kicked…): forget it. */
  clear: () => void;
}

export const useJoinStore = create<JoinStoreState>((set, get) => ({
  session: null,
  link: null,
  self: null,
  joinSelf: (target) => {
    get().leave();
    const log = (m: string) => console.info(`[here] ${m}`);
    const engineUrl = getEngineUrl();
    // The app's own page may use the hub itself; a browser's page of the web UI may not (its
    // origin is this home's, not one the hub takes): there this app's engine joins for it. The
    // engine is also the second way when this device finds no direct path.
    const direct = isTauriEnv() && typeof RTCPeerConnection !== "undefined";
    const self = new SelfPlay({
      target,
      keysLive: () => useJoinPresence.getState().onScreen,
      transport: (inv, onAnswerFp) => {
        const Hub = direct ? rtcTransport(inv, { video: true, log, myNet: myNetTier, onAnswerFp }) : null;
        return raceTransport(
          () => [
            ...(Hub ? [{ via: "hub" as const, make: () => new Hub("") as unknown as JoinSocket, pinned: true }] : []),
            { via: "bridge" as const, make: () => bridgeSocket(engineUrl, inv, { log, onAnswerFp }), pinned: true },
          ],
          { room: inv.room, log },
        );
      },
    });
    set({ session: self.session, self, link: null });
    useJoinPresence.setState({ host: self.session.snapshot.host, self: true, leave: () => get().leave() });
    self.start();
    return self;
  },
  join: (link, name) => {
    get().session?.leave();
    // The one link for everywhere (12.1): peer to peer, as the friend's browser page does; ICE
    // keeps it on the Wi-Fi when both are home. It is signalled through the host's own engine on
    // their Wi-Fi or tailnet too, racing the hub, and a Wi-Fi link joins over WebRTC the same way
    // (join/pathRace): no internet or hub needed at home. The plain socket (through this app's
    // engine: an app page may not open ws:// to another machine) only when WebRTC can't connect,
    // or this web view has none.
    const log = (m: string) => console.info(`[join] ${m}`);
    const engineUrl = getEngineUrl();
    const rtc = typeof RTCPeerConnection !== "undefined";
    // A room found in Rooms / Friends / Play again: knock on its lobby through the hub, then join
    // over WebRTC as an internet invite does (no fingerprint to pin: the answer's own is taken).
    const room = link.room ?? null;
    const net = room ? { room: room.lobby, key: "", fp: "", hub: room.hub } : (link.net ?? null);
    // What the host is known by before joining, for the friend pass it gave this device.
    const keys = room
      ? friendKeys({ lobby: room.lobby })
      : friendKeys({ fp: net?.fp ?? link.fp ?? null, ws: net ? null : joinSocketUrl(link) });
    const transport = room
      ? rtc
        ? rtcTransport(net!, {
            video: true,
            log,
            myNet: myNetTier,
            knock: knockPlan({
              via: room.via,
              name,
              device: deviceId(),
              client: "app",
              ver: APP_VERSION,
              password: room.password,
              // The friend pass this device holds for the host (lib/room/played), or the link's.
              pass: room.pass ?? passFor(keys),
              pk: room.pk,
              dropPass,
              ...(room.watch ? { role: "viewer" as const } : {}),
              // A room found by its code: the code goes sealed in the knock.
              code: room.code ?? null,
            }),
          })
        : null
      : rtc
      ? raceTransport(
          () =>
            joinTries({
              net,
              lan: link.lan ?? (net ? null : `${link.origin}/join`),
              ts: link.ts ?? null,
              fp: net?.fp ?? link.fp ?? null,
              rtc,
              reach: (ws) => joinRelayUrl(engineUrl, ws),
              rtcMake: (inv, o) => rtcTransport(inv, { video: true, log, myNet: myNetTier, ...o }),
              socket: (url) => new WebSocket(url) as unknown as JoinSocket,
              // When this web view finds no direct path, the app's own engine tries: it can ask
              // this network's router for a port, which is enough for a host behind a strict one.
              bridge: (inv) => bridgeSocket(engineUrl, inv, { log }),
            }),
          { room: net?.room ?? link.origin, log },
        )
      : null;
    const path = net ? null : urlPath(link.origin);
    const s = new JoinSession({
      url: net && rtc ? hubSocketUrl(net.hub) : joinRelayUrl(engineUrl, joinSocketUrl(link)),
      ...(transport ? { transport } : {}),
      path,
      internet: !!net,
      invite: link.invite,
      code: link.code ?? null,
      name,
      host: link.name,
      ...(link.room?.tag ? { hostTag: link.room.tag } : {}),
      friendKeys: keys,
      ...(room?.watch ? { role: "viewer" as const } : {}),
      keysLive: () => useJoinPresence.getState().onScreen,
    });
    set({ session: s, link, self: null });
    useJoinPresence.setState({ host: link.name, self: false, leave: () => get().leave() });
    s.start();
    return s;
  },
  leave: () => {
    get().session?.leave();
    set({ session: null, link: null, self: null });
    useJoinPresence.setState({ host: null, self: false, leave: null });
  },
  clear: () => {
    get().session?.stop();
    set({ session: null, link: null, self: null });
    useJoinPresence.setState({ host: null, self: false, leave: null });
  },
}));

/** The friend's game this app is in (connecting, asking, playing or reconnecting), or null. */
export function activeJoin(): { session: JoinSession; host: string } | null {
  const { session } = useJoinStore.getState();
  if (!session) return null;
  const k = session.snapshot.stage.kind;
  if (k === "refused" || k === "ended") return null;
  return { session, host: session.snapshot.host ?? session.opts.host ?? "" };
}

// From the store, not a screen: leaving Play keeps playing.
let joinHold: { session: JoinSession; undo: () => void } | null = null;
useJoinStore.subscribe(({ session }) => {
  if (joinHold?.session === session) return;
  joinHold?.undo();
  joinHold = session ? { session, undo: holdWhileJoined(session) } : null;
});
