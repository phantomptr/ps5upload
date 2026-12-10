import { describe, expect, it } from "vitest";

import { hubHttpBase, hubOfConfig, roomsPageHub, selfHostedHandoffHub } from "./hubConfig";
import { pagesBase } from "../rooms/RoomsPage";

describe("a self-hosted join page's hub (#1150)", () => {
  it("is this page's own address when the file says null (the hub built into the engine)", () => {
    expect(hubOfConfig({ hub: null }, "play.example.com")).toBe("play.example.com");
    expect(hubOfConfig({ hub: "" }, "play.example.com:8443")).toBe("play.example.com:8443");
  });
  it("takes a host, a wss address or an https address", () => {
    expect(hubOfConfig({ hub: "hub.example.com" }, "x")).toBe("hub.example.com");
    expect(hubOfConfig({ hub: "wss://hub.example.com/ws" }, "x")).toBe("hub.example.com");
    expect(hubOfConfig({ hub: "https://hub.example.com:8443/" }, "x")).toBe("hub.example.com:8443");
  });
  it("ignores a file without a usable hub", () => {
    expect(hubOfConfig(null, "x")).toBeNull();
    expect(hubOfConfig({}, "x")).toBeNull();
    expect(hubOfConfig({ hub: 5 }, "x")).toBeNull();
    expect(hubOfConfig({ hub: "user@evil.example" }, "x")).toBeNull();
    expect(hubOfConfig({ hub: "a b" }, "x")).toBeNull();
  });
});

describe("the hub a self-hosted Rooms page and console step use (#1166)", () => {
  const page = { host: "play.example.com", origin: "https://play.example.com" };
  it("asks this page's own origin when the hub is served with it, else the hub over https", () => {
    expect(hubHttpBase("play.example.com", page)).toBe("https://play.example.com");
    expect(hubHttpBase("PLAY.example.com", page)).toBe("https://play.example.com");
    expect(hubHttpBase("localhost:19115", { host: "localhost:19115", origin: "http://localhost:19115" })).toBe("http://localhost:19115");
    expect(hubHttpBase("hub.example.com", page)).toBe("https://hub.example.com");
  });
  it("the Rooms page lists the public hub on the website, and the configured one elsewhere", () => {
    const site = "https://ps5upload.phantomptr.com";
    expect(roomsPageHub(site, site, "play.example.com", "hub.phantomptr.com")).toBe("hub.phantomptr.com");
    expect(roomsPageHub("https://play.example.com", site, "play.example.com", "hub.phantomptr.com")).toBe("play.example.com");
    // A copy with no hub.json goes on with the public hub, as before.
    expect(roomsPageHub("https://play.example.com", site, null, "hub.phantomptr.com")).toBe("hub.phantomptr.com");
  });
  it("Play on my PS5 stays on a self-hosted page only for a room on its own hub, sealed", () => {
    expect(selfHostedHandoffHub("play.example.com", "play.example.com", true)).toBe("play.example.com");
    expect(selfHostedHandoffHub("play.example.com", "Play.Example.com", true)).toBe("play.example.com");
    // A room on another hub: the console would look for it on its own hub, not the link's.
    expect(selfHostedHandoffHub("play.example.com", "hub.phantomptr.com", true)).toBeNull();
    expect(selfHostedHandoffHub("play.example.com", "ps5hub.phantomptr.com", true)).toBeNull();
    // The official hub's two names are one hub.
    expect(selfHostedHandoffHub("hub.phantomptr.com", "ps5hub.phantomptr.com", true)).toBe("hub.phantomptr.com");
    // No hub.json, no room hub in the link (a home network invite), or no WebCrypto (http).
    expect(selfHostedHandoffHub(null, "play.example.com", true)).toBeNull();
    expect(selfHostedHandoffHub("play.example.com", null, true)).toBeNull();
    expect(selfHostedHandoffHub("play.example.com", "play.example.com", false)).toBeNull();
  });
  it("the Rooms page opens rooms on the join page beside it", () => {
    expect(pagesBase("https://ps5upload.phantomptr.com/rooms/")).toBe("https://ps5upload.phantomptr.com");
    expect(pagesBase("https://play.example.com/rooms/?x=1#y")).toBe("https://play.example.com");
    expect(pagesBase("https://example.com/games/rooms/")).toBe("https://example.com/games");
  });
});
