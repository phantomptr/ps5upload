import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../state/lang", () => ({
  useTr:
    () =>
    (_key: string, vars?: Record<string, string | number>, fallback?: string) =>
      (fallback ?? _key).replace(/\{(\w+)\}/g, (m, k) => (vars && k in vars ? String(vars[k]) : m)),
}));

import { CarApp, MeApp, StepScreen, carStartScreen, startWanted } from "./PlayPages";
import { beforeJoinProblem, problemText, startText } from "./selfWords";
import { readSelfStart } from "./selfSession";
import { SELF_KEY } from "./selfCode";

const tr = ((_k: string, vars?: Record<string, string | number>, fallback?: string) => (fallback ?? _k).replace(/\{(\w+)\}/g, (m, k) => (vars && k in vars ? String(vars[k]) : m))) as never;

const DEV = { v: 1, room: "A".repeat(21) + "h", hub: "hub.phantomptr.com", device: "dev_12345678", secret: "s".repeat(43), host: "Desk", saved: 1 };
const keep = (d: object) => {
  const m = new Map([[SELF_KEY, JSON.stringify(d)]]);
  vi.stubGlobal("localStorage", { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) });
};
afterEach(() => vi.unstubAllGlobals());

describe("where the pages start", () => {
  it("/car on its home, or the step a Tesla's trip came back to", () => {
    expect(carStartScreen("")).toBe("home");
    expect(carStartScreen("#step=me")).toBe("me");
    expect(carStartScreen("#step=room")).toBe("room");
    expect(carStartScreen("#step=evil")).toBe("home");
  });
  it("/me plays at once only when the address asks, and takes only an id of the engine's shape", () => {
    expect(startWanted("")).toBeNull();
    expect(startWanted("#start=1")).toEqual({ console: null });
    expect(startWanted("#start=abcdefgh12345678")).toEqual({ console: "abcdefgh12345678" });
    expect(startWanted("#start=%3Cb%3E")).toEqual({ console: null });
  });
});

describe("the car's home", () => {
  it("has the two big choices and its footer, nothing else in the way", () => {
    const html = renderToStaticMarkup(<CarApp hub="hub.phantomptr.com" />);
    for (const id of ["car-home", "car-mine", "car-room", "car-full", "car-pad", "car-lang"]) expect(html).toContain(`data-testid="${id}"`);
    expect(html).toContain("Use a code from PS5Upload at home");
    expect(html).not.toContain('data-testid="site-header"');
  });
  it("names the PS5 it plays, never that it is ready: this device hasn't asked", () => {
    keep({ ...DEV, consoles: [{ id: "consoleA1", name: "Living room", now: true }, { id: "consoleB2", name: "Bedroom", now: false }] });
    const html = renderToStaticMarkup(<CarApp hub="hub.phantomptr.com" />);
    expect(html).toContain("Living room");
    expect(html).toContain('data-testid="car-other-ps5"');
    expect(html).not.toMatch(/ready/i);
  });
});

