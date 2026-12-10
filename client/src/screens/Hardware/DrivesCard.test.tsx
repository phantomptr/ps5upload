import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../state/lang", () => ({
  useTr:
    () =>
    (
      key: string,
      vars?: Record<string, string | number>,
      fallback?: string,
    ) => {
      let s = fallback ?? key;
      for (const [k, v] of Object.entries(vars ?? {}))
        s = s.replace(`{${k}}`, String(v));
      return s;
    },
}));

import type { DriveSensor } from "../../api/ps5";
import { DrivesCard } from "./index";

const part = (mount: string, from: string, total: number, free: number) => ({
  mount_point: mount,
  mount_from: from,
  fs_type: "exfatfs",
  fs_total_bytes: total,
  fs_used_bytes: total - free,
  fs_free_bytes: free,
});

/** A 1 TB drive with a small first partition and a big second one, no temperature sensor. */
const SPLIT: DriveSensor = {
  device: "/dev/da1",
  ident: "Samsung T7",
  size_bytes: 1000204886016,
  temp_err: -1,
  fs_total_bytes: 206472192,
  fs_used_bytes: 1536,
  fs_free_bytes: 206470656,
  mount_point: "/mnt/usb0",
  partitions: [
    part("/mnt/usb0", "/dev/da1p1", 206472192, 206470656),
    part("/mnt/usb1", "/dev/da1p2", 999960870912, 47701688320),
  ],
};

describe("the Drives card", () => {
  it("shows every partition with its own space, not the disk next to the first partition's", () => {
    const out = renderToStaticMarkup(<DrivesCard drives={[SPLIT]} />);
    expect(out).toContain("Samsung T7");
    expect(out).toContain("932 GiB");
    expect(out).toContain("/mnt/usb0");
    expect(out).toContain("197 MiB free of 197 MiB");
    expect(out).toContain("/mnt/usb1");
    expect(out).toContain("44.4 GiB free of 931 GiB");
    expect(out).toContain("exfatfs · da1p2");
    expect(out).toContain("95% used");
    expect(out).toContain("0% used");
    // A drive without a temperature sensor says nothing about it.
    expect(out).not.toContain("No temp sensor");
    expect(out).not.toContain("°C");
  });

  it("puts a drive's temperature next to its size when it has one", () => {
    const out = renderToStaticMarkup(
      <DrivesCard
        drives={[
          {
            ...SPLIT,
            device: "/dev/da2",
            ident: "WD Elements",
            temp_c: 38,
            temp_err: undefined,
          },
        ]}
      />,
    );
    expect(out).toContain("38°C");
  });

  it("still says when a drive cannot be opened", () => {
    const out = renderToStaticMarkup(
      <DrivesCard
        drives={[{ device: "/dev/da3", size_bytes: 0, access_denied: true }]}
      />,
    );
    expect(out).toContain("/dev/da3");
    expect(out).toContain("Access denied");
  });

  it("shows one row from a helper that sends no partitions list", () => {
    const { partitions: _, ...old } = SPLIT;
    const out = renderToStaticMarkup(<DrivesCard drives={[old]} />);
    expect(out).toContain("/mnt/usb0");
    expect(out).toContain("197 MiB free of 197 MiB");
    expect(out).not.toContain("/mnt/usb1");
  });
});
