import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it } from "vitest";

import type { ProfileInfo, ProfileSlot } from "../../../api/ps5";
import { installWindowStub } from "../../../test-utils/storage";
import { readJoinState, type JoinGuest, type ProfilesState } from "../playTogetherState";
import { PlayTogetherStartView, type PlayTogetherStartViewProps } from "../PlayTogetherStart";
import { AssignUser } from "./AssignUser";
import { RoomReadyChecklist, type Readiness } from "./RoomReadyChecklist";
import { noteText, setupSummary } from "./RoomSetupFlow";
import {
  assignNeed,
  assignOptions,
  audienceFrom,
  canGoTo,
  codecFor,
  consoleUsers,
  draftFacts,
  extraPlayers,
  findHost,
  preselect,
  readyChecks,
  setupNotes,
  setupStages,
} from "./roomSetup";

const tr = ((key: string, vars: Record<string, string | number> | undefined, fallback: string) => {
  void key;
  return fallback.replace(/\{(\w+)\}/g, (m, k: string) => (vars && k in vars ? String(vars[k]) : m));
}) as Parameters<typeof setupSummary>[0];

// PhantomPtr has the PlayStation account the Remote Play pairing plays as; User1-3 are local.
const ME = 0x1000;
const U1 = 0x2000;
const U2 = 0x3000;
const U3 = 0x5000;
const ACCT = "0x1122334455667788";
const B64 = "iHdmVUQzIhE=";
const RP = { account: B64, name: "PhantomPtr" };

const slot = (n: number, name: string, real: boolean, id = "0x0"): ProfileSlot => ({
  slot: n,
  name,
  type: real ? "np" : "",
  flags: 0,
  id,
  activated: real,
  offline_activated: false,
});

const info: ProfileInfo = {
  ok: true,
  uid: ME,
  uid_hex: "",
  username: "PhantomPtr",
  users: [
    { uid: ME, uid_hex: "", username: "PhantomPtr" },
    { uid: U1, uid_hex: "", username: "User1" },
    { uid: U2, uid_hex: "", username: "User2" },
    { uid: U3, uid_hex: "", username: "User3" },
  ],
  slots: [slot(1, "PhantomPtr", true, ACCT), slot(2, "User1", false), slot(3, "User2", false), slot(4, "User3", false)],
};

/** Signed-in users: [id, name, in front?]. */
const join = (users: Array<[number, string, boolean?]>, hostUser: number | null = null): ProfilesState => ({
  users: users.map(([id, name, fg]) => ({ id, name, foreground: !!fg })),
  seats: [],
  companion: "running",
  hostUser: hostUser == null ? null : { id: hostUser, name: users.find((u) => u[0] === hostUser)?.[1] ?? "" },
});

describe("who the host is", () => {
  it("the Remote Play account, not whoever is in front", () => {
    const users = consoleUsers(join([[ME, "PhantomPtr"], [U1, "User1", true]]), info, RP);
    expect(users.find((u) => u.host)?.id).toBe(ME);
    expect(findHost(users, RP)).toEqual({ id: ME, source: "remote_play" });
    // By name when the pairing kept no account id.
    expect(findHost(users, { account: "", name: "PhantomPtr" })).toEqual({ id: ME, source: "remote_play" });
  });

  it("the user the host chose comes first", () => {
    const users = consoleUsers(join([[ME, "PhantomPtr", true], [U1, "User1"]], U1), info, RP);
    expect(users.find((u) => u.host)?.id).toBe(U1);
    expect(findHost(users, RP, U1)).toEqual({ id: U1, source: "chosen" });
  });

  it("falls back to the user in front only when nothing else says", () => {
    const users = consoleUsers(join([[ME, "PhantomPtr"], [U1, "User1", true]]), info, null);
    expect(findHost(users, null)).toEqual({ id: U1, source: "foreground" });
    expect(findHost(users, { account: "AAAAAAAAAAE=", name: "Nobody" })).toEqual({ id: U1, source: "foreground" });
    expect(findHost(consoleUsers(join([[ME, "PhantomPtr"]]), info), null)).toEqual({ id: null, source: null });
  });
});

