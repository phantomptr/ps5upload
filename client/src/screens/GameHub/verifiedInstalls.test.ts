import { describe, expect, it } from "vitest";
import type { ExternalPkg } from "../../api/ps5";
import type { QueueItem } from "../../state/uploadQueue";
import type { FoundPackage } from "./addonSources";
import type { InstalledAddon } from "./installedAddons";
import {
  verifiedInstallKeys,
  versionWithVerified,
  withVerifiedAddons,
} from "./verifiedInstalls";

const TID = "PPSA01234";
const HOST = "10.0.0.2";
const cid = (label: string) => `UP0000-${TID}_00-${label}`;
const path = (label: string) => `/mnt/usb1/DLC/${cid(label)}.pkg`;

function pkg(label: string): ExternalPkg {
  return {
    path: path(label),
    drive: "/mnt/usb1",
    name: `${cid(label)}.pkg`,
    size: 1320866,
    contentId: cid(label),
    titleId: TID,
    platform: "ps5",
  };
}

function found(
  label: string,
  kind = "dlc",
  version = "01.000.000",
): FoundPackage {
  const p = pkg(label);
  return {
    kind,
    contentId: cid(label),
    title: `Add-on ${label}`,
    source: {
      kind: "console",
      drive: "/mnt/usb1",
      version,
      size: p.size,
      path: p.path,
      pkg: p,
    },
  };
}

function done(
  label: string,
  completedAt: number,
  extra: Partial<QueueItem> = {},
): QueueItem {
  return {
    sourceKind: "install",
    install: { via: "external", pkg: pkg(label) },
    addr: `${HOST}:9113`,
    status: "done",
    installPhase: "done",
    completedAt,
    ...extra,
  } as QueueItem;
}

const had: InstalledAddon = {
  label: "ADDONPACK0001",
  name: "First add-on",
  contentId: cid("ADDONPACK0001"),
  size: 1,
  path: `/user/addcont/${TID}/ADDONPACK0001/ac.pkg`,
  drive: "",
};

describe("verifiedInstallKeys", () => {
  it("counts an install the engine confirmed after the last read", () => {
    const keys = verifiedInstallKeys([done("ADDONPACK0002", 2000)], HOST, 1000);
    expect([...keys]).toEqual([`ps5:${path("ADDONPACK0002")}`]);
  });

  it("leaves out what the last read already saw, other consoles, and unconfirmed or failed installs", () => {
    const items = [
      done("ADDONPACK0002", 500),
      done("ADDONPACK0004", 2000, { addr: "10.0.0.3:9113" }),
      done("ADDONPACK0005", 2000, { installPhase: "unverified" }),
      done("ADDONPACK0006", 2000, {
        status: "failed",
        installPhase: "error",
      }),
      done("ADDONPACK0007", 2000, {
        status: "running",
        installPhase: "installing",
      }),
    ];
    expect(verifiedInstallKeys(items, HOST, 1000).size).toBe(0);
  });

  it("counts an install that may not launch: it is on the console", () => {
    expect(
      verifiedInstallKeys(
        [done("ADDONPACK0002", 2000, { installPhase: "warn" })],
        HOST,
        1000,
      ).size,
    ).toBe(1);
  });
});

describe("withVerifiedAddons", () => {
  const f = [
    found("ADDONPACK0001"),
    found("ADDONPACK0002"),
    found("ADDONPACK0006"),
  ];

  it("adds the add-on of a confirmed install that the read does not have yet", () => {
    const out = withVerifiedAddons(
      [had],
      f,
      new Set([`ps5:${path("ADDONPACK0002")}`]),
    );
    expect(out.map((a) => a.label)).toEqual(["ADDONPACK0001", "ADDONPACK0002"]);
    expect(out[1].name).toBe("Add-on ADDONPACK0002");
  });

  it("keeps one row for an add-on the read already has", () => {
    const out = withVerifiedAddons(
      [had],
      f,
      new Set([`ps5:${path("ADDONPACK0001")}`]),
    );
    expect(out).toEqual([had]);
  });

  it("returns what was read when nothing was confirmed since", () => {
    const installed = [had];
    expect(withVerifiedAddons(installed, f, new Set())).toBe(installed);
  });

  it("ignores an update's install", () => {
    const upd = found("PATCH", "patch", "01.002.000");
    expect(
      withVerifiedAddons([], [upd], new Set([`ps5:${path("PATCH")}`])),
    ).toEqual([]);
  });
});

describe("versionWithVerified", () => {
  const upd = found("PATCH", "patch", "01.002.000");
  const key = new Set([`ps5:${path("PATCH")}`]);

  it("takes a confirmed update newer than what the console reported", () => {
    expect(versionWithVerified("01.000.000", [upd], key)).toBe("01.002.000");
    expect(versionWithVerified(null, [upd], key)).toBe("01.002.000");
  });

  it("keeps the console's version when it is already as new, or nothing was confirmed", () => {
    expect(versionWithVerified("01.003.000", [upd], key)).toBe("01.003.000");
    expect(versionWithVerified("01.000.000", [upd], new Set())).toBe(
      "01.000.000",
    );
  });
});
