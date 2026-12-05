import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type { FakelibLists } from "../../api/fakelibOff";
import { GameLibsCrashHint, gameLibsChoices, gameLibsLabel, gameLibsState } from "./gameLibraries";

const tr = ((_key: string, _vars: unknown, fallback: string) => fallback) as Parameters<typeof gameLibsLabel>[1];
const lists = (p: Partial<FakelibLists> = {}): FakelibLists => ({ off: [], on: [], seen: [], crashed: [], ...p });

describe("the game page's game libraries switch (#1064)", () => {
  it("is hidden for a game with no fakelib folder that the helper never saw", () => {
    expect(gameLibsState(lists(), "PPSA38500", false)).toBeUndefined();
  });

  it("shows for a game with a folder, one the helper saw, or one with a setting", () => {
    expect(gameLibsState(lists(), "PPSA38500", true)).toEqual({ choice: "default", crashed: false });
    expect(gameLibsState(lists({ seen: ["PPSA38500"] }), "ppsa38500", false)).toEqual({
      choice: "default",
      crashed: false,
    });
    expect(gameLibsState(lists({ off: ["PPSA38500"] }), "PPSA38500", false)?.choice).toBe("off");
    expect(gameLibsState(lists({ on: ["PPSA38500"] }), "PPSA38500", false)?.choice).toBe("on");
  });

  it("says the setting it is on now", () => {
    expect(gameLibsLabel("default", tr)).toBe("Game libraries: used (default)");
    expect(gameLibsLabel("off", tr)).toBe("Game libraries: off for this game");
    expect(gameLibsLabel("on", tr)).toBe("Game libraries: on for this game");
    expect(gameLibsChoices(tr).map((c) => c.value)).toEqual(["default", "off", "on"]);
  });

  it("suggests turning them off after a crash, unless they are off already", () => {
    expect(gameLibsState(lists({ seen: ["PPSA38500"], crashed: ["PPSA38500"] }), "PPSA38500", true)).toEqual({
      choice: "default",
      crashed: true,
    });
    expect(gameLibsState(lists({ on: ["PPSA38500"], crashed: ["PPSA38500"] }), "PPSA38500", true)?.crashed).toBe(true);
    expect(gameLibsState(lists({ off: ["PPSA38500"], crashed: ["PPSA38500"] }), "PPSA38500", true)?.crashed).toBe(false);
    expect(gameLibsState(lists({ crashed: ["CUSA00900"] }), "PPSA38500", true)?.crashed).toBe(false);
  });

  it("words the suggestion with a one-tap turn off", () => {
    const html = renderToStaticMarkup(<GameLibsCrashHint busy={false} disabled={false} onTurnOff={vi.fn()} />);
    expect(html).toContain("This game crashed last time with its game libraries in place. Try it with them off.");
    expect(html).toContain("Turn off for this game");
    expect(html).toContain('data-testid="game-libs-crash-turn-off"');
  });
});
