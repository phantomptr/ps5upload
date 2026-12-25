// What a running (or just finished) transfer can say beyond bytes and files, all optional
// fields on the engine's job snapshot, so a field the engine does not send yet shows nothing:
//
//   phase = "skipping"            7z/RAR resume: the decoder is discarding data the console
//                                 already has (skip_done_bytes of skip_total_bytes)
//   phase = "measuring"           RAR with entries of unknown size: they are decoded first to learn
//                                 it (measure_done_bytes so far), which can take a long time
//   phase = "listing"             a compressed tar nobody inspected is decoded once to list its
//                                 files (listing_done_bytes of listing_total_bytes of the archive)
//   bottleneck                    what limited the transfer: AVA1's own words, "network",
//                                 "source", "console drive", "console workers", "console memory"
//                                 (Running when the engine reports it live, and always in the
//                                 finished job's commit_ack)
//   commit_ack.warning            a finished upload whose files the console did not confirm
//                                 saved in place (the engine stopped waiting): shown as a warning
//   settling                      files are still settling on the console after the job
//                                 finished (the engine sees `unswept` > 0): "Finishing on the console"
//   settle_files_left/_total      with `settling`: how many files the console still has to make
//                                 permanent, and the most it had (the "N of M" and the time left)
//   verifying                     every byte is on the console and it is reading the last large
//                                 files back from its drive to check them (#783): "Verifying on the
//                                 console"
//   verify_left_bytes/_total_bytes with `verifying`, from a helper that says (#873): bytes it still
//                                 has to read back, and the most it had since the last byte: "Checking
//                                 on the PS5: X of Y" and a time left
//   console_quiet_ms              once the console has every byte (#873): how long since it last
//                                 confirmed anything new. Small while it gets on with the files;
//                                 past a minute the row says so ("The PS5 has reported no
//                                 progress for ...")
//   route / route_reason          a console-to-console copy (#433): "direct" between the consoles,
//                                 or "relay" through this computer and why (live while running, and
//                                 in the finished job's commit_ack)
//   damaged_blocks                1 MiB blocks that arrived damaged and were sent again; files_restarted:
//                                 files sent again from the start because they arrived different (live,
//                                 and in the finished job's commit_ack)
//   commit_ack.changed_count      files that were written to while they were being sent, and the first
//   commit_ack.changed_files      of them by name: the console may hold a mix of old and new
//   link / link_mbps              which network a transfer to a console with a USB Ethernet adapter
//                                 takes: "usb" (the adapter's own address, at link_mbps) or
//                                 "console" (its own network). Only for a console that reported an
//                                 adapter; never the same thing as `route`
//
// The contract is written down in protocol/ps5upload-ava1/PROFILE.md §8.

export type BottleneckCause = "network" | "source" | "disk" | "workers" | "memory";

export interface JobLive {
  skipping: boolean;
  skipDoneBytes: number;
  skipTotalBytes: number;
  /** A RAR is being decoded to learn sizes its headers do not give: bytes decoded so far. */
  measuringBytes?: number;
  /** A compressed tar is being decoded to list its files (a tar has no index): bytes of the
   *  archive file read so far, of its size. */
  listingDoneBytes?: number;
  listingTotalBytes?: number;
  bottleneck: BottleneckCause | null;
  settling: boolean;
  /** Every byte is on the console and it is reading the last large files back to check them. */
  verifying?: boolean;
  /** While verifying: bytes the console still has to read back, and the most it had since the
   *  last byte. Absent when the helper does not say (the line then shows no figures). */
  verifyLeft?: number;
  verifyTotal?: number;
  /** While settling: files the console still has to make permanent, and the most it had. Absent
   *  when the engine does not send the counts (the line then shows no number). */
  settleLeft?: number;
  settleTotal?: number;
  /** The console has every byte and has confirmed nothing new for this long (only from
   *  QUIET_AFTER_MS on: a console that is getting on with the files is not quiet). */
  quietMs?: number;
  /** A finished job that carries the engine's "console did not confirm saving" warning. */
  unsettled?: boolean;
  /** A console-to-console copy's route, and why it went through this computer. */
  route?: "direct" | "relay";
  routeReason?: string;
  /** A console with a USB Ethernet adapter: the transfer goes over the adapter ("usb") or the
   *  console's own network ("console"), and the adapter's link speed (Mbit/s) when known. */
  link?: "usb" | "console";
  linkMbps?: number;
  /** 1 MiB blocks that arrived damaged and were sent again. */
  damagedBlocks?: number;
  /** Files sent again from the start because they arrived different from what was read. */
  filesRestarted?: number;
  /** Files written to while they were being sent, and the first of them by name. */
  changedCount?: number;
  changedFiles?: string[];
}

/** The snapshot fields this module reads (all optional). */
export interface JobLiveFields {
  phase?: string | null;
  skip_done_bytes?: number | null;
  skip_total_bytes?: number | null;
  measure_done_bytes?: number | null;
  listing_done_bytes?: number | null;
  listing_total_bytes?: number | null;
  bottleneck?: string | null;
  settling?: boolean | null;
  verifying?: boolean | null;
  verify_left_bytes?: number | null;
  verify_total_bytes?: number | null;
  settle_files_left?: number | null;
  settle_files_total?: number | null;
  console_quiet_ms?: number | null;
  route?: string | null;
  route_reason?: string | null;
  link?: string | null;
  link_mbps?: number | null;
  damaged_blocks?: number | null;
  files_restarted?: number | null;
  commit_ack?: {
    bottleneck?: string | null;
    warning?: string | null;
    route?: string | null;
    route_reason?: string | null;
    damaged_blocks?: number | null;
    files_restarted?: number | null;
    changed_count?: number | null;
    changed_files?: unknown;
  } | null;
}

