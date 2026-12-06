import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it } from "vitest";

import type { ProfileInfo, ProfileSlot } from "../../../api/ps5";
import { installWindowStub } from "../../../test-utils/storage";
import type { ProfilesState, SeatProfile } from "../playTogetherState";
import { PlayTogetherStartView, type PlayTogetherStartViewProps } from "../PlayTogetherStart";
import { RoomReadyChecklist, type Readiness } from "./RoomReadyChecklist";
import { noteText, setupSummary } from "./RoomSetupFlow";
import {
  audienceFrom,
  autoAssign,
  codecFor,
  consoleUsers,
  draftFacts,
  guestPlayers,
  profileCounts,
  seatLines,
  setTvAsks,
  setupNotes,
  setupStages,
  tvAsks,
} from "./roomSetup";

const tr = ((key: string, vars: Record<string, string | number> | undefined, fallback: string) => {
  void key;
  return fallback.replace(/\{(\w+)\}/g, (_, k: string) => String(vars?.[k] ?? ""));
}) as Parameters<typeof setupSummary>[0];

const ME = 0x1000;
const G1 = 0x2000;
const G2 = 0x3000;
const REAL = 0x4000;
const OFF = 0x5000;

const slot = (n: number, name: string, real: boolean, offline = false): ProfileSlot => ({
  slot: n,
  name,
  type: real ? "np" : "",
  flags: 0,
  id: "0x0",
  activated: real,
  offline_activated: offline,
});

const join = (users: Array<[number, string, boolean?]>, seats: SeatProfile[] = [], companion = "running"): ProfilesState => ({
  users: users.map(([id, name, fg]) => ({ id, name, foreground: !!fg })),
  seats,
  companion,
});

const info: ProfileInfo = {
  ok: true,
  uid: ME,
  uid_hex: "",
  username: "Me",
  users: [
    { uid: ME, uid_hex: "", username: "Me" },
    { uid: G1, uid_hex: "", username: "Guest 1" },
    { uid: G2, uid_hex: "", username: "Guest 2" },
    { uid: REAL, uid_hex: "", username: "Sis" },
    { uid: OFF, uid_hex: "", username: "Guest 3" },
  ],
  slots: [slot(1, "Me", true), slot(2, "Sis", true), slot(3, "Guest 1", true, true)],
};

const seat = (player: number, user: number, name: string): SeatProfile => ({ player, user, name, owner: false });

describe("the PS5's profiles", () => {
  it("joins signed-in and on-disk profiles, and tells real accounts from guests", () => {
    const u = consoleUsers(join([[ME, "Me", true], [G1, "Guest 1"], [REAL, "Sis"]]), info);
    const by = (id: number) => u.find((x) => x.id === id)!;
    expect(by(ME)).toMatchObject({ signedIn: true, foreground: true, real: true });
    // Activated by the app's offline flow: no PlayStation account behind it.
    expect(by(G1)).toMatchObject({ signedIn: true, real: false });
    expect(by(REAL)).toMatchObject({ signedIn: true, real: true });
    expect(by(OFF)).toMatchObject({ signedIn: false, real: false, name: "Guest 3" });
    expect(u).toHaveLength(5);
  });

  it("without the PS5's storage, nobody is known to be a guest", () => {
    const u = consoleUsers(join([[ME, "Me", true], [G1, "Guest 1"]]), null);
    expect(u.every((x) => x.real === null)).toBe(true);
  });

  it("counts profiles on the PS5 and signed in", () => {
    expect(profileCounts(join([[ME, "Me", true], [G1, "Guest 1"]]), info)).toEqual({ onPs5: 5, signedIn: 2 });
    expect(profileCounts(join([[ME, "Me", true]]), null)).toEqual({ onPs5: null, signedIn: 1 });
  });
});

