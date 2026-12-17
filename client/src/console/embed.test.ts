import { describe, expect, it } from "vitest";
import { readEmbed } from "./embed";

describe("the page inside the Android app (#1226)", () => {
  it("reads what to open only when framed by the app's address", () => {
    expect(readEmbed("#app&open=files&lang=de", true)).toEqual({ open: "files", lang: "de" });
    expect(readEmbed("#app", true)).toEqual({ open: null, lang: null });
    expect(readEmbed("#app&open=files", false)).toBeNull();
    expect(readEmbed("", true)).toBeNull();
  });
});
