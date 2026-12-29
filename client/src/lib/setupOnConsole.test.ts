// What the app writes on the consoles it talks to (syncWith, withdraw, the settings backup), against
// consoles in memory. All keys and addresses are made up.
import { beforeEach, describe, expect, it, vi } from "vitest";

type Doc = Record<string, unknown>;
const box = vi.hoisted(() => ({
  docs: new Map<string, { rev: number; doc: Record<string, unknown> | null }>(),
  /** Each console's own key; none: it can't be read. */
  keys: new Map<string, string>(),
  /** An engine from before the route that reads the key. */
  oldEngine: false,
  /** The console that doesn't answer. */
  silent: "",
  beforePut: null as null | ((name: string) => Promise<void>),
}));

vi.mock("../api/mesh", () => ({
  meshDocGet: async (host: string, name: string) => {
    if (host === box.silent) throw new Error("no answer");
    const d = box.docs.get(`${host}/${name}`) ?? { rev: 0, doc: null };
    return { supported: true, rev: d.rev, doc: structuredClone(d.doc) };
  },
  meshDocPut: async (host: string, name: string, base: number, doc: Doc) => {
    if (host === box.silent) throw new Error("no answer");
    await box.beforePut?.(name);
    const k = `${host}/${name}`;
    const cur = box.docs.get(k) ?? { rev: 0, doc: null };
    if (cur.rev !== base) return { supported: true, saved: false, rev: cur.rev, doc: structuredClone(cur.doc) };
    box.docs.set(k, { rev: base + 1, doc: structuredClone(doc) });
    return { supported: true, saved: true, rev: base + 1 };
  },
}));

vi.mock("../api/ava1", () => ({
  askConsoleIdentity: async (host: string) => {
    if (box.oldEngine) return "no-route";
    const key = host === box.silent ? undefined : box.keys.get(host);
    return key ? { key, name: "PS5" } : null;
  },
}));

// One storage per device; the active one is what the code under test sees.
let disk = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => disk.get(k) ?? null,
  setItem: (k: string, v: string) => void disk.set(k, String(v)),
  removeItem: (k: string) => void disk.delete(k),
  key: (i: number) => [...disk.keys()][i] ?? null,
  get length() {
    return disk.size;
  },
});
if (typeof window === "undefined")
  vi.stubGlobal("window", {
    localStorage,
    location: { origin: "http://127.0.0.1:19113", pathname: "/", search: "", hash: "", href: "http://127.0.0.1:19113/" },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  });

const { consoleKey, fieldKey, forHost, leaveConsole, mayKeep, startMeshShare, syncId, syncWith, withdraw } = await import("./meshShare");
const { useConsoleSetupStore } = await import("./consoleSetup");
const { askWhoAgain, isSetupConsole } = await import("./setupConsole");
const { buildBackupBundle, buildBundle, listConsoleBackups, removeConsoleBackup, saveConsoleBackup } = await import("./settingsBackup");
const { useRosterStore } = await import("../state/roster");
type P = ReturnType<typeof useRosterStore.getState>["profiles"][number];

const FRIENDS = "100.64.0.1";
const MINE = "192.0.2.10";
const FAMILY = "192.0.2.11";
const OVERWRITE = "ps5upload.always_overwrite";
const SECRETS = ["FAKE-WAKE", "FAKE-REGIST", "FAKE-RPKEY", "FAKE-ACCOUNT", "private note"];

const family = {
  id: "m2",
  name: "Family",
  host: FAMILY,
  notes: "private note",
  wake_credential: "FAKE-WAKE",
  wake_regist_key: "FAKE-REGIST",
  wake_rp_key: "FAKE-RPKEY",
  rp_users: [{ account_id: "FAKE-ACCOUNT", name: "x", wake_regist_key: "FAKE-REGIST", wake_rp_key: "FAKE-RPKEY" }],
};

