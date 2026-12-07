import { useCallback } from "react";

import { roomApi, type RoomBody, type RoomRefusal } from "../../../lib/room/room";
import { pushNotification } from "../../../state/notifications";
import { useTr } from "../../../state/lang";
import { joinApi, type JoinHostState, type JoinReply } from "../playTogetherState";

type Tr = ReturnType<typeof useTr>;

/** A room change the engine refused, in words (design 3.1, 10.1). */
export function refusalText(tr: Tr, why: RoomRefusal, people = 0): string {
  switch (why) {
    case "size_below_players":
      return tr("room_err_size", { n: people }, `${people} people are in; remove someone first.`);
    case "public_needs_anywhere":
      return tr("room_err_public_anywhere", undefined, "Public rooms need Invites work: Anywhere (Settings › Play Room).");
    case "password_short":
      return tr("room_password_short", undefined, "Use 4 or more characters.");
    case "name":
      return tr("room_err_name", undefined, "Pick another name.");
    case "friends_playing":
      return tr("room_err_friends_playing", undefined, "Friends are playing. Try again when they're done.");
    case "not_open":
      return tr("room_err_not_open", undefined, "Your room isn't open.");
    case "notice":
      return tr("room_refused_notice", undefined, "Accept Rules & responsibility first.");
    case "off":
      return tr("room_chat_is_off", undefined, "Chat is off");
    case "quick_only":
      return tr("room_refused_quick_only", undefined, "This room takes quick messages only.");
    case "slow_down":
      return tr("room_chat_slow", undefined, "Slow down");
    case "empty":
      return tr("room_refused_empty", undefined, "Type something first.");
    case "too_long":
      return tr("room_refused_too_long", undefined, "That's too long: 140 characters at most.");
    case "bad_quick":
      return tr("room_refused_bad_quick", undefined, "The host's PS5Upload doesn't know that quick message.");
    case "no_player":
      return tr("room_err_no_player", undefined, "That player isn't in the room any more.");
    case "host":
      return tr("room_err_host", undefined, "That's you: the host can't be muted.");
    case "no_viewer":
    case "no_guest":
      return tr("room_err_no_player", undefined, "That player isn't in the room any more.");
    case "no_viewers":
      return tr("room_err_no_viewers", undefined, "This room takes no viewers. Change Viewers in Room settings first.");
    case "viewers_full":
      return tr("room_err_viewers_full", undefined, "All the viewers' places are taken.");
    case "old_client":
      return tr("room_err_old_client", undefined, "Their app or page is too old for that. Ask them to update it, or to reload the page.");
    case "group":
      return tr("room_err_group", undefined, "They share a PS5 with another player here, so they stay a player.");
    case "full":
    case "not_free":
      return tr("room_err_no_seat", undefined, "No seat is free.");
    case "stranger":
      return tr("room_err_stranger", undefined, "Someone from the public room list can't get your controller.");
    case "no_session":
      return tr("room_err_no_session", undefined, "Start Remote Play first.");
    case "old_engine":
      return tr("room_err_old_engine", undefined, "This needs the PS5Upload engine 13.0.0 or newer.");
    default:
      return tr("room_err_engine", undefined, "That didn't work. Try again.");
  }
}

/** The room's changes for the panel: each one, then the whole state read again. A refusal is told
 *  (never swallowed). */
export function useRoomActions(addr: string, onState: (s: JoinHostState) => void, people: number) {
  const tr = useTr();
  const after = useCallback(
    async (r: Awaited<ReturnType<typeof roomApi.update>>): Promise<boolean> => {
      if (!r.ok) {
        pushNotification("warning", refusalText(tr, r.error, people));
        return false;
      }
      const s = await joinApi.read(addr);
      if (s) onState(s);
      return true;
    },
    [addr, onState, people, tr],
  );
  // The controller calls answer the whole state (or why not).
  const told = useCallback(
    (r: JoinReply): boolean => {
      if (r.state) {
        onState(r.state);
        return true;
      }
      const why = r.error === "not_player" ? "no_player" : r.error;
      pushNotification("warning", refusalText(tr, why as RoomRefusal, people));
      return false;
    },
    [onState, people, tr],
  );
  return {
    /** One player's controller back (they stay and can watch), or given back to them. */
    takeBack: (id: number) => joinApi.takeBack(addr, id).then(told),
    giveBack: (id: number) => joinApi.giveBack(addr, id).then(told),
    takeBackAll: () => joinApi.takeBackAll(addr).then(told),
    retryPick: (id: number) => joinApi.retryPick(addr, id).then(told),
    update: (body: RoomBody) => roomApi.update(addr, body).then(after),
    lock: (lock: boolean) => roomApi.lock(addr, lock).then(after),
    kick: (player: number, block: "room" | "always" | null) => roomApi.kick(addr, player, block).then(after),
    unblock: (tag: string) => roomApi.unblock(addr, tag).then(after),
    mute: (m: { player?: number; voice?: boolean; chat?: boolean; all?: boolean }) => roomApi.mute(addr, m).then(after),
    seat: (player: number, to: number | "back" | "pass") => roomApi.seat(addr, player, to).then(after),
    chat: (m: { quick: number } | { text: string }) => roomApi.chat(addr, m).then(after),
    comms: (m: { chat?: "off" | "quick" | "on"; voice?: "off" | "ptt" | "open"; start_muted?: boolean }) => roomApi.comms(addr, m).then(after),
    ready: () => roomApi.ready(addr).then(after),
    allowGroup: (id: number) => roomApi.allowGroup(addr, id).then(after),
    itsMe: (id: number) => roomApi.itsMe(addr, id).then(after),
    letWatch: (id: number) => roomApi.letWatch(addr, id).then(after),
    viewer: (m: Parameters<typeof roomApi.viewer>[1]) => roomApi.viewer(addr, m).then(after),
    toViewer: (id: number) => roomApi.toViewer(addr, id).then(after),
    toSeat: (id: number, to: number | "seat" | "pass") => roomApi.toSeat(addr, id, to).then(after),
    /** "Not now" to a viewer's ask for a seat; an ask already gone (`no_ask`) needs no word. */
    declineSeat: (id: number) =>
      roomApi.declineSeat(addr, id).then((r) => after(!r.ok && r.error === "no_ask" ? { ok: true, json: r.json } : r)),
    kickViewer: (id: number, block: "room" | "always" | null) => roomApi.kickViewer(addr, id, block).then(after),
    muteViewer: (id: number, m: { voice?: boolean; chat?: boolean }) => roomApi.muteViewer(addr, id, m).then(after),
  };
}

export type RoomActions = ReturnType<typeof useRoomActions>;
