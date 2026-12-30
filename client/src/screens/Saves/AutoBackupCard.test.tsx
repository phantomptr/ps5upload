import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

// A static render reads the store's live state, not its initial one.
vi.mock("zustand", async (orig) => {
  const { liveZustand } = await import("../../test-utils/liveZustand");
  return liveZustand(await orig<typeof import("zustand")>());
});

import AutoBackupCard, { ConsoleCopyChoice, IntervalChoice, firstConsoleDrive } from "./AutoBackupCard";
import {
  consoleCopySupported,
  intervalChoices,
  intervalSupported,
  useAutoSaveBackupStore,
} from "../../state/autoSaveBackup";
import type { ConsoleDrive } from "../../api/saveBackup";
import { useRosterStore } from "../../state/roster";
import { FirstBackupPrompt } from "./AutoBackupConsoles";

describe("automatic backups: a copy on a PS5 drive", () => {
  // The M.2 drive is /mnt/ext1, and /mnt/ext0 is USB extended storage (measured on FW 13.60).
  const m2: ConsoleDrive = { path: "/mnt/ext1", kind: "ext", total_bytes: 1, free_bytes: 1 };
  const usbExtended: ConsoleDrive = { path: "/mnt/ext0", kind: "ext", total_bytes: 1, free_bytes: 1 };
  const usb: ConsoleDrive = { path: "/mnt/usb0", kind: "usb", total_bytes: 1, free_bytes: 1 };
  const render = (p: Partial<Parameters<typeof ConsoleCopyChoice>[0]>) =>
    renderToStaticMarkup(
      <ConsoleCopyChoice
        drive=""
        drives={[m2, usb]}
        connected
        loadError={null}
        status={null}
        onChange={noop}
        {...p}
      />,
    );

  it("is offered only by an engine that can make the copy", () => {
    const base = { enabled: false, dir: "/data/save-backups", keep: 5, hosts: [] };
    expect(consoleCopySupported({ console_drive: "" })).toBe(true);
    expect(consoleCopySupported({})).toBe(false);
    useAutoSaveBackupStore.setState({ settings: { ...base, console_drive: "" } });
    expect(renderToStaticMarkup(<AutoBackupCard />)).toContain("Also keep a copy on a PS5 drive");
    useAutoSaveBackupStore.setState({ settings: base });
    expect(renderToStaticMarkup(<AutoBackupCard />)).not.toContain("auto-save-backup-console");
    useAutoSaveBackupStore.setState({ settings: null, status: null, error: null });
  });

  const internal: ConsoleDrive = { path: "/data", kind: "internal", total_bytes: 1, free_bytes: 1 };

  /* The order of what a reset of the console leaves alone: the reset check counts neither the
   * internal storage nor the M.2, so the copy does not start on them while another drive is in. */
  it("starts on a USB drive, else USB extended storage, else the M.2, else the internal storage", () => {
    expect(firstConsoleDrive([internal, m2, usbExtended, usb])).toBe("/mnt/usb0");
    expect(firstConsoleDrive([internal, m2, usbExtended])).toBe("/mnt/ext0");
    expect(firstConsoleDrive([internal, m2])).toBe("/mnt/ext1");
    expect(firstConsoleDrive([internal])).toBe("/data");
    expect(firstConsoleDrive([])).toBeNull();
  });

  it("says a reset or a format can wipe the copies, and warns more on the internal storage", () => {
    const html = render({ drives: [internal, m2] });
    // The M.2 drive is named too: a reset can take what is on it with the internal storage.
    expect(html).toContain(
      "A console reset wipes the internal storage and can wipe the M.2 drive too, and formatting a drive wipes that drive",
    );
    expect(html).toContain("the copy on a computer or network share is the safer one");
    expect(html).not.toContain("auto-save-backup-console-internal-warn");
    const on = render({ drive: "/data", drives: [internal, m2] });
    expect(on).toMatch(/<option value="\/data" selected="">Internal storage \(\/data\)<\/option>/);
    expect(on).toContain("auto-save-backup-console-internal-warn");
    expect(on).toContain("lost if the PS5 is reset");
  });

  it("is off with no drive picker until switched on", () => {
    const html = render({});
    expect(html).toContain("Also keep a copy on a PS5 drive");
    expect(html).toContain("ps5upload/save-backups");
    expect(html).not.toContain("auto-save-backup-console-drive");
    expect(html).not.toMatch(/checked=""/);
  });

  it("lists the PS5's M.2 and USB drives with the chosen one selected", () => {
    const html = render({ drive: "/mnt/usb0" });
    expect(html).toMatch(/checked=""/);
    expect(html).toContain(">M.2 drive (/mnt/ext1)</option>");
    expect(html).toMatch(/<option value="\/mnt\/usb0" selected="">USB drive \(\/mnt\/usb0\)<\/option>/);
  });

  // A reset can take the M.2 drive with the internal storage, and the note under the picker says
  // so. A USB drive the PS5 formatted for games is not that drive, and must not be named as it.
  it("does not call USB extended storage the M.2 drive", () => {
    const html = render({ drive: "/mnt/ext0", drives: [m2, usbExtended, usb] });
    expect(html).toMatch(
      /<option value="\/mnt\/ext0" selected="">USB extended storage \(\/mnt\/ext0\)<\/option>/,
    );
    expect(html).toContain(">M.2 drive (/mnt/ext1)</option>");
    expect(html).not.toContain("M.2 drive (/mnt/ext0)");
  });

  it("keeps a chosen drive that is not plugged in, marked so", () => {
    const html = render({ drive: "/mnt/ext1", drives: [usb] });
    expect(html).toMatch(/<option value="\/mnt\/ext1" selected="">\/mnt\/ext1 \(not plugged in\)<\/option>/);
  });

  it("does not call the chosen drive unplugged before the PS5's drives are read", () => {
    // Loading, no console connected, or the read failed: the drives are not known.
    for (const p of [{ drives: null }, { drives: null, connected: false }, { drives: null, loadError: "down" }]) {
      const html = render({ drive: "/mnt/ext1", ...p });
      expect(html).not.toContain("not plugged in");
      expect(html).toMatch(/<option value="\/mnt\/ext1" selected="">M.2 drive \(\/mnt\/ext1\)<\/option>/);
    }
  });

  it("can't be switched on with no drive, and says why", () => {
    const html = render({ drives: [] });
    expect(html).toContain("auto-save-backup-console-none");
    expect(html).toMatch(/<input type="checkbox" disabled=""/);
    expect(render({ connected: false, drives: null })).toContain("Connect to a PS5 to choose its drive.");
  });

  it("shows the last copy result", () => {
    const html = render({
      drive: "/mnt/ext0",
      status: { at: 1_700_000_000_000, drive: "/mnt/ext0", copied: 2, skipped: 1, failed: 0, note: "/mnt/ext0 is not plugged in or not mounted" },
    });
    expect(html).toContain("2 copied, 1 skipped, 0 failed.");
    expect(html).toContain("/mnt/ext0 is not plugged in or not mounted");
  });
});