describe("the checks for 2, 3 and 4 players", () => {
  // PhantomPtr in front, User3 signed in, User1 and User2 signed out (after a restart).
  const users = consoleUsers(join([[ME, "PhantomPtr", true], [U3, "User3"]]), info, RP);

  it("N-1 more users, signed in, you in front", () => {
    expect(extraPlayers(2)).toEqual([2]);
    expect(extraPlayers(9)).toEqual([2, 3, 4]);
    expect(readyChecks(2, users, true)).toMatchObject({
      need: 1,
      users: 3,
      usersOk: true,
      signedIn: 1,
      signedOk: true,
      front: { kind: "ok", name: "PhantomPtr" },
      left: 0,
    });
    expect(readyChecks(3, users, true)).toMatchObject({ need: 2, signedIn: 1, signedOk: false, signedOut: ["User1", "User2"], left: 1 });
    expect(readyChecks(4, users, false)).toMatchObject({ remotePlay: false, need: 3, usersOk: true, signedOk: false, left: 2 });
    // Only the host on the PS5: no more users at all.
    const alone = consoleUsers(join([[ME, "PhantomPtr", true]]), { ...info, users: [info.users[0]] }, RP);
    expect(readyChecks(4, alone, true)).toMatchObject({ need: 3, users: 0, usersOk: false, signedIn: 0, signedOk: false, left: 2 });
  });

  it("someone else in front: switch back before opening", () => {
    const away = consoleUsers(join([[ME, "PhantomPtr"], [U1, "User1", true]]), info, RP);
    const c = readyChecks(2, away, true);
    expect(c.front).toEqual({ kind: "switch", name: "PhantomPtr", other: "User1" });
    const notes = setupNotes({ unread: false, streaming: false, checks: c });
    expect(notes).toContainEqual({ kind: "front", name: "PhantomPtr" });
    expect(noteText(tr, { kind: "front", name: "PhantomPtr" })).toBe("Switch back to PhantomPtr on the PS5 before you open.");
    // While streaming the stream already runs as the host: no such note.
    expect(setupNotes({ unread: false, streaming: true, checks: c }).map((n) => n.kind)).not.toContain("front");
    expect(setupNotes({ unread: true, streaming: false })).toEqual([{ kind: "unread" }]);
  });

  it("the summary line", () => {
    expect(setupSummary(tr, { size: 3, audience: "any", visibility: "public", password: true })).toBe("3 players · PS4s can join · Public · password on");
  });
});