/** One device: its own storage and console list. */
function device(profiles: Partial<P>[], settings: Record<string, string> = {}) {
  const store = new Map(Object.entries(settings));
  let list = profiles as P[];
  const as = async <T>(f: () => Promise<T> | T): Promise<T> => {
    disk = store;
    useRosterStore.setState({ profiles: list, active_id: null });
    const kept = JSON.parse(store.get("kept") ?? "[]") as string[];
    useConsoleSetupStore.setState({ on: kept, leaving: [] });
    const r = await f();
    list = useRosterStore.getState().profiles;
    return r;
  };
  return {
    keepOn: (...hosts: string[]) => void store.set("kept", JSON.stringify(hosts)),
    sync: (host: string) => as(() => syncWith(host)),
    withdraw: (host: string) => as(() => withdraw(host)),
    leave: (host: string) => as(() => leaveConsole(host)),
    as,
    id: () => as(() => syncId()),
    backUp: (host: string) =>
      as(async () => {
        disk.set("ps5upload.roster.v1", JSON.stringify({ profiles: list }));
        return saveConsoleBackup(host, syncId(), "Mac", buildBackupBundle());
      }),
    drop: (host: string) => void (list = list.filter((p) => p.host !== host)),
    set: (k: string, v: string) => void store.set(k, v),
    setting: (k: string) => store.get(k) ?? null,
    hosts: () => list.map((p) => p.host).sort(),
    get: (host: string) => list.find((p) => p.host === host),
  };
}

/** Everything the consoles hold, as text. */
const onConsoles = () => JSON.stringify([...box.docs.entries()]);
const state = (host: string) => (box.docs.get(`${host}/state`)?.doc as { m: Record<string, { v: unknown }> } | undefined)?.m ?? {};

beforeEach(() => {
  box.docs.clear();
  box.keys.clear();
  box.oldEngine = false;
  box.silent = "";
  box.beforePut = null;
});

