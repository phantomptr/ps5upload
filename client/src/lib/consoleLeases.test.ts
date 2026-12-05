import { describe, expect, it } from "vitest";

import {
  canonLeaseKey,
  heldByOther,
  installSlotHolder,
  deviceNameText,
  leaseDeviceName,
  installBusyText,
  leaseHitText,
  leaseHolderName,
  leaseInside,
  leaseKeysOverlap,
  leaseRefusalText,
  leasesTouching,
  parseLeaseRefusal,
  parseLeases,
  titleHolders,
  type Lease,
  type LeaseTr,
} from "./consoleLeases";
import english from "../i18n/locales/en";

/** English, from en.ts: what the words say. */
const en: LeaseTr = (k, v) =>
  (english[k] ?? k).replace(/\{(\w+)\}/g, (m: string, n: string) => (n in v ? String(v[n]) : m));

const lease = (over: Partial<Lease>): Lease => ({
  id: 1,
  key: "path:/data/x",
  mode: "write",
  surface: "app",
  device: "aa".repeat(32),
  device_name: "Living room PC",
  client: "c1",
  job: "",
  label: "",
  implicit: false,
  until: 0,
  file: false,
  ...over,
});

describe("lease keys", () => {
  it("folds case on USB and extended drives only, and slashes everywhere", () => {
    expect(canonLeaseKey("path:/mnt/USB0/Games//X/")).toBe("path:/mnt/usb0/games/x");
    expect(canonLeaseKey("path:/data/Games/X/")).toBe("path:/data/Games/X");
    expect(canonLeaseKey("share:SMB://NAS/Games/PS5/")).toBe("share:smb://nas/games/ps5");
    expect(canonLeaseKey("title:ppsa01234")).toBe("title:PPSA01234");
  });

  it("overlaps a path with a folder above or below it, either way", () => {
    expect(leaseKeysOverlap("path:/data/games", "path:/data/games/X/eboot.bin")).toBe(true);
    expect(leaseKeysOverlap("path:/data/games/X", "path:/data/games")).toBe(true);
    expect(leaseKeysOverlap("path:/data/games/X", "path:/data/games/Xtra")).toBe(false);
    expect(leaseKeysOverlap("path:/data/Games", "path:/data/games")).toBe(false);
    expect(leaseKeysOverlap("path:/mnt/ext1/Games", "path:/mnt/ext1/games/x")).toBe(true);
  });

  it("puts a path under a drive, and compares shares without case", () => {
    expect(leaseKeysOverlap("drive:/mnt/usb0", "path:/mnt/USB0/a")).toBe(true);
    expect(leaseKeysOverlap("path:/mnt/usb1/a", "drive:/mnt/usb0")).toBe(false);
    expect(leaseKeysOverlap("share:smb://nas/games/X", "share:smb://NAS/Games")).toBe(true);
    expect(leaseKeysOverlap("share:smb://nas/games", "path:/data/games")).toBe(false);
  });

  it("matches slots and titles only when equal", () => {
    expect(leaseKeysOverlap("slot:install", "slot:install")).toBe(true);
    expect(leaseKeysOverlap("slot:install", "slot:convert")).toBe(false);
    expect(leaseKeysOverlap("title:PPSA01234", "title:ppsa01234")).toBe(true);
  });

  it("badges an entry only for a lease on it or inside it", () => {
    expect(leaseInside("path:/data/games/X/sub", "/data/games/X")).toBe(true);
    expect(leaseInside("path:/data/games/X", "/data/games/X")).toBe(true);
    expect(leaseInside("path:/data", "/data/games/X")).toBe(false);
  });
});

describe("who holds what", () => {
  const me = "bb".repeat(32);
  const leases = [
    lease({ id: 1, key: "path:/data/games/Mine", device: me }),
    lease({ id: 2, key: "path:/data/games/Theirs" }),
    lease({ id: 3, key: "slot:install", device: "console", device_name: "This PS5", mode: "exclusive" }),
    lease({ id: 4, key: "title:ppsa01234", device: "console", device_name: "This PS5", mode: "exclusive" }),
  ];

  it("leaves out this device's own leases", () => {
    expect(heldByOther(leases[0], { device: me })).toBe(false);
    expect(heldByOther(leases[1], { device: me })).toBe(true);
    expect(leasesTouching(leases, "/data/games/Mine/file", { device: me })).toEqual([]);
    expect(leasesTouching(leases, "/data/games/Theirs/file", { device: me }).map((l) => l.id)).toEqual([2]);
  });

  it("without a device, tells windows apart by client", () => {
    expect(heldByOther(lease({ client: "w1" }), { client: "w1" })).toBe(false);
    expect(heldByOther(lease({ client: "w2" }), { client: "w1" })).toBe(true);
  });

  it("finds the install slot's holder and the titles being installed", () => {
    expect(installSlotHolder(leases, { device: me })?.id).toBe(3);
    expect(installSlotHolder(leases, { device: "console" })).toBeNull();
    expect([...titleHolders(leases, { device: me }).keys()]).toEqual(["PPSA01234"]);
  });

  it("reads an odd list without throwing", () => {
    expect(parseLeases(null)).toEqual([]);
    expect(parseLeases([{ key: "slot:install", implicit: true }, { nope: 1 }, 3])).toHaveLength(1);
  });
});

