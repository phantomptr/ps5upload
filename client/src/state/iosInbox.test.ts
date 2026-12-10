import { describe, expect, it } from "vitest";

import { inboxPathsNeeded, inboxPathsStillRead, inboxPathsToConvert } from "./iosInbox";

const inbox = "/private/var/mobile/Containers/Data/Application/X/tmp/app-Inbox/Game.zip";

describe("the iPhone's picked copies the queue still needs", () => {
  it("keeps waiting, running and failed items (a failed one can be retried)", () => {
    for (const status of ["pending", "running", "failed"] as const) {
      expect(inboxPathsNeeded([{ sourcePath: inbox, status }]).has(inbox), status).toBe(true);
    }
  });

  it("lets a finished item's copy go", () => {
    expect(inboxPathsNeeded([{ sourcePath: inbox, status: "done" }]).size).toBe(0);
  });

  it("keeps a copy another item still needs", () => {
    const items = [
      { sourcePath: inbox, status: "done" as const },
      { sourcePath: inbox, status: "pending" as const },
    ];
    expect(inboxPathsNeeded(items).has(inbox)).toBe(true);
  });

  it("ignores everything outside an Inbox folder", () => {
    expect(inboxPathsNeeded([{ sourcePath: "/var/mobile/Documents/Game.zip", status: "pending" }]).size).toBe(0);
  });

  // An install straight from this device is keyed `pc:<path>` (installKey): going by that, the
  // start-up clean-up kept a path that names no file and deleted the package still waiting.
  it("keeps the package of an install still waiting, by its real path", () => {
    const pkg = "/private/var/mobile/Containers/Data/Application/X/tmp/app-Inbox/Game.pkg";
    const install = { via: "stream" as const, source: pkg };
    for (const status of ["pending", "running", "failed"] as const) {
      expect([...inboxPathsNeeded([{ sourcePath: `pc:${pkg}`, status, install }])], status).toEqual([pkg]);
    }
    expect(inboxPathsNeeded([{ sourcePath: `pc:${pkg}`, status: "done", install }]).size).toBe(0);
    // An install of a package already on the console reads nothing here.
    const onConsole = { via: "console-path" as const, path: "/data/app-Inbox/Game.pkg" };
    expect(inboxPathsNeeded([{ sourcePath: "ps5:/data/app-Inbox/Game.pkg", status: "pending", install: onConsole }]).size).toBe(0);
  });

  it("does not delete an installing package while the app runs, even once its row is done", () => {
    const pkg = "/private/var/mobile/tmp/app-Inbox/Game.pkg";
    const install = { via: "stream" as const, source: pkg };
    expect([...inboxPathsStillRead([{ sourcePath: `pc:${pkg}`, install }])]).toEqual([pkg]);
    expect(inboxPathsStillRead([{ sourcePath: inbox }]).size).toBe(0);
  });

  it("keeps the picked source of a game the Convert queue has not built yet", () => {
    const items = [
      { source: inbox, status: "pending" as const },
      { source: "/private/var/mobile/tmp/app-Inbox/Built.zip", status: "done" as const },
      { source: "/private/var/mobile/tmp/app-Inbox/Failed.zip", status: "failed" as const },
      { source: "/var/mobile/Documents/Other.zip", status: "pending" as const },
    ];
    expect([...inboxPathsToConvert(items)]).toEqual([inbox, "/private/var/mobile/tmp/app-Inbox/Failed.zip"]);
  });
});
