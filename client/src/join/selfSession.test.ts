import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SelfPlay, readSelfConsoles, targetConsole, targetInvite, type SelfTarget } from "./selfSession";
import { hostProof, type SelfDevice } from "./selfCode";
import type { JoinTransport } from "./rtcTransport";

// (No picture here: the player needs a real page.)
vi.mock("./trackPlayer", () => ({
  TrackPlayer: class {
    element = { remove: () => {} };
    stats = { frames: 0, snapshot: () => null };
    setHevc() {}
    setTrack() {}
    setMuted() {}
    stop() {}
    resumeSound() {}
    soundReport = () => null;
  },
}));
vi.mock("../pad/watchPlayer", () => ({ makeWatchPlayer: () => ({}) }));

// The device's side of one way in, over a socket the test holds: what it says first, what it makes
// of the engine's answers, and that nothing goes on with an engine that can't prove itself.

const FP = Array.from({ length: 32 }, () => "AB").join(":");
const DEV: SelfDevice = { room: "A".repeat(21) + "h", hub: "hub.example.com", device: "dev_12345678", secret: "s".repeat(43), host: "Desk", saved: 1 };
const CODE: SelfTarget = { kind: "code", hub: "hub.example.com", ticket: { room: DEV.room, fp: FP, key: "one-time", host: "Desk", hub: null } };

class Sock {
  static all: Sock[] = [];
  static readonly OPEN = 1;
  readyState = 0;
  sent: Record<string, unknown>[] = [];
  onopen: ((e: Event) => void) | null = null;
  onmessage: ((e: MessageEvent) => void) | null = null;
  onclose: ((e: CloseEvent) => void) | null = null;
  constructor() {
    Sock.all.push(this);
  }
  send(t: unknown) {
    // (The controller's frames are binary.)
    if (typeof t === "string") this.sent.push(JSON.parse(t) as Record<string, unknown>);
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.({} as Event);
  }
  say(v: object) {
    this.onmessage?.({ data: JSON.stringify(v) } as MessageEvent);
  }
}

async function begin(target: SelfTarget, save = vi.fn(() => true)) {
  Sock.all = [];
  let answered: (fp: string) => Promise<void> = async () => {};
  const self = new SelfPlay({
    target,
    save,
    transport: (_inv, onAnswerFp) => {
      answered = onAnswerFp;
      return Sock as unknown as JoinTransport;
    },
  });
  self.start();
  const s = Sock.all[0];
  await answered(FP);
  s.open();
  return { self, s, save, hello: s.sent[0].hello as { self: Record<string, string> } };
}

beforeEach(() => {
  const store = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
  };
  vi.stubGlobal("sessionStorage", store());
  vi.stubGlobal("localStorage", store());
  const ev = { addEventListener: () => {}, removeEventListener: () => {}, setTimeout, clearTimeout, setInterval, clearInterval, requestAnimationFrame: () => 0, cancelAnimationFrame: () => {}, matchMedia: () => ({ matches: false }) };
  vi.stubGlobal("window", { ...ev, localStorage: globalThis.localStorage });
  vi.stubGlobal("document", { ...ev, visibilityState: "visible" });
});
afterEach(() => vi.unstubAllGlobals());

