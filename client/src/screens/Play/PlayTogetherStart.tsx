import { useEffect, useState, type ReactNode } from "react";
import { useNavigate } from "react-router";
import { Settings2, Users } from "lucide-react";

import { Button } from "../../components";
import { useLangStore, useTr } from "../../state/lang";
import { ownRegion } from "../../lib/room/regions";
import { InternetHint } from "./NetworkChoice";
import { clearPendingRoom, joinApi, setPendingRoom } from "./playTogetherState";
import { createBody, draftProblem } from "./PlayRoom/CreateRoom";
import { RoomSetupFlow, type OpenRoomHere } from "./PlayRoom/RoomSetupFlow";
import type { CodecPref } from "../../lib/rpHdr";
import { peopleIn } from "../../lib/room/room";
import type { SavedRoom } from "../../lib/room/room";
import { PlayAppTip } from "./PlayRoom/PlayAppTip";
import { defaultRoomName } from "../../lib/room/nameText";
import { useRoomDraft } from "../../state/roomDraft";
import { useMeshStore } from "../../state/mesh";
import { PlayAppInstall } from "./PlayAppInstall";
import { PlayAppPairing } from "./PlayAppPairing";

/**
 * Play › Play Room before a stream: "Create a Play Room" (design 7.1): the console, the room's
 * name, size, who can see it and a password, and one button that starts the stream and opens the
 * room. The stream starts as Play my PS5's Start does (StreamPanel start); the room panel then
 * shows in its place, opens the room with these choices and makes the one link.
 */
export function PlayTogetherStart({
  host,
  ...rest
}: Omit<PlayTogetherStartViewProps, "invites" | "host" | "openRoom"> & { host: string | null }) {
  // Where invites work (Settings › Play Together): read once per console. null: an engine from
  // before internet invites; undefined: not known yet.
  // Kept with the console it was read from: another console's form never starts from it (nor
  // one whose read failed).
  const [got, setGot] = useState<RoomRead | null>(null);
  useEffect(() => {
    // The form shows only while no stream is on: choices handed over for an earlier start (one
    // that failed, or was left) are not for the next room, here or on another console.
    clearPendingRoom();
    useRoomDraft.getState().use(host ?? "");
    if (!host) return;
    let alive = true;
    void joinApi.read(host).then((s) => {
      if (!alive) return;
      setGot(
        // Not answered: nothing is known of the last room (what opens then is said: Private).
        !s ? { host, invites: null, savedSize: 4, saved: null } : {
          host,
          invites: s.settings.invites,
          // Room size as saved (max_players + 1: a 12.6 file with 3 friends is a 4-player room).
          savedSize: s.roomSaved?.size ?? (s.room.known ? s.room.size : Math.max(2, Math.min(4, s.settings.maxPlayers + 1))),
          // The last room's settings, as the engine keeps them: the form starts from these.
          saved: s.roomSaved,
        },
      );
    });
    return () => {
      alive = false;
    };
  }, [host]);
  // A stream on this PS5 that this page doesn't show may have a room open: stopping it closes the
  // room, which the Stop first stage says.
  const [openRoom, setOpenRoom] = useState<{ host: string; room: OpenRoomHere | null } | null>(null);
  useEffect(() => {
    if (!host || !rest.streamingHere) return;
    let alive = true;
    void joinApi.read(host).then((s) => {
      if (alive) setOpenRoom({ host, room: s?.open ? { name: s.room.name, people: peopleIn(s.guests) } : null });
    });
    return () => {
      alive = false;
    };
  }, [host, rest.streamingHere]);
  const now = readFor(got, host);
  return (
    <div className="space-y-3">
      <PlayTogetherStartView
        {...rest}
        host={host}
        invites={now.invites}
        savedSize={now.savedSize}
        saved={now.saved}
        openRoom={rest.streamingHere && openRoom?.host === host ? openRoom.room : null}
      />
      {/* (While a stream plays here, only the room itself: the picture is below.) */}
      {!rest.live && (
        <>
          {/* A friend with a PS5 joins with PS5Upload Play (once per device, dismiss for good). */}
          <PlayAppTip />
          {/* PS5Upload Play on this PS5: install, update, open or remove it from here. */}
          <PlayAppInstall host={host} />
          {/* PS5Upload Play on the PS5: pair it here with the code it shows on the TV. */}
          <PlayAppPairing />
        </>
      )}
    </div>
  );
}

/** What the engine said about one console's rooms. */
export interface RoomRead {
  host: string;
  invites: "anywhere" | "wifi" | null;
  savedSize: number;
  saved: SavedRoom | null;
}

/** What the form starts from for `host`: what was read from that console, else nothing (not
 *  known yet, the read failed, or it is another console's). */
export function readFor(
  got: RoomRead | null,
  host: string | null,
): { invites: "anywhere" | "wifi" | null | undefined; savedSize: number; saved: SavedRoom | null } {
  return got && host && got.host === host ? got : { invites: undefined, savedSize: 4, saved: null };
}

/** What Start and invite does: start this console's stream, first stop the stream of another
 *  console (one at a time), or show here the stream this console already has from elsewhere (a
 *  reload, another window, the API or MCP), without starting a new one. */
