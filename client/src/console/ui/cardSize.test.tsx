import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CardSizeButton, cardSizeClass, loadCardSize, nextCardSize } from "./cardSize";

afterEach(() => vi.unstubAllGlobals());

describe("the size of the game cards (#1170)", () => {
  it("goes big, medium, small and round again", () => {
    expect(nextCardSize("large")).toBe("medium");
    expect(nextCardSize("medium")).toBe("small");
    expect(nextCardSize("small")).toBe("large");
    expect(cardSizeClass("large")).toBe("");
    expect(cardSizeClass("small")).toBe(" is-cards-small");
    expect(renderToStaticMarkup(<CardSizeButton size="medium" onSize={() => {}} />)).toContain("Card size: medium");
  });

  it("is remembered; anything odd, or no storage, is big", () => {
    const kept = (v: string | null) => vi.stubGlobal("localStorage", { getItem: () => v });
    kept("small");
    expect(loadCardSize()).toBe("small");
    kept("huge");
    expect(loadCardSize()).toBe("large");
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("blocked");
      },
    });
    expect(loadCardSize()).toBe("large");
  });
});
