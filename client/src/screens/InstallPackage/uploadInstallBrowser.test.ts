// @ts-expect-error -- the app tsconfig has no node types; Vitest runs this under Node.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import en from "../../i18n/locales/en";

// Upload & install in the web UI: the button is shown there too, and its picker browses the
// engine's computer in-app (pickPaths), since a browser has no system dialog with real paths.
const screen: string = readFileSync(new URL("./index.tsx", import.meta.url), "utf8");

describe("Upload & install in the browser build", () => {
  it("is not hidden behind the desktop app", () => {
    const at = screen.indexOf('tr("install.uploadInstall", "Upload & install")');
    expect(at).toBeGreaterThan(0);
    // The nearest wrapper before the button is the button row, not an isTauriEnv() gate.
    const before = screen.slice(screen.lastIndexOf('className="flex flex-wrap items-center gap-2"', at), at);
    expect(before).not.toMatch(/isTauriEnv\(\)\s*&&/);
  });

  it("picks on the server in the browser", () => {
    const pick = screen.slice(screen.indexOf("async function handlePick()"), screen.indexOf("async function runStreamInstall("));
    expect(pick).toMatch(/const browser = !isTauriEnv\(\);[\s\S]*browser\s*\?\s*await pickPaths\(/);
  });

  it("tells a browser user where the package comes from", () => {
    expect(en["install.upload.file.browser"]).toMatch(/on the server/);
    expect(en["install.upload.file.browser"]).not.toMatch(/needs the desktop app/);
  });
});
