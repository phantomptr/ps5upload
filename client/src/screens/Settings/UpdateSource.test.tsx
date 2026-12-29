import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { installStorage } from "../../test-utils/storage";

const invoke = vi.fn(async (..._args: unknown[]) => null);
vi.mock("../../lib/invokeLogged", async (orig) => ({
  ...(await orig<typeof import("../../lib/invokeLogged")>()),
  invoke: (...args: unknown[]) => invoke(...args),
}));

import { setUpdateSource, updateSource } from "../../lib/updateSource";
import { UpdateSourceLine, UpdateSourceSetting } from "./UpdateSource";

const MIRRORS = ["sourceforge"];
const setting = (mirrors = MIRRORS) => renderToStaticMarkup(<UpdateSourceSetting mirrors={mirrors} />);
const line = (source?: string, mirrors = MIRRORS) =>
  renderToStaticMarkup(<UpdateSourceLine mirrors={mirrors} source={source} />);

describe("Update from", () => {
  beforeEach(() => {
    installStorage();
    invoke.mockClear();
  });

  it("isn't there when the app has only GitHub", () => {
    expect(setting([])).toBe("");
    expect(line("github", [])).toBe("");
  });

  it("offers Automatic, GitHub and the app's mirrors, and starts with Automatic", () => {
    const html = setting();
    expect([...html.matchAll(/<option[^>]*>([^<]+)</g)].map((m) => m[1])).toEqual([
      "Automatic",
      "GitHub",
      "SourceForge",
    ]);
    expect(html).toMatch(/<option value="auto" selected/);
  });

  it("keeps the choice, and shows Automatic for a place the app doesn't have", () => {
    setUpdateSource("sourceforge");
    expect(setting()).toMatch(/<option value="sourceforge" selected/);
    setUpdateSource("https://evil.example");
    expect(setting()).toMatch(/<option value="auto" selected/);
    expect(line("github")).toContain("From GitHub");
  });

  it("says where an update comes from, and when that isn't the chosen place", () => {
    expect(line("sourceforge")).toContain("From SourceForge");
    setUpdateSource("sourceforge");
    expect(line("sourceforge")).toContain("From SourceForge");
    expect(line("github")).toContain("SourceForge didn&#x27;t work, so this is from GitHub.");
    expect(line(undefined)).toBe("");
  });

  it("goes with every check and download", async () => {
    const api = await import("../../api/ps5");
    setUpdateSource("sourceforge");
    expect(updateSource()).toBe("sourceforge");
    await api.updateCheck();
    await api.updateDownload("u", "f", "s");
    await api.updateDownloadApk("u", "f", "s");
    expect(invoke.mock.calls.map(([cmd, args]) => [cmd, (args as { source: string }).source])).toEqual([
      ["update_check", "sourceforge"],
      ["update_download", "sourceforge"],
      ["update_download_apk", "sourceforge"],
    ]);
  });
});
