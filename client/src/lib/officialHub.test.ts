import { describe, expect, it } from "vitest";
import { DEFAULT_HUB_HOST, OFFICIAL_HUB_HOSTS, isOfficialHubHost, sameHubHost } from "./officialHub";

describe("the official hub's names", () => {
  it("defaults to hub.phantomptr.com and also answers as ps5hub.phantomptr.com", () => {
    expect(DEFAULT_HUB_HOST).toBe("hub.phantomptr.com");
    expect(OFFICIAL_HUB_HOSTS).toContain("ps5hub.phantomptr.com");
    for (const h of ["hub.phantomptr.com", "ps5hub.phantomptr.com", "PS5HUB.phantomptr.com", " ps5hub.phantomptr.com:443 "]) {
      expect(isOfficialHubHost(h), h).toBe(true);
    }
  });
  it("takes exact names only", () => {
    for (const h of [
      "",
      null,
      undefined,
      "phantomptr.com",
      "hub.phantomptr.com.evil.example",
      "ps5hub.phantomptr.com.evil.example",
      "evilhub.phantomptr.com",
      "x.ps5hub.phantomptr.com",
      "ps5hub.phantomptr.com:8443",
      "hub.example.com",
    ]) {
      expect(isOfficialHubHost(h), String(h)).toBe(false);
    }
  });
  it("treats the two official names as one hub, and a self-hosted hub as only itself", () => {
    expect(sameHubHost("hub.phantomptr.com", "ps5hub.phantomptr.com")).toBe(true);
    expect(sameHubHost("Play.Example.com", "play.example.com")).toBe(true);
    expect(sameHubHost("play.example.com", "hub.phantomptr.com")).toBe(false);
    expect(sameHubHost("hub.phantomptr.com", "ps5hub.phantomptr.com.evil.example")).toBe(false);
    expect(sameHubHost("hub.phantomptr.com", null)).toBe(false);
  });
});