describe("a code's way in", () => {
  it("shows its one-time key with a word of this device's own, the same on every connection", async () => {
    const { self, s, hello } = await begin(CODE);
    expect(hello.self).toMatchObject({ v: 2, k: "one-time" });
    expect(hello.self.c).toMatch(/^[\w-]{22}$/);
    s.say({ self: { host: "Desk", console: "Living room", device: null, proof: null } });
    s.say({ stage: "waiting", why: "host_stopped", owner: true });
    s.say({ self_start: { stage: "waking", console: "Living room" } });
    expect(self.snapshot.start?.stage).toBe("waking");
    // The connection drops while the PS5 wakes: the same code and word again.
    s.readyState = 3;
    s.onclose?.({ code: 1006, reason: "" } as CloseEvent);
    await vi.waitFor(() => expect(Sock.all.length).toBe(2), { timeout: 5000 });
    Sock.all[1].open();
    expect((Sock.all[1].sent[0].hello as { self: object }).self).toEqual(hello.self);
    self.stop();
  });
  it("asks again, gives the passcode and takes over only when pressed; a bad passcode never goes", async () => {
    const { self, s } = await begin(CODE);
    s.say({ stage: "waiting", why: "host_stopped" });
    s.say({ self_start: { stage: "failed", why: "no_answer", console: "x" } });
    self.again();
    s.say({ self_start: { stage: "passcode", retry: false, console: "x" } });
    self.passcode("12");
    self.passcode("2468");
    expect(self.snapshot.checking).toBe(true);
    s.say({ self_start: { stage: "passcode", retry: true, console: "x" } });
    expect(self.snapshot).toMatchObject({ checking: false, start: { retry: true } });
    s.say({ self_start: { stage: "failed", why: "device_playing", other: "Tesla" } });
    self.take();
    expect(s.sent.slice(1)).toEqual([{ self_again: 1 }, { self_passcode: "2468" }, { self_take: 1 }]);
    self.stop();
  });
  it("is remembered only when asked, with the PS5s by id and name", async () => {
    const { self, s, save } = await begin(CODE);
    s.say({ self: { host: "Desk at home", room: DEV.room, hub: "hub.example.com", device: null } });
    s.say({ stage: "joined", player: 0, token: "t".repeat(24), role: "owner", hevc: false });
    expect(self.snapshot).toMatchObject({ joinedOnce: true, remember: "ask" });
    self.remember(true);
    const asked = s.sent.find((m) => "self_remember" in m)!.self_remember as { secret: string };
    expect(asked.secret).toMatch(/^[\w-]{43}$/);
    s.say({ self_remembered: { device: "dev_99999999", consoles: [{ id: "consoleA1", name: "Living room", now: true }] } });
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ device: "dev_99999999", secret: asked.secret, host: "Desk at home", consoles: [{ id: "consoleA1", name: "Living room", now: true }] }));
    expect(self.snapshot.remember).toBe("done");
    self.stop();
  });
});

describe("a remembered device's way in", () => {
  it("proves itself for the certificate that answered, and names the PS5 it wants", async () => {
    const { self, s, hello, save } = await begin({ kind: "device", dev: DEV, console: "consoleB2" });
    expect(targetInvite({ kind: "device", dev: DEV }).fp).toBe("");
    expect(hello.self).toMatchObject({ v: 2, d: DEV.device, c: "consoleB2" });
    expect(JSON.stringify(hello)).not.toContain(DEV.secret);
    s.say({ self: { host: "Desk", device: DEV.device, proof: await hostProof(DEV.secret, FP), consoles: [{ id: "consoleB2", name: "Bedroom", now: true }] } });
    await vi.waitFor(() => expect(save).toHaveBeenCalled());
    expect(self.snapshot.notVerified).toBe(false);
    self.stop();
  });
  it("goes no further with an engine that can't prove it remembers it", async () => {
    const { self, s, save } = await begin({ kind: "device", dev: DEV });
    s.say({ self: { host: "Desk", device: DEV.device, proof: "x".repeat(43) } });
    await vi.waitFor(() => expect(self.snapshot.notVerified).toBe(true));
    expect(save).not.toHaveBeenCalled();
  });
  it("shows no step and sends no passcode before the engine proved itself", async () => {
    const { self, s } = await begin({ kind: "device", dev: DEV });
    s.say({ stage: "waiting", why: "host_stopped" });
    s.say({ self_start: { stage: "passcode", retry: false, console: "x" } });
    self.passcode("2468");
    expect(self.snapshot.start).toBeNull();
    expect(s.sent.length).toBe(1);
    s.say({ self: { host: "Desk", device: DEV.device, proof: await hostProof(DEV.secret, FP) } });
    // The step that came early is shown once it has.
    await vi.waitFor(() => expect(self.snapshot.start?.stage).toBe("passcode"));
    self.passcode("2468");
    expect(s.sent.slice(1)).toEqual([{ self_passcode: "2468" }]);
    self.stop();
  });
  it("is named after the PS5 that was chosen, not the one played last", () => {
    const dev = { ...DEV, consoles: [{ id: "consoleA1", name: "Pro", now: false }, { id: "consoleB2", name: "Fat", now: true }] };
    expect(targetConsole({ kind: "device", dev, console: "consoleA1" })).toBe("Pro");
    expect(targetConsole({ kind: "device", dev })).toBe("Fat");
    expect(targetConsole(CODE)).toBeNull();
  });
  it("keeps only ids and names of the PS5s", () => {
    expect(readSelfConsoles([{ id: "consoleA1", name: "Living room", now: true, host: "10.0.0.2" }, { id: "x" }, 3])).toEqual([{ id: "consoleA1", name: "Living room", now: true }]);
    expect(readSelfConsoles("no")).toEqual([]);
  });
});
