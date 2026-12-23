import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Users } from "lucide-react";

import { useTr } from "../state/lang";
import { tokenKey } from "../lib/joinClient";
import { joinAppLink } from "../lib/joinProtocol";
import { JoinView, TeslaBar, coarsePointer } from "./JoinView";
import { isTesla } from "./tesla";
import { holdWhileJoined, JoinSession, restartsAfterCache } from "./session";
import type { JoinTransport } from "./rtcTransport";
import type { NetPath } from "./netPath";
import { defaultName, lastName, rememberName } from "./guestName";
import { OpenOnWifi, useHubDown } from "./OpenOnWifi";
import { ConsoleStep } from "./Ps5Page";
import { appOffered, OtherWays } from "./JoinChooser";
import { OPEN_IN_KEY, markTabInBrowser } from "../components/OpenInAppGate";
import { safeSetItem } from "../lib/safeStorage";
import { SITE, handoffLink, playOnPs5Url, saveInvite } from "./ps5Handoff";
import { hubHttpBase, readHubConfig, selfHostedHandoffHub } from "./hubConfig";
import { sidewaysNow } from "../lib/pageFill";
import { fetchStatus } from "../lib/room/hubRooms";
import { knockPlan } from "../lib/room/knock";
import { deviceId, dropPass, friendKeys, passFor } from "../lib/room/played";
import { APP_VERSION } from "../lib/room/version";
import { readViewers } from "../lib/room/rooms";
import { rtcTransport } from "./rtcTransport";
import { RoomOverlay } from "./RoomOverlay";
import { usePageNotice } from "./PageNotice";
import type { RoomFragment } from "./roomFragment";

export { NAME_KEY, defaultName } from "./guestName";

/** A saved place for this invite (a reload while joined): go straight back in. */
function hasPlace(invite: string | null): boolean {
  try {
    return !!sessionStorage.getItem(tokenKey(invite));
  } catch {
    return false;
  }
}

/** Whether the host's own page (on their Wi-Fi or Tailscale) may offer "Ask to watch": its
 *  engine's preview, beside the socket, lists `"viewers"` and the room takes some. Never guessed:
 *  an engine from before viewers would seat someone who asked to watch as a player. */
export async function lanTakesViewers(socketUrl: string, get: typeof fetch = fetch): Promise<boolean> {
  try {
    const r = await get(socketUrl.replace(/^ws/, "http").replace(/\/ws$/, "/preview"));
    const p = (await r.json()) as { caps?: unknown; room?: { viewers?: unknown } };
    return r.ok && readViewers(p.room?.viewers, Array.isArray(p.caps) ? (p.caps as string[]) : [])[1] > 0;
  } catch {
    return false;
  }
}

/** Fill the screen, where the browser allows (Android Chrome does). From upright (the Full screen
 *  button) it also holds the phone sideways; from a turn it does not, so turning upright again
 *  can leave. */
export async function pageFullscreen(on: boolean): Promise<void> {
  try {
    if (on) {
      const upright = !sidewaysNow();
      if (!document.fullscreenElement) await document.documentElement.requestFullscreen?.({ navigationUI: "hide" });
      if (upright) await (screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> }).lock?.("landscape");
    } else if (document.fullscreenElement) {
      await document.exitFullscreen();
    }
  } catch {
    // Not here (iPhone Safari): the page still fills the window.
  }
}

/**
 * The /join page a friend opens from the host's QR code or link: their name, then the wait for
 * the host's yes, then the game (JoinView).
 */
