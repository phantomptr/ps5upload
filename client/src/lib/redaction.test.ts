import { describe, expect, it } from "vitest";
import vectors from "./redaction.vectors.json";
import { createRedactor, scrubSecrets } from "./redaction";

// The same vectors run against the desktop's Rust redactor (bug_report.rs), so the two cannot drift.
describe("report redaction", () => {
  for (const v of vectors) {
    it(v.name, () => {
      expect(createRedactor({ redact: v.redact }).text(v.in)).toBe(v.out);
    });
  }

  it("keeps a link's host in a log line, and not its key", () => {
    for (const [line, kept] of [
      ["GET https://cdn.example/g.pkg?e=17&h=KEY failed", "GET https://cdn.example/g.pkg?<removed> failed"],
      ["sending (https://cdn.example/g.pkg?KEY): reset", "sending (https://cdn.example/g.pkg?<removed>): reset"],
      ["http://192.0.2.4:19113/pkg-host/KEY/g.pkg: 404", "http://192.0.2.4:19113/pkg-host/<removed>/g.pkg: 404"],
      ["GET /pkg-host/link/KEY -> 302", "GET /pkg-host/link/<removed> -> 302"],
      ["http://localhost.example/x?k=KEY", "http://localhost.example/x?<removed>"],
    ])
      expect(scrubSecrets(line)).toBe(kept);
    for (const same of [
      "http://127.0.0.1:19113/api/ps5/status?addr=192.0.2.4 -> 502",
      "https://github.com/a/b/releases/latest: HTTP 404",
      "nothing here",
    ])
      expect(scrubSecrets(same)).toBe(same);
  });

  it("numbers addresses across every file of one report", () => {
    const r = createRedactor({ redact: true });
    expect(r.text("a 10.0.0.1")).toBe("a <ip-1>");
    expect(r.text("b 10.0.0.2 c 10.0.0.1")).toBe("b <ip-2> c <ip-1>");
  });
});
