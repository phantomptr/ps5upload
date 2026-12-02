import { describe, expect, it } from "vitest";

import { playAppErrorText, playAppStatusText, readPlayAppStatus } from "./playAppInstallState";

const tr = (_key: string, _vars: Record<string, string | number> | undefined, fallback: string) => fallback;

const base = {
  title_id: "FAKE99261",
  bundled: { version: "13.0.0", content_version: "13.000.000" },
  installed: null,
  running: false,
  store: { managed: false, busy: false },
  action: "install",
};

describe("PS5Upload Play on a PS5", () => {
  it("reads the engine's answer, and nothing from an older engine", () => {
    expect(readPlayAppStatus(null)).toBeNull();
    expect(readPlayAppStatus({ apps: [] })).toBeNull();
    const s = readPlayAppStatus(base)!;
    expect(s.bundled).toEqual({ version: "13.0.0", pkgUrl: null });
    expect(s.installed).toBeNull();
    expect(s.action).toBe("install");
    expect(playAppStatusText(tr, s)).toBe("Not on this PS5 yet. PS5Upload can put version 13.0.0 on it.");
  });

  it("says when this build has no copy", () => {
    const s = readPlayAppStatus({ ...base, bundled: null, bundled_missing: "not_included", action: "unavailable" })!;
    expect(s.bundledMissing).toBe("not_included");
    expect(playAppStatusText(tr, s)).toMatch(/doesn't include PS5Upload Play/);
  });

  it("offers an update for an older install, and tells another installer's install apart", () => {
    const s = readPlayAppStatus({
      ...base,
      bundled: { version: "13.1.0" },
      installed: { version: "13.0.0", path: "/data/homebrew/FAKE99261", registered: true, registered_by: null },
      store: { managed: true, busy: false },
      action: "update",
    })!;
    expect(s.action).toBe("update");
    expect(s.otherInstaller).toBe(true);
    expect(playAppStatusText(tr, s)).toBe("Version 13.0.0 is on this PS5. Version 13.1.0 is ready to install.");
    // Our own install writes the same record: not "another app" then.
    const ours = readPlayAppStatus({
      ...base,
      installed: { version: "13.0.0", registered: true, registered_by: "shadowmount" },
      store: { managed: true, busy: false },
      action: "none",
    })!;
    expect(ours.otherInstaller).toBe(false);
    expect(playAppStatusText(tr, ours)).toBe("Version 13.0.0 is on this PS5.");
  });

  it("reads an install made from its package, with the release's package for its update", () => {
    const url = "https://github.com/phantomptr/ps5upload/releases/download/v13.0.20/PS5Upload-Play-FAKE99261-13.0.20.pkg";
    const s = readPlayAppStatus({
      ...base,
      bundled: { version: "13.0.20", pkg_url: url },
      installed: { kind: "pkg", version: "13.0.19", path: "/user/app/FAKE99261/app.pkg", registered: true, registered_by: null },
      action: "update",
    })!;
    expect(s.installed?.kind).toBe("pkg");
    expect(s.bundled?.pkgUrl).toBe(url);
    expect(s.otherInstaller).toBe(false);
    expect(playAppStatusText(tr, s)).toBe(
      "Version 13.0.19 is on this PS5, installed from its package. The version 13.0.20 package is ready to install.",
    );
    expect(playAppStatusText(tr, { ...s, action: "none", installed: { ...s.installed!, version: "13.0.20" } })).toBe(
      "Version 13.0.20 is on this PS5, installed from its package.",
    );
    // Its version could not be read: still installed.
    const unknown = readPlayAppStatus({
      ...base,
      installed: { kind: "pkg", version: null, path: "/user/app/FAKE99261/app.pkg", registered: true },
      action: "update",
    })!;
    expect(unknown.installed).toMatchObject({ kind: "pkg", version: "" });
    expect(playAppStatusText(tr, unknown)).toBe("PS5Upload Play is on this PS5, installed from its package.");
    // An engine from before it: no kind is a folder install.
    const old = readPlayAppStatus({ ...base, installed: { version: "13.0.0", path: "/data/homebrew/FAKE99261" }, action: "none" })!;
    expect(old.installed?.kind).toBe("folder");
    expect(old.bundled?.pkgUrl).toBeNull();
    // A folder install over it is refused, in words.
    expect(playAppErrorText(tr, "pkg_installed", null)).toMatch(/installed from its package/);
  });

  it("an unknown action offers nothing", () => {
    expect(readPlayAppStatus({ ...base, action: "explode" })!.action).toBe("unavailable");
  });

  it("puts refusals in plain words", () => {
    expect(playAppErrorText(tr, "store_busy", null)).toMatch(/Another app is changing apps/);
    expect(playAppErrorText(tr, "app_running", null)).toMatch(/wouldn't close/);
    expect(playAppErrorText(tr, null, "boom")).toBe("Didn't work: boom");
    expect(playAppErrorText(tr, null, null)).toMatch(/connected/);
  });
});
