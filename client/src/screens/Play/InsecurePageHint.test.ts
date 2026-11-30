import { describe, expect, it } from "vitest";
import { insecurePageNeedsHint } from "./InsecurePageHint";

const pad = { id: "DualSense" } as unknown as Gamepad;

describe("the plain-http hint", () => {
  it("shows on an insecure page with no controller, in a browser", () => {
    // Chrome on http://<name>:<port>: no getGamepads at all.
    expect(insecurePageNeedsHint({ isSecureContext: false, navigator: {} }, false)).toBe(true);
    expect(insecurePageNeedsHint({ isSecureContext: false, navigator: { getGamepads: () => [null, null] } }, false)).toBe(true);
    expect(
      insecurePageNeedsHint(
        {
          isSecureContext: false,
          navigator: {
            getGamepads: () => {
              throw new Error("SecurityError");
            },
          },
        },
        false,
      ),
    ).toBe(true);
  });

  it("stays away on a secure page, with a working controller, and in the apps", () => {
    expect(insecurePageNeedsHint({ isSecureContext: true, navigator: {} }, false)).toBe(false);
    expect(insecurePageNeedsHint({ isSecureContext: false, navigator: { getGamepads: () => [pad] } }, false)).toBe(false);
    expect(insecurePageNeedsHint({ isSecureContext: false, navigator: {} }, true)).toBe(false);
    expect(insecurePageNeedsHint(undefined, false)).toBe(false);
  });
});
