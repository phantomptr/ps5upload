import { describe, expect, it } from "vitest";
import { whyUnreachable, type WayFacts } from "./whyUnreachable";

const way = (over: Partial<WayFacts> = {}): WayFacts => ({ vpn: null, same_network: true, own: "192.168.0.36", ...over });
const cause = (f: Partial<Parameters<typeof whyUnreachable>[0]>) =>
  whyUnreachable({ blocked: false, look: "not-found", way: way(), ...f }).cause;

describe("whyUnreachable", () => {
  it("names the system's block before the network, unless the PS5 answered after all", () => {
    expect(cause({ blocked: true, way: way({ vpn: "utun4" }) })).toBe("blocked");
    expect(cause({ blocked: true, look: "asleep" })).toBe("asleep");
  });

  it("believes the PS5's own answer over the network's looks", () => {
    const odd = way({ vpn: "wg0", same_network: false });
    expect(cause({ look: "found", way: odd })).toBe("moved");
    expect(cause({ look: "asleep", way: odd })).toBe("asleep");
    expect(cause({ look: "on", way: odd })).toBe("no_loader");
  });

  it("names a VPN on the way, by its name", () => {
    expect(whyUnreachable({ blocked: false, look: "not-found", way: way({ vpn: "utun4" }) })).toEqual({ cause: "vpn", name: "utun4" });
  });

  it("says another network only when it is known", () => {
    expect(cause({ way: way({ same_network: false }) })).toBe("other_network");
    expect(cause({ way: way({ same_network: null }) })).toBe("not_found");
    expect(cause({ way: way({ same_network: false, own: null }) })).toBe("not_found");
  });

  it("claims nothing when nothing could be asked", () => {
    expect(cause({ look: null, way: null })).toBe("not_found");
  });
});
