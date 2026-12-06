import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../state/lang", () => ({
  useTr:
    () =>
    (key: string, vars?: Record<string, string | number>, fallback?: string) => {
      let s = fallback ?? key;
      for (const [k, v] of Object.entries(vars ?? {})) s = s.replace(`{${k}}`, String(v));
      return s;
    },
}));
const saved = vi.hoisted(() => ({ invite: null as { link: string; name: string | null } | null }));
vi.mock("./ps5Handoff", async (orig) => ({
  ...(await orig<typeof import("./ps5Handoff")>()),
  freshInvite: () => saved.invite,
}));

import { Ps5Page } from "./Ps5Page";

const TARGET = { room: "A".repeat(21) + "h", t: "n0nce-AB_9", hub: "hub.phantomptr.com" };
const LOBBY = `https://ps5upload.phantomptr.com/join/#lobby=${"L".repeat(22)}&hub=hub.phantomptr.com&via=rooms&n=Alex&tag=1A2B`;

function page(link: string | null): string {
  saved.invite = link ? { link, name: "Alex" } : null;
  return renderToStaticMarkup(<Ps5Page target={TARGET} />);
}

describe('"Watch on my PS5" beside "Play on my PS5 / PS4"', () => {
  it("is offered for a room whose card said it takes viewers", () => {
    for (const w of ["1", "2"]) {
      const html = page(`${LOBBY}&watch=${w}`);
      expect(html).toContain('data-testid="ps5-send"');
      expect(html).toContain('data-testid="ps5-watch"');
      expect(html).toContain("Watch Alex&#x27;s game on your console");
    }
  });

  it("is not offered where watching isn't known to be allowed", () => {
    for (const link of [LOBBY, `${LOBBY}&watch=0`, `http://192.168.1.10:18800/join#i=${"0f".repeat(16)}&n=Alex`]) {
      const html = page(link);
      expect(html, link).toContain('data-testid="ps5-send"');
      expect(html, link).not.toContain('data-testid="ps5-watch"');
    }
    // no invite on this phone: neither (the paste form)
    expect(page(null)).not.toContain('data-testid="ps5-watch"');
  });
});
