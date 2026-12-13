import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../state/lang", async (orig) => ({
  ...((await orig()) as object),
  useTr:
    () =>
    (_key: string, vars?: Record<string, string | number>, fallback?: string) =>
      (fallback ?? _key).replace(/\{(\w+)\}/g, (m, k) => (vars && k in vars ? String(vars[k]) : m)),
}));

import { DevicesCard, OutCard, type OutCardProps } from "./AnotherDevice";
import { SelfStartCard } from "./PlayFromHere";
import { SelfPlayLineView, selfLine } from "./SelfPlayLine";
import { codeLeftS, deviceKind, deviceOn, mmss, readSelfView } from "./selfPlayState";

const PS5 = "192.168.1.100";
const RAW = {
  page: "ps5upload.phantomptr.com/me",
  car_page: "ps5upload.phantomptr.com/car",
  ready: true,
  why: null,
  start: true,
  can_start: true,
  picture: { height: 1080, fps: 60, own: false },
  code: { code: "K7QXM2PA9F", display: "K7QXM-2PA9F", expires_in_s: 581, console: PS5, console_name: "Living room" },
  active: null,
  devices: [{ id: "d1", name: "Tesla", added_unix: 1, last_used_unix: Math.floor(Date.now() / 1000) - 120, console: PS5 }],
  host: "Desk",
};
const noop = () => {};
const card = (p: Partial<OutCardProps>) =>
  renderToStaticMarkup(
    <OutCard
      view={readSelfView(RAW, 0)}
      consoles={[{ host: PS5, name: "Living room" }]}
      addr={PS5}
      leftS={581}
      warned
      asking={false}
      busy={false}
      failed={null}
      copied={false}
      onStart={noop}
      onMake={noop}
      onCancel={noop}
      onEnd={noop}
      onCopy={noop}
      onSetUp={noop}
      onAdd={noop}
      {...p}
    />,
  );

describe("the engine's view", () => {
  it("is read field by field, and counts the code down", () => {
    const v = readSelfView(RAW, 1000)!;
    expect(v.code?.display).toBe("K7QXM-2PA9F");
    expect(v).toMatchObject({ start: true, canStart: true, carPage: RAW.car_page, picture: { height: 1080, fps: 60, own: false } });
    expect(codeLeftS(v, 1000 + 81_000)).toBe(500);
    expect(codeLeftS(v, 1000 + 999_000)).toBe(0);
    expect(mmss(581)).toBe("9:41");
    expect(readSelfView({ nope: 1 })).toBeNull();
    // An engine from before 13.1.36 says none of the new things.
    expect(readSelfView({ page: "x/me" })).toMatchObject({ start: true, canStart: null, starting: null, ending: null, picture: null });
    expect([deviceKind("Tesla"), deviceKind("iPhone"), deviceKind("Windows PC")]).toEqual(["car", "phone", "computer"]);
  });
});

describe("Play on your other device", () => {
  it("has no Start and no picture: a code, its address, the car's, and the PS5 it is for", () => {
    const html = card({});
    for (const t of ["ps5upload.phantomptr.com/me", "ps5upload.phantomptr.com/car", "K7QXM-2PA9F", "Works for 9:41, once.", "For Living room"]) expect(html).toContain(t);
    expect(html).not.toContain("#room=");
    expect(html).not.toMatch(/>Start</);
  });
  it("says in full what a code allows before the first one, then in a line", () => {
    const first = card({ view: readSelfView({ ...RAW, code: null }), leftS: 0, asking: true, warned: false });
    expect(first).toContain("can wake it and start Play");
    const off = card({ view: readSelfView({ ...RAW, code: null, start: false }), leftS: 0, asking: true, warned: false });
    expect(off).not.toContain("can wake it");
    expect(card({})).toContain("Only enter this code on your own devices.");
  });
  it("makes no code for a PS5 that isn't set up: the way to set it up instead", () => {
    const html = card({ view: readSelfView({ ...RAW, code: null, can_start: false }), leftS: 0 });
    expect(html).toContain("Living room isn&#x27;t set up for Play yet");
    expect(html).toContain('data-testid="pfd-set-up"');
    expect(html).not.toContain('data-testid="pfd-start"');
    expect(card({ view: null, failed: "not_paired", leftS: 0 })).toContain('data-testid="pfd-set-up"');
  });
  it("is for the console tab picked at the top, named when there are several, and asks for one when there is none", () => {
    const idle = { view: readSelfView({ ...RAW, code: null }), leftS: 0 };
    expect(card(idle)).not.toContain('data-testid="pfd-for"');
    const two = card({ ...idle, consoles: [{ host: PS5, name: "Living room" }, { host: "192.168.1.101", name: "Bedroom" }] });
    expect(two).toContain("For Living room");
    // No second console picker: the tabs at the top are the one.
    expect(two).not.toContain("<select");
    expect(two).not.toContain("Bedroom");
    expect(card({ ...idle, consoles: [], addr: null })).toContain("Add a PS5");
  });
  it("hides a code the service doesn't hold, says why, and lets the host try again", () => {
    const old = card({ view: readSelfView({ ...RAW, ready: false, why: "hub_old" }, 0) });
    expect(old).not.toContain("K7QXM-2PA9F");
    expect(old).toContain("Codes aren&#x27;t available right now. Try again later.");
    expect(old).not.toMatch(/<button[^>]* disabled=""/);
    const off = card({ view: readSelfView({ ...RAW, code: null, ready: false, why: "internet_off" }, 0), leftS: 0 });
    expect(off).toMatch(/<button[^>]* disabled=""/);
    expect(off).toContain("Invites work set to Anywhere");
  });
});