export function togetherStartKind(s: {
  /** Another console streams in this app. */
  otherStream: boolean;
  /** A stream runs in this app. */
  streaming: boolean;
  /** The console of a stream running in the engine that this app does not show. */
  elsewhere: string | null;
  /** The console selected. */
  host: string | null;
}): "switch" | "attach" | "start" {
  if (s.otherStream) return "switch";
  if (!s.streaming && s.elsewhere && s.host && s.elsewhere === s.host) return "attach";
  return "start";
}

export interface PlayTogetherStartViewProps {
  consoleName: string | null;
  /** The console's address: the room's choices are handed over for this console only. */
  host?: string | null;
  /** A console paired for Play and nothing starting yet. */
  canStart: boolean;
  /** A start is under way (looking for blockers, waiting for the PS5's slot). */
  starting: boolean;
  /** Start and invite, or what it does when another stream is in the way. */
  startLabel: string;
  /** Starts the stream (with this video format for this stream alone, when given). */
  onStart: (quality: { codec: CodecPref } | null) => void;
  /** Remote Play runs on this PS5 but this page doesn't show it (another window, the API). */
  streamingHere?: boolean;
  /** The room open on that stream, if any. */
  openRoom?: OpenRoomHere | null;
  /** Stops that stream. */
  onStop?: () => void;
  /** The stream plays here already: the room opens on it (nothing is started). */
  live?: boolean;
  /** This computer is paired with the PS5 for Remote Play (without it: Set up Play). */
  paired?: boolean;
  /** Change is open from the start (tests). */
  changeOpen?: boolean;
  /** Play as (a console paired as more than one PS5 user), or null. */
  playAs: ReactNode;
  /** Invites work: "anywhere", "wifi" (the settings say only on the Wi-Fi), null (the engine has
   *  no internet invites), undefined (not known yet). */
  invites: "anywhere" | "wifi" | null | undefined;
  /** Room size as saved (2–4). */
  savedSize?: number;
  /** The last room's settings (the engine keeps them); null: not known. */
  saved?: SavedRoom | null;
}

export function PlayTogetherStartView({
  consoleName,
  host = null,
  canStart,
  starting,
  startLabel,
  onStart,
  playAs,
  invites,
  savedSize = 4,
  saved = null,
  streamingHere = false,
  openRoom = null,
  onStop = () => {},
  live = false,
  paired = true,
  changeOpen,
}: PlayTogetherStartViewProps) {
  const tr = useTr();
  const navigate = useNavigate();
  const me = useMeshStore((s) => s.me?.name) || "PS5Upload";
  const draftBad = useRoomDraft((s) => draftProblem(s.draft));
  const lang = useLangStore((s) => s.lang);
  const netHints = (
    <>
        {/* One link for friends anywhere (the same Wi-Fi included): nothing to choose here. */}
        {invites === "anywhere" && (
          <div className="space-y-1" data-testid="pt-start-net">
            <InternetHint testId="pt-start-net" />
          </div>
        )}
        {invites === "wifi" && (
          <div className="flex flex-wrap items-center gap-2" data-testid="pt-start-net-off">
            <p className="min-w-0 flex-1 basis-[12rem] text-xs text-[var(--color-muted)]">
              {tr(
                "pt_wifi_only_setting",
                undefined,
                "Invites work only on your Wi-Fi. For friends somewhere else, set Invites work to Anywhere in Settings › App › Play Room.",
              )}
            </p>
            <Button size="sm" variant="ghost" leftIcon={<Settings2 size={14} />} onClick={() => navigate("/settings")}>
              {tr("picker_open_settings", undefined, "Open settings")}
            </Button>
          </div>
        )}
    </>
  );
  return (
    <section
      aria-labelledby="pt-start-title"
      className="space-y-4 rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface-raised)] p-4"
      data-testid="pt-start"
    >
      <div className="space-y-1">
        <h2 id="pt-start-title" className="flex items-center gap-2 text-sm font-semibold">
          <Users size={16} aria-hidden />
          {tr("room_title", undefined, "Play Room")}
        </h2>
        <p className="text-sm text-[var(--color-muted)]">
          {tr(
            "room_intro",
            undefined,
            "Play your PS5 games with friends. They join from a phone, a computer, or their own PS5 or PS4, with their own controller.",
          )}
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {consoleName && (
          <p className="min-w-0 text-sm" data-testid="pt-start-console">
            <span className="text-[var(--color-muted)]">{tr("pt_tab_console", undefined, "Your PS5")}: </span>
            <span className="font-medium">{consoleName}</span>
          </p>
        )}
        {playAs}
      </div>

      <RoomSetupFlow
        host={host}
        consoleName={consoleName}
        invites={invites}
        savedSize={savedSize}
        defaultName={defaultRoomName(tr, me)}
        saved={saved}
        netHints={netHints}
        streamingHere={streamingHere}
        openRoom={openRoom}
        onStop={onStop}
        live={live}
        paired={paired}
        changeOpen={changeOpen}
        canStart={canStart && !draftBad}
        starting={starting}
        startLabel={startLabel}
        onOpen={(codec) => {
          // The room opens with these choices once the stream is up (joinApi.open).
          const body = createBody(useRoomDraft.getState().draft, saved, { lang, region: ownRegion() });
          // The last room's settings could not be read: what the form shows, never a Public one
          // the engine may still keep.
          setPendingRoom(host, saved || body.visibility ? body : { ...body, visibility: "private" });
          onStart(codec ? { codec } : null);
        }}
      />
    </section>
  );
}