describe("a console the set-up is not kept on", () => {
  // The choice went by the address: a friend's PS5 with the same address as mine got my set-up once
  // I had confirmed that it is another one. And what was to be taken out of mine was taken out of theirs.
  it("is another PS5 at the address of mine", async () => {
    const theirs = device([{ id: "f1", name: "PS5", host: MINE }], { [OVERWRITE]: "false" });
    theirs.keepOn(MINE);
    await theirs.sync(MINE);
    const before = onConsoles();
    const me = device([{ id: "m1", name: "Mine", host: MINE }, family], { [OVERWRITE]: "true" });
    me.keepOn(MINE);
    await me.as(async () => {
      useConsoleSetupStore.setState({ on: [MINE], leaving: [] });
      useConsoleSetupStore.getState().another(MINE);
      expect(useConsoleSetupStore.getState()).toMatchObject({ on: [], leaving: [] });
      expect(await syncWith(MINE)).toEqual([]);
    });
    expect(onConsoles()).toBe(before);
    expect(me.setting(OVERWRITE)).toBe("true");
    // Something was still to be taken out of my own one.
    await me.as(() => {
      useConsoleSetupStore.setState({ on: [], leaving: [MINE] });
      useConsoleSetupStore.getState().another(MINE);
      expect(useConsoleSetupStore.getState().leaving).toEqual([]);
    });
  });

  it("is noticed by its own key, also when it was confirmed on another device", async () => {
    const me = device([{ id: "m1", name: "Mine", host: MINE }, family]);
    await me.as(async () => {
      const setup = useConsoleSetupStore;
      setup.setState({ on: [], leaving: [], ids: {} });
      setup.getState().set(MINE, true);
      box.keys.set(MINE, "aa");
      askWhoAgain();
      expect(await isSetupConsole(MINE)).toBe(true);
      expect(setup.getState().ids).toEqual({ [MINE]: "aa" });
      // It can't be asked: nothing for now, and the choice stays.
      box.keys.clear();
      askWhoAgain();
      expect(await isSetupConsole(MINE)).toBe(false);
      expect(setup.getState().on).toEqual([MINE]);
      // Another one is there.
      box.keys.set(MINE, "bb");
      expect(await isSetupConsole(MINE)).toBe(false);
      expect(setup.getState()).toMatchObject({ on: [], leaving: [], ids: {} });
      // Switched on for that one as well: it is the one from now on.
      setup.getState().set(MINE, true);
      expect(await isSetupConsole(MINE)).toBe(true);
      expect(setup.getState().ids).toEqual({ [MINE]: "bb" });
      // What is to be taken out of it is not taken out of the next one.
      setup.getState().set(MINE, false);
      box.keys.set(MINE, "cc");
      askWhoAgain();
      expect(await isSetupConsole(MINE)).toBe(false);
      expect(setup.getState().leaving).toEqual([]);
    });
  });

  it("gets nothing and gives nothing", async () => {
    const me = device([{ id: "m1", name: "Friend's", host: FRIENDS }, family], { [OVERWRITE]: "true" });
    expect(await me.sync(FRIENDS)).toEqual([]);
    expect(box.docs.size).toBe(0);
    // What the friend's own devices keep there does not come here.
    const friend = device([{ id: "f1", name: "PS5", host: FRIENDS }, { id: "f2", name: "Other", host: "192.0.2.50" }], {
      [OVERWRITE]: "false",
    });
    friend.keepOn(FRIENDS);
    await friend.sync(FRIENDS);
    await me.sync(FRIENDS);
    expect(me.hosts()).toEqual([FRIENDS, FAMILY].sort());
    expect(me.setting(OVERWRITE)).toBe("true");
  });

  it("keeps nothing once the last of two devices that shared it switches it off", async () => {
    const mac = device([{ id: "a", name: "Mine", host: MINE }], { [OVERWRITE]: "true" });
    const phone = device([{ id: "b", name: "Mine", host: MINE }]);
    mac.keepOn(MINE);
    phone.keepOn(MINE);
    await mac.sync(MINE);
    await phone.sync(MINE);
    // The Mac leaves; the phone, which has the Mac's entries, writes them back.
    mac.keepOn();
    await mac.leave(MINE);
    expect(state(MINE)).toEqual({});
    await phone.sync(MINE);
    expect(Object.keys(state(MINE)).length).toBeGreaterThan(0);
    phone.keepOn();
    await phone.leave(MINE);
    expect(state(MINE)).toEqual({});
  });

  it("takes a copy back that was being written while it was switched off", async () => {
    const me = device([{ id: "a", name: "Mine", host: MINE }]);
    const id = await me.id();
    box.beforePut = async (name) => {
      if (!name.startsWith("backup-")) return;
      box.beforePut = null;
      await removeConsoleBackup(MINE, id);
    };
    expect(await me.backUp(MINE)).toBe(false);
    expect(box.docs.get(`${MINE}/backup-01`)?.doc).toEqual({ app: "", local_storage: {} });
  });

  it("gives the set-up back when it is removed from the list, or says that it stayed", async () => {
    const me = device([{ id: "a", name: "Mine", host: MINE }, { id: "b", name: "Den", host: FAMILY }]);
    me.keepOn(MINE, FAMILY);
    await me.sync(MINE);
    await me.sync(FAMILY);
    box.keys.set(MINE, "aa");
    box.keys.set(FAMILY, "bb");
    const stayed: string[] = [];
    await me.as(async () => {
      const stop = startMeshShare(() => {}, (name) => stayed.push(name));
      box.silent = FAMILY;
      useRosterStore.setState({ profiles: [] });
      await vi.waitFor(() => expect(stayed).toEqual(["Den"]));
      stop();
      expect(useConsoleSetupStore.getState()).toMatchObject({ on: [], leaving: [FAMILY] });
      // It answers again: out of there too.
      box.silent = "";
      expect(await leaveConsole(FAMILY)).toBe(true);
      expect(useConsoleSetupStore.getState().leaving).toEqual([]);
    });
    expect(state(MINE)).toEqual({});
    expect(state(FAMILY)).toEqual({});
  });

  it("leaves another PS5's set-up alone when its address is removed from the list", async () => {
    const theirs = device([{ id: "f1", name: "PS5", host: MINE }], { [OVERWRITE]: "false" });
    theirs.keepOn(MINE);
    await theirs.sync(MINE);
    const before = onConsoles();
    const me = device([{ id: "a", name: "Mine", host: MINE }]);
    const stayed: string[] = [];
    await me.as(async () => {
      box.keys.set(MINE, "theirs");
      askWhoAgain();
      useConsoleSetupStore.setState({ on: [MINE], leaving: [], ids: { [MINE]: "mine" } });
      const stop = startMeshShare(() => {}, (name) => stayed.push(name));
      useRosterStore.setState({ profiles: [] });
      await vi.waitFor(() => expect(useConsoleSetupStore.getState().ids).toEqual({}));
      // Time for a write that must not come.
      await new Promise((r) => setTimeout(r, 50));
      stop();
      expect(useConsoleSetupStore.getState()).toMatchObject({ on: [], leaving: [] });
    });
    expect(onConsoles()).toBe(before);
    expect(stayed).toEqual([]);
  });

  it("is not written by its address alone when its key can't be read the first time", async () => {
    const me = device([{ id: "a", name: "Mine", host: MINE }]);
    await me.as(async () => {
      useConsoleSetupStore.setState({ on: [MINE], leaving: [], ids: {} });
      askWhoAgain();
      expect(await isSetupConsole(MINE)).toBe(false);
      expect(useConsoleSetupStore.getState().on).toEqual([MINE]);
      // An engine that has no way to ask: as before.
      box.oldEngine = true;
      expect(await isSetupConsole(MINE)).toBe(true);
    });
  });

  it("loses what an earlier version wrote there, and the friend's own part stays", async () => {
    const me = device([{ id: "m1", name: "Friend's", host: FRIENDS }, family]);
    const id = await me.id();
    const h = (d: string) => ({ t: 5, c: 0, d });
    box.docs.set(`${FRIENDS}/state`, {
      rev: 7,
      doc: {
        v: 2,
        m: {
          [consoleKey(FAMILY)]: { v: 1, h: h(id) },
          [fieldKey(FAMILY, "host")]: { v: FAMILY, h: h(id) },
          [fieldKey(FAMILY, "wake_rp_key")]: { v: "FAKE-RPKEY", h: h(id) },
          // Another device of mine wrote this one: no document may hold it.
          [fieldKey(FAMILY, "notes")]: { v: "private note", h: h("my-phone") },
          [consoleKey(FRIENDS)]: { v: 1, h: h("friend") },
          [fieldKey(FRIENDS, "name")]: { v: "Living room", h: h("friend") },
          [fieldKey(FRIENDS, "wake_rp_key")]: { v: "THEIR-OWN", h: h("friend") },
        },
      },
    });
    box.docs.set(`${FRIENDS}/consoles`, { rev: 3, doc: { v: 1, profiles: [family] } });
    await me.withdraw(FRIENDS);
    expect(Object.keys(state(FRIENDS)).sort()).toEqual(
      [consoleKey(FRIENDS), fieldKey(FRIENDS, "name"), fieldKey(FRIENDS, "wake_rp_key")].sort(),
    );
    for (const s of SECRETS) expect(onConsoles()).not.toContain(s);
    expect(onConsoles()).not.toContain(FAMILY);
    // My own list is untouched, and a second time writes nothing.
    expect(me.get(FAMILY)?.wake_rp_key).toBe("FAKE-RPKEY");
    const before = onConsoles();
    await me.withdraw(FRIENDS);
    expect(onConsoles()).toBe(before);
  });

  it("loses this app's settings backup, not another device's", async () => {
    const me = device([family]);
    const other = device([{ id: "f1", name: "PS5", host: FRIENDS }]);
    await me.backUp(FRIENDS);
    await other.backUp(FRIENDS);
    expect(onConsoles()).toContain(FAMILY);
    await me.withdraw(FRIENDS);
    expect(onConsoles()).not.toContain(FAMILY);
    const left = await listConsoleBackups(FRIENDS);
    expect(left.map((b) => b.app)).toEqual([await other.id()]);
  });
});