describe("one line per guest player", () => {
  const users = consoleUsers(join([[ME, "Me", true], [G1, "Guest 1"], [G2, "Guest 2"]]), info);

  it("the room's size gives the lines: 2-4 players, Player 1 is the host", () => {
    expect(guestPlayers(2)).toEqual([2]);
    expect(guestPlayers(4)).toEqual([2, 3, 4]);
    expect(guestPlayers(9)).toEqual([2, 3, 4]);
    expect(seatLines(3, users, [], new Set())).toHaveLength(2);
    expect(seatLines(4, users, [], new Set())).toHaveLength(3);
    expect(seatLines(2, users, [], new Set())).toHaveLength(1);
  });

  it("ready, signed out, waiting, the TV asks, or none", () => {
    const lines = seatLines(4, users, [seat(2, G1, "Guest 1"), seat(3, OFF, "Guest 3")], new Set([4]));
    expect(lines.map((l) => l.state.kind)).toEqual(["ready", "signed_out", "tv"]);
    const empty = seatLines(3, users, [], new Set());
    // Guest 3 is on the PS5 but signed out: it is named for the first empty player.
    expect(empty[0].state).toEqual({ kind: "waiting", name: "Guest 3" });
    expect(empty[1].state).toEqual({ kind: "none" });
  });
});

describe("new guest profiles go on empty players by themselves", () => {
  it("lowest empty player first", () => {
    const users = consoleUsers(join([[ME, "Me", true], [G1, "Guest 1"], [G2, "Guest 2"]]), info);
    expect(autoAssign(3, users, [], new Set())).toEqual([seat(2, G1, "Guest 1"), seat(3, G2, "Guest 2")]);
    // Only as many as the room has players.
    expect(autoAssign(2, users, [], new Set())).toEqual([seat(2, G1, "Guest 1")]);
  });

  it("never the host's own profile, never a real account", () => {
    const users = consoleUsers(join([[ME, "Me", true], [REAL, "Sis"]]), info);
    expect(autoAssign(4, users, [], new Set())).toBeNull();
  });

  it("nothing while it isn't known who is in front, or which are real accounts", () => {
    expect(autoAssign(4, consoleUsers(join([[G1, "Guest 1"]]), info), [], new Set())).toBeNull();
    expect(autoAssign(4, consoleUsers(join([[ME, "Me", true], [G1, "Guest 1"]]), null), [], new Set())).toBeNull();
  });

  it("keeps the host's choices: chosen players and Let the TV ask stay", () => {
    const users = consoleUsers(join([[ME, "Me", true], [G1, "Guest 1"], [G2, "Guest 2"]]), info);
    expect(autoAssign(3, users, [seat(2, G1, "Guest 1")], new Set([3]))).toBeNull();
    expect(autoAssign(3, users, [seat(2, G1, "Guest 1"), seat(3, G2, "Guest 2")], new Set())).toBeNull();
    expect(autoAssign(4, users, [seat(2, G1, "Guest 1")], new Set([3]))).toEqual([seat(2, G1, "Guest 1"), seat(4, G2, "Guest 2")]);
  });

  it("a profile on a player past the room's size moves into it", () => {
    const users = consoleUsers(join([[ME, "Me", true], [G1, "Guest 1"]]), info);
    expect(autoAssign(2, users, [seat(4, G1, "Guest 1")], new Set())).toEqual([seat(2, G1, "Guest 1")]);
  });
});