describe("the words", () => {
  it("names the console's own work This PS5, in the user's language", () => {
    expect(leaseDeviceName({ device: "console", device_name: "This PS5" }, en)).toBe("This PS5");
    const de: LeaseTr = (k, v) => (k === "cw_lease_this_ps5" ? "Diese PS5" : en(k, v));
    expect(leaseDeviceName({ device: "console", device_name: "This PS5" }, de)).toBe("Diese PS5");
    expect(leaseDeviceName({ device: "aa", device_name: "" }, en)).toBe("Another device");
    expect(leaseDeviceName({ device: "aa", device_name: "Phone" }, en)).toBe("Phone");
  });

  it("words the helper's English stand-ins for an unnamed device (an upload from another device)", () => {
    const de: LeaseTr = (k, v) => (k === "cw_lease_another_device" ? "Ein anderes Gerät" : k === "cw_lease_this_ps5" ? "Diese PS5" : en(k, v));
    // an implicit upload lease: device "unknown" when more than one device is online
    expect(leaseDeviceName({ device: "unknown", device_name: "Another device" }, de)).toBe("Ein anderes Gerät");
    expect(leaseDeviceName({ device: "ab".repeat(32), device_name: "A device" }, de)).toBe("Ein anderes Gerät");
    expect(deviceNameText("Another device", de)).toBe("Ein anderes Gerät");
    expect(deviceNameText("A device", de)).toBe("Ein anderes Gerät");
    expect(deviceNameText("This PS5", de)).toBe("Diese PS5");
    expect(deviceNameText("Living room PC", de)).toBe("Living room PC");
  });

  it("words each refusal with the device and the item", () => {
    const hit = { token: "path_writing", key: "path:/data/games/X", device: "aa", device_name: "Phone", label: "", message: "m" };
    expect(leaseHitText(hit, en)).toBe(
      "X is still being copied to the PS5 from Phone. Stop that copy first, or try again when it finishes.",
    );
    expect(leaseHitText({ ...hit, token: "path_changing" }, en, "Folder")).toBe("Phone is moving or deleting Folder right now.");
    expect(leaseHitText({ ...hit, token: "install_busy", device: "console", label: "Installing Astro Bot" }, en)).toBe(
      "This PS5 is installing on this PS5 (Installing Astro Bot). Try again when it's done.",
    );
    expect(leaseHitText({ ...hit, token: "something_new", message: "Plain fallback." }, en)).toBe("Plain fallback.");
  });
});

describe("a refusal the helper sent as an error", () => {
  it("reads the token, the device and the name back from the English message", () => {
    const raw =
      "fs_delete failed: path_writing: Game X is still being copied to the PS5 from Living room PC. Stop that copy first, or try again when it finishes.";
    const hit = parseLeaseRefusal(raw);
    expect(hit?.token).toBe("path_writing");
    expect(hit?.device_name).toBe("Living room PC");
    expect(hit?.name).toBe("Game X");
  });

  it("knows This PS5 is the console", () => {
    const hit = parseLeaseRefusal("install_busy: This PS5 is installing on this PS5 (Installing Astro Bot). Try again when it's done.");
    expect(hit?.device).toBe("console");
    expect(hit?.label).toBe("Installing Astro Bot");
  });

  it("translates it, and falls back to the English message when the shape is new", () => {
    const fr: LeaseTr = (k, v) =>
      k === "cw_lease_path_changing" ? `${v.device} déplace ou supprime ${v.name} en ce moment.` : en(k, v);
    expect(leaseRefusalText("path_changing: Phone is moving or deleting Saves right now.", fr)).toBe(
      "Phone déplace ou supprime Saves en ce moment.",
    );
    expect(leaseRefusalText("path_reading: Something worded differently.", en)).toBe("Something worded differently.");
    expect(leaseRefusalText("fs_move_exists", en)).toBeNull();
  });
});

describe("who holds it, as the apps name them", () => {
  it("names the page, the console and an app on a device", () => {
    expect(leaseHolderName({ surface: "minion", device: "console", device_name: "This PS5" }, en)).toBe("The PS5's own page");
    expect(leaseHolderName({ surface: "helper", device: "console", device_name: "This PS5" }, en)).toBe("This PS5");
    expect(leaseHolderName({ surface: "app", device: "ab".repeat(32), device_name: "Desk" }, en)).toBe("PS5Upload on Desk");
    expect(leaseHolderName({ surface: "mcp", device: "ab".repeat(32), device_name: "A device" }, en)).toBe(
      "PS5Upload on another device",
    );
    expect(leaseHolderName({ surface: "engine_queue", device: "ab".repeat(32), device_name: "" }, en)).toBe(
      "PS5Upload on another device",
    );
  });

  it("words an install refusal with what the holder does", () => {
    const hit = { token: "install_busy", key: "slot:install", surface: "app", device: "ab".repeat(32), device_name: "Desk", message: "" };
    expect(installBusyText({ ...hit, label: "Installing Astro Bot" }, en)).toBe(
      "PS5Upload on Desk is using this PS5's installer (Installing Astro Bot). Wait for it to finish, then try again.",
    );
    expect(installBusyText({ ...hit, label: " " }, en)).toBe(
      "PS5Upload on Desk is installing on this PS5. Wait for it to finish, then try again.",
    );
  });
});
