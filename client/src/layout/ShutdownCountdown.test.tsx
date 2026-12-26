import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../state/lang", () => ({
  useTr:
    () =>
    (_key: string, vars?: Record<string, string | number>, fallback = "") =>
      fallback.replace(/\{(\w+)\}/g, (_, k: string) => String(vars?.[k])),
}));

import { ShutdownCountdown } from "./ShutdownCountdown";
import { useShutdownAfter } from "../state/shutdownAfter";

// A server render reads the store's initial state.
const init = useShutdownAfter.getInitialState();
afterEach(() => void Object.assign(init, { left: null }));

describe("the last minute before this computer turns itself off", () => {
  it("is not there while there is work", () => expect(renderToStaticMarkup(<ShutdownCountdown />)).toBe(""));

  it("counts, and offers both ways out", () => {
    Object.assign(init, { left: 42 });
    const html = renderToStaticMarkup(<ShutdownCountdown />);
    expect(html).toContain("shuts down in 42 seconds");
    expect(html).toContain("Cancel");
    expect(html).toContain("Shut down now");
  });
});
