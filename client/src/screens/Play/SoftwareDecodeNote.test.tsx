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
});
