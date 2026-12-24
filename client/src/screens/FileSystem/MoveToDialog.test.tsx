import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../state/lang", () => ({
  useTr: () =>
    (key: string, vars?: Record<string, string | number>, fallback?: string) => {
      let s = fallback ?? key;
      for (const [k, v] of Object.entries(vars ?? {})) s = s.replace(`{${k}}`, String(v));
      return s;
    },
}));

import type { Volume } from "../../api/ps5";
import { MemoryRouter } from "react-router";
import { MoveToDialog, type MoveItem } from "./MoveToDialog";

const data: Volume = {
  path: "/data",
  mount_from: "/dev/x",
  fs_type: "ufs",
  total_bytes: 1000,
  free_bytes: 400,
  writable: true,
} as Volume;

const base = {
  open: true,
  host: "192.0.2.5",
  addr: "192.0.2.5:9113",
  items: [{ path: "/data/game", name: "game", size: 10 }],
  volumes: [data],
  startPath: "/data",
  onCancel: () => undefined,
  onConfirm: () => undefined,
};

// No DOM here (vitest in node): render to markup and check what a user would see.
describe("Move to…: saved servers (#953)", () => {
  it("lists each saved server with Copy and Move, and says a move removes the originals only after a check", () => {
    const html = renderToStaticMarkup(
      <MoveToDialog
        {...base}
        servers={[
          { id: "a1", name: "NAS" },
          { id: "b2", name: "Backup FTP" },
        ]}
        onServer={() => undefined}
      />,
    );
    expect(html).toContain('data-testid="move-servers"');
    expect(html).toContain("Saved servers");
    expect(html).toContain("NAS");
    expect(html).toContain("Backup FTP");
    expect(html.split("Move there…").length - 1).toBe(2);
    expect(html.split("Copy there…").length - 1).toBe(2);
    expect(html).toContain("checks the copy, then removes the originals from the PS5");
  });

  it("shows no server section without servers or without a handler", () => {
    expect(renderToStaticMarkup(<MoveToDialog {...base} onServer={() => undefined} />)).not.toContain("move-servers");
    expect(renderToStaticMarkup(<MoveToDialog {...base} servers={[{ id: "a1", name: "NAS" }]} />)).not.toContain(
      "move-servers",
    );
  });
});

describe("Move to…: drive names (#1161)", () => {
  it("names the drives and says which drive the destination is on", () => {
    const usb0 = { ...data, path: "/mnt/usb0", fs_type: "exfatfs", drive_id: "exfat-2-1", drive_name: "Backup HDD" } as Volume;
    const usb1 = { ...data, path: "/mnt/usb1", fs_type: "exfatfs", drive_id: "exfat-1-1", drive_name: "Games SSD" } as Volume;
    const html = renderToStaticMarkup(
      <MoveToDialog {...base} volumes={[data, usb0, usb1]} startPath="/mnt/usb0/homebrew" />,
    );
    expect(html).toContain("Backup HDD");
    expect(html).toContain("Games SSD");
    expect(html).toContain('data-testid="move-dest-drive"');
    expect(html).toContain("To Backup HDD (/mnt/usb0).");
  });

  it("says nothing about a drive without a name", () => {
    const html = renderToStaticMarkup(<MoveToDialog {...base} startPath="/data/homebrew" />);
    expect(html).not.toContain("move-dest-drive");
  });
});

describe("Move to… another drive", () => {
  const usb = { ...data, path: "/mnt/usb0", free_bytes: 50 } as Volume;
  const html = (item: Partial<MoveItem>) =>
    renderToStaticMarkup(
      <MemoryRouter>
        <MoveToDialog
          {...base}
          volumes={[data, usb]}
          startPath="/mnt/usb0/homebrew"
          items={[{ path: "/data/game", name: "game", size: null, ...item }]}
          onStopMeasuring={() => undefined}
        />
      </MemoryRouter>,
    );

  it("never says a folder of unknown size copies 0 B", () => {
    expect(html({})).toContain("The size isn&#x27;t known");
    expect(html({ measuring: true })).toContain("Measuring the size…");
    expect(html({ measuring: true })).toContain("Stop measuring");
    expect(html({})).not.toContain("copies 0 B");
  });

  it("refuses a measured folder that won't fit, with a way to make room", () => {
    const no = html({ size: 90 });
    expect(no).toContain("won&#x27;t fit there");
    expect(no).toContain("/cleanup?plan=1&amp;need=90");
    expect(html({ size: 10 })).not.toContain("/cleanup?");
  });
});
