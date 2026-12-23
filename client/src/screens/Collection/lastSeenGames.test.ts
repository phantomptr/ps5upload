import { describe, expect, it } from "vitest";

import { bareGame, lastSeenOn } from "./lastSeenGames";

const games = [
  { title_id: "PPSA01234", title: "Astro Bot", hosts: ["192.168.1.100", "192.168.1.99"] },
  { title_id: "CUSA00900", title: "", hosts: ["192.168.1.99"] },
  { title_id: "NPXS40000", title: "Settings", hosts: ["192.168.1.100"] },
];

describe("the games a PS5 had when it was last seen", () => {
  it("are the selected console's, and every console's while none is selected", () => {
    expect(lastSeenOn(games, "192.168.1.100").map((g) => [g.title_id, g.on])).toEqual([
      ["PPSA01234", ["192.168.1.100"]],
    ]);
    expect(lastSeenOn(games, "").map((g) => g.title_id)).toEqual(["PPSA01234", "CUSA00900"]);
    expect(lastSeenOn(games, "192.168.1.50")).toEqual([]);
  });

  it("have a name to show even when nobody knew it, and no copy to act on", () => {
    expect(bareGame("CUSA00900", "")).toMatchObject({ title: "CUSA00900", platform: "PS4", locations: [], copies: 0 });
  });
});