describe("a PS5 as one was found: three local users on it, one of them signed in", () => {
  const live: ProfileInfo = {
    ...info,
    users: [
      { uid: ME, uid_hex: "", username: "PhantomPtr" },
      { uid: G1, uid_hex: "", username: "User1" },
      { uid: G2, uid_hex: "", username: "User2" },
      { uid: OFF, uid_hex: "", username: "User3" },
    ],
    slots: [slot(1, "PhantomPtr", true), slot(2, "User1", false), slot(3, "User2", false), slot(4, "User3", false)],
  };
  const users = consoleUsers(join([[ME, "PhantomPtr", true], [OFF, "User3"]]), live);

  it("the signed-in one goes on Player 2; the signed-out ones are named for the next players", () => {
    const seats = autoAssign(4, users, [], new Set())!;
    expect(seats).toEqual([seat(2, OFF, "User3")]);
    expect(seatLines(4, users, seats, new Set()).map((l) => l.state)).toEqual([
      { kind: "ready", user: OFF, name: "User3" },
      { kind: "waiting", name: "User1" },
      { kind: "waiting", name: "User2" },
    ]);
    expect(profileCounts(join([[ME, "PhantomPtr", true], [OFF, "User3"]]), live)).toEqual({ onPs5: 4, signedIn: 2 });
  });
});

describe("Let the TV ask, kept per console", () => {
  beforeEach(() => installWindowStub());
  it("set and cleared", () => {
    expect([...tvAsks("10.0.0.2")]).toEqual([]);
    setTvAsks("10.0.0.2", 3, true);
    expect([...tvAsks("10.0.0.2")]).toEqual([3]);
    expect([...tvAsks("10.0.0.9")]).toEqual([]);
    setTvAsks("10.0.0.2", 3, false);
    expect([...tvAsks("10.0.0.2")]).toEqual([]);
  });
});

describe("the stages", () => {
  it("Stop first only while Remote Play runs here; going on skips the picture", () => {
    expect(setupStages({ streamingHere: false, continued: false })).toEqual(["room", "ready", "who", "check"]);
    expect(setupStages({ streamingHere: true, continued: false })).toEqual(["stop", "room", "ready", "who", "check"]);
    expect(setupStages({ streamingHere: true, continued: true })).toEqual(["room", "ready", "check"]);
  });

  it("who will join sets this stream's video format", () => {
    expect(audienceFrom("h264")).toBe("any");
    expect(audienceFrom("auto")).toBe("best");
    expect(codecFor("any", "hdr")).toBe("h264");
    expect(codecFor("best", "h264")).toBe("auto");
    expect(codecFor("best", "hdr")).toBe("hdr");
  });

  it("what the form opens", () => {
    expect(draftFacts({}, null, 3)).toEqual({ size: 3, visibility: "private", password: false });
    expect(draftFacts({ size: 4, visibility: "public", password: "abcd" }, null, 3)).toEqual({ size: 4, visibility: "public", password: true });
  });

  it("the summary line", () => {
    const users = consoleUsers(join([[ME, "Me", true], [G1, "Guest 1"], [G2, "Guest 2"]]), info);
    const lines = seatLines(3, users, [seat(2, G1, "Guest 1"), seat(3, G2, "Guest 2")], new Set());
    expect(setupSummary(tr, "en", { size: 3, lines, audience: "any", visibility: "public", password: true })).toBe(
      "3 players · Guest 1 and Guest 2 · PS4s can join · Public · password on",
    );
    expect(setupSummary(tr, "en", { size: 2, lines: [{ player: 2, state: { kind: "none" } }], audience: null, visibility: "private", password: false })).toBe(
      "2 players · guests pick on the TV · Private",
    );
  });

  it("notes for what isn't ready, never for a ready player or one the TV asks for", () => {
    const users = consoleUsers(join([[ME, "Me", true], [G1, "Guest 1"]]), info);
    const lines = seatLines(4, users, [seat(2, G1, "Guest 1"), seat(3, OFF, "Guest 3")], new Set([4]));
    const notes = setupNotes({ lines, unread: false, companion: "running", streaming: false });
    expect(notes).toEqual([{ kind: "seat", player: 3, state: { kind: "signed_out", user: OFF, name: "Guest 3" } }]);
    expect(noteText(tr, notes[0])).toBe("Player 3: Guest 3 is signed out. Sign it in on the PS5.");
    expect(setupNotes({ lines, unread: false, companion: "old_helper", streaming: true }).map((n) => n.kind)).toEqual(["streaming", "seat", "cant_seat"]);
    expect(setupNotes({ lines: [], unread: true, companion: null, streaming: false })).toEqual([{ kind: "unread" }]);
  });
});