const noop = () => {};

describe("automatic backups: how often", () => {
  it("offers 5 minutes to a day, with what the engine has in its place", () => {
    expect(intervalChoices(10)).toEqual([5, 10, 30, 60, 360, 1440]);
    // An engine before the choice sends none: it backs up every 10 minutes.
    expect(intervalChoices(undefined)).toEqual([5, 10, 30, 60, 360, 1440]);
    // One set through the API stays listed, in order.
    expect(intervalChoices(45)).toEqual([5, 10, 30, 45, 60, 360, 1440]);
  });

  it("names each choice and selects the engine's", () => {
    const html = renderToStaticMarkup(<IntervalChoice minutes={60} onChange={noop} />);
    expect(html).toContain("Back up every");
    for (const label of ["5 min", "10 min", "30 min", "1 hour", "6 hours", "1 day"]) {
      expect(html).toContain(`>${label}</option>`);
    }
    expect(html).toMatch(/<option value="60" selected="">1 hour<\/option>/);
    // No setting yet: 10 minutes, what the engine does.
    expect(renderToStaticMarkup(<IntervalChoice minutes={undefined} onChange={noop} />)).toMatch(
      /<option value="10" selected="">10 min<\/option>/,
    );
    expect(renderToStaticMarkup(<IntervalChoice minutes={45} onChange={noop} />)).toMatch(
      /<option value="45" selected="">45 min<\/option>/,
    );
  });
});

