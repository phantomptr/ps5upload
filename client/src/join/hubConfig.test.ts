import { describe, expect, it } from "vitest";

import { hubOfConfig } from "./hubConfig";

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
