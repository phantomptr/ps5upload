import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { playOnPs5Url } from "../../join/ps5Handoff";
import { PlayOnPs5Here } from "./JoinAFriend";

// "Play on my PS5 / PS4" in the app's invite step: the website's page (where the scanned PS5 is
// kept) opens in the browser with the link.
const LAN_LINK = `http://192.168.1.10:18800/join#i=${"0f".repeat(16)}&n=Sam`;

describe("Play on my PS5 / PS4 in the app", () => {
  it("shows for an invite link, with how to scan the console", () => {
    const html = renderToStaticMarkup(<PlayOnPs5Here link={LAN_LINK} />);
    expect(html).toContain('data-testid="join-invite-ps5"');
    expect(html).toContain("Play on my PS5 / PS4");
    expect(html).toContain("scan the code on its screen with this phone");
  });

  it("not for something that isn't an invite", () => {
    expect(renderToStaticMarkup(<PlayOnPs5Here link="hello" />)).toBe("");
  });

  it("opens the website's hand-off page with the link", () => {
    expect(playOnPs5Url(` ${LAN_LINK} `)).toBe(`https://ps5upload.phantomptr.com/join/#play=${encodeURIComponent(LAN_LINK)}`);
  });
});
