import { describe, expect, it } from "vitest";
import { parseEngineHttps, secureVersionUrl } from "./secureVersion";

const at = (url: string) => {
  const u = new URL(url);
  return { protocol: u.protocol, hostname: u.hostname, pathname: u.pathname, search: u.search, hash: u.hash };
};

describe("secureVersionUrl", () => {
  it("sends a plain-http page from another device to the same page on the HTTPS port", () => {
    expect(secureVersionUrl(at("http://192.168.1.10:19200/play?x=1#a"), { port: 19201 })).toBe(
      "https://192.168.1.10:19201/play?x=1#a",
    );
    expect(secureVersionUrl(at("http://nas.local:19113/"), { port: 19114 })).toBe("https://nas.local:19114/");
    expect(secureVersionUrl(at("http://[fd00::5]:19113/settings"), { port: 19114 })).toBe(
      "https://[fd00::5]:19114/settings",
    );
    expect(secureVersionUrl(at("http://ps5.lan/"), { port: 443 })).toBe("https://ps5.lan/");
  });

  it("offers nothing when the page is secure already, on this computer, or HTTPS is off", () => {
    expect(secureVersionUrl(at("https://192.168.1.10:19201/"), { port: 19201 })).toBeNull();
    expect(secureVersionUrl(at("http://127.0.0.1:19113/"), { port: 19114 })).toBeNull();
    expect(secureVersionUrl(at("http://localhost:19113/"), { port: 19114 })).toBeNull();
    expect(secureVersionUrl(at("http://[::1]:19113/"), { port: 19114 })).toBeNull();
    expect(secureVersionUrl(at("http://192.168.1.10:19200/"), null)).toBeNull();
  });
});

describe("parseEngineHttps", () => {
  it("reads the engine's https block and nothing else", () => {
    expect(parseEngineHttps({ version: "1", https: { port: 19201, sha256: "AB:CD", names: ["localhost", 3] } })).toEqual({
      port: 19201,
      sha256: "AB:CD",
      names: ["localhost"],
    });
    expect(parseEngineHttps({ version: "1", https: null })).toBeNull();
    expect(parseEngineHttps({ version: "1" })).toBeNull();
    expect(parseEngineHttps({ https: { port: 0 } })).toBeNull();
    expect(parseEngineHttps({ https: { port: "19201" } })).toBeNull();
    expect(parseEngineHttps(null)).toBeNull();
  });
});