describe("/me", () => {
  it("asks for the code, says where it is, and the field is no password", () => {
    const html = renderToStaticMarkup(<MeApp hub="hub.phantomptr.com" />);
    expect(html).toContain('data-testid="site-nav-me"');
    expect(html).toContain("Choose Play, then Another device.");
    const field = /<input[^>]*data-testid="me-code-input"[^>]*>/.exec(html)![0];
    expect(field).toContain('type="text"');
    expect(field).toContain('autoComplete="one-time-code"');
    expect(field).not.toMatch(/password|name="(user|pass|login)/i);
    expect(html).not.toContain('type="password"');
  });
  it("a device remembered by 13.1.35 has its PS5 with Play, and no code to type", () => {
    keep(DEV);
    const html = renderToStaticMarkup(<MeApp hub="hub.phantomptr.com" />);
    expect(html).toContain('data-testid="me-play"');
    expect(html).toContain("Desk");
    expect(html).not.toContain('data-testid="me-code-input"');
    expect(html).toContain("Forget my PS5 here");
  });
  it("lists the PS5 played last first, whatever the order at home", () => {
    keep({ ...DEV, consoles: [{ id: "consoleA1", name: "Pro", now: false }, { id: "consoleB2", name: "Fat", now: true }] });
    const html = renderToStaticMarkup(<MeApp hub="hub.phantomptr.com" />);
    expect(html.indexOf("Fat")).toBeLessThan(html.indexOf("Pro<"));
  });
});

describe("the steps into a game", () => {
  const none = { onAgain: () => {}, onTake: () => {}, onPasscode: () => {}, onCancel: () => {} };
  const start = (v: object) => readSelfStart(v)!;
  it("read from the engine's message, junk left out", () => {
    expect(readSelfStart({ stage: "dance" })).toBeNull();
    expect(start({ stage: "failed", why: "slow", wait_s: 42.4, console: "Living room" })).toEqual({ stage: "failed", console: "Living room", retry: false, why: "slow", waitS: 42, other: null });
  });
  it("say what happens, and end in something to press", () => {
    expect(startText(tr, start({ stage: "waking", console: "Living room" }))).toBe("Waking Living room…");
    for (const why of ["not_paired", "no_answer", "rp_off", "in_use", "busy", "other_console", "passcode", "timeout", "slow", "failed", "something new"]) {
      const s = start({ stage: "failed", why, console: "Living room", other: "Bedroom", wait_s: 90 });
      expect(startText(tr, s)).not.toMatch(/undefined|null|\{/);
      const html = renderToStaticMarkup(<StepScreen line={startText(tr, s)} start={s} {...none} />);
      expect(html).toContain("Try again");
      expect(html).not.toContain("animate-spin");
    }
    const taken = start({ stage: "failed", why: "device_playing", other: "Tesla", console: "x" });
    expect(startText(tr, taken)).toBe("Tesla is playing now. Play here instead?");
    expect(renderToStaticMarkup(<StepScreen line="" start={taken} {...none} />)).toContain("Play here");
  });
  it("ask for the passcode in a field no browser keeps", () => {
    const html = renderToStaticMarkup(<StepScreen line="" start={start({ stage: "passcode", console: "x" })} {...none} />);
    const field = /<input[^>]*data-testid="me-passcode"[^>]*>/.exec(html)![0];
    expect(field).toContain('type="text"');
    expect(field).toContain('autoComplete="off"');
  });
});

describe("what the page says before it got in", () => {
  it("sends a used code back to the code, and a forgotten device to a new one", () => {
    expect(beforeJoinProblem(tr, { kind: "refused", why: "code" }, "Desk", "code")).toEqual({ k: "expired" });
    expect(beforeJoinProblem(tr, { kind: "refused", why: "device" }, "Desk", "device")).toEqual({ k: "forgotten" });
    expect(beforeJoinProblem(tr, { kind: "refused", why: "internet_off" }, "Desk", "code")).toEqual({ k: "off" });
    expect(beforeJoinProblem(tr, { kind: "ended", why: "mismatch" }, "Desk", "code")).toEqual({ k: "not_verified" });
    expect(beforeJoinProblem(tr, { kind: "ended", why: "no_room" }, "Desk", "device")).toEqual({ k: "cant_reach", host: "Desk" });
    expect(beforeJoinProblem(tr, { kind: "connecting" }, "Desk", "code")).toBeNull();
  });
  it("in plain words, with tries left", () => {
    expect(problemText(tr, { k: "wrong", triesLeft: 4 })).toBe("That code didn't work. 4 tries left.");
    expect(problemText(tr, { k: "wrong", triesLeft: 1 })).toBe("That code didn't work. 1 try left.");
    expect(problemText(tr, { k: "expired" })).toContain("Make a new one at home");
    expect(problemText(tr, { k: "cant_reach", host: "Desk" })).toBe("Can't reach PS5Upload at home. Is the computer on and PS5Upload running?");
  });
});