/** How long the console may confirm nothing new, once it has every byte, before the row says so.
 *  The engine's own log line comes at the same point (`progress::QUIET_AFTER`). */
export const QUIET_AFTER_MS = 60_000;

/** Maps the engine's bottleneck word (`ps5upload_ava1::progress::bottleneck_name`) to a
 *  cause; `none`, empty or an unknown word is no cause. */
export function bottleneckCause(
  word: string | null | undefined,
): BottleneckCause | null {
  switch ((word ?? "").trim().toLowerCase()) {
    case "network":
      return "network";
    case "source":
      return "source";
    case "console drive":
    case "disk":
      return "disk";
    case "console workers":
    case "workers":
      return "workers";
    case "console memory":
    case "memory":
      return "memory";
    default:
      return null;
  }
}

/** The live notes of one snapshot, or undefined when it carries none (the common case today),
 *  so a state record only grows a field when there is something to show. */
export function jobLiveFromSnapshot(
  snap: JobLiveFields | null | undefined,
): JobLive | undefined {
  if (!snap) return undefined;
  const skipping = snap.phase === "skipping";
  const measuring = snap.phase === "measuring";
  const listing = snap.phase === "listing";
  const skipDoneBytes = Math.max(0, Number(snap.skip_done_bytes) || 0);
  const skipTotalBytes = Math.max(0, Number(snap.skip_total_bytes) || 0);
  const bottleneck = bottleneckCause(snap.bottleneck ?? snap.commit_ack?.bottleneck);
  const settling = snap.settling === true;
  const verifying = !settling && snap.verifying === true;
  const warning = snap.commit_ack?.warning;
  const unsettled = typeof warning === "string" && warning.trim() !== "";
  const routeWord = snap.route ?? snap.commit_ack?.route;
  const route = routeWord === "direct" || routeWord === "relay" ? routeWord : undefined;
  const reasonWord = (snap.route_reason ?? snap.commit_ack?.route_reason ?? "").trim();
  const routeReason = route === "relay" && reasonWord ? reasonWord : undefined;
  const link = snap.link === "usb" || snap.link === "console" ? snap.link : undefined;
  const mbps = Number(snap.link_mbps) || 0;
  const linkMbps = link === "usb" && mbps > 0 ? mbps : undefined;
  const quietFor = Number(snap.console_quiet_ms) || 0;
  const quietMs = quietFor >= QUIET_AFTER_MS ? quietFor : undefined;
  const damagedBlocks = Math.max(0, Number(snap.damaged_blocks ?? snap.commit_ack?.damaged_blocks) || 0);
  const filesRestarted = Math.max(0, Number(snap.files_restarted ?? snap.commit_ack?.files_restarted) || 0);
  const names = snap.commit_ack?.changed_files;
  const changedFiles = Array.isArray(names) ? names.filter((n): n is string => typeof n === "string") : [];
  const changedCount = Math.max(changedFiles.length, Number(snap.commit_ack?.changed_count) || 0);
  if (
    !skipping && !measuring && !listing && !bottleneck && !settling && !verifying && !unsettled && !route && !link &&
    !quietMs && !damagedBlocks && !filesRestarted && !changedCount
  )
    return undefined;
  const counted =
    settling && typeof snap.settle_files_left === "number" && Number.isFinite(snap.settle_files_left);
  const settleLeft = counted ? Math.max(0, snap.settle_files_left as number) : 0;
  const settleTotal = counted
    ? Math.max(settleLeft, Number(snap.settle_files_total) || 0)
    : 0;
  const verifyTotal = verifying ? Math.max(0, Number(snap.verify_total_bytes) || 0) : 0;
  const verifyLeft = Math.min(verifyTotal, Math.max(0, Number(snap.verify_left_bytes) || 0));
  return {
    skipping,
    skipDoneBytes,
    skipTotalBytes,
    ...(measuring ? { measuringBytes: Math.max(0, Number(snap.measure_done_bytes) || 0) } : {}),
    ...(listing
      ? {
          listingDoneBytes: Math.max(0, Number(snap.listing_done_bytes) || 0),
          listingTotalBytes: Math.max(0, Number(snap.listing_total_bytes) || 0),
        }
      : {}),
    bottleneck,
    settling,
    ...(verifying ? { verifying } : {}),
    ...(verifyTotal > 0 ? { verifyLeft, verifyTotal } : {}),
    ...(counted ? { settleLeft, settleTotal } : {}),
    ...(quietMs ? { quietMs } : {}),
    ...(unsettled ? { unsettled } : {}),
    ...(route ? { route } : {}),
    ...(routeReason ? { routeReason } : {}),
    ...(link ? { link } : {}),
    ...(linkMbps ? { linkMbps } : {}),
    ...(damagedBlocks ? { damagedBlocks } : {}),
    ...(filesRestarted ? { filesRestarted } : {}),
    ...(changedCount ? { changedCount, changedFiles } : {}),
  };
}
