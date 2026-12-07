import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../state/lang", () => ({
  useTr: () => (_key: string, _vars?: unknown, fallback?: string) => fallback ?? _key,
}));

import { JoinChooser, choiceNeeded } from "./JoinChooser";

const chooser = (canWatch: boolean) => renderToStaticMarkup(<JoinChooser appLink="ps5upload://join?link=x" canWatch={canWatch} onChoose={() => {}} />);

describe("How do you want to play?", () => {
  it("offers the app, this browser and the console, in that order, then where to get the app", () => {
    const html = chooser(false);
    expect(html).toContain("How do you want to play?");
    const at = (id: string) => html.indexOf(`data-testid="${id}"`);
    expect(at("open-in-app")).toBeGreaterThan(0);
    expect(at("open-in-app")).toBeLessThan(at("open-in-browser"));
    expect(at("open-in-browser")).toBeLessThan(at("choose-ps5"));
    expect(at("choose-ps5")).toBeLessThan(at("choose-download"));
    expect(html).toContain("Open in the PS5Upload app");
    expect(html).toContain("Don&#x27;t have it? Download");
    expect(html).toContain('href="https://ps5upload.phantomptr.com/#download"');
    expect(html).toContain("Play in this browser");
    expect(html).toContain("Play on my PS5 / PS4");
    expect(html).not.toContain('data-testid="choose-watch"');
  });

  it("offers Watch only for a room that takes viewers", () => {
    expect(chooser(true)).toContain('data-testid="choose-watch"');
  });

  describe("when it shows", () => {
    afterEach(() => vi.unstubAllGlobals());
    const storage = (m: Record<string, string>) => ({ getItem: (k: string) => m[k] ?? null, setItem: () => {}, removeItem: () => {} });

    it("first, unless this tab already went on in the browser or this device remembers the browser", () => {
      vi.stubGlobal("window", { localStorage: storage({}) });
      vi.stubGlobal("sessionStorage", storage({}));
      expect(choiceNeeded()).toBe(true);
      vi.stubGlobal("sessionStorage", storage({ "ps5upload.openIn.tab": "browser" }));
      expect(choiceNeeded()).toBe(false);
      vi.stubGlobal("sessionStorage", storage({}));
      vi.stubGlobal("window", { localStorage: storage({ "ps5upload.openIn": "browser" }) });
      expect(choiceNeeded()).toBe(false);
      // A remembered "app" still shows the choices (for when the app doesn't open).
      vi.stubGlobal("window", { localStorage: storage({ "ps5upload.openIn": "app" }) });
      expect(choiceNeeded()).toBe(true);
    });
  });
});
