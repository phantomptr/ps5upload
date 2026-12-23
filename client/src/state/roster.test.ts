import { describe, expect, it } from "vitest";
import { useConnectionStore } from "./connection";
import {
  CONSOLE_NAME_MAX,
  addConsoleByAddress,
  consoleName,
  profileAccentForHost,
  addressChoiceNeeded,
  profileNameForAddr,
  profileNameForHost,
  reorderProfiles,
  selectConsoleByAddress,
  useRosterStore,
  type PS5Profile,
} from "./roster";

function profile(partial: Partial<PS5Profile> & { host: string }): PS5Profile {
  return {
    id: partial.id ?? `id-${partial.host}`,
    name: partial.name ?? "",
    host: partial.host,
  };
}

const roster: PS5Profile[] = [
  profile({ host: "192.168.1.10", name: "Living-room PS5" }),
  profile({ host: "192.168.1.20", name: "Bedroom Pro" }),
  profile({ host: "10.0.0.5", name: "" }), // named-less profile
];

describe("profileNameForHost / profileNameForAddr", () => {
  it("returns the friendly name for a known bare host", () => {
    expect(profileNameForHost("192.168.1.10", roster)).toBe("Living-room PS5");
    expect(profileNameForHost("192.168.1.20", roster)).toBe("Bedroom Pro");
  });

  it("strips the port off a transfer addr before matching", () => {
    // Queue items store `ip:9113` (transfer) or `ip:9114` (mgmt) — both
    // must resolve to the same console name.
    expect(profileNameForAddr("192.168.1.10:9113", roster)).toBe(
      "Living-room PS5",
    );
    expect(profileNameForAddr("192.168.1.20:9114", roster)).toBe("Bedroom Pro");
  });

  it("falls back to the bare host when no profile matches", () => {
    expect(profileNameForAddr("192.168.99.99:9113", roster)).toBe(
      "192.168.99.99",
    );
    expect(profileNameForHost("172.16.0.1", roster)).toBe("172.16.0.1");
  });

  it("falls back to the bare host when the matched profile has no name", () => {
    // 10.0.0.5 exists in the roster but with an empty name — show the IP,
    // never an empty chip.
    expect(profileNameForAddr("10.0.0.5:9113", roster)).toBe("10.0.0.5");
  });

  it("treats a whitespace-only name as unnamed", () => {
    const r = [profile({ host: "192.168.1.30", name: "   " })];
    expect(profileNameForAddr("192.168.1.30:9113", r)).toBe("192.168.1.30");
  });

  it("matches even when the profile host itself carries a port", () => {
    const r = [profile({ host: "192.168.1.40:9113", name: "Quirky" })];
    expect(profileNameForAddr("192.168.1.40:9114", r)).toBe("Quirky");
  });

  it("returns empty string for an empty addr (no crash)", () => {
    expect(profileNameForAddr("", roster)).toBe("");
  });

  it("returns the input host when roster is empty", () => {
    expect(profileNameForAddr("192.168.1.10:9113", [])).toBe("192.168.1.10");
  });
});

describe("reorderProfiles", () => {
  const abc = [
    profile({ host: "10.0.0.1", name: "A" }),
    profile({ host: "10.0.0.2", name: "B" }),
    profile({ host: "10.0.0.3", name: "C" }),
  ];
  const names = (list: PS5Profile[] | null) => list?.map((p) => p.name) ?? null;

  it("moves a console to a new position", () => {
    expect(names(reorderProfiles(abc, 2, 0))).toEqual(["C", "A", "B"]);
    expect(names(reorderProfiles(abc, 0, 2))).toEqual(["B", "C", "A"]);
  });

  it("returns null for a move that goes nowhere", () => {
    // Null, not a copy: the caller skips the state write, so a drag released
    // on the row it started from does not re-render or re-persist.
    expect(reorderProfiles(abc, 1, 1)).toBeNull();
  });

  it("returns null for out-of-range indices", () => {
    // A drag released outside the list must not relocate the row.
    expect(reorderProfiles(abc, -1, 0)).toBeNull();
    expect(reorderProfiles(abc, 0, 99)).toBeNull();
    expect(reorderProfiles(abc, 99, 0)).toBeNull();
  });

  it("does not mutate the input", () => {
    reorderProfiles(abc, 2, 0);
    expect(names(abc.slice())).toEqual(["A", "B", "C"]);
  });
});

