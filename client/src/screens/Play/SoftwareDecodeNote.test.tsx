import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import { SoftwareDecodeNote } from "./SoftwareDecodeNote";

// No DOM here (vitest runs in node): static markup.
const html = (low: boolean) =>
  renderToStaticMarkup(
    <MemoryRouter>
      <SoftwareDecodeNote reason="software" low={low} />
    </MemoryRouter>,
  );

describe("the note that the picture is decoded on the processor (#996)", () => {
  it("says what to do, links the FAQ and can be dismissed", () => {
    const out = html(false);
    expect(out).toContain('data-testid="rp-software-decode"');
    expect(out).toContain('data-reason="software"');
    expect(out).toContain("decoding the video on the processor, so 1080p60 may stutter");
    expect(out).toContain("choose 720p");
    expect(out).toContain('data-testid="rp-software-decode-faq"');
    expect(out).toContain('data-testid="rp-software-decode-dismiss"');
    expect(out).toContain("top-3");
  });

  it("sits under the stream's bar when it shows", () => {
    expect(html(true)).toContain("top-16");
  });

  it("points to the app's own switch when hardware decoding is off there, not to installing", () => {
    const off = (afterCrash: boolean) =>
      renderToStaticMarkup(
        <MemoryRouter>
          <SoftwareDecodeNote reason="software" low={false} hardwareOff afterCrash={afterCrash} />
        </MemoryRouter>,
      );
    const out = off(false);
    expect(out).toContain('data-hardware-off="1"');
    expect(out).toContain("Hardware video decoding is off in Settings › Window › Graphics");
    expect(out).toContain('data-testid="rp-software-decode-settings"');
    expect(out).not.toContain("Install your graphics card");
    expect(out).not.toContain('data-testid="rp-software-decode-faq"');
    expect(off(true)).toContain("turned off after Play crashed once");
  });
});
