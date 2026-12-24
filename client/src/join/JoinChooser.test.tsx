import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../state/lang", () => ({
  useTr: () => (_key: string, _vars?: unknown, fallback?: string) => fallback ?? _key,
}));

import { appOffered, OtherWays } from "./JoinChooser";
import { JoinFlow } from "./JoinFlow";

const storage = (m: Record<string, string>) => ({ getItem: (k: string) => m[k] ?? null, setItem: () => {}, removeItem: () => {} });

describe("a link opened in a browser", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("one screen: the name and Play here first, then the app (and where to get it) and the console", () => {
    vi.stubGlobal("window", { localStorage: storage({}), addEventListener: () => {}, removeEventListener: () => {}, location: { href: "https://x/join/" } });
    vi.stubGlobal("location", { href: "https://ps5upload.phantomptr.com/join/#i=00" });
    vi.stubGlobal("sessionStorage", storage({}));
    const html = renderToStaticMarkup(<JoinFlow url="wss://x/ws" invite="00" host="Ann" />);
    const at = (id: string) => html.indexOf(`data-testid="${id}"`);
    // It opened on "Open in the PS5Upload app", which a new friend mostly doesn't have.
    expect(at("join-name")).toBeGreaterThan(0);
    for (const [a, b] of [["join-name", "join-go"], ["join-go", "open-in-app"], ["open-in-app", "choose-download"], ["choose-download", "choose-ps5"]])
      expect(at(a), `${a} before ${b}`).toBeLessThan(at(b));
    expect(html).toMatch(/data-testid="join-go"[^>]*>Play here</);
    expect(html).toContain('href="https://ps5upload.phantomptr.com/#download"');
    expect(html).not.toContain("open-in-remember");
  });

  it("without the app offered: only the console besides playing here", () => {
    const html = renderToStaticMarkup(<OtherWays appLink="ps5upload://join?link=x" app={false} onPs5={() => {}} />);
    expect(html).toContain('data-testid="choose-ps5"');
    expect(html).not.toContain("open-in-app");
    expect(html).not.toContain("choose-download");
  });

  it("the app is offered until a join in this browser worked, and never in a car", () => {
    vi.stubGlobal("window", { localStorage: storage({}) });
    vi.stubGlobal("sessionStorage", storage({}));
    expect(appOffered()).toBe(true);
    vi.stubGlobal("sessionStorage", storage({ "ps5upload.openIn.tab": "browser" }));
    expect(appOffered()).toBe(false);
    vi.stubGlobal("sessionStorage", storage({}));
    vi.stubGlobal("window", { localStorage: storage({ "ps5upload.openIn": "browser" }) });
    expect(appOffered()).toBe(false);
    vi.stubGlobal("window", { localStorage: storage({ "ps5upload.openIn": "app" }) });
    expect(appOffered()).toBe(true);
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (X11; GNU/Linux) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36 Tesla/2026.8.3-abc" });
    expect(appOffered()).toBe(false);
  });
});
