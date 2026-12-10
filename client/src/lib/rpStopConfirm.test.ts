import { beforeEach, describe, expect, it, vi } from "vitest";

const read = vi.fn();
vi.mock("../screens/Play/playTogetherState", () => ({
  joinApi: { read: (host: string) => read(host) },
  friendsIn: (s: { guests: { status: string }[] }) =>
    s.guests.filter((g) => g.status !== "left" && g.status !== "asking"),
}));

import { friendsConfirmed, friendsRecentlyConfirmed } from "./friendsGuard";
import { askBeforeStop } from "./rpStopConfirm";

const room = (...statuses: string[]) => ({ guests: statuses.map((status) => ({ status })) });

describe("the question before a Stop of Play", () => {
  beforeEach(() => {
    read.mockReset();
    friendsConfirmed(-1); // nothing confirmed
  });

  it("stops without a question when nobody is in the room", async () => {
    read.mockResolvedValue(room("left", "asking"));
    const ask = vi.fn();
    expect(await askBeforeStop("10.0.0.2", ask)).toBe(true);
    expect(ask).not.toHaveBeenCalled();
    expect(friendsRecentlyConfirmed()).toBe(false);
  });

  it("asks with the number of friends, and a yes goes with the stop (confirm_friends)", async () => {
    read.mockResolvedValue(room("playing", "playing", "left"));
    const ask = vi.fn().mockResolvedValue(true);
    expect(await askBeforeStop("10.0.0.2", ask)).toBe(true);
    expect(ask).toHaveBeenCalledWith(2);
    // What the Remote Play socket's stop reads to add `confirm_friends`.
    expect(friendsRecentlyConfirmed()).toBe(true);
  });

  it("stops nothing and confirms nothing on a no", async () => {
    read.mockResolvedValue(room("playing"));
    expect(await askBeforeStop("10.0.0.2", async () => false)).toBe(false);
    expect(friendsRecentlyConfirmed()).toBe(false);
  });

  it("a Stop that always asks (the TV's) asks with 0 friends, and confirms nothing for them", async () => {
    read.mockResolvedValue(room());
    const ask = vi.fn().mockResolvedValue(true);
    expect(await askBeforeStop("10.0.0.2", ask, true)).toBe(true);
    expect(ask).toHaveBeenCalledWith(0);
    expect(friendsRecentlyConfirmed()).toBe(false);
  });

  it("still stops when the room can't be read", async () => {
    read.mockRejectedValue(new Error("offline"));
    const ask = vi.fn();
    expect(await askBeforeStop("10.0.0.2", ask)).toBe(true);
    expect(ask).not.toHaveBeenCalled();
  });
});
