import { describe, expect, it } from "vitest";

import {
  cleanConsoleAddress,
  hostOf,
  isConsoleAddress,
  mgmtAddr,
  PS5_LOADER_PORT,
  PS5_AVA1_PORT,
  consoleAddr,
  transferAddr,
  withPort,
} from "./addr";

describe("port constants", () => {
  it("keeps Sony's expected loader port at 9021", () => {
    // Hardcoded in every PS5 homebrew loader; bumping this would
    // silently break every send-payload call site.
    expect(PS5_LOADER_PORT).toBe(9021);
  });
  it("keeps the helper's single AVA1 port at 9120", () => {
    expect(PS5_AVA1_PORT).toBe(9120);
  });
});

describe("consoleAddr", () => {
  it("consoleAddr_strips_any_port", () => {
    for (const shape of [
      "192.168.1.50",
      "192.168.1.50:9113",
      "192.168.1.50:9114",
      "192.168.1.50:9120",
      "192.168.1.50:9113:9114",
    ]) {
      expect(consoleAddr(shape)).toBe("192.168.1.50");
    }
    expect(consoleAddr("ps5.local:9120")).toBe("ps5.local");
    expect(consoleAddr("[fe80::1]:9120")).toBe("[fe80::1]:9120");
    expect(consoleAddr("")).toBe("");
  });
  it("makes the old mgmt and transfer helpers aliases of it", () => {
    expect(mgmtAddr("10.0.0.2:9113")).toBe("10.0.0.2");
    expect(transferAddr("10.0.0.2")).toBe("10.0.0.2");
  });
});

describe("hostOf", () => {
  it("returns bare IP from host:port", () => {
    expect(hostOf("192.168.1.50:9113")).toBe("192.168.1.50");
  });
  it("returns input unchanged when no colon", () => {
    expect(hostOf("192.168.1.50")).toBe("192.168.1.50");
  });
  it("handles DNS names", () => {
    expect(hostOf("ps5.local:9114")).toBe("ps5.local");
  });
  it("returns empty string for empty input", () => {
    expect(hostOf("")).toBe("");
  });
  it("defangs the pre-2.12 double-suffix footgun", () => {
    // toMgmtAddr-on-toMgmtAddr would have produced this. We
    // collapse to the LEFTMOST colon (the real host:port boundary)
    // so the result is still recoverable.
    expect(hostOf("192.168.1.50:9113:9114")).toBe("192.168.1.50");
  });
});

describe("withPort", () => {
  it("composes bare host + port", () => {
    expect(withPort("192.168.1.50", 9114)).toBe("192.168.1.50:9114");
  });
  it("strips an existing port suffix before recomposing", () => {
    // The whole point of the helper — accept any shape, produce
    // the canonical shape.
    expect(withPort("192.168.1.50:9113", 9114)).toBe("192.168.1.50:9114");
  });
  it("returns empty for empty input", () => {
    expect(withPort("", 9114)).toBe("");
  });
});

describe("named address helpers", () => {
  it("mgmtAddr and transferAddr are the bare host from any input shape", () => {
    expect(mgmtAddr("192.168.1.50")).toBe("192.168.1.50");
    expect(mgmtAddr("192.168.1.50:9113")).toBe("192.168.1.50");
    expect(transferAddr("192.168.1.50:9114")).toBe("192.168.1.50");
  });
});

describe("IPv6 addressing", () => {
  it("keeps a bare IPv6 literal intact in hostOf (no truncation)", () => {
    // Pre-fix this returned "fe80" — the first colon was treated as a
    // port separator, mangling every IPv6 mgmt/transfer address.
    expect(hostOf("fe80::1")).toBe("fe80::1");
    expect(hostOf("2001:db8::5")).toBe("2001:db8::5");
  });
  it("keeps an IPv4-mapped IPv6 literal whole, and the legacy host:port:port split", () => {
    // The dots in `::ffff:192.168.1.5` used to make it read as a hostname, so
    // hostOf cut it at the first colon and returned "".
    expect(hostOf("::ffff:192.168.1.5")).toBe("::ffff:192.168.1.5");
    expect(hostOf("0:0:0:0:0:ffff:192.168.1.5")).toBe("0:0:0:0:0:ffff:192.168.1.5");
    expect(hostOf("192.168.1.5:9113:9114")).toBe("192.168.1.5");
    expect(hostOf("ps5.local:9113:9114")).toBe("ps5.local");
  });
  it("extracts the inner host from a bracketed IPv6", () => {
    expect(hostOf("[fe80::1]")).toBe("fe80::1");
    expect(hostOf("[fe80::1]:9114")).toBe("fe80::1");
  });
  it("brackets an IPv6 literal when composing host:port", () => {
    expect(withPort("fe80::1", 9114)).toBe("[fe80::1]:9114");
  });
  it("keeps an IPv6 console splittable for the engine (bracketed, port ignored)", () => {
    expect(consoleAddr("fe80::1")).toBe("[fe80::1]:9120");
    expect(consoleAddr("[fe80::1]:9113")).toBe("[fe80::1]:9120");
  });
  it("leaves IPv4 unbracketed and portless", () => {
    expect(mgmtAddr("192.168.1.50")).toBe("192.168.1.50");
  });
});

describe("cleanConsoleAddress", () => {
  it.each([
    ["192.168.1.5", "192.168.1.5"],
    ["  192.168.1.5  ", "192.168.1.5"],
    ["192.168.1.5:9021", "192.168.1.5"],
    ["http://192.168.1.5", "192.168.1.5"],
    ["https://192.168.1.5:9021/", "192.168.1.5"],
    ["http://ps5.local/index.html?x=1", "ps5.local"],
    ["ps5.local:9021", "ps5.local"],
    ["fe80::1", "fe80::1"],
    ["[fe80::1]:9021", "fe80::1"],
    ["http://[fe80::1]:9021/", "fe80::1"],
    ["", ""],
  ])("%s -> %s", (raw, want) => {
    expect(cleanConsoleAddress(raw)).toBe(want);
  });
});

describe("isConsoleAddress", () => {
  it("accepts IPv4, IPv6 and host names, with an optional port, scheme or path", () => {
    for (const ok of [
      "192.168.1.50",
      " 192.168.1.50 ",
      "192.168.1.50:9021",
      "192.168.1.50:9113:9114",
      "http://192.168.1.50/",
      "100.64.0.7",
      "fe80::1",
      "fe80::1%en0",
      "2001:db8::5",
      "[2001:db8::5]",
      "[2001:db8::5]:9120",
      "::ffff:192.168.1.5",
      "ps5",
      "ps5.local",
      "my-ps5.tail1234.ts.net",
      "ps5.local:9120",
    ]) {
      expect(isConsoleAddress(ok), ok).toBe(true);
    }
  });

  it("refuses what can't be an address", () => {
    for (const bad of [
      "",
      "   ",
      "my ps5",
      "192.168.1",
      "192.168.1.999",
      "192.168.1.50.3",
      "192.168..50",
      "192.168.1.50:abc",
      "ps5!",
      "-ps5",
      "ps5..local",
      "[fe80::1",
      "fe80:::1",
      "1::2::3",
      "http://",
    ]) {
      expect(isConsoleAddress(bad), bad).toBe(false);
    }
  });
});