describe("selectConsoleByAddress", () => {
  const reset = (profiles: PS5Profile[], active: string | null) =>
    useRosterStore.setState({ profiles, active_id: active });

  it("selects a console already in the roster instead of re-pointing the active one", () => {
    reset([profile({ id: "a", host: "192.168.0.5" }), profile({ id: "b", host: "192.168.0.6" })], "a");
    selectConsoleByAddress("192.168.0.6");
    const s = useRosterStore.getState();
    expect(s.active_id).toBe("b");
    expect(s.profiles.find((p) => p.id === "a")?.host).toBe("192.168.0.5");
  });

  it("re-points the active console at a new address", () => {
    reset([profile({ id: "a", host: "192.168.0.5" })], "a");
    selectConsoleByAddress(" 10.0.0.9 ");
    expect(useRosterStore.getState().profiles[0].host).toBe("10.0.0.9");
  });

  it("adds and selects a console on a fresh install", () => {
    reset([], null);
    selectConsoleByAddress("10.0.0.9");
    const s = useRosterStore.getState();
    expect(s.profiles).toHaveLength(1);
    expect(s.active_id).toBe(s.profiles[0].id);
    expect(s.profiles[0].host).toBe("10.0.0.9");
  });

  it("ignores an empty address", () => {
    reset([profile({ id: "a", host: "192.168.0.5" })], "a");
    selectConsoleByAddress("   ");
    expect(useRosterStore.getState().profiles[0].host).toBe("192.168.0.5");
  });
});

describe("an address the roster has not got", () => {
  const A = "192.168.50.10";
  const seen = (last_seen_at: number | null) =>
    useRosterStore.setState({
      profiles: [{ id: "a", name: "Living room", host: A, last_seen_at }],
      active_id: "a",
    });

  it("asks when the active console has been seen: it may be a second PS5", () => {
    seen(1_700_000_000);
    expect(addressChoiceNeeded("192.168.50.11")).toBe(true);
  });

  it("does not ask for a console in the roster, whatever way it is written", () => {
    seen(1_700_000_000);
    expect(addressChoiceNeeded(A)).toBe(false);
    expect(addressChoiceNeeded(`${A}:9021`)).toBe(false);
    expect(addressChoiceNeeded(`http://${A}/`)).toBe(false);
  });

  it("just corrects a console that never answered: a typo has nothing to lose", () => {
    seen(null);
    expect(addressChoiceNeeded("192.168.50.11")).toBe(false);
  });

  it("adding keeps the first console in the roster", () => {
    seen(1_700_000_000);
    addConsoleByAddress("192.168.50.11:9021");
    const { profiles, active_id } = useRosterStore.getState();
    expect(profiles.map((p) => p.host)).toEqual([A, "192.168.50.11"]);
    expect(profiles.find((p) => p.id === active_id)?.host).toBe("192.168.50.11");
  });

  it("selecting cleans the address first: a pasted URL never becomes a console called http", () => {
    useRosterStore.setState({ profiles: [], active_id: null });
    selectConsoleByAddress("http://192.168.50.12/");
    expect(useRosterStore.getState().profiles.map((p) => p.host)).toEqual(["192.168.50.12"]);
  });
});

