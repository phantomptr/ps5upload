import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../state/lang", () => ({
  useTr:
    () =>
    (_key: string, vars?: Record<string, string | number>, fallback?: string) =>
      (fallback ?? _key).replace(/\{(\w+)\}/g, (m, k) =>
        vars && k in vars ? String(vars[k]) : m,
      ),
}));

import {
  CarApp,
  beforeJoinProblem,
  carStartScreen,
  playMineRoute,
  problemText,
  typedRoomCode,
} from "./CarPages";
import type { SelfDevice } from "./selfCode";

const tr = ((
  _k: string,
  vars?: Record<string, string | number>,
  fallback?: string,
) =>
  (fallback ?? _k).replace(/\{(\w+)\}/g, (m, k) =>
    vars && k in vars ? String(vars[k]) : m,
  )) as never;

const DEV: SelfDevice = {
  room: "A".repeat(21) + "h",
  hub: "hub.phantomptr.com",
  device: "dev_12345678",
  secret: "s".repeat(43),
  host: "Desk",
  saved: 1,
};

describe("the car's pages: where they start", () => {
  it("/car starts on its home, /me on the code, and #step= wins (the Tesla trip comes back to it)", () => {
    expect(carStartScreen("car", "")).toBe("home");
    expect(carStartScreen("me", "")).toBe("me");
    expect(carStartScreen("car", "#step=me")).toBe("me");
    expect(carStartScreen("car", "#step=room")).toBe("room");
    expect(carStartScreen("me", "#step=home")).toBe("home");
    expect(carStartScreen("car", "#step=evil")).toBe("home");
  });
  it("Play my PS5 goes straight in on a remembered device, else to the code", () => {
    expect(playMineRoute(DEV)).toBe("remembered");
    expect(playMineRoute(null)).toBe("code");
  });
  it("types a room code in two groups", () => {
    expect(typedRoomCode("k7p2q9")).toBe("K7P-2Q9");
    expect(typedRoomCode("k7")).toBe("K7");
    expect(typedRoomCode("k7p-2q9-xx")).toBe("K7P-2Q9");
  });
});

describe("the car's home", () => {
  it("has the two big choices and its footer, nothing else in the way", () => {
    const html = renderToStaticMarkup(
      <CarApp go="car" hub="hub.phantomptr.com" />,
    );
    for (const id of [
      "car-home",
      "car-mine",
      "car-room",
      "car-full",
      "car-pad",
      "car-lang",
    ])
      expect(html).toContain(`data-testid="${id}"`);
    expect(html).toContain("Play my PS5");
    expect(html).toContain("Your own PS5, as you");
    expect(html).toContain("Join a room");
  });
  it("/me opens on the code, with its big field", () => {
    const html = renderToStaticMarkup(
      <CarApp go="me" hub="hub.phantomptr.com" />,
    );
    expect(html).toContain('data-testid="me-code-input"');
    expect(html).toContain('placeholder="XXXXX-XXXXX"');
    expect(html).toContain('autoCapitalize="characters"');
  });
});

describe("what the page says before it got in", () => {
  it("sends a used code back to the code, and a forgotten device to a new one", () => {
    expect(
      beforeJoinProblem(tr, { kind: "refused", why: "code" }, "Desk", "code"),
    ).toEqual({ k: "expired" });
    expect(
      beforeJoinProblem(
        tr,
        { kind: "refused", why: "device" },
        "Desk",
        "device",
      ),
    ).toEqual({ k: "forgotten" });
    expect(
      beforeJoinProblem(
        tr,
        { kind: "refused", why: "internet_off" },
        "Desk",
        "code",
      ),
    ).toEqual({ k: "off" });
    expect(
      beforeJoinProblem(tr, { kind: "ended", why: "mismatch" }, "Desk", "code"),
    ).toEqual({ k: "not_verified" });
    expect(
      beforeJoinProblem(
        tr,
        { kind: "ended", why: "no_room" },
        "Desk",
        "device",
      ),
    ).toEqual({ k: "cant_reach", host: "Desk" });
    expect(
      beforeJoinProblem(tr, { kind: "connecting" }, "Desk", "code"),
    ).toBeNull();
  });
  it("in plain words, with tries left", () => {
    expect(problemText(tr, { k: "wrong", triesLeft: 4 })).toBe(
      "That code didn't work. 4 tries left.",
    );
    expect(problemText(tr, { k: "wrong", triesLeft: 1 })).toBe(
      "That code didn't work. 1 try left.",
    );
    expect(problemText(tr, { k: "expired" })).toContain(
      "Make a new one at home",
    );
    expect(problemText(tr, { k: "cant_reach", host: "Desk" })).toContain(
      "Desk's PS5Upload",
    );
  });
});
