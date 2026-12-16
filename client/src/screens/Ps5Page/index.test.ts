import { describe, expect, it } from "vitest";
import { ps5PageSrc, wantsPs5Page } from ".";

describe("Games and Files as the PS5's own page (#1226)", () => {
  const plain = { on: true, up: true, home: true, search: "", asked: false };
  it("opens for the plain tab, at home, with the PS5 on", () => {
    expect(wantsPs5Page(plain)).toBe(true);
    expect(wantsPs5Page({ ...plain, on: false })).toBe(false);
    expect(wantsPs5Page({ ...plain, up: false })).toBe(false);
    expect(wantsPs5Page({ ...plain, home: false })).toBe(false);
  });
  it("leaves a view or a folder the app asked for to the app's screen", () => {
    expect(wantsPs5Page({ ...plain, search: "?view=search" })).toBe(false);
    expect(wantsPs5Page({ ...plain, asked: true })).toBe(false);
  });
  it("says what to open, in the app's language", () => {
    expect(ps5PageSrc("192.168.1.5:9114", 9180, "files", "pt-BR")).toBe("http://192.168.1.5:9180/#app&open=files&lang=pt-BR");
  });
});