describe("a console the set-up is kept on", () => {
  it("brings my other device the list and settings, never another console's keys or notes", async () => {
    const mac = device([{ id: "m1", name: "Mine", host: MINE, wake_rp_key: "MINE-RPKEY" }, family], { [OVERWRITE]: "true" });
    mac.keepOn(MINE);
    await mac.sync(MINE);
    for (const s of SECRETS) expect(onConsoles()).not.toContain(s);
    const phone = device([{ id: "p1", name: "PS5", host: MINE }]);
    phone.keepOn(MINE);
    await phone.sync(MINE);
    expect(phone.hosts()).toEqual([MINE, FAMILY]);
    expect(phone.get(MINE)?.wake_rp_key).toBe("MINE-RPKEY");
    expect(phone.get(FAMILY)?.name).toBe("Family");
    expect(phone.get(FAMILY)?.wake_rp_key).toBeUndefined();
    expect(phone.setting(OVERWRITE)).toBe("true");
    // Syncing back costs this device nothing.
    await mac.sync(MINE);
    expect(mac.get(FAMILY)).toMatchObject(family);
  });

  it("takes neither keys of other consoles from an older app's document, nor leaves them there", async () => {
    const h = { t: 9, c: 0, d: "older-app" };
    box.docs.set(`${MINE}/state`, {
      rev: 2,
      doc: {
        v: 2,
        m: {
          [consoleKey(FAMILY)]: { v: 1, h },
          [fieldKey(FAMILY, "host")]: { v: FAMILY, h },
          [fieldKey(FAMILY, "wake_rp_key")]: { v: "FAKE-RPKEY", h },
        },
      },
    });
    const mac = device([{ id: "m1", name: "Mine", host: MINE }]);
    mac.keepOn(MINE);
    await mac.sync(MINE);
    expect(mac.hosts()).toEqual([MINE, FAMILY]);
    expect(mac.get(FAMILY)?.wake_rp_key).toBeUndefined();
    expect(onConsoles()).not.toContain("FAKE-RPKEY");
  });

  it("keeps a backup with the other consoles by name and address only", async () => {
    const mac = device([{ id: "m1", name: "Mine", host: MINE, wake_rp_key: "MINE-RPKEY" }, family]);
    await mac.backUp(MINE);
    expect(onConsoles()).toContain("MINE-RPKEY");
    for (const s of SECRETS) expect(onConsoles()).not.toContain(s);
  });

  it("keeps only settings in a backup, not whatever else the app stores", async () => {
    const mac = device([{ id: "m1", name: "Mine", host: MINE }], {
      [OVERWRITE]: "true",
      "ps5upload.lang": "de",
      "ps5upload.account_ids.v1": "ACCOUNTS",
      "ps5upload.recent_links.v1": "LINKS",
      "ps5upload.rooms.passes": "PASSES",
      "ps5upload.self.v1": "SELF",
      "ps5upload.something_later": "LATER",
    });
    await mac.backUp(MINE);
    const [copy] = await listConsoleBackups(MINE);
    expect(Object.keys(copy.bundle.local_storage).sort()).toEqual([OVERWRITE, "ps5upload.lang", "ps5upload.roster.v1"].sort());
    // Nor does a saved file let its holder in as this device.
    const file = JSON.stringify(buildBundle());
    for (const s of ["PASSES", "SELF"]) expect(file).not.toContain(s);
    expect(file).toContain("ACCOUNTS");
  });
});

describe("what a document may hold", () => {
  it("is everything about its own console, and only names and addresses of others", () => {
    expect(mayKeep("p:ps5upload.x", MINE)).toBe(true);
    expect(mayKeep(fieldKey(MINE, "wake_rp_key"), `${MINE}:9120`)).toBe(true);
    expect(mayKeep(fieldKey(FAMILY, "name"), MINE)).toBe(true);
    // A field a later version adds is private until it is said to be otherwise.
    for (const f of ["wake_rp_key", "rp_users", "notes", "settings", "something_new"])
      expect(mayKeep(fieldKey(FAMILY, f), MINE)).toBe(false);
    const h = { t: 1, c: 0, d: "a" };
    expect(Object.keys(forHost({ [fieldKey(FAMILY, "notes")]: { v: "x", h }, [consoleKey(FAMILY)]: { v: 1, h } }, MINE))).toEqual([
      consoleKey(FAMILY),
    ]);
  });
});
