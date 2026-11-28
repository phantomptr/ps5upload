// Friend passes on the guest's device (lib/room/played) and the knock that shows one
// (lib/room/knock knockPlan): the pass a host gave after letting this device in is the only thing
// that later says "this device played with you before".

import { afterEach, describe, expect, it, vi } from "vitest";

import { installWindowStub } from "../../test-utils/storage";
import { knockPlan } from "./knock";
import { dropPass, friendKeys, keepPass, passFor, playedHosts, rememberPlayed } from "./played";

const PASS = "p".repeat(43);
const OTHER = "q".repeat(43);
const LOBBY = "L".repeat(22);

afterEach(() => vi.unstubAllGlobals());

describe("friend passes on this device", () => {
  it("a host is known by its lobby, its certificate or its address at home", () => {
    expect(friendKeys({ lobby: LOBBY })).toEqual([`lobby:${LOBBY}`]);
    expect(friendKeys({ fp: "ab:cd:0F" })).toEqual(["fp:ABCD0F"]);
    expect(friendKeys({ ws: "ws://192.168.1.20:19113/api/join/ws?x=1" })).toEqual(["ws:ws://192.168.1.20:19113/api/join/ws"]);
    expect(friendKeys({})).toEqual([]);
  });

  it("keeps the pass a host gave, finds it by any of the host's keys, and drops it", () => {
    installWindowStub();
    const home = friendKeys({ ws: "ws://192.168.1.20:19113/api/join/ws" });
    expect(passFor(home)).toBeNull();
    keepPass(home, PASS);
    expect(passFor(home)).toBe(PASS);
    // The room said its lobby once joined: the same pass is found from "Your friends' rooms".
    keepPass([...home, ...friendKeys({ lobby: LOBBY })], null);
    expect(passFor(friendKeys({ lobby: LOBBY }))).toBe(PASS);
    // Another host's keys find nothing; no keys find nothing.
    expect(passFor(friendKeys({ lobby: "M".repeat(22) }))).toBeNull();
    expect(passFor([])).toBeNull();
    // A newer pass from the same host replaces the old one.
    keepPass(home, OTHER);
    expect(passFor(friendKeys({ lobby: LOBBY }))).toBe(OTHER);
    // Adding keys for a host this device holds no pass for keeps nothing.
    keepPass(friendKeys({ lobby: "N".repeat(22) }), null);
    expect(passFor(friendKeys({ lobby: "N".repeat(22) }))).toBeNull();
    dropPass(OTHER);
    expect(passFor(home)).toBeNull();
  });

  it("a stored value that is not a pass is never sent", () => {
    installWindowStub({ "ps5upload.rooms.passes": JSON.stringify([{ keys: ["lobby:x"], pass: "<script>", at: Date.now() }, { keys: "lobby:x", pass: PASS, at: Date.now() }]) });
    expect(passFor(["lobby:x"])).toBeNull();
  });

  it("only hosts this device was let in by are remembered as played with", () => {
    installWindowStub();
    expect(playedHosts()).toEqual([]);
    rememberPlayed({ lobby: LOBBY, host: "Sam", tag: "4F2A", rttMs: 30 });
    expect(playedHosts().map((p) => p.lobby)).toEqual([LOBBY]);
  });
});

describe("the knock for a room card", () => {
  const who = { name: "Jo", device: "D", client: "web", ver: "13.0.2", pk: "K" };

  it("with a pass for the host it goes as Play again, sealed, with a plain ask to fall back on", () => {
    const dropped: string[] = [];
    const k = knockPlan({ ...who, via: "friends", password: "hunter22", pass: PASS, dropPass: (p) => dropped.push(p) });
    expect((k.hello.knock as { via: string }).via).toBe("again");
    expect(k.secret).toEqual({ pass: PASS });
    expect((k.stale!.hello.knock as { via: string }).via).toBe("friends");
    expect(k.stale!.secret).toEqual({ pw: "hunter22" });
    k.stale!.drop();
    expect(dropped).toEqual([PASS]);
  });

  it("without a pass it is a plain ask: saying friends proves nothing, and Rooms never shows a pass", () => {
    const friends = knockPlan({ ...who, via: "friends", password: null, pass: null });
    expect((friends.hello.knock as { via: string }).via).toBe("friends");
    expect(friends.secret).toBeNull();
    expect(friends.stale).toBeUndefined();
    // "again" with nothing to show is only an ask from Friends.
    expect((knockPlan({ ...who, via: "again", password: null, pass: null }).hello.knock as { via: string }).via).toBe("friends");
    const rooms = knockPlan({ ...who, via: "rooms", password: "hunter22", pass: PASS });
    expect((rooms.hello.knock as { via: string }).via).toBe("rooms");
    expect(rooms.secret).toEqual({ pw: "hunter22" });
  });
});
