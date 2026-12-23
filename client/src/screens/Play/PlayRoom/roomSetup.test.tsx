import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it } from "vitest";

import type { ProfileInfo, ProfileSlot } from "../../../api/ps5";
import { installWindowStub } from "../../../test-utils/storage";
import { readJoinState, type JoinGuest, type ProfilesState } from "../playTogetherState";
import { PlayTogetherStartView, type PlayTogetherStartViewProps } from "../PlayTogetherStart";
import { readSavedRoom } from "../../../lib/room/room";
import { useRoomDraft } from "../../../state/roomDraft";
import { AssignUser } from "./AssignUser";
import { RoomReadyChecklist, type Readiness } from "./RoomReadyChecklist";
import { noteText, setupSummary } from "./RoomSetupFlow";
import {
  assignNeed,
  assignOptions,
  audienceFrom,
  codecFor,
  consoleUsers,
  draftFacts,
  findHost,
  hostChoice,
  keepAudience,
  lastAudience,
  preselect,
  readyChecks,
  setupNotes,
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

describe("the checks: Remote Play and you in front, no users for players", () => {
  // PhantomPtr in front, User3 signed in, User1 and User2 signed out (after a restart).
  const users = consoleUsers(join([[ME, "PhantomPtr", true], [U3, "User3"]]), info, RP);

  it("ready with no extra users signed in, or none at all", () => {
    expect(readyChecks(users, true)).toEqual({ remotePlay: true, front: { kind: "ok", name: "PhantomPtr" }, left: 0 });
    expect(readyChecks(users, false)).toMatchObject({ remotePlay: false, left: 1 });
    // Only the host on the PS5: still ready (players pick Quick Play).
    const alone = consoleUsers(join([[ME, "PhantomPtr", true]]), { ...info, users: [info.users[0]] }, RP);
    expect(readyChecks(alone, true).left).toBe(0);
    expect(setupNotes({ unread: false, streaming: false, checks: readyChecks(alone, true) })).toEqual([]);
  });

  it("someone else in front: switch back before opening", () => {
    const away = consoleUsers(join([[ME, "PhantomPtr"], [U1, "User1", true]]), info, RP);
    const c = readyChecks(away, true);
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
  const html = (r: Readiness, streaming = false) =>
    renderToStaticMarkup(
      <MemoryRouter>
        <RoomReadyChecklist host="10.0.0.2" ready={r} streaming={streaming} />
      </MemoryRouter>,
    );
  beforeEach(() => installWindowStub());

  it("everything ready: two lines and the optional tip, nothing about users for players", () => {
    const out = html(ready(join([[ME, "PhantomPtr", true]], ME), { ...info, users: [info.users[0]] }));
    expect(out).toContain("Friends pick Add User › Play quickly on your PS5 when they join. You don&#x27;t need to make users for them.");
    expect(out).toMatch(/data-testid="room-setup-left">Ready</);
    for (const id of ["rp", "front"]) expect(out).toMatch(new RegExp(`data-testid="room-setup-check-${id}" data-ok="yes"`));
    expect(out).not.toContain("room-setup-check-users");
    expect(out).not.toContain("room-setup-check-signed");
    expect(out).toContain("You (PhantomPtr) are in front on the PS5.");
    expect(out).toContain("You play as PhantomPtr (Player 1).");
    expect(out).toContain("Optional: make a user per friend if you want their saves kept.");
    // The steps stay folded under Advanced.
    expect(out).toContain('data-testid="room-setup-users-howto-toggle"');
    expect(out).not.toContain('data-testid="room-setup-howto"');
  });

  it("someone else in front: who, and how to switch back", () => {
    const out = html(ready(join([[ME, "PhantomPtr"], [U1, "User1", true]], ME)));
    expect(out).toContain("User1 is in front on the PS5. Switch back to PhantomPtr:");
    expect(out).toContain('data-testid="room-setup-switch-howto"');
  });

  it("not chosen yet: the host picks their own user, preselected from Remote Play", () => {
    const out = html(ready(join([[ME, "PhantomPtr"], [U1, "User1", true]])));
    expect(out).toContain("You are Player 1. Which PS5 user are you?");
    expect(out).toMatch(/<option value="4096" selected="">PhantomPtr<\/option>/);
  });

  it("while the room is open: only who you play as", () => {
    const live = html(ready(join([[ME, "PhantomPtr", true]], ME)), true);
    expect(live).toContain("You play as PhantomPtr (Player 1).");
    expect(live).not.toContain("signed out");
  });

  it("couldn't read the users: said", () => {
    expect(html(ready(null))).toContain('data-testid="room-setup-unread"');
  });
});

describe("a player's card: giving a PS5 user (optional)", () => {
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
    expect(assignNeed(alex)).toEqual({ kind: "choose" });
    const out = renderToStaticMarkup(<AssignUser addr="a" guest={alex} guests={[bea, alex]} users={users} name="Alex" onDone={null} />);
    expect(out).toContain("Alex joined. Choose which PS5 user Alex plays as:");
    expect(out).toMatch(/<option value="12288" disabled="">User2 · playing: Bea<\/option>/);
    expect(out).toMatch(/<option value="20480" disabled="">User3 · sign it in on the PS5<\/option>/);
    expect(out).not.toContain(">PhantomPtr<");
  });

  it("a friend gets last time's user first, still to confirm", () => {
    const [kim] = guestsOf([{ id: 3, name: "Kim", player: 2, state: "picking_user", wait_profile: true, last_user: { id: U1, name: "User1" } }]);
    const o = assignOptions(users, [kim], kim);
    expect(preselect(o, kim)).toBe(U1);
    const out = renderToStaticMarkup(<AssignUser addr="a" guest={kim} guests={[kim]} users={users} name="Kim" onDone={() => {}} />);
    expect(out).toMatch(/<option value="8192" selected="">User1<\/option>/);
    expect(out).toContain('data-testid="pt-player-assign-ok"');
    // Taken by someone else now: nothing preselected.
    const [bea] = guestsOf([{ id: 1, name: "Bea", player: 3, state: "playing", plays_as: { id: U1, name: "User1" } }]);
    expect(preselect(assignOptions(users, [kim, bea], kim), kim)).toBeNull();
  });

  it("opened by the host: the list with Cancel, even with no free user", () => {
    const [bea, cy, alex] = guestsOf([
      { id: 1, name: "Bea", player: 2, state: "playing", plays_as: { id: U1, name: "User1" } },
      { id: 4, name: "Cy", player: 3, state: "playing", plays_as: { id: U2, name: "User2" } },
      { id: 2, name: "Alex", player: 4, state: "playing", pick: "playing", picked_user: { id: 9, name: null } },
    ]);
    const out = renderToStaticMarkup(<AssignUser addr="a" guest={alex} guests={[bea, cy, alex]} users={users} name="Alex" onDone={() => {}} />);
    expect(out).toContain('data-testid="pt-player-assign-cancel"');
    expect(out).not.toContain("No free user");
    expect(out).not.toContain("Alex joined.");
  });

  it("their user signed out mid-game: said in yellow; seated: who they play as", () => {
    const [bea] = guestsOf([{ id: 1, name: "Bea", player: 2, state: "playing", plays_as: { id: U1, name: "User1" }, user_gone: true }]);
    expect(assignNeed(bea)).toEqual({ kind: "signed_out", name: "User1" });
    const out = renderToStaticMarkup(<AssignUser addr="a" guest={bea} guests={[bea]} users={users} name="Bea" onDone={null} />);
    expect(out).toContain("User1 signed out on the PS5. Sign it in again there, or choose another user. Bea waits until then.");
    const [ok] = guestsOf([{ id: 1, name: "Bea", player: 2, state: "playing", plays_as: { id: U1, name: "User1" } }]);
    expect(renderToStaticMarkup(<AssignUser addr="a" guest={ok} guests={[ok]} users={users} name="Bea" onDone={null} />)).toBe("");
  });
});

describe("Create a Play Room on one screen", () => {
  beforeEach(() => {
    installWindowStub();
    useRoomDraft.getState().clear();
  });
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

  it("what will open, one button, the rest under Change", () => {
    const saved = readSavedRoom({ name: "Couch chaos", visibility: "private", size: 3 })!;
    const out = view({ saved });
    expect(out).toContain("Couch chaos");
    expect(out).toMatch(/data-testid="room-setup-summary">3 players · [^<]*Private</);
    expect(out).toMatch(/<button(?![^>]* disabled="")[^>]*data-testid="pt-start-invite"/);
    expect(out).toContain('aria-expanded="false" data-testid="room-setup-change"');
    expect(out).not.toContain('data-testid="room-create"');
    expect(out).not.toContain("room-setup-next");
    // Everything is there once Change is open, each thing once.
    const all = view({ saved, changeOpen: true });
    for (const id of ["room-create", "room-size", "room-setup-who", "room-local-mp-note"])
      expect(all.split(`data-testid="${id}"`).length, id).toBe(2);
  });

  it("a room that was Public says so before it opens again; not known yet, it can't be opened", () => {
    expect(view()).not.toContain('data-testid="room-setup-public"');
    const out = view({ saved: readSavedRoom({ visibility: "public", size: 4 }) });
    expect(out).toContain("Public");
    expect(out).toContain("Anyone can find it in Rooms");
    expect(view({ invites: undefined })).toMatch(/<button[^>]* disabled=""[^>]*data-testid="pt-start-invite"/);
  });

  it("no pairing: Set up Play is the button, not a greyed out Open", () => {
    const out = view({ paired: false, canStart: false });
    expect(out).toContain('data-testid="play-open-setup"');
    expect(out).not.toContain("pt-start-invite");
  });

  it("Remote Play running here: Stop first, saying a room open on it closes", () => {
    const out = view({ streamingHere: true, openRoom: { name: "Couch", people: 3 } });
    expect(out).toContain('data-stage="stop"');
    expect(out).toContain('data-testid="room-setup-stop-go"');
    expect(out).toContain('data-testid="room-setup-continue"');
    expect(out).toContain("Your room Couch is open with 3 people in it. Stopping closes it.");
    expect(out).not.toContain("pt-start-invite");
  });

  it("Player 1 is known from the pairing, and asked only when nothing says who it is", () => {
    const two = consoleUsers(join([[ME, "PhantomPtr"], [U1, "User1", true]]), info, RP);
    expect(hostChoice(two, RP, null)).toMatchObject({ known: { id: ME }, set: ME, ask: false });
    expect(hostChoice(two, RP, U1)).toMatchObject({ known: { id: U1 }, set: null, ask: false });
    expect(hostChoice(two, null, null)).toEqual({ known: null, set: null, ask: true });
    const one = consoleUsers(join([[U1, "User1", true]]), info, null);
    expect(hostChoice(one, null, null)).toMatchObject({ known: { id: U1 }, set: U1, ask: false });
    // The pairing's user is not signed in: never set for them.
    expect(hostChoice(consoleUsers(join([[U1, "User1", true], [U2, "User2"]]), info, RP), RP, null)).toMatchObject({ set: null, ask: true });
  });

  it("who will join sets this stream's video format and is kept for the next room", () => {
    expect(audienceFrom("h264")).toBe("any");
    expect(codecFor("any", "hdr")).toBe("h264");
    expect(codecFor("best", "h264")).toBe("auto");
    expect(lastAudience("auto")).toBe("best");
    keepAudience("any");
    expect(lastAudience("auto")).toBe("any");
    expect(draftFacts({ size: 4, visibility: "public", password: "abcd" }, null, 3)).toEqual({ size: 4, visibility: "public", password: true });
  });
});
