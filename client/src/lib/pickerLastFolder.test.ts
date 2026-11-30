import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  folderToRemember,
  PICKER_LAST_FOLDER_KEY,
  pickerStartFolder,
  rememberPickerFolder,
} from "./pickerLastFolder";
import { installWindowStub } from "../test-utils/storage";

let storage: Storage;
beforeEach(() => {
  storage = installWindowStub();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a last folder per picker purpose (#1040)", () => {
  it("has nothing until a purpose picks, so the shared default stays", () => {
    expect(pickerStartFolder("payloads")).toBeUndefined();
    expect(pickerStartFolder(undefined)).toBeUndefined();
  });

  it("a payload pick does not move where the game picker opens, and the other way round", () => {
    rememberPickerFolder("payloads", ["/home/u/payloads/etaHEN.bin"], "file");
    expect(pickerStartFolder("payloads")).toBe("/home/u/payloads");
    expect(pickerStartFolder("upload")).toBeUndefined();

    rememberPickerFolder("upload", ["/mnt/games/PPSA01234/"], "folder");
    expect(pickerStartFolder("upload")).toBe("/mnt/games");
    expect(pickerStartFolder("payloads")).toBe("/home/u/payloads");
  });

  it("keeps the folder of the first local path of a multi-pick", () => {
    rememberPickerFolder("install-package", ["remote://nas/a.pkg", "/d/pkgs/a.pkg", "/e/b.pkg"], "file");
    expect(pickerStartFolder("install-package")).toBe("/d/pkgs");
  });

  it("a cancel, a server pick or a console pick leaves the folder as it was", () => {
    rememberPickerFolder("archive", ["/x/a.zip"], "file");
    rememberPickerFolder("archive", [], "file");
    rememberPickerFolder("archive", [null], "file");
    rememberPickerFolder("archive", ["remote://nas/games/b.zip"], "file");
    rememberPickerFolder("archive", ["ps5://192.168.1.2/data/c.zip"], "file");
    expect(pickerStartFolder("archive")).toBe("/x");
  });

  it("no purpose stores nothing", () => {
    rememberPickerFolder(undefined, ["/x/a.zip"], "file");
    expect(storage.getItem(PICKER_LAST_FOLDER_KEY)).toBeNull();
  });

  it("is kept in local storage, across reloads of the module's reader", () => {
    rememberPickerFolder("saves", ["/b/backups"], "folder");
    expect(JSON.parse(storage.getItem(PICKER_LAST_FOLDER_KEY) ?? "{}")).toEqual({
      saves: "/b/backups",
    });
  });

  it("ignores a damaged stored value", () => {
    storage.setItem(PICKER_LAST_FOLDER_KEY, "not json");
    expect(pickerStartFolder("payloads")).toBeUndefined();
    storage.setItem(PICKER_LAST_FOLDER_KEY, JSON.stringify(["/a"]));
    expect(pickerStartFolder("payloads")).toBeUndefined();
    storage.setItem(PICKER_LAST_FOLDER_KEY, JSON.stringify({ payloads: 3, upload: "/u" }));
    expect(pickerStartFolder("payloads")).toBeUndefined();
    expect(pickerStartFolder("upload")).toBe("/u");
    rememberPickerFolder("payloads", ["/p/a.elf"], "file");
    expect(pickerStartFolder("payloads")).toBe("/p");
    expect(pickerStartFolder("upload")).toBe("/u");
  });
});

describe("folderToRemember", () => {
  it("a file reopens in its folder; a source folder in its parent", () => {
    expect(folderToRemember("payloads", "/a/b/c.elf", "file")).toBe("/a/b");
    expect(folderToRemember("upload", "/a/b/Game", "folder")).toBe("/a/b");
    expect(folderToRemember("upload", "/a/b/Game", "any")).toBe("/a/b");
    expect(folderToRemember("upload", "/top.pkg", "file")).toBe("/");
  });

  it("a folder chosen to save into reopens itself", () => {
    expect(folderToRemember("workshop-output", "/out/fpkg/", "folder")).toBe("/out/fpkg");
    expect(folderToRemember("workshop-output", "/", "folder")).toBe("/");
    expect(folderToRemember("workshop-output", "D:\\", "folder")).toBe("D:\\");
    // Its files still reopen in their folder.
    expect(folderToRemember("saves", "/b/backups/x.zip", "file")).toBe("/b/backups");
  });

  it("Windows paths", () => {
    expect(folderToRemember("payloads", "C:\\Users\\u\\Payloads\\a.elf", "file")).toBe("C:\\Users\\u\\Payloads");
    expect(folderToRemember("upload", "D:\\Game", "folder")).toBe("D:\\");
    expect(folderToRemember("upload", "D:\\", "folder")).toBeNull();
  });

  it("nothing for a server, console or content URI", () => {
    expect(folderToRemember("upload", "remote://nas/a.pkg", "file")).toBeNull();
    expect(folderToRemember("upload", "ps5://1.2.3.4/data/a.pkg", "file")).toBeNull();
    expect(folderToRemember("upload", "content://x/y", "file")).toBeNull();
  });
});
