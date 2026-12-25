import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../state/engine", async (orig) => ({
  ...(await orig<typeof import("../../state/engine")>()),
  getEngineUrl: () => "http://engine",
}));

const { addAutomation, listAutomations, moveAutomations, runAutomation, thisZone } = await import("../../api/automations");
const { consoleOptions, draftOf, inputOf, resultText, weekdays } = await import("./AutomationsSettings");

const tr = ((_key: string, _vars?: unknown, fallback?: string) => fallback ?? "") as Parameters<typeof resultText>[1];

afterEach(() => vi.unstubAllGlobals());

describe("Settings › Automations", () => {
  it("wakes first and rests last, whatever was ticked when", () => {
    const d = { ...draftOf(null, "10.0.0.2"), rest: true, install: true, folder: " /games/new ", queue: true };
    const input = inputOf(d, "Europe/Berlin");
    expect(input.steps).toEqual([
      { do: "wake" },
      { do: "install_folder", path: "/games/new" },
      { do: "run_queue" },
      { do: "back_up_saves" },
      { do: "rest" },
    ]);
    expect(input).toMatchObject({ console: "10.0.0.2", when: { time: "02:00", days: [], zone: "Europe/Berlin" } });
  });

  it("opens one as it was saved, and all seven days are every day", () => {
    const a = {
      id: "a", name: "Night", enabled: true, console: "10.0.0.3", runs: [], next_unix: null, running: false,
      when: { time: "03:30", days: [6, 0], zone: "Asia/Tokyo" },
      steps: [{ do: "install_folder" as const, path: "/x" }],
    };
    const d = draftOf(a, "10.0.0.2");
    expect(d).toMatchObject({ console: "10.0.0.3", time: "03:30", install: true, folder: "/x", wake: false, backup: false, rest: false });
    expect(inputOf(d, a.when.zone).when?.days).toEqual([0, 6]);
    expect(inputOf({ ...d, days: [6, 5, 4, 3, 2, 1, 0] }, "UTC").when?.days).toEqual([]);
  });

  it("keeps a one-day automation on its day, unless weekdays are picked", () => {
    const a = {
      id: "a", name: "", enabled: true, console: "10.0.0.3", runs: [], next_unix: null, running: false,
      when: { time: "03:30", days: [], date: "2026-12-31", zone: "UTC" },
      steps: [{ do: "rest" as const }],
    };
    const d = draftOf(a, "");
    expect(inputOf(d, "UTC").when).toEqual(a.when);
    expect(inputOf({ ...d, days: [1] }, "UTC").when).toEqual({ time: "03:30", days: [1], zone: "UTC" });
    expect(inputOf({ ...d, date: undefined }, "UTC").when).toEqual({ time: "03:30", days: [], zone: "UTC" });
  });

  it("names the days Sunday first, in the app's language", () => {
    expect(weekdays("en")).toEqual(["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]);
    expect(weekdays("de")[1]).toMatch(/^Mo/);
    expect(thisZone()).toBeTruthy();
  });

  it("has words for every way a step ends, and shows an unknown one's own", () => {
    for (const code of ["awake", "no_wake", "installed", "some_failed", "backup", "resting", "game_open", "friends_playing", "busy", "left_awake"])
      expect(resultText({ step: "x", ok: true, code, detail: "2" }, tr), code).not.toBe(code);
    expect(resultText({ step: "x", ok: false, code: "new_code", detail: "why" }, tr)).toBe("why");
  });

  it("goes along when its PS5 moves, and leaves another PS5's alone", async () => {
    const fetcher = vi.fn().mockImplementation(async () =>
      new Response(JSON.stringify({ automations: [{ id: "a", console: "10.0.0.2" }, { id: "b", console: "10.0.0.3" }] })));
    vi.stubGlobal("fetch", fetcher);
    expect(await moveAutomations("10.0.0.2:9113", "10.0.0.9")).toBe(1);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[1][0]).toBe("http://engine/api/automations/a");
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({ console: "10.0.0.9", same_ps5: true });
    fetcher.mockImplementation(async () => new Response("", { status: 404 }));
    expect(await moveAutomations("10.0.0.2", "10.0.0.9")).toBe(0);
  });

  it("shows the PS5 it is for even when that one is not on the list", () => {
    const profiles = [{ host: "10.0.0.2", name: "Pro" }];
    expect(consoleOptions(profiles, "10.0.0.2")).toEqual([{ value: "10.0.0.2", label: "Pro" }]);
    expect(consoleOptions(profiles, "10.0.0.7")).toEqual([
      { value: "10.0.0.7", label: "10.0.0.7" },
      { value: "10.0.0.2", label: "Pro" },
    ]);
  });

  it("talks to the engine", async () => {
    const fetcher = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ automations: [{ id: "a" }] })));
    vi.stubGlobal("fetch", fetcher);
    expect(await listAutomations()).toEqual([{ id: "a" }]);
    await runAutomation("a b");
    expect(fetcher.mock.calls[1][0]).toBe("http://engine/api/automations/a%20b/run");
    fetcher.mockImplementation(async () => new Response(JSON.stringify({ error: "no", code: "folder" }), { status: 400 }));
    await expect(addAutomation({})).rejects.toMatchObject({ code: "folder" });
  });
});
