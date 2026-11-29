import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

const platform = { mobile: true };
vi.mock("../lib/platform", async (orig) => ({
  ...(await orig<typeof import("../lib/platform")>()),
  isMobile: () => platform.mobile,
}));
vi.mock("../lib/tauriEnv", () => ({ isTauriEnv: () => true, safeUnlisten: () => {} }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(() => new Promise(() => {})) }));

import { EngineProblem, engineAnswersAgain } from "./EngineProblem";
import type { EngineDiagnosis } from "../lib/engineDiagnosis";

function render(): string {
  return renderToStaticMarkup(
    <MemoryRouter>
      <EngineProblem />
    </MemoryRouter>,
  );
}

afterEach(() => {
  platform.mobile = true;
});

describe("the engine problem card", () => {
  it("on a phone offers Try again, then reopening the app, with no computer advice (#950)", () => {
    const html = render();
    expect(html).toContain("Press Try again.");
    expect(html).toContain("close the app fully and open it again.");
    expect(html).toContain(">Try again</span></button>");
    expect(html).not.toContain("on this computer");
    expect(html).not.toContain("Restart engine");
  });

  it("keeps Restart on the desktop", () => {
    platform.mobile = false;
    const html = render();
    expect(html).toContain("on this computer");
    expect(html).toContain("Restart engine");
  });
});

describe("an engine that answers while the card is up (#1002)", () => {
  const diag = (answering: boolean) => ({ answering, local: true }) as EngineDiagnosis;

  it("is said to answer, with no restart offered, on a computer", () => {
    expect(engineAnswersAgain(diag(true), true, false)).toBe(true);
    expect(engineAnswersAgain(diag(false), true, false)).toBe(false);
    // Not measured yet: the card keeps its usual words.
    expect(engineAnswersAgain(null, true, false)).toBe(false);
  });

  it("leaves the phone's card and the web UI's as they are", () => {
    expect(engineAnswersAgain(diag(true), true, true)).toBe(false);
    expect(engineAnswersAgain(diag(true), false, false)).toBe(false);
  });
});
