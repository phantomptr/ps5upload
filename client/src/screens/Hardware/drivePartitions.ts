import type { DriveSensor, FixedStorageEntry } from "../../api/ps5";

/** One row under a drive on the Drives card: a mounted partition with its own space. */
export interface DrivePartitionRow {
  /** `/mnt/usb1` */
  mountPoint: string;
  /** `exfatfs`; "" when the helper did not say (one from before the partitions list). */
  fsType: string;
  /** The partition's device name without `/dev/`: `da1p2`; "" when not known. */
  name: string;
  totalBytes: number;
  freeBytes: number;
  /** 0..1 of the partition in use. */
  usedFraction: number;
  /** The same, as a whole percent for the "N% used" line. */
  usedPct: number;
}

function row(
  mountPoint: string,
  fsType: string,
  from: string,
  total: number,
  free: number,
): DrivePartitionRow {
  const freeBytes = Math.min(total, Math.max(0, free));
  return {
    mountPoint,
    fsType,
    name: from.replace(/^\/dev\//, ""),
    totalBytes: total,
    freeBytes,
    usedFraction: total > 0 ? (total - freeBytes) / total : 0,
    usedPct: total > 0 ? Math.round(((total - freeBytes) / total) * 100) : 0,
  };
}

/**
 * The partitions of one drive, each with its own size and free space. A drive's own `fs_*` fields
 * are only its first mounted partition: a drive with a small first partition read as the size of
 * the whole disk next to that partition's free space. A helper from before the list sends only
 * those fields, and they still make one row.
 */
export function drivePartitionRows(d: DriveSensor): DrivePartitionRow[] {
  if (d.partitions && d.partitions.length > 0) {
    return d.partitions
      .filter((p) => p.fs_total_bytes > 0)
      .map((p) =>
        row(
          p.mount_point,
          p.fs_type,
          p.mount_from,
          p.fs_total_bytes,
          p.fs_free_bytes,
        ),
      );
  }
  if (d.fs_total_bytes != null && d.fs_total_bytes > 0) {
    return [
      row(d.mount_point ?? "", "", "", d.fs_total_bytes, d.fs_free_bytes ?? 0),
    ];
  }
  return [];
}

/** Where the PS5 mounts an M.2 SSD; the helper's `storage` entry for it is labelled "M.2 Expansion". */
export const M2_MOUNT_POINT = "/mnt/ext1";
const M2_LABEL = "M.2 Expansion";

/**
 * The M.2 SSD as one partition row, or null when none is mounted. The helper lists it in
 * `storage` only when `/mnt/ext1` is a mount of its own; an older helper could list /mnt's tmpfs
 * for a bare folder, so an entry with no size is not taken for a drive either.
 */
export function m2PartitionRow(
  storage: FixedStorageEntry[] | undefined,
): DrivePartitionRow | null {
  const m2 = storage?.find((s) => s.label === M2_LABEL && s.fs_total_bytes > 0);
  if (!m2) return null;
  return row(M2_MOUNT_POINT, "", "", m2.fs_total_bytes, m2.fs_free_bytes);
}