describe("the devices it remembers", () => {
  const devices = (p: object = {}) =>
    renderToStaticMarkup(
      <DevicesCard devices={readSelfView(RAW)!.devices} start picture={{ height: 720, fps: 30, own: true }} onForget={noop} onRename={noop} onStart={noop} onPicture={noop} {...p} />,
    );
  it("each with Rename and Forget, the switch and the picture for them", () => {
    const html = devices();
    for (const id of ["pfd-forget", "pfd-rename", "pfd-picture"]) expect(html).toContain(`data-testid="${id}"`);
    expect(html).toContain("Let my devices start Play and wake the PS5");
    expect(html).not.toContain("Off: your device waits");
    expect(devices({ start: false })).toContain("Off: your device waits");
    expect(devices({ devices: [] })).toContain("None yet.");
    expect(devices({ picture: { height: 900, fps: 60, own: false } })).toContain("As last used under Play here.");
  });
});

describe("the line at home", () => {
  const active = { name: "Tesla", device: "d1", since_s: 740, connected: true, console: PS5 };
  const line = (o: object) => renderToStaticMarkup(<SelfPlayLineView view={readSelfView({ ...RAW, ...o })} consoleName="Living room" onEnd={noop} onWatch={noop} />);
  it("who plays and for how long, with End and Watch here; then when it ends; then nothing", () => {
    expect(line({ active })).toContain("Tesla is playing Living room · 12 min");
    expect(line({ active })).toContain("Watch here");
    const ending = line({ ending: { device: "Tesla", console: PS5, at_unix: 1, in_s: 45 } });
    expect(ending).toContain("Tesla left. Play on Living room ends in 45 s.");
    expect(ending).not.toContain('data-testid="self-line-end"');
    expect(line({})).toBe("");
  });
  it("knows a start under way, a failed one, and which PS5 a device is on", () => {
    expect(selfLine(readSelfView({ ...RAW, starting: { device: "Tesla", stage: "waking" } }))).toBe("starting");
    expect(selfLine(readSelfView({ ...RAW, starting: { device: "Tesla", stage: "failed" } }))).toBeNull();
    const v = readSelfView({ ...RAW, active });
    expect(deviceOn(v, `${PS5}:9113`)?.name).toBe("Tesla");
    expect(deviceOn(v, "192.168.1.101")).toBeNull();
  });
});

describe("Play on this device, starting at the other end", () => {
  const step = (p: object) =>
    renderToStaticMarkup(<SelfStartCard start={null} checking={false} host="Desk" old={false} onAgain={noop} onTake={noop} onPasscode={noop} onCancel={noop} {...p} />);
  it("an older PS5Upload there waits for Start, and says how to change that", () => {
    const html = step({ old: true });
    expect(html).toContain("Waiting for Desk to start Play");
    expect(html).toContain("or update it");
  });
  it("another device plays: it asks", () => {
    const html = step({ start: { stage: "failed", console: "x", retry: false, why: "device_playing", waitS: null, other: "Tesla" } });
    expect(html).toContain("Tesla is playing now. Play here instead?");
    expect(html).toContain(">Play here<");
  });
});
