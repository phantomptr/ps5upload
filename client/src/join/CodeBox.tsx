// "Have a room code?" on the website: the join page and the Rooms page (ROOM_CODES.md). A room
// code is looked up on the hub (lib/room/roomCode); its room is joined the way a room from the
// Rooms list is, with the code in the knock and the password asked first when the room has one.
// A pasted invite link just opens.

import { useState } from "react";

import { useTr } from "../state/lang";
import { handCode, readAnyCode } from "./anyCode";
import { parseJoinLink } from "../lib/joinProtocol";
import { lookUpCode, type FoundRoom } from "../lib/room/roomCode";
import type { RoomsSource } from "../lib/room/hubRooms";

/** The room code field every code box uses (a 6-character code, typed with or without its dash). */
export function CodeField({ value, onChange, label, testId }: { value: string; onChange: (v: string) => void; label: string; testId: string }) {
  return (
    <input
      value={value}
      onChange={(e) => onChange(e.target.value)}
      aria-label={label}
      placeholder="K7P-2Q9"
      autoCapitalize="characters"
      autoComplete="off"
      className="block w-full rounded-lg border border-white/15 bg-black px-3 py-2 font-mono text-base text-white outline-none focus:border-white/50"
      data-testid={testId}
    />
  );
}

export function CodeBox({ source, title, onRoom }: { source: RoomsSource; title?: string; onRoom: (room: FoundRoom, code: string) => void }) {
  const tr = useTr();
  const [text, setText] = useState("");
  const [miss, setMiss] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const go = async () => {
    // A code from Another device at home typed here: their own PS5's page takes it.
    const any = readAnyCode(text);
    if (any.kind === "self" && location.pathname.endsWith("/")) {
      handCode(any.code);
      return location.assign("../me/");
    }
    setBusy(true);
    const r = await lookUpCode(text, source, (t) => !!parseJoinLink(t)).finally(() => setBusy(false));
    if ("link" in r) {
      // Only an http(s) join link the parser accepted is followed, never another scheme.
      const u = new URL(r.link, location.href);
      if (u.protocol === "https:" || u.protocol === "http:") return location.assign(u.href);
      return setMiss(tr("join_code_no_room", undefined, "No open room has that room code. Check it with your friend."));
    }
    if ("room" in r) return onRoom(r.room, r.code);
    setMiss(
      r.miss === "busy"
        ? tr("join_refused_slow_down", undefined, "Too many wrong room codes. Wait a minute, then try again.")
        : r.miss === "unreachable"
          ? tr("try_again", undefined, "Try again in a moment.")
          : tr("join_code_no_room", undefined, "No open room has that room code. Check it with your friend."),
    );
  };
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (!busy && text.trim()) void go();
      }}
      data-testid="code-box"
    >
      <h2 className="text-base font-semibold">{title ?? tr("join_have_room_code", undefined, "Have a room code?")}</h2>
      <CodeField
        value={text}
        onChange={(v) => {
          setText(v);
          setMiss(null);
        }}
        label={tr("rooms_code_field", undefined, "Room code or link")}
        testId="code-box-input"
      />
      {miss && (
        <p className="text-xs text-amber-400" role="alert" data-testid="code-box-miss">
          {miss}
        </p>
      )}
      <button
        type="submit"
        disabled={busy || !text.trim()}
        className="w-full rounded-full bg-white py-2.5 text-sm font-semibold text-black disabled:opacity-40"
        data-testid="code-box-go"
      >
        {tr("join_button", undefined, "Join")}
      </button>
    </form>
  );
}
