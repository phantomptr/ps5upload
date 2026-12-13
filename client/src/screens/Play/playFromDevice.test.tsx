import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../state/lang", () => ({
  useTr:
    () =>
    (_key: string, vars?: Record<string, string | number>, fallback?: string) =>
      (fallback ?? _key).replace(/\{(\w+)\}/g, (m, k) =>
        vars && k in vars ? String(vars[k]) : m,
      ),
  useLangStore: { getState: () => ({ lang: "en" }) },
}));

import {
  PlayFromDeviceView,
  type PlayFromDeviceViewProps,
} from "./PlayFromDevice";
import { codeLeftS, deviceKind, mmss, readSelfView } from "./selfPlayState";

const RAW = {
  page: "ps5upload.phantomptr.com/me",
  page_url: "https://ps5upload.phantomptr.com/me/",
  ready: true,
  why: null,
  code: {
    code: "K7QXM2PA9F",
    display: "K7QXM-2PA9F",
    expires_in_s: 581,
    console: "192.168.1.100",
  },
  active: null,
  devices: [
    {
      id: "d1",
      name: "Tesla",
      added_unix: 1,
      last_used_unix: Math.floor(Date.now() / 1000) - 120,
      console: "192.168.1.100",
    },
  ],
  host: "Desk",
};

const view = (p: Partial<PlayFromDeviceViewProps>) =>
  renderToStaticMarkup(
    <PlayFromDeviceView
      view={readSelfView(RAW, 0)}
      leftS={581}
      warned
      asking={false}
      busy={false}
      failed={null}
      copied={false}
      notPlaying={false}
      onStart={() => {}}
      onMake={() => {}}
      onCancel={() => {}}
      onEnd={() => {}}
      onCopy={() => {}}
      onForget={() => {}}
      {...p}
    />,
  );

describe("the engine's view", () => {
  it("is read field by field, and counts the code down", () => {
    const v = readSelfView(RAW, 1000)!;
    expect(v.code?.display).toBe("K7QXM-2PA9F");
    expect(v.devices[0]).toMatchObject({ id: "d1", name: "Tesla" });
    expect(codeLeftS(v, 1000 + 81_000)).toBe(500);
    expect(codeLeftS(v, 1000 + 999_000)).toBe(0);
    expect(mmss(581)).toBe("9:41");
    expect(readSelfView({ nope: 1 })).toBeNull();
    expect(deviceKind("Tesla")).toBe("car");
    expect(deviceKind("iPhone")).toBe("phone");
    expect(deviceKind("Windows PC")).toBe("computer");
  });
});

describe("Play from another device", () => {
  it("shows the short address and the code, never a long link", () => {
    const html = view({});
    expect(html).toContain("ps5upload.phantomptr.com/me");
    expect(html).toContain("K7QXM-2PA9F");
    expect(html).toContain("Works for 9:41, once.");
    expect(html).not.toContain("#room=");
    expect(html).toContain('data-testid="pfd-new"');
    expect(html).toContain('data-testid="pfd-end"');
  });
  it("warns in full before the first code, then in one small line", () => {
    const first = view({
      view: readSelfView({ ...RAW, code: null }),
      leftS: 0,
      asking: true,
      warned: false,
    });
    expect(first).toContain('data-testid="pfd-warning"');
    expect(first).toContain(
      "Whoever enters this code controls your PS5 as you",
    );
    expect(view({})).toContain('data-testid="pfd-warning-small"');
  });
  it("hides a code the service doesn't hold, says why, and lets the host try again", () => {
    const old = view({ view: readSelfView({ ...RAW, ready: false, why: "hub_old" }, 0) });
    expect(old).not.toContain("K7QXM-2PA9F");
    expect(old).toContain("Codes aren&#x27;t available right now. Try again later.");
    expect(old).not.toMatch(/<button[^>]* disabled=""/);
    expect(old).toContain('data-testid="pfd-start"');
    const off = view({
      view: readSelfView({ ...RAW, code: null, ready: false, why: "internet_off" }, 0),
      leftS: 0,
    });
    expect(off).toMatch(/<button[^>]* disabled=""/);
    expect(off).toContain("Invites work set to Anywhere");
  });
  it("lists remembered devices with Forget, and who plays now with End", () => {
    const html = view({
      view: readSelfView({
        ...RAW,
        active: {
          name: "Tesla",
          device: "d1",
          since_s: 30,
          connected: true,
          console: "x",
        },
      }),
    });
    expect(html).toContain("Remembered devices");
    expect(html).toContain('data-testid="pfd-forget"');
    expect(html).toContain("Playing now from Tesla");
    expect(html).toContain('data-testid="pfd-end-active"');
  });
  it("says why codes can't work, and that Play must run here", () => {
    expect(
      view({
        view: readSelfView({
          ...RAW,
          ready: false,
          why: "internet_off",
          code: null,
        }),
        leftS: 0,
      }),
    ).toContain("Invites work set to Anywhere");
    expect(view({ notPlaying: true })).toContain("Start Play here too");
  });
});