describe("the engine's saved console state follows the roster", () => {
  it("forgets a console when it is removed or moves to a new IP", async () => {
    const calls: { url: string; body: string }[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), body: String(init?.body ?? "") });
      return new Response("{}");
    }) as typeof fetch;
    try {
      useRosterStore.setState({ profiles: [], active_id: null });
      calls.length = 0;
      const a = useRosterStore.getState().add({ name: "Pro", host: "192.168.1.10" });
      useRosterStore.getState().add({ name: "Phat", host: "192.168.1.20" });
      const forgets = () => calls.filter((c) => c.url.endsWith("/api/console-snapshots/forget"));
      // Adding says nothing: what this roster lacks may be another client's console.
      expect(forgets()).toHaveLength(0);
      useRosterStore.getState().remove(a);
      await Promise.resolve();
      expect(JSON.parse(forgets().pop()!.body)).toEqual({ hosts: ["192.168.1.10"] });
      // A rename changes no host: nothing is sent.
      const before = forgets().length;
      const id = useRosterStore.getState().profiles[0].id;
      useRosterStore.getState().rename(id, "Old Phat");
      await Promise.resolve();
      expect(forgets().length).toBe(before);
      // The last console removed is forgotten too.
      useRosterStore.getState().remove(id);
      await Promise.resolve();
      expect(JSON.parse(forgets().pop()!.body)).toEqual({ hosts: ["192.168.1.20"] });
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("removing the last console", () => {
  it("leaves no console selected, so it is not polled or added back at the next launch", () => {
    useRosterStore.setState({ profiles: [], active_id: null });
    const id = useRosterStore.getState().add({ name: "Only", host: "192.168.1.30" });
    useRosterStore.getState().setActive(id);
    expect(useConnectionStore.getState().host).toBe("192.168.1.30");
    useRosterStore.getState().remove(id);
    expect(useRosterStore.getState().profiles).toEqual([]);
    expect(useConnectionStore.getState().host).toBe("");
  });
});

describe("renaming a console (#1061)", () => {
  const seed = () =>
    useRosterStore.setState({
      profiles: [
        { id: "a", name: "Living room", host: "192.168.1.10" },
        { id: "b", name: "Office", host: "192.168.1.20" },
        { id: "c", name: "Bedroom", host: "192.168.1.30" },
      ],
      active_id: "b",
    });
  const names = () => useRosterStore.getState().profiles.map((p) => p.name);

  it("trims, and keeps the order and the selected console", () => {
    seed();
    useRosterStore.getState().rename("c", "   Kids' room  ");
    expect(names()).toEqual(["Living room", "Office", "Kids' room"]);
    expect(useRosterStore.getState().profiles.map((p) => p.id)).toEqual(["a", "b", "c"]);
    expect(useRosterStore.getState().active_id).toBe("b");
  });

  it("an empty name brings back the default one", () => {
    seed();
    useRosterStore.getState().rename("a", "   ");
    expect(names()[0]).toBe("PS5 (192.168.1.10)");
  });

  it("a long name is cut, never in the middle of a character", () => {
    expect(consoleName("x".repeat(200), "h")).toHaveLength(CONSOLE_NAME_MAX);
    const emoji = "\u{1F3AE}".repeat(CONSOLE_NAME_MAX + 5);
    expect(Array.from(consoleName(emoji, "h"))).toHaveLength(CONSOLE_NAME_MAX);
    expect(consoleName(" a ", "h")).toBe("a");
  });

  it("the same name, or an unknown console, changes nothing", () => {
    seed();
    const before = useRosterStore.getState().profiles;
    useRosterStore.getState().rename("a", " Living room ");
    useRosterStore.getState().rename("nope", "Other");
    expect(useRosterStore.getState().profiles).toBe(before);
  });

  it("names shown elsewhere follow the new one", () => {
    seed();
    useRosterStore.getState().rename("b", "Study");
    expect(profileNameForAddr("192.168.1.20:9113", useRosterStore.getState().profiles)).toBe("Study");
  });
});

describe("a console's colour", () => {
  const list = ["a", "b", "c", "d"].map((id, i) => profile({ id: `console-${id}`, host: `192.168.1.${10 + i}` }));
  const colours = (l: PS5Profile[]) => Object.fromEntries(l.map((p) => [p.id, profileAccentForHost(p.host, l)]));
  it("stays with it when the order changes, or its address does", () => {
    const before = colours(list);
    expect(colours([...list].reverse())).toEqual(before);
    const moved = list.map((p) => (p.id === "console-b" ? { ...p, host: "10.0.0.9" } : p));
    expect(colours(moved)).toEqual(before);
  });
  it("is nobody else's", () => {
    expect(new Set(Object.values(colours(list))).size).toBe(4);
    expect(profileAccentForHost("10.9.9.9", list)).toBeNull();
  });
});
