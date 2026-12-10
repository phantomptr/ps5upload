import { describe, expect, it } from "vitest";

import type { DriveSensor } from "../../api/ps5";
import { formatBytes } from "../../lib/format";
import { drivePartitionRows, m2PartitionRow } from "./drivePartitions";

/** A 1 TB USB drive with a small first partition and a big second one, as the helper sends it. */
const TWO_PARTITIONS: DriveSensor = {
  device: "/dev/da1",
  size_bytes: 1000204886016,
  temp_err: -1,
  // The drive-level fields: the first partition only.
  fs_total_bytes: 206472192,
  fs_used_bytes: 1536,
  fs_free_bytes: 206470656,
  mount_point: "/mnt/usb0",
  partitions: [
    {
      mount_point: "/mnt/usb0",
      mount_from: "/dev/da1p1",
      fs_type: "exfatfs",
      fs_total_bytes: 206472192,
      fs_used_bytes: 1536,
      fs_free_bytes: 206470656,
    },
    {
      mount_point: "/mnt/usb1",
      mount_from: "/dev/da1p2",
      fs_type: "exfatfs",
      fs_total_bytes: 999960870912,
      fs_used_bytes: 952259182592,
      fs_free_bytes: 47701688320,
    },
  ],
};

describe("the partitions under a drive on the Drives card", () => {
  it("lists every partition with its own size and free space", () => {
    const rows = drivePartitionRows(TWO_PARTITIONS);
    expect(rows.map((r) => [r.mountPoint, r.fsType, r.name])).toEqual([
      ["/mnt/usb0", "exfatfs", "da1p1"],
      ["/mnt/usb1", "exfatfs", "da1p2"],
    ]);
    expect(formatBytes(rows[0].freeBytes)).toBe("197 MiB");
    expect(formatBytes(rows[0].totalBytes)).toBe("197 MiB");
    // The big partition's own free space, not the small first one's next to the whole disk.
    expect(formatBytes(rows[1].freeBytes)).toBe("44.4 GiB");
    expect(formatBytes(rows[1].totalBytes)).toBe("931 GiB");
    expect(rows[1].usedFraction).toBeCloseTo(0.952, 3);
    expect(rows.map((r) => r.usedPct)).toEqual([0, 95]);
  });

  it("still shows one row from a helper that sends no partitions list", () => {
    const { partitions: _, ...old } = TWO_PARTITIONS;
    const rows = drivePartitionRows(old);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      mountPoint: "/mnt/usb0",
      fsType: "",
      name: "",
      totalBytes: 206472192,
    });
  });

  it("has no rows for a drive with nothing mounted", () => {
    expect(
      drivePartitionRows({ device: "/dev/da2", size_bytes: 1000 }),
    ).toEqual([]);
    expect(
      drivePartitionRows({
        device: "/dev/da2",
        size_bytes: 1000,
        partitions: [],
      }),
    ).toEqual([]);
  });

  it("never shows more free than the partition holds", () => {
    const rows = drivePartitionRows({
      device: "/dev/da3",
      size_bytes: 100,
      partitions: [
        {
          mount_point: "/mnt/usb2",
          mount_from: "/dev/da3p1",
          fs_type: "exfatfs",
          fs_total_bytes: 10,
          fs_used_bytes: 0,
          fs_free_bytes: 20,
        },
      ],
    });
    expect(rows[0].freeBytes).toBe(10);
    expect(rows[0].usedFraction).toBe(0);
  });
});

describe("the M.2 SSD on the Console Storage card", () => {
  const internal = {
    label: "Internal SSD",
    fs_total_bytes: 600,
    fs_used_bytes: 500,
    fs_free_bytes: 90,
  };

  it("is there when the helper lists a mounted M.2", () => {
    const m2 = m2PartitionRow([
      internal,
      {
        label: "M.2 Expansion",
        fs_total_bytes: 2000398934016,
        fs_used_bytes: 0,
        fs_free_bytes: 657129996288,
      },
    ]);
    expect(m2).toMatchObject({
      mountPoint: "/mnt/ext1",
      fsType: "",
      name: "",
      usedPct: 67,
    });
    expect(formatBytes(m2!.totalBytes)).toBe("1.82 TiB");
  });

  it("is not there without one", () => {
    expect(m2PartitionRow(undefined)).toBeNull();
    expect(m2PartitionRow([internal])).toBeNull();
    expect(
      m2PartitionRow([
        {
          label: "M.2 Expansion",
          fs_total_bytes: 0,
          fs_used_bytes: 0,
          fs_free_bytes: 0,
        },
      ]),
    ).toBeNull();
  });
});