export function JoinFlow({
  url,
  invite,
  host,
  transport,
  lanUrl = null,
  path = null,
  internet,
  room = null,
  hostKeys,
  me = false,
  onCancel = backToRooms,
  codeBox = null,
}: {
  url: string;
  invite: string | null;
  host: string | null;
  /** An internet invite's WebRTC transport (rtcTransport.ts); absent: the LAN WebSocket. */
  transport?: JoinTransport;
  /** An internet invite's page on the host's Wi-Fi (lanHint.ts), offered when the hub can't be
   *  reached; null: the link names none (an older host). */
  lanUrl?: string | null;
  /** The way the plain socket goes (join/netPath hostPath of this page's address). */
  path?: NetPath | null;
  /** An internet invite (absent: one when it has a transport). */
  internet?: boolean;
  /** Play Rooms: a room to knock on (from the website's Rooms page), no invite. */
  room?: RoomFragment | null;
  /** What the host is known by before joining (lib/room/played `friendKeys`), for its friend
   *  pass. A room is known by its lobby. */
  hostKeys?: string[];
  /** "Play as me" (`&me=1`): the host's own private link. Joined at once as the host, no name
   *  step and no "How do you want to play?". */
  me?: boolean;
  /** Where a room code can be typed when the link turns out not to work any more. */
  codeBox?: ReactNode;
  /** Cancel on a room's name step (absent: back to the Rooms list it came from). */
  onCancel?: () => void;
}) {
  const tr = useTr();
  const hubDown = useHubDown(transport && internet !== false ? url : null, lanUrl);
  const [name, setName] = useState(() => lastName(defaultName(typeof navigator === "undefined" ? "" : navigator.userAgent)));
  const [session, setSession] = useState<JoinSession | null>(null);
  const [round, setRound] = useState(0);
  const notice = usePageNotice();
  const [password, setPassword] = useState("");
  // Watching (no seat) is offered only where the host is known to take viewers: a room whose
  // card said so, or the host's own page asking its engine. `watch`: what the last ask was.
  const [canWatch, setCanWatch] = useState(!!room?.watch);
  const [watch, setWatch] = useState(room?.watch === "go");
  // A link opened in a browser: the other ways into it (the app, their own PS5 / PS4) under Play
  // here. A typed code on a host's own page has no link to hand on, and "Play as me" is this device's.
  const [step, setStep] = useState<"name" | "ps5">("name");
  const linked = (!!invite || !!room) && !me;
  const [app] = useState(() => linked && appOffered());
  // "Play on my PS5 / PS4" on a self-hosted page with its own hub (#1166): the console is found
  // and handed the invite there. Null: the website's own page does it.
  const [ownHub, setOwnHub] = useState<string | null>(null);
  useEffect(() => {
    if (room || internet !== false) return;
    let alive = true;
    void lanTakesViewers(url).then((ok) => alive && setCanWatch(ok));
    return () => {
      alive = false;
    };
  }, [room, internet, url]);
  // The room's key (to seal the password), from the hub's lookup of this room.
  const [pk, setPk] = useState<string | null>(null);
  useEffect(() => {
    if (!room?.pw) return;
    let alive = true;
    void fetchStatus({ base: `https://${room.hub}`, viaEngine: false }, [room.lobby]).then((r) => {
      if (alive && typeof r === "object") setPk(r.rooms[room.lobby]?.pk ?? null);
    });
    return () => {
      alive = false;
    };
  }, [room]);
  // When the name step shows (after the "Open in the app?" question too), a TV's remote or a
  // keyboard starts on Join, or on the name when there is none yet (#926). Not the name on a
  // touch screen, where its keyboard would cover the page.
  const form = useCallback((el: HTMLFormElement | null) => {
    if (!el) return;
    const touch = typeof window !== "undefined" && !!window.matchMedia?.("(pointer: coarse)").matches;
    const named = !!el.querySelector<HTMLInputElement>('[data-testid="join-name"]')?.value.trim();
    const id = named ? "join-go" : touch ? null : "join-name";
    if (id) el.querySelector<HTMLElement>(`[data-testid="${id}"]`)?.focus({ preventScroll: true });
  }, []);

  const go = async (n: string, pw: string = password, asViewer: boolean = watch) => {
    // Remembered on this device: the next invite has it filled in.
    const clean = rememberName(n);
    if (!clean) return;
    // A room from Rooms: the responsibility notice first, once per device (design 7B).
    if (room && room.via === "rooms" && !(await notice.ask())) return;
    setWatch(asViewer);
    // This tab plays in the browser: a reload mid-game asks nothing.
    markTabInBrowser();
    const role = asViewer ? { role: "viewer" as const } : {};
    const keys = room ? friendKeys({ lobby: room.lobby }) : (hostKeys ?? []);
    const t = room
      ? rtcTransport(
          { room: room.lobby, key: "", fp: "", hub: room.hub },
          {
            video: true,
            log: (m) => console.info(`[join] ${m}`),
            knock: knockPlan({
              via: room.via,
              name: clean,
              device: deviceId(),
              client: "web",
              ver: APP_VERSION,
              password: room.pw && pw ? pw : null,
              pass: passFor(keys),
              pk,
              dropPass,
              ...role,
              code: room.code ?? null,
            }),
          },
        )
      : transport;
    const s = new JoinSession({
      url,
      invite,
      name: clean,
      host,
      transport: t,
      path,
      friendKeys: keys,
      ...role,
      ...(me ? { owner: true } : {}),
      ...(room ? { internet: true, ...(room.tag ? { hostTag: room.tag } : {}) } : internet === undefined ? {} : { internet }),
    });
    setSession(s);
    setRound((r) => r + 1);
    s.start();
  };

  // A reload while playing resumes the place without asking again.
  useEffect(() => {
    // (No role: the place says whether it is a seat or a viewer's.)
    // "Play as me": straight in, under this device's name (the host sees "Playing as you from …").
    if (!session && !room && (hasPlace(invite) || me) && name.trim()) void go(name, password, false);
    // Once, on load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // This page has no store: the session is its own.
  useEffect(() => (session ? holdWhileJoined(session) : undefined), [session]);

  // A join that worked here: this device plays in the browser from now on (the next link doesn't
  // offer the app again).
  useEffect(() => {
    if (!session || me) return;
    const seen = () => {
      if (session.snapshot.stage.kind === "joined") safeSetItem(OPEN_IN_KEY, "browser");
    };
    seen();
    return session.subscribe(seen);
  }, [session, me]);

  const latestGo = useRef(go);
  useEffect(() => {
    latestGo.current = go;
  });
  useEffect(() => {
    if (!session) return;
    const away = () => session.stop();
    // Back or Forward to this page as the browser kept it: the session was stopped on the way
    // out and nothing would start it again, so the game would sit there, still. Join again (the
    // place is kept for a while, as for a reload).
    const back = (e: PageTransitionEvent) => {
      if (restartsAfterCache(e.persisted, session.snapshot.stage.kind)) void latestGo.current(name);
    };
    window.addEventListener("pagehide", away);
    window.addEventListener("pageshow", back);
    return () => {
      window.removeEventListener("pagehide", away);
      window.removeEventListener("pageshow", back);
    };
    // The name is the one this session joined with.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session]);

  if (session) {
    return (
      <JoinView
        key={round}
        session={session}
        lanUrl={lanUrl}
        hubDown={hubDown}
        codeBox={codeBox}
        onLeave={() => setSession(null)}
        onAgain={() => {
          session.stop();
          void go(name);
        }}
        onAgainWith={(o) => {
          session.stop();
          if (o.name) setName(o.name);
          if (o.password) setPassword(o.password);
          void go(o.name ?? name, o.password ?? password);
        }}
        onFullscreen={pageFullscreen}
        roomExtras={
          <>
            <RoomOverlay
              link={session.room}
              ownRttMs={null}
              ownTier={null}
              ensureNotice={() => notice.ask()}
              onRules={notice.show}
              touch={coarsePointer()}
            />
            {notice.sheet}
          </>
        }
      />
    );
  }

  const toPs5 = () => {
    // The hub and the sealing need the website's own page: a page on the home network
    // (http, another origin) hands the link over to it. A self-hosted page whose
    // hub.json names the room's hub does it itself (#1166).
    if (location.origin !== SITE) {
      const link = handoffLink(location.href);
      const linkHub = link?.net?.hub ?? link?.room?.hub;
      const toSite = () => void (location.href = playOnPs5Url(location.href));
      if (!linkHub || !window.isSecureContext) return toSite();
      void readHubConfig(location.host).then((h) => {
        const own = selfHostedHandoffHub(h, linkHub, window.isSecureContext);
        if (!own) return toSite();
        saveInvite(location.href);
        setOwnHub(own);
        setStep("ps5");
      });
      return;
    }
    saveInvite(location.href);
    setStep("ps5");
  };
  const shownHost = host ?? tr("join_host_fallback", undefined, "your friend");
  const nameStep = (
    <div className="flex min-h-[100dvh] items-center justify-center bg-black px-6 py-6 text-white" data-testid="join-name-step" data-join-ui="">
      <form
        ref={form}
        className="w-full max-w-sm space-y-4 rounded-2xl border border-white/10 bg-neutral-900 p-6"
        onSubmit={(e) => {
          e.preventDefault();
          void go(name);
        }}
      >
        <div className="flex items-center gap-3">
          <span className="flex h-10 w-10 items-center justify-center rounded-full bg-white/10">
            <Users size={20} />
          </span>
          <div>
            <h1 className="text-lg font-semibold">{tr("join_title", undefined, "Join a friend's game")}</h1>
            <p className="text-sm text-white/60">
              {watch
                ? tr("join_watch_body", { host: shownHost }, `Watch and hear ${shownHost}'s game. You don't play.`)
                : tr("join_title_body", { host: shownHost }, `Play on ${shownHost}'s PS5 as Player 2, 3 or 4.`)}
            </p>
          </div>
        </div>
        <label className="block space-y-1.5">
          <span className="block text-sm font-medium">{tr("join_name_label", undefined, "Your name")}</span>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={32}
            autoComplete="nickname"
            className="block w-full rounded-lg border border-white/15 bg-black px-3 py-2 text-base outline-none focus:border-white/50"
            data-testid="join-name"
          />
          <span className="block text-xs text-white/50">{tr("join_name_hint", undefined, "Your friend sees this when you ask to join.")}</span>
        </label>
        {room?.pw && (
          <label className="block space-y-1.5">
            <span className="block text-sm font-medium">{tr("room_password", undefined, "Password")}</span>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              maxLength={64}
              // A friend's room's, not an account's: the browser must not offer to keep it.
              autoComplete="one-time-code"
              name="room-word"
              // Password managers took it for a sign-in and offered to fill it.
              data-1p-ignore=""
              data-lpignore="true"
              data-bwignore=""
              data-form-type="other"
              aria-describedby="join-password-hint"
              className="block w-full rounded-lg border border-white/15 bg-black px-3 py-2 text-base outline-none focus:border-white/50"
              data-testid="join-password"
            />
            <span id="join-password-hint" className="block text-xs text-white/50">
              {tr("room_password_ask_host", undefined, "The host set a password for this room. Ask them for it.")}
            </span>
          </label>
        )}
        <button
          type="submit"
          disabled={!name.trim() || (!!room?.pw && password.length < 4)}
          className="w-full rounded-full bg-white py-2.5 text-sm font-semibold text-black disabled:opacity-40"
          data-testid="join-go"
          data-watch={watch ? "1" : undefined}
        >
          {watch ? tr("rooms_watch_ask", undefined, "Ask to watch") : app ? tr("play_mode_mine", undefined, "Play here") : tr("join_button", undefined, "Join")}
        </button>
        {/* Watching instead: no seat, no controller. Only where the host takes viewers. */}
        {canWatch && !watch && (
          <button
            type="button"
            disabled={!name.trim() || (!!room?.pw && password.length < 4)}
            onClick={() => void go(name, password, true)}
            className="w-full rounded-full bg-white/15 py-2.5 text-sm font-semibold disabled:opacity-40"
            data-testid="join-watch"
          >
            {tr("rooms_watch_ask", undefined, "Ask to watch")}
          </button>
        )}
        {linked && <OtherWays appLink={typeof location === "undefined" ? "" : joinAppLink(location.href)} app={app} onPs5={toPs5} />}
        {/* A room is picked from the website's Rooms list: Cancel goes back to it. */}
        {room && (
          <button
            type="button"
            onClick={onCancel}
            className="w-full rounded-full py-2 text-sm text-white/70 hover:text-white"
            data-testid="join-cancel"
          >
            {tr("join_cancel", undefined, "Cancel")}
          </button>
        )}
        {hubDown && lanUrl && <OpenOnWifi href={lanUrl} />}
        {isTesla() && (
          <div className="flex justify-center">
            <TeslaBar onFull={() => void pageFullscreen(true)} tip={false} />
          </div>
        )}
        {room && (
          <button type="button" className="block w-full text-center text-xs text-white/60 underline" onClick={notice.show} data-testid="room-rules">
            {tr("room_notice_link", undefined, "Rules & responsibility")}
          </button>
        )}
        <p className="text-center text-[11px] leading-snug text-white/40" data-testid="join-legal">
          {tr(
            "join_legal",
            undefined,
            "PS5Upload is free, unofficial and not affiliated with Sony. You're responsible for what you say and do while you play.",
          )}
        </p>
      </form>
      {notice.sheet}
    </div>
  );
  if (step === "ps5") {
    const inv = saveInvite(location.href);
    return (
      <div className="flex min-h-[100dvh] items-center justify-center bg-black px-6 py-6 text-white" data-testid="join-ps5-step" data-join-ui="">
        <div className="w-full max-w-sm rounded-2xl border border-white/10 bg-neutral-900 p-6">
          {inv && (
            <ConsoleStep
              invite={inv}
              onBack={() => setStep("name")}
              {...(ownHub ? { hub: ownHub, source: { base: hubHttpBase(ownHub, location), viaEngine: false }, qr: false } : {})}
            />
          )}
        </div>
      </div>
    );
  }
  return nameStep;
}

/** Back to the Rooms list this room was picked from: the browser's own Back when the guest came
 *  from it (keeps its filters and scroll), else the Rooms page beside this one. */
export function backToRooms(): void {
  const rooms = new URL("../rooms/", window.location.href);
  let fromRooms: boolean;
  try {
    fromRooms = !!document.referrer && new URL(document.referrer).pathname === rooms.pathname;
  } catch {
    fromRooms = false;
  }
  if (fromRooms && window.history.length > 1) window.history.back();
  else window.location.assign(rooms.href);
}
