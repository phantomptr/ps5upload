import { afterEach, describe, expect, it, vi } from "vitest";

import { readSavedRoom } from "../../lib/room/room";
import { useRoomDraft } from "../../state/roomDraft";
import { createBody } from "./PlayRoom/CreateRoom";
import { readFor } from "./PlayTogetherStart";
import { clearPendingRoom, joinApi, setPendingRoom } from "./playTogetherState";

// "Create a Play Room" on one console must never reach another console's room: the choices
// handed to the open, the draft, and the saved room the form starts from are each console's own.

describe("Create a Play Room's choices go to their own console only", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    clearPendingRoom();
    useRoomDraft.setState({ host: "", draft: {}, drafts: {} });
  });
  const opens = () => {
    const sent: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        sent.push(JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>);
        return new Response(JSON.stringify({ open: true, playing: true }), { status: 200 });
      }),
    );
    return sent;
  };

  it("a room on another console opens without them; the console's own takes them once", async () => {
    const sent = opens();
    setPendingRoom("10.0.0.2", { name: "Couch", password: "secret1", visibility: "public", public_ok: true });
    await joinApi.open("10.0.0.3");
    expect(sent[0].room).toBeUndefined();
    await joinApi.open("10.0.0.2");
    expect(sent[1].room).toMatchObject({ name: "Couch", password: "secret1", public_ok: true });
    await joinApi.open("10.0.0.2");
    expect(sent[2].room).toBeUndefined();
  });

  it("a start that failed or was left hands nothing to the next open", async () => {
    const sent = opens();
    setPendingRoom("10.0.0.2", { password: "secret1", visibility: "public", public_ok: true });
    clearPendingRoom();
    await joinApi.open("10.0.0.2");
    expect(sent[0].room).toBeUndefined();
  });

  it("each console has its own draft, and an open forgets only that console's", async () => {
    opens();
    useRoomDraft.getState().use("10.0.0.2");
    useRoomDraft.getState().set({ name: "Couch", password: "secret1" });
    useRoomDraft.getState().use("10.0.0.3");
    expect(useRoomDraft.getState().draft).toEqual({});
    useRoomDraft.getState().set({ size: 2 });
    setPendingRoom("10.0.0.2", { name: "Couch", password: "secret1" });
    await joinApi.open("10.0.0.2");
    expect(useRoomDraft.getState().draft).toEqual({ size: 2 });
    useRoomDraft.getState().use("10.0.0.2");
    expect(useRoomDraft.getState().draft).toEqual({});
  });
});

describe("the form starts from its own console's saved room", () => {
  const got = { host: "10.0.0.2", invites: "anywhere" as const, savedSize: 3, saved: null };
  const nothing = { invites: undefined, savedSize: 4, saved: null };
  it("another console, or a read that failed, starts from nothing", () => {
    expect(readFor(got, "10.0.0.2")).toBe(got);
    expect(readFor(got, "10.0.0.3")).toEqual(nothing);
    expect(readFor(null, "10.0.0.2")).toEqual(nothing);
    expect(readFor(got, null)).toEqual(nothing);
  });
});

describe("a first listed room's language and region", () => {
  const own = { lang: "fr", region: "eu-west" as const };
  it("come from this device when the room opens, not from the draft", () => {
    const fresh = readSavedRoom({ name_default: "A's room", player_default: "A" });
    expect(createBody({ visibility: "friends" }, fresh, own)).toEqual({ visibility: "friends", lang: "fr", region: "eu-west" });
    // What the host picked, or what the engine keeps, stays.
    expect(createBody({ visibility: "friends", lang: "de", region: null }, fresh, own)).toEqual({ visibility: "friends", lang: "de", region: null });
    const kept = readSavedRoom({ visibility: "friends", lang: "ja", region: "asia-east" });
    expect(createBody({ visibility: "public" }, kept, own)).toEqual({ visibility: "public", public_ok: true });
    // Private, or who can see it left alone: nothing added.
    expect(createBody({ visibility: "private" }, fresh, own)).toEqual({ visibility: "private" });
    expect(createBody({ size: 2 }, fresh, own)).toEqual({ size: 2 });
  });
});
