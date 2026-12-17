import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { SoundNote } from "./SoundNote";

// No DOM here (vitest runs in node): static markup; closing it is in e2e/remote-play.spec.ts.
describe("the note about silent sound (#1254)", () => {
  it("says why and has a button to close it", () => {
    const out = renderToStaticMarkup(
      <SoundNote reason="device" low testId="rp-sound-missing">
        {"x"}
      </SoundNote>,
    );
    expect(out).toContain('data-reason="device"');
    expect(out).toContain('data-testid="rp-sound-missing-dismiss"');
    expect(out).toContain("top-16");
  });
});
