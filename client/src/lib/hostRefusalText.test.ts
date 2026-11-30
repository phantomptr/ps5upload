import { describe, expect, it } from "vitest";
import { hostNotLocalText, pageHostName } from "./hostRefusalText";

const tr = ((_k: string, _v: unknown, fallback?: string) => fallback ?? _k) as unknown as Parameters<typeof hostNotLocalText>[0];

describe("host_not_local, in words", () => {
  it("names the page's own name and the exact setting, and why it happens", () => {
    const t = hostNotLocalText(tr, "my-mac.tail1234.ts.net");
    expect(t).toContain("PS5UPLOAD_ALLOW_HOST=my-mac.tail1234.ts.net");
    expect(t).toContain("Docker Desktop");
    expect(t).toContain("reverse proxy");
    expect(t).toContain("Tailscale");
    // Not the old sentence that blamed a proxy alone.
    expect(t).not.toContain("is in the way");
  });

  it("reads the name without a port or brackets", () => {
    expect(pageHostName({ hostname: "nas.example.com" })).toBe("nas.example.com");
    expect(pageHostName({ hostname: "[::1]" })).toBe("::1");
    expect(pageHostName({ hostname: "" })).toBeNull();
    expect(pageHostName(undefined)).toBeNull();
  });
});
