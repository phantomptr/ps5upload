import { describe, expect, it } from "vitest";
import { filesLink } from "./index";

describe("filesLink", () => {
  it("names the console the folder is on, without its port", () => {
    const q = new URL(filesLink("192.168.0.5:9113", "/data/My Game & more"), "http://x").searchParams;
    expect(q.get("path")).toBe("/data/My Game & more");
    expect(q.get("console")).toBe("192.168.0.5");
  });

  it("is a plain folder link when no console is known", () => {
    expect(filesLink("", "/data")).toBe("/files?path=%2Fdata");
    expect(filesLink(null, "/data")).toBe("/files?path=%2Fdata");
  });
});
