import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../state/lang", () => ({
  useTr: () => (_key: string, _vars?: unknown, fallback?: string) => fallback ?? _key,
}));

import { CodeBox } from "./CodeBox";
import { JoinFlow } from "./JoinFlow";
import { lookUpCode, type FindAnswer, type FoundRoom } from "../lib/room/roomCode";
import { parseJoinLink } from "../lib/joinProtocol";

const hub = { base: "https://hub.example", viaEngine: false };
const ROOM: FoundRoom = { lobby: "AbCdEfGhIjKlMnOpQr", pk: "PK", pw: true, listed: false, locked: false, inRoom: 1, size: 4, proto: 2, game: null, viewersIn: 0, viewersMax: 0, lid: null };
const isLink = (t: string) => !!parseJoinLink(t);

describe("Have a room code? (website join page and Rooms page)", () => {
  it("shows the box with its title, the field and Join", () => {
    const html = renderToStaticMarkup(<CodeBox source={hub} onRoom={() => {}} />);
    expect(html).toContain("Have a room code?");
    expect(html).toContain('aria-label="Room code or link"');
    expect(html).toContain('data-testid="code-box-go"');
  });

  it("opens a link, finds a room by its code, and says why not", async () => {
    const answer = (a: FindAnswer) => vi.fn(async () => a);
    expect(await lookUpCode("192.168.1.20:19113/join#i=abcdefgh12", hub, isLink, answer({ kind: "none" }))).toEqual({ link: "https://192.168.1.20:19113/join#i=abcdefgh12" });
    const find = answer({ kind: "found", room: ROOM });
    expect(await lookUpCode(" k7p-2q9 ", hub, isLink, find)).toEqual({ room: ROOM, code: "K7P2Q9" });
    expect(find).toHaveBeenCalledWith(hub, "K7P2Q9");
    expect(await lookUpCode("K7P2Q9", hub, isLink, answer({ kind: "none" }))).toEqual({ miss: "none" });
    expect(await lookUpCode("K7P2Q9", hub, isLink, answer({ kind: "old_hub" }))).toEqual({ miss: "none" });
    expect(await lookUpCode("K7P2Q9", hub, isLink, answer({ kind: "busy", retryS: 60 }))).toEqual({ miss: "busy" });
    expect(await lookUpCode("K7P2Q9", hub, isLink, answer({ kind: "unreachable" }))).toEqual({ miss: "unreachable" });
    const never = answer({ kind: "none" });
    expect(await lookUpCode("not a code", hub, isLink, never)).toEqual({ miss: "none" });
    expect(never).not.toHaveBeenCalled();
  });

  it("asks the password before knocking on a room the code found with one", () => {
    const room = { lobby: ROOM.lobby, hub: "hub.example", host: null, tag: "", pw: true, via: "rooms" as const, code: "K7P2Q9" };
    const html = renderToStaticMarkup(<JoinFlow url="wss://hub.example/ws" invite={null} host={null} room={room} />);
    expect(html).toContain('data-testid="join-password"');
    // Join waits for it.
    expect(/data-testid="join-go"[^>]*disabled|disabled[^>]*data-testid="join-go"/.test(html)).toBe(true);
    const open = renderToStaticMarkup(<JoinFlow url="wss://hub.example/ws" invite={null} host={null} room={{ ...room, pw: false }} />);
    expect(open).not.toContain('data-testid="join-password"');
  });
});