describe("the checklist", () => {
  const ready = (j: ProfilesState | null, i: ProfileInfo | null = info): Readiness => ({ join: j, info: i, unread: !j, read: true, reload: async () => {} });
  const html = (r: Readiness, size = 3, streaming = false) =>
    renderToStaticMarkup(<RoomReadyChecklist host="10.0.0.2" size={size} ready={r} streaming={streaming} />);
  beforeEach(() => installWindowStub());

  it("Player 1 is you, then one line per guest player, with the counts", () => {
    const out = html(ready(join([[ME, "Me", true], [G1, "Guest 1"]], [seat(2, G1, "Guest 1")])));
    expect(out).toMatch(/data-testid="room-setup-p1"[\s\S]*Me \(you\)/);
    expect(out).toContain("Profiles on this PS5: 5 of 16 · signed in: 2 of 4");
    expect(out).toMatch(/data-testid="room-setup-seat-2" data-state="ready"/);
    expect(out).toContain('data-testid="room-setup-seat-3"');
    expect(out).not.toContain('data-testid="room-setup-seat-4"');
  });

  it("never offers the host's own profile; a real account is marked", () => {
    const out = html(ready(join([[ME, "Me", true], [REAL, "Sis"]])));
    expect(out).not.toMatch(/<option value="4096">/);
    expect(out).toContain("Sis (PlayStation account)");
  });

  it("none yet: How to add one; while streaming it says to stop first instead", () => {
    const users = join([[ME, "Me", true]]);
    const noInfo = { ...info, users: [info.users[0]] };
    expect(html(ready(users, noInfo), 2)).toContain('data-testid="room-setup-how-2"');
    const live = html(ready(users, noInfo), 2, true);
    expect(live).not.toContain("room-setup-how-2");
    expect(live).toContain('data-testid="room-setup-streaming"');
  });

  it("couldn't read the profiles: said", () => {
    expect(html(ready(null))).toContain('data-testid="room-setup-unread"');
  });

  it("a size change adds and removes lines", () => {
    const r = ready(join([[ME, "Me", true]]));
    expect(html(r, 4)).toContain('data-testid="room-setup-seat-4"');
    expect(html(r, 2)).not.toContain('data-testid="room-setup-seat-3"');
  });
});

describe("Create a Play Room in stages", () => {
  beforeEach(() => installWindowStub());
  const view = (p: Partial<PlayTogetherStartViewProps> = {}) =>
    renderToStaticMarkup(
      <MemoryRouter>
        <PlayTogetherStartView
          consoleName="Living room"
          host="10.0.0.2"
          canStart
          starting={false}
          startLabel="Open room"
          onStart={() => {}}
          playAs={null}
          invites="anywhere"
          {...p}
        />
      </MemoryRouter>,
    );

  it("starts at The room, with the steps listed", () => {
    const out = view();
    expect(out).toContain('data-stage="room"');
    for (const s of ["room", "ready", "who", "check"]) expect(out).toContain(`data-testid="room-setup-step-${s}"`);
    expect(out).not.toContain("room-setup-step-stop");
    expect(out).toContain('data-testid="room-create"');
    expect(out).toContain('data-testid="room-setup-next"');
  });

  it("Remote Play running here: Stop first, saying a room open on it closes", () => {
    const out = view({ streamingHere: true, openRoom: { name: "Couch", people: 3 } });
    expect(out).toContain('data-stage="stop"');
    expect(out).toContain('data-testid="room-setup-stop-go"');
    expect(out).toContain('data-testid="room-setup-continue"');
    expect(out).toContain("Your room Couch is open with 3 people in it. Stopping closes it.");
  });
});