describe("Get your PS5 ready: each line says what to do next", () => {
  const ready = (j: ProfilesState | null, i: ProfileInfo | null = info): Readiness => ({
    join: j,
    info: i,
    unread: !j,
    read: true,
    reload: async () => {},
    stream: RP,
    paired: true,
  });
  const html = (r: Readiness, size = 3, streaming = false) =>
    renderToStaticMarkup(
      <MemoryRouter>
        <RoomReadyChecklist host="10.0.0.2" size={size} ready={r} streaming={streaming} />
      </MemoryRouter>,
    );
  beforeEach(() => installWindowStub());

  it("everything ready", () => {
    const out = html(ready(join([[ME, "PhantomPtr", true], [U1, "User1"], [U2, "User2"]], ME)), 3);
    expect(out).toContain("For a 3-player room: you + 2 more users on the PS5, all signed in. Viewers need nothing.");
    expect(out).toMatch(/data-testid="room-setup-left">Ready</);
    for (const id of ["rp", "users", "signed", "front"]) expect(out).toMatch(new RegExp(`data-testid="room-setup-check-${id}" data-ok="yes"`));
    expect(out).toContain("You (PhantomPtr) are in front on the PS5.");
    expect(out).toContain("You play as PhantomPtr (Player 1).");
    expect(out).not.toContain("room-setup-howto");
  });

  it("missing users: how many, and the steps to add them", () => {
    const out = html(ready(join([[ME, "PhantomPtr", true]], ME), { ...info, users: [info.users[0]] }), 4);
    expect(out).toMatch(/data-testid="room-setup-check-users" data-ok="no"/);
    expect(out).toContain("Users still to add: 3. Add them at the PS5, once:");
    expect(out).toContain('data-testid="room-setup-howto"');
    expect(out).toContain("At the PS5, with its controller:");
    expect(out).toContain("Select <strong");
    expect(out).toContain("Repeat for each user you need. This line turns green by itself.");
    expect(out).toContain("The PS5 doesn&#x27;t allow switching users while Remote Play is on, so do this before you open the room.");
    expect(out).toMatch(/data-testid="room-setup-left">2 things left</);
  });

  it("signed-out users: named, with the steps to sign them in", () => {
    const two = html(ready(join([[ME, "PhantomPtr", true], [U3, "User3"]], ME)), 3);
    expect(two).toContain("Signed out: User1, User2. Sign them in at the PS5:");
    expect(two).toContain('data-testid="room-setup-signin-howto"');
    const one = html(ready(join([[ME, "PhantomPtr", true], [U3, "User3"], [U2, "User2"]], ME)), 4);
    expect(one).toContain("User1 is signed out. Sign it in at the PS5:");
    expect(one).toMatch(/data-testid="room-setup-left">1 thing left</);
  });

  it("someone else in front: who, and how to switch back", () => {
    const out = html(ready(join([[ME, "PhantomPtr"], [U1, "User1", true]], ME)), 2);
    expect(out).toContain("User1 is in front on the PS5. Switch back to PhantomPtr:");
    expect(out).toContain('data-testid="room-setup-switch-howto"');
  });

  it("not chosen yet: the host picks their own user, preselected from Remote Play", () => {
    const out = html(ready(join([[ME, "PhantomPtr"], [U1, "User1", true]])), 2);
    expect(out).toContain("You are Player 1. Which PS5 user are you?");
    expect(out).toMatch(/<option value="4096" selected="">PhantomPtr<\/option>/);
  });

  it("while the room is open: one line when users are signed out", () => {
    const live = html(ready(join([[ME, "PhantomPtr", true]], ME)), 2, true);
    expect(live).toContain("Some players&#x27; users are signed out, as after a PS5 restart.");
    const fine = html(ready(join([[ME, "PhantomPtr", true], [U1, "User1"]], ME)), 2, true);
    expect(fine).toContain("To add or sign in users, stop Remote Play first.");
  });

  it("couldn't read the users: said", () => {
    expect(html(ready(null))).toContain('data-testid="room-setup-unread"');
  });
});

