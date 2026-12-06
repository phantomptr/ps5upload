import { afterEach, describe, expect, it, vi } from "vitest";

import { backToRooms } from "./JoinFlow";

function page(href: string, referrer: string, historyLength: number) {
  const back = vi.fn();
  const assign = vi.fn();
  vi.stubGlobal("window", { location: { href, assign }, history: { length: historyLength, back } });
  vi.stubGlobal("document", { referrer });
  return { back, assign };
}

describe("join page: Cancel on a room", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("goes back in the browser when the guest came from the Rooms list", () => {
    const p = page("https://site.example/join/#r=abc", "https://site.example/rooms/", 3);
    backToRooms();
    expect(p.back).toHaveBeenCalled();
    expect(p.assign).not.toHaveBeenCalled();
  });

  it("opens the Rooms list when the page was opened some other way", () => {
    const p = page("https://site.example/join/#r=abc", "", 1);
    backToRooms();
    expect(p.assign).toHaveBeenCalledWith("https://site.example/rooms/");
    expect(p.back).not.toHaveBeenCalled();
  });
});