describe("automatic backups: the card", () => {
  const base = { enabled: false, dir: "/data/save-backups", keep: 5, hosts: [] };
  afterEach(() => useAutoSaveBackupStore.setState({ settings: null, status: null, error: null }));

  it("offers the interval only when the engine has one", () => {
    expect(intervalSupported({ interval_minutes: 30 })).toBe(true);
    expect(intervalSupported({})).toBe(false);
    expect(intervalSupported(null)).toBe(false);
    useAutoSaveBackupStore.setState({ settings: { ...base, interval_minutes: 30 } });
    expect(renderToStaticMarkup(<AutoBackupCard />)).toContain("Back up every");
    // An engine before 12.5.1 ignores the choice: no picker that snaps back.
    useAutoSaveBackupStore.setState({ settings: base });
    const html = renderToStaticMarkup(<AutoBackupCard />);
    expect(html).toContain("Versions to keep");
    expect(html).not.toContain("Back up every");
  });

  it("shows why when the settings could not be read", () => {
    useAutoSaveBackupStore.setState({ settings: null, error: "engine down" });
    const html = renderToStaticMarkup(<AutoBackupCard />);
    expect(html).toContain("auto-save-backup-error");
    expect(html).toContain("engine down");
    useAutoSaveBackupStore.setState({ settings: null, error: null });
    expect(renderToStaticMarkup(<AutoBackupCard />)).toBe("");
  });
});

describe("automatic backups: which consoles (#1047)", () => {
  const base = { enabled: true, dir: "/data/save-backups", keep: 5, skipped_hosts: [] as string[] };
  afterEach(() => {
    useAutoSaveBackupStore.setState({ settings: null, status: null, error: null });
    useRosterStore.setState({ profiles: [] });
  });

  it("asks about a console added later and leaves it unticked; the earlier ones stay ticked", () => {
    useRosterStore.setState({
      profiles: [
        { host: "10.0.0.2", name: "Living room" },
        { host: "100.64.0.9", name: "Friend's PS5" },
      ] as never,
    });
    useAutoSaveBackupStore.setState({ settings: { ...base, hosts: ["10.0.0.2"] } });
    const html = renderToStaticMarkup(<AutoBackupCard />);
    expect(html).toContain("Consoles to back up");
    expect(html).toContain("New console Friend&#x27;s PS5 isn&#x27;t in automatic backups. Add it?");
    expect(html.match(/data-testid="auto-save-backup-new-console"/g)).toHaveLength(1);
    expect(html.match(/checked=""/g)?.length).toBe(2); // Living room + the backups switch
  });

  it("does not ask again about a console left out", () => {
    useRosterStore.setState({ profiles: [{ host: "100.64.0.9", name: "Friend" }] as never });
    useAutoSaveBackupStore.setState({ settings: { ...base, hosts: [], skipped_hosts: ["100.64.0.9"] } });
    expect(renderToStaticMarkup(<AutoBackupCard />)).not.toContain("auto-save-backup-new-console");
  });

  it("says how big a console's first backup is before it starts", () => {
    const html = renderToStaticMarkup(
      <FirstBackupPrompt
        sizing={{ host: "100.64.0.9", state: "counted", saves: 118, bytes: 10_720_337_536 }}
        name="Friend"
        enabled
        onStart={noop}
        onSkip={noop}
      />,
    );
    expect(html).toContain("Friend has 118 saves (9.98 GiB)");
    expect(html).toContain("Start backup");
    expect(html).toContain("Not now");
    const counting = renderToStaticMarkup(
      <FirstBackupPrompt sizing={{ host: "h", state: "counting" }} name="Friend" enabled onStart={noop} onSkip={noop} />,
    );
    expect(counting).toContain("Counting the saves on Friend");
    expect(counting).toMatch(/<button[^>]*disabled=""[^>]*>.*Start backup/);
  });
});

describe("automatic backups: a round with nothing new (#1187)", () => {
  const settings = { enabled: true, dir: "/data/save-backups", keep: 5, hosts: [], skipped_hosts: [] as string[] };
  const status = { running: false, last_at: Date.UTC(2026, 11, 12, 12, 0), backed_up: 0, failed: 0, last_error: null };
  afterEach(() => useAutoSaveBackupStore.setState({ settings: null, status: null, error: null }));

  it("shows when it last checked, and that nothing had changed", () => {
    useAutoSaveBackupStore.setState({ settings, status } as never);
    const html = renderToStaticMarkup(<AutoBackupCard />);
    expect(html).toContain("Last check:");
    expect(html).toContain("no new changes");
    expect(html).not.toContain("0 backed up");
  });

  it("keeps the counts for a round that copied something", () => {
    useAutoSaveBackupStore.setState({ settings, status: { ...status, backed_up: 3 } } as never);
    const html = renderToStaticMarkup(<AutoBackupCard />);
    expect(html).toContain("3 backed up");
    expect(html).not.toContain("no new changes");
  });
});