describe("a player's card: which PS5 user they play as", () => {
  beforeEach(() => installWindowStub());
  const guestsOf = (rows: Array<Record<string, unknown>>): JoinGuest[] => readJoinState({ open: true, guests: rows }).guests;
  const users = consoleUsers(join([[ME, "PhantomPtr", true], [U1, "User1"], [U2, "User2"]], ME), info, RP);

  it("signed-in users but the host's; ones in use show who has them; signed-out ones are greyed", () => {
    const [bea, alex] = guestsOf([
      { id: 1, name: "Bea", player: 2, state: "playing", plays_as: { id: U2, name: "User2" } },
      { id: 2, name: "Alex", player: 3, state: "picking_user", wait_profile: true, wait_why: "none" },
    ]);
    const o = assignOptions(users, [bea, alex], alex);
    expect(o).toEqual([
      { id: U1, name: "User1", why: null },
      { id: U2, name: "User2", why: { kind: "playing", by: "Bea" } },
      { id: U3, name: "User3", why: { kind: "signed_out" } },
    ]);
    expect(o.some((x) => x.id === ME)).toBe(false);
    expect(assignNeed(alex, o)).toEqual({ kind: "choose" });
    const out = renderToStaticMarkup(<AssignUser addr="a" guest={alex} guests={[bea, alex]} users={users} name="Alex" onWatch={null} />);
    expect(out).toContain("Alex joined. Choose which PS5 user Alex plays as:");
    expect(out).toMatch(/<option value="12288" disabled="">User2 · playing: Bea<\/option>/);
    expect(out).toMatch(/<option value="20480" disabled="">User3 · sign it in on the PS5<\/option>/);
    expect(out).not.toContain(">PhantomPtr<");
  });

  it("a friend gets last time's user first, still to confirm", () => {
    const [kim] = guestsOf([{ id: 3, name: "Kim", player: 2, state: "picking_user", wait_profile: true, last_user: { id: U1, name: "User1" } }]);
    const o = assignOptions(users, [kim], kim);
    expect(preselect(o, kim)).toBe(U1);
    const out = renderToStaticMarkup(<AssignUser addr="a" guest={kim} guests={[kim]} users={users} name="Kim" onWatch={null} />);
    expect(out).toMatch(/<option value="8192" selected="">User1<\/option>/);
    expect(out).toContain('data-testid="pt-player-assign-ok"');
    // Taken by someone else now: nothing preselected.
    const [bea] = guestsOf([{ id: 1, name: "Bea", player: 3, state: "playing", plays_as: { id: U1, name: "User1" } }]);
    expect(preselect(assignOptions(users, [kim, bea], kim), kim)).toBeNull();
  });

  it("no free user: sign one in or move them to watching", () => {
    const [bea, cy, alex] = guestsOf([
      { id: 1, name: "Bea", player: 2, state: "playing", plays_as: { id: U1, name: "User1" } },
      { id: 4, name: "Cy", player: 3, state: "playing", plays_as: { id: U2, name: "User2" } },
      { id: 2, name: "Alex", player: 4, state: "picking_user", wait_profile: true },
    ]);
    const all = [bea, cy, alex];
    expect(assignNeed(alex, assignOptions(users, all, alex))).toEqual({ kind: "no_free" });
    const out = renderToStaticMarkup(<AssignUser addr="a" guest={alex} guests={all} users={users} name="Alex" onWatch={() => {}} />);
    // the signed-out users are named, with how to sign one in (the PS5 blocks it during Remote Play)
    expect(out).toMatch(/Signed out on this PS5: [^.]*User3/);
    expect(out).toContain("stop Remote Play");
    expect(out).toContain('data-testid="pt-player-to-watch"');
  });

  it("their user signed out mid-game: said in yellow; seated: who they play as", () => {
    const [bea] = guestsOf([{ id: 1, name: "Bea", player: 2, state: "playing", plays_as: { id: U1, name: "User1" }, user_gone: true }]);
    expect(assignNeed(bea, assignOptions(users, [bea], bea))).toEqual({ kind: "signed_out", name: "User1" });
    const out = renderToStaticMarkup(<AssignUser addr="a" guest={bea} guests={[bea]} users={users} name="Bea" onWatch={null} />);
    expect(out).toContain("User1 signed out on the PS5. Sign it in again there, or choose another user. Bea waits until then.");
    const [ok] = guestsOf([{ id: 1, name: "Bea", player: 2, state: "playing", plays_as: { id: U1, name: "User1" } }]);
    expect(renderToStaticMarkup(<AssignUser addr="a" guest={ok} guests={[ok]} users={users} name="Bea" onWatch={null} />)).toContain("Bea plays as User1.");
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

  it("starts at The room, with the steps listed; later steps can't be clicked", () => {
    const out = view();
    expect(out).toContain('data-stage="room"');
    for (const s of ["room", "ready", "who", "check"]) expect(out).toContain(`data-testid="room-setup-step-${s}"`);
    expect(out).toMatch(/<button type="button" disabled="" [^>]*data-testid="room-setup-step-check"/);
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

  it("forward only with Next; back to any earlier step", () => {
    const st = setupStages({ streamingHere: true, continued: false });
    expect(setupStages({ streamingHere: true, continued: true })).toEqual(["room", "ready", "check"]);
    expect(canGoTo(st, "stop", "room")).toBe(false);
    expect(canGoTo(st, "ready", "check")).toBe(false);
    expect(canGoTo(st, "ready", "room")).toBe(true);
    expect(canGoTo(st, "check", "stop")).toBe(true);
  });

  it("who will join sets this stream's video format; what the form opens", () => {
    expect(audienceFrom("h264")).toBe("any");
    expect(codecFor("any", "hdr")).toBe("h264");
    expect(codecFor("best", "h264")).toBe("auto");
    expect(draftFacts({ size: 4, visibility: "public", password: "abcd" }, null, 3)).toEqual({ size: 4, visibility: "public", password: true });
  });
});
