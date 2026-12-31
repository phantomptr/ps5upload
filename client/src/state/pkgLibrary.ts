import { installPathFallbackOptionsFor } from "./consoleSettings";
import { displayPath, isRemotePath, parseConsoleFilePath } from "../lib/remotePath";
import { useConnectionsStore } from "./connections";
import { staticTranslator as tx, trStatic } from "../lib/trStatic";
import { askInstall, type InstallAsk } from "./installAsk";
import { meshClientId } from "./mesh";
import { declineDetails } from "../lib/installDecline";
import { installBusyText } from "../lib/consoleLeases";
import { isInstallPackagePath } from "../lib/pkgDropDedupe";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { invoke } from "../lib/invokeLogged";
import { safeGetItem, safeSetItem } from "../lib/safeStorage";

import {
  fsListDir,
  fsDelete,
  fsMkdir,
  fsCopy,
  fsOpStatus,
  pkgInstallParts,
  pkgMetadataConsole,
  toastPush,
  consoleReadiness,
  pkgInstalledInventory,
  pkgInstallPreflight,
  pkgInstall,
  pkgInstallStatus,
  type InstallSource,
  type InstallStatus,
  type NetDiag,
} from "../api/ps5";
import {
  listVolumes,
  type ExternalPkg,
  type Volume,
} from "../api/ps5";
import { formatBytes } from "../lib/format";
import {
  appSizeHintText,
  installDrives,
  installNeedBytes,
  installSpaceFailureText,
  installSpaceWarningText,
  shortInstallDrives,
  spaceNeedsAsking,
  SOURCE_GONE,
  SPACE_SUSPECT_CODES,
  spaceCheckLogLine,
  type InstallDrive,
} from "../lib/installSpace";
import type { RoomNeeded } from "../lib/rowSpace";
import { spacePlanLink } from "../lib/spacePlan";
import {
  startLinkDownload,
  type ExistingChoice,
  type LinkDownloadStart,
} from "../lib/linkDownload";
import {
  computeRate,
  pushRateSample,
  type RateSample,
} from "../lib/rollingRate";
import { partsErrorText } from "../lib/pkgParts";
import { hostOf, mgmtAddr, transferAddr } from "../lib/addr";
import { removableMountRoot } from "../lib/mountPaths";
import { humanizePs5Error } from "../lib/humanizeError";
import {
  stagingBasename,
  stagingDirectoryForPackage,
  categoryForSubdir,
  fingerprintFromStagingSubdir,
  isAddonCategory,
} from "../lib/pkgStagingPath";
import {
  INTERNAL_PKG_DIR,
  libraryDirs,
  resolvePkgStorage,
  usePkgStorageStore,
} from "../lib/pkgStorage";
import { transferScreenBusy } from "../lib/ps5Transfers";
import { krakenGuard } from "../lib/krakenGuard";
import { useInstallSettingsStore } from "./installSettings";
import { log } from "./logs";
import { guardSet } from "../lib/renderLoopGuard";
import { renameConsolePkg, type PkgRename } from "../api/pkgName";
import { pushNotification } from "./notifications";
import { sleep as wakeableSleep } from "../lib/wakeableSleep";
import { labelEngineJob } from "../lib/bgWork";
import { installErrorLink } from "../lib/installErrorDoc";
import { useActivityHistoryStore } from "./activityHistory";
import {
  useLinkInstallPrefs,
  type LinkInstallMode,
} from "./linkInstallPrefs";
import { useTaskStore, type TaskControlRef } from "./tasks";
import { useToastStore } from "./toasts";
import { reachFailText, slowInstallNote, waitingNote } from "../lib/streamReach";
import { gamePath } from "../lib/gamePage";
import {
  enqueueInstall,
  pkgQueue,
  registerInstallExecutor,
  registerInstallJobResolver,
  reportInstallJob,
  runningInstallItem,
  type InstallConsent,
  type InstallHooks,
  type InstallRequest,
  type InstallResult,
} from "./consoleQueueBridge";

/**
 * Package Library — the model behind the redesigned Install Package screen.
 *
 * Unlike the old transient install queue (which uploaded a `.pkg`, installed
 * it, then deleted it), the library treats the PS5 as durable storage: a
 * `.pkg` you add is uploaded ONCE into `/user/data/ps5upload/pkg_library/`
 * and stays there until you delete it, so you can (re)install it any time
 * without re-uploading. The source of truth is the on-PS5 directory listing,
 * not local state — so the list survives app restarts.
 *
 * Install PRIMARY path (since 2.25.2): the main payload's
 * `sceAppInstUtilInstallByPackage` run in the full jailbreak context, which
 * installs LAUNCHABLE content. If that's rejected we fall back to the DPI
 * daemon on :9115 (also InstallByPackage since 2.25.2), then re-send the main
 * payload (the single-payload loader swapped it out). The payload's own tier
 * ladder (bgft.c) only drops to the unlaunchable `sceAppInstUtilAppInstallPkg`
 * as an absolute last resort, flagging it so we warn the user.
 *
 * IMPORTANT: the library dir is deliberately NOT `pkg_temp/` — the payload
 * sweeps that on boot (`runtime_sweep_stale_pkg_temp`), which would wipe the
 * user's library. `pkg_library/` is left untouched.
 */
/** Internal-storage package library. Packages can live on another drive
 *  instead (see lib/pkgStorage); this stays the default and the fallback. */
export const PKG_LIBRARY_DIR = INTERNAL_PKG_DIR;

/** The console's drives, or null when they cannot be read. */
async function readVolumes(host: string): Promise<Volume[] | null> {
  try {
    return await listVolumes(transferAddr(host));
  } catch {
    return null;
  }
}

/** Transient staging dir for install-from-USB: we copy a USB pkg here, install
 *  it, then delete the copy. The payload sweeps this on boot, so a leftover
 *  copy (e.g. after a crash) self-cleans. */
export const PKG_TEMP_DIR = "/user/data/ps5upload/pkg_temp";

/** Warning copy shown when an install lands via the unlaunchable last-resort
 *  path (register_path "appinst-local"). */
export const pkgMayNotLaunchMessage = (): string =>
  trStatic(
    "pkg_may_not_launch",
    "Installed, but via a fallback that may not launch on this firmware. If the game won't start (“can't start the game or app”), install it again from the PS5: Settings → System → Debug Settings → Game → Package Installer.",
  );

/** Shown when the background re-verify can never succeed for this package —
 *  no title id, and neither a fingerprint nor a size to match an installed
 *  artifact against. Saying "we keep checking" there would be a lie. */
export const PKG_REVERIFY_IMPOSSIBLE_HINT =
  "The PS5 accepted this install, but ps5upload has nothing to identify the installed package by, so it cannot confirm it. Check the PS5's Notifications for the result. The staged package was kept.";

/** Shown when the 30-minute automatic re-verify window closes without the
 *  package registering. The row stays open with a Recheck action. */
export const PKG_REVERIFY_GAVE_UP_HINT =
  "Still not confirmed after 30 minutes. A very large title can take longer — check the PS5's Notifications, or use Recheck to look again.";

/** The lastResult for a SUCCESSFUL primary install — amber warn when the title
 *  may not launch, plain green success otherwise. */
export function installedLastResult(mayNotLaunch: boolean): {
  ok: true;
  message: string;
  warn?: boolean;
} {
  return mayNotLaunch
    ? { ok: true, warn: true, message: pkgMayNotLaunchMessage() }
    : { ok: true, message: trStatic("pkg.verified_on_console", "Installed package verified on the console.") };
}

/** Human guidance for a unified-status `reason` (the machine-readable failure
 *  class the engine reports when there is no better `hint`). Kept small: the
 *  engine's `hint` is preferred whenever present. */
/** What each engine failure reason means, as [i18n key, English, preferred].
 *  A `preferred` entry says everything the engine's (English) hint would, so
 *  it is shown in the user's language instead of that hint; the others only
 *  fill in when the engine gave no detail. */
const REASON_GUIDANCE: Record<string, [string, string, boolean]> = {
  loader_unreachable: [
    "pkg.reason.loader_down",
    "The PS5's payload loader did not answer. If the PS5 is off or in rest mode, wake it. Otherwise load elfldr on it, then try again.",
    true,
  ],
  no_bringup: [
    "pkg.reason.no_bringup",
    "The install daemon couldn't be brought up on the PS5.",
    false,
  ],
  device_not_allowed: [
    "pkg.reason.device_not_allowed",
    "This PS5 doesn't let this device install: it is blocked, or not allowed yet. Allow it under Connection › Devices, then try again.",
    true,
  ],
  no_image: [
    "pkg.reason.no_image",
    "This build has no bundled installer daemon image.",
    true,
  ],
  source_gone: [
    "pkg.reason.source_gone",
    "The package source was no longer available when the install ran.",
    false,
  ],
  origin_changed: [
    "pkg.reason.origin_changed",
    "The file at this link changed during the install, so what the PS5 has so far can't be finished with it. Start the install again.",
    true,
  ],
  source_console_away: [
    "pkg.reason.source_console_away",
    "The PS5 the package is on didn't answer, so the install stopped. Wake it, check that its helper is running, and start the install again. The package is still there.",
    true,
  ],
  source_console_changed: [
    "pkg.reason.source_console_changed",
    "The package on the other PS5 changed during the install, so what this PS5 has so far can't be finished with it. Start the install again.",
    true,
  ],
  link_expired: [
    "pkg.reason.link_expired",
    "The link stopped giving the file, most likely because it expired (links from file hosts and cloud storage often work only for a while). The file itself did not change. Get a new link and start the install again.",
    true,
  ],
  link_no_ranges: [
    "pkg.reason.link_no_ranges",
    "The server stopped sending parts of the file and now sends it only whole, so the install can't go on from where it was. Start the install again.",
    true,
  ],
  destructive_guard: [
    "pkg.reason.replaces_game",
    "This game is installed already. Reinstalling removes the installed copy first, and if the install fails, no copy is left. Nothing was changed.",
    true,
  ],
  busy: [
    "pkg.reason.busy",
    "Another install is running on this PS5. Wait for it to finish, then try again.",
    true,
  ],
  base_missing: [
    "pkg.reason.base_missing",
    "This update or add-on needs its base game, and the base game is not on this PS5. Install the base game first.",
    true,
  ],
  image_mounted: [
    "pkg.reason.image_mounted",
    "This game is on the PS5 as a game image or folder. Move that out of the scan folder first, then install.",
    true,
  ],
  reply_lost: [
    "pkg.reason.reply_lost",
    "The install was sent, but the PS5's answer never came back. It may be installing, so check Downloads on the PS5 before you try again. The package was kept.",
    true,
  ],
  bad_request: [
    "pkg.reason.bad_request",
    "The installer rejected the request.",
    false,
  ],
  unfinished: [
    "err_pkg_unfinished",
    "This package isn't complete yet. Wait until its download or copy has finished, or do it again, then retry.",
    true,
  ],
  parts_on_console: [
    "pkg.reason.parts_on_ps5",
    "This package is in parts on the PS5, and it can't be installed from here. Open its folder in Files and install the first part there.",
    true,
  ],
  part_missing: [
    "pkg.reason.part_missing",
    "A part of this package is missing. Packages that come as several files (…_0.pkg, …_1.pkg) need all of them in one folder. Put them together, then install the first one.",
    true,
  ],
  not_a_package: [
    "pkg.reason.not_a_package",
    "This file isn't a PS4 or PS5 package, or its beginning is damaged. Download or copy it again, then retry.",
    true,
  ],
  no_package: [
    "pkg.reason.no_package",
    "This link doesn't lead to a package. It may have expired, or it opens a web page. Open it in a browser, copy the real download link and use that.",
    true,
  ],
  later_part: [
    "pkg.reason.later_part",
    "This file is a later part of a package and can't be installed on its own. Put all the parts in one folder and install the first one.",
    true,
  ],
  sony_refused: [
    "pkg.reason.sony_refused",
    "The PS5 declined the install.",
    false,
  ],
  stalled: [
    "pkg.reason.stalled_kept",
    "The PS5 has not asked for the package for 5 minutes. If its download is paused, it can still resume. Otherwise try again. The package was kept.",
    true,
  ],
  stream_unreachable: [
    "pkg.reason.stream_unreachable",
    "The PS5 never reached this computer to fetch the package. Allow ps5upload through this computer's firewall (on Windows, for both Private and Public networks), keep the computer and the PS5 on the same network with any VPN off, and set the PS5's Proxy Server to “Do Not Use”. Upload & install works without this connection.",
    true,
  ],
  staged_refused: [
    "pkg.reason.staged_refused",
    "The PS5 refused this package from its own storage. A bug in ps5upload caused this before 6.3.1 and is fixed, so it should no longer happen; it is not a problem with the file. If you see it again, install it with Stream & install from a computer (the desktop app, or the web UI on a home server) and send us a bug report.",
    true,
  ],
  stream_proxy: [
    "pkg.reason.stream_proxy",
    "The PS5's proxy setting blocked the stream. In the PS5's network Advanced Settings set Proxy Server to “Do Not Use”, or use Upload & install, which reads the package from PS5-local storage.",
    true,
  ],
};

function reasonGuidance(reason: string | null, replaces?: string | null): string {
  if (reason === "destructive_guard" && replaces === "update") return reapplyUpdateText();
  if (reason === "destructive_guard" && replaces === "unknown") return maybeInstalledText();
  const g = reason ? REASON_GUIDANCE[reason] : undefined;
  return g ? trStatic(g[0], g[1]) : "";
}

/** A stream that stopped part way (#1060): where, how, and whether it stopped there before. */
function stoppedText(at: NonNullable<InstallStatus["stopped"]>): string {
  const pct = Math.floor((at.covered * 100) / at.total);
  const how = at.rereading
    ? tx(
        "pkg.stopped_rereading",
        { pct },
        "The PS5 stopped taking new data at {pct}% and only asked again for parts it already had. The package was kept.",
      )
    : tx(
        "pkg.stopped_quiet",
        { pct },
        "The PS5 stopped asking for the package at {pct}% and has not asked for 5 minutes. If its download is paused, it can still resume. The package was kept.",
      );
  const why = at.same_as_before
    ? trStatic(
        "pkg.stopped_same_place",
        "An earlier try of this package stopped at the same place, so the package file is the likely cause, not the connection. Check it with Check the copy in Collection, or copy the package again.",
      )
    : trStatic(
        "pkg.stopped_watch_place",
        "If it stops at the same place again, the package file is the likely cause.",
      );
  return `${how} ${why}`;
}

/** The PS5 did not say whether the game is installed: neither "it is" nor "it isn't". */
function maybeInstalledText(): string {
  return trStatic(
    "pkg.maybe_installed",
    "PS5Upload could not check whether this game is already installed. If it is, the PS5 removes that copy first, and if the install then fails, no copy is left.",
  );
}

function reapplyUpdateText(): string {
  return trStatic(
    "pkg.reason.replaces_update",
    "The game already has this update or a newer one. Applying it again can undo it. Nothing was changed.",
  );
}

function hexCode(code: number): string {
  return `0x${(code >>> 0).toString(16).padStart(8, "0")}`;
}

/** How a finished install through nexHEN's package installer is labelled. */
function viaNexhenText(): string {
  return trStatic("pkg.done_via_nexhen", "Installed through nexHEN's package installer.");
}

/** Not the engine's: what the client calls an install whose job the engine no longer knows. */
const JOB_LOST = "job_lost";

/** Map the engine's unified terminal `InstallStatus` onto the outcome the UI
 *  already renders. The engine now owns guard/deliver/DPI/restore/verify, so
 *  the client only interprets the verdict:
 *    installed        → success
 *    may_not_launch   → success WITH a launch caution (artifact IS on disk)
 *    unverified       → not a failure, not confirmed either: the package stays
 *    failed           → not installed, with the best available message
 *  There is no longer a client-side "stalled"/"acceptedUnverified" state — the
 *  engine's state machine always resolves to done|failed. */
export function statusToOutcome(st: InstallStatus): PkgInstallOutcome {
  const installed = st.verdict === "installed" || st.verdict === "may_not_launch";
  const mayNotLaunch = st.verdict === "may_not_launch";
  let errMessage = "";
  // The person's own Stop: said plainly, and not as a failure.
  if (st.reason === "cancelled") {
    return {
      installed: false,
      stopped: true,
      mayNotLaunch: false,
      errMessage: trStatic("pkg.stopped", "The install was stopped."),
    };
  }
  if (st.reason === JOB_LOST) {
    return {
      installed: false,
      unverified: true,
      mayNotLaunch: false,
      errMessage: trStatic(
        "pkg.engine_lost_job",
        "This app's engine restarted during the install and can no longer follow it. The PS5 may still be installing, so check Downloads there. The package was kept.",
      ),
    };
  }
  if (st.verdict === "unverified") {
    const minutes = Math.max(1, Math.round((st.metrics.phase_ms?.verify ?? 0) / 60_000));
    // An add-on the PS5 has all of, with nothing of it on a drive to check (#776): one that only
    // unlocks content leaves no files, so "may still be installing" would send people looking
    // in Downloads for nothing.
    const addOn = /AC$/i.test(st.package_type ?? "") && st.metrics.served_bytes > 0;
    errMessage = addOn
      ? trStatic(
          "pkg.addon_unverified",
          "The PS5 has the whole add-on, but no files of it were found to confirm the install. An add-on that only unlocks content leaves none, so look for it in the game's add-ons on the PS5. The package was kept.",
        )
      : st.patch_verdict === null
        ? st.metrics.served_bytes > 0
          ? tx(
              "pkg.base_unverified",
              { minutes },
              "The PS5 has the whole package, but it had not shown up as installed after {minutes} min. It may still be installing, so check Downloads on the PS5. The package was kept.",
            )
          : trStatic(
              "pkg.link_unverified",
              "The PS5 took the link and downloads it by itself. Check Downloads on the PS5 to see how it went.",
            )
        : trStatic(
            "pkg.patch_unverified",
            "The PS5 accepted this update, but the game's version had not changed after {minutes} min. It may still be installing, so check Downloads on the PS5. The package was kept. If the version never changes, the update does not match the installed base game: re-install the base game from its own package, then apply the update again.",
          ).replace("{minutes}", String(minutes));
    return { installed: false, unverified: true, mayNotLaunch: false, errMessage };
  }
  if (!installed) {
    if (st.reason === "stream_unreachable" && st.reach) {
      // The engine's reach check or its no-request watchdog (#942): its facts, in the user's
      // language. The engine's own hint says the same in English, for the log.
      errMessage = reachFailText(st.reach);
    } else if (st.reason === "stalled" && st.stopped && st.stopped.total > 0) {
      errMessage = stoppedText(st.stopped);
    } else if (st.reason === "busy" && st.held_by) {
      // Someone else holds the console's installer (the lease table): name who, not just "another
      // install".
      errMessage = installBusyText(st.held_by, (k, v) => tx(k, v));
    } else if (st.patch_verdict === "regressed") {
      errMessage = trStatic("pkg.patch_regressed", PKG_PATCH_REGRESSED_HINT);
    } else if (st.patch_verdict === "did_not_apply") {
      errMessage = trStatic(
        "pkg.patch_did_not_apply_v2",
        PKG_PATCH_DID_NOT_APPLY_HINT,
      );
    } else {
      // A reason's own (translated) wording replaces the engine's hint when it
      // says the same thing. The exception: an unreachable stream with no Sony
      // code was found by the engine's reach check, whose hint names the
      // likely cause (a firewall dropping the connection, say) — keep it.
      const reachCheck =
        st.reason === "stream_unreachable" && st.code === 0 && !!st.hint?.trim();
      // The engine's unreachable-stream hint names the exact cause and the fix
      // (a container address needs PS5UPLOAD_PKG_HOST_IP or host networking;
      // a firewall needs a rule). The static wording cannot, so the engine's
      // text wins whenever it carries that host-IP guidance.
      const engineHostIpHint =
        st.reason === "stream_unreachable" && /PS5UPLOAD_PKG_HOST_IP/.test(st.hint ?? "");
      // Windows knew which adapter and category the console is on: that text names the cause
      // and the fix, so it beats the generic wording the same way.
      const engineNetDiag = st.reason === "stream_unreachable" && !!st.net_diag && !!st.hint?.trim();
      const preferred =
        !reachCheck &&
        !engineHostIpHint &&
        !engineNetDiag &&
        (st.reason ? REASON_GUIDANCE[st.reason]?.[2] : false);
      const guidance = reasonGuidance(st.reason, st.replaces);
      // 0x80B21104: Sony would not accept this particular package (other packages install on
      // the same console). Not the package's required-firmware field: a package demanding FW
      // 14.00 installed on a 13.60 console in testing. Seen with new PS5 games on FW 9.60.
      const sony1104 = st.reason === "sony_refused" && st.code === 0x80b21104;
      // A plain refusal said only "The PS5 declined the install." (#mkosta, 6.x): add what
      // Sony's code means and how far the console got, which is what tells the causes apart.
      const declined = st.reason === "sony_refused" && !sony1104;
      errMessage = declined
        ? `${(st.hint && st.hint.trim()) || guidance}\n${declineDetails(st)}`
        : sony1104
        ? trStatic(
            "pkg.sony_80b21104",
            "The PS5 would not accept this package (0x80B21104). Either the drive your PS5 installs games to (Settings › Storage › Installation location) is too full, even with room on another drive, or it is this file: most often a recent game whose package was made with tools newer than this console's firmware understands, or a package that is not a fake-signed (FPKG) build. For the file, use a package made for your firmware (a backport), or install the game another way that skips the installer: copy its game folder, or a game image (.exfat or .ffpfsc) for ShadowMount+, with Upload.",
          )
        : preferred
        ? st.code
          ? `${guidance} (${hexCode(st.code)})`
          : guidance
        : (st.hint && st.hint.trim()) ||
          // Sony's code is the only thing that tells one refusal from another (#399).
          (guidance && st.code ? `${guidance} (${hexCode(st.code)})` : guidance) ||
          hexCode(st.code);
    }
  }
  return {
    installed,
    mayNotLaunch,
    errMessage,
    ...(st.via === "nexhen" ? { viaNexhen: true } : {}),
    ...(!installed && st.retry_with_stream ? { retryWithStream: true } : {}),
    ...(!installed && st.reason === "staged_refused" ? { stagedRefused: true } : {}),
    ...(!installed && st.reason === "destructive_guard" && st.replaces === "game" ? { alreadyInstalled: true } : {}),
    ...(!installed && st.net_diag ? { netDiag: st.net_diag } : {}),
    ...(!installed && st.reason === "stream_unreachable" ? { streamUnreachable: true } : {}),
  };
}

/** Derive a live progress sample from the unified status. The unified metrics
 *  do not split transfer bytes from install bytes, so both progress fields read
 *  the same served/total counters (the max of them never runs backwards). */
export function sampleFromStatus(st: InstallStatus): InstallSample {
  // Resolve is this engine checking things: nothing is moving. A console reading its own copy
  // is not a stream to it.
  const phase =
    st.phase === "resolve"
      ? "queued"
      : st.phase === "deliver"
        ? st.route === "loopback"
          ? "install"
          : "download"
        : st.phase === "install" || st.phase === "verify"
          ? "install"
          : st.phase; // done | failed
  const served = st.metrics.served_bytes;
  const past = st.phase === "install" || st.phase === "verify" || st.phase === "done";
  const waiting = st.phase === "done" || st.phase === "failed" ? null : waitingNote(st.waiting);
  const slow = st.phase === "deliver" ? slowInstallNote(st.metrics.lately) : null;
  return {
    phase,
    installedBytes: past ? served : 0,
    transferBytes: served,
    total: st.metrics.total_bytes,
    servedRequests: served > 0 ? 1 : 0,
    stalled: false,
    acceptedUnverified: false,
    // The PS5 has the whole package and the engine is checking it landed: say so, rather than
    // a bare 99% that reads as stuck (#776). Before any byte has moved, say what is waited for
    // (#942: "installing — 0%" for as long as the PS5 could not reach this computer).
    ...(st.phase === "verify"
      ? { note: trStatic("pkg.verifying", "Verifying the exact installed package on the PS5…") }
      : st.via === "nexhen"
        ? {
            note: trStatic(
              "pkg.via_nexhen_running",
              "PS5Upload's installer couldn't start, so nexHEN's package installer on the PS5 is installing it…",
            ),
          }
        : waiting
        ? { note: waiting }
        : slow
        ? { note: slow }
        : {}),
  };
}

/** The PS5's install drives and their free space; null when the volumes can't be read (then
 *  nothing is said: a check that can't run never stands in the way of an install). */
async function readInstallDrives(host: string): Promise<InstallDrive[] | null> {
  try {
    const drives = installDrives(await listVolumes(transferAddr(host)));
    return drives.length > 0 ? drives : null;
  } catch {
    return null;
  }
}

/** Whether to go on with an install that may not fit on the drive the PS5 installs to (its own
 *  Settings › Storage › Installation location, which the helper can't read, so every install
 *  drive is checked): the person decides, since the size is an estimate. Returns the warning when
 *  the answer is no (or nobody answered), else null. `extraInternalBytes` is a copy staged on
 *  internal storage first. `appSizeGib` is the size the game's `param.json` declares: a drive
 *  with less free than that gets a note that never stops the install (#1050). What was checked
 *  and answered goes to the log, which a bug report carries. Exported for unit testing. */
export async function declinedForSpace(
  host: string,
  label: string,
  pkgBytes: number,
  extraInternalBytes = 0,
  appSizeGib?: number | null,
): Promise<string | null> {
  const drives = await readInstallDrives(host);
  const warning = drives ? installSpaceWarningText(label, drives, pkgBytes, extraInternalBytes) : null;
  const hint = drives ? appSizeHintText(label, drives, appSizeGib) : null;
  if (!warning || !spaceNeedsAsking(drives ?? [], pkgBytes, extraInternalBytes)) {
    const note = [warning, hint].filter(Boolean).join("\n\n");
    if (note) useToastStore.getState().push({ tone: "warn", message: note, duration: 15000 });
    log.info("install", spaceCheckLogLine(label, pkgBytes, drives, appSizeGib, "not_shown", !!hint));
    return null;
  }
  const go = await askInstall({
    title: tx("pkg.space_ask_title", { label }, "Not enough space for {label}?"),
    message: hint ? `${warning}\n\n${hint}` : warning,
    confirmLabel: trStatic("pkglib.baseMissing.installAnyway", "Install anyway"),
  });
  log.info(
    "install",
    spaceCheckLogLine(label, pkgBytes, drives, appSizeGib, go ? "install_anyway" : "declined", !!hint),
  );
  return go ? null : warning;
}

/** A failed install's outcome, led by the space explanation when Sony's code is one a full
 *  install drive gives and a drive the PS5 can install to is short of the package. Otherwise the
 *  outcome as it was. Exported for unit testing. */
export async function withSpaceCause(
  host: string,
  st: InstallStatus,
  outcome: PkgInstallOutcome,
): Promise<PkgInstallOutcome> {
  if (outcome.installed || outcome.unverified || st.reason !== "sony_refused") return outcome;
  if (!SPACE_SUSPECT_CODES.has(st.code >>> 0)) return outcome;
  // A source that is gone is explained without a size to compare; the others need one.
  if (!(st.metrics.total_bytes > 0) && (st.code >>> 0) !== SOURCE_GONE) return outcome;
  const drives = await readInstallDrives(host);
  const text = installSpaceFailureText(st.code, drives ?? [], st.metrics.total_bytes);
  if (!text) return outcome;
  // Room to make only when a drive is short: a source that is gone needs none.
  return shortInstallDrives(drives ?? [], st.metrics.total_bytes).length > 0
    ? { ...outcome, errMessage: text, room: roomForInstall(st.metrics.total_bytes, drives) }
    : { ...outcome, errMessage: text };
}

/** What to free for a package that didn't fit, on a drive that is short of it (which drive the PS5
 *  installs to is not known): internal storage unless only another one is short. */
function roomForInstall(pkgBytes: number, drives?: readonly InstallDrive[] | null): RoomNeeded {
  const short = shortInstallDrives(drives ?? [], pkgBytes);
  const other = short.some((d) => d.kind === "internal") ? undefined : short[0];
  return { neededBytes: pkgBytes > 0 ? installNeedBytes(pkgBytes) : 0, drive: other?.path ?? "internal" };
}

export type PkgStatus = "idle" | "queued" | "uploading" | "installing";

export interface PkgEntry {
  /** Filename on the PS5, e.g. `CUSA00207.pkg`. Unique within the dir. */
  name: string;
  /** Absolute PS5 path (`PKG_LIBRARY_DIR/name`). The install/delete key. */
  path: string;
  /** Size in bytes — from the dir listing, or the local file while uploading. */
  size: number;
  /** ContentID (from the filename, which we name `<ContentID>.pkg`, or from
   *  parsed metadata while uploading). May be empty for oddly-named files. */
  contentId: string;
  /** Friendly title, when known (parsed at upload, cached in localStorage). */
  title?: string;
  /** The original on-disk filename the user uploaded, e.g.
   *  `Jak X… [v01.04].pkg`. The staged file is renamed to `<ContentID>.pkg`
   *  (Sony's installer keys on that), and a base game + its updates share a
   *  ContentID — so the PARAM.SFO `title` is identical across them and the
   *  staged name is useless for telling versions apart. The original filename
   *  (which usually carries the version) is the one human-readable
   *  distinguisher, so we capture it at upload and cache it (path → name).
   *  Best-effort, like `title`: undefined for files staged on another machine
   *  or after the cache was cleared. */
  originalName?: string;
  /** Absolute source path selected on the computer that uploaded this pkg.
   * Kept only in this computer's local cache; it is never written to the PS5.
   * Best-effort because another computer (or a cleared cache) cannot recover
   * the original location from the staged file. */
  sourcePath?: string;
  /** When the upload completed, as Unix milliseconds. For packages staged by
   * an older app/another computer this falls back to the PS5 file mtime. */
  uploadedAt?: number;
  /** PARAM.SFO `APP_VER` (e.g. `01.04`) — the authoritative package version,
   *  parsed at upload and cached (path → version). For a patch this is the
   *  definitive "which update is this", since updates share a ContentID and a
   *  title. Best-effort, same caveats as `originalName`. */
  appVer?: string;
  /** Stable identity for this exact pkg artifact (sampled BLAKE3). Unlike
   * ContentID/category/version it distinguishes repacks such as an optional
   * fix and a backport. Drives collision-free staging and exact installed
   * verification. */
  fingerprint?: string;
  /** True once THIS staged package has been installed via the app (persisted
   *  per path). Lets an update/DLC row show "Reinstall" — the console's
   *  app_list can't confirm a specific update/DLC was applied (it only tracks
   *  the base title id), so this per-package flag is how we track them. */
  installedHere?: boolean;
  /** Title id (PPSA/CUSA…) derived from the ContentID. Drives cover art and
   *  the "installed" badge. Undefined when it can't be derived. */
  titleId?: string;
  /** PARAM.SFO category — `gd` (base game), `gp` (update/patch), `ac` (DLC).
   *  A base and its update share a ContentID, so this is the only thing that
   *  tells them apart. On upload it comes from the parsed header; on refresh
   *  it's inferred from the staging sub-directory the file lives in. Undefined
   *  for root-level files of unknown category. Drives the Update/DLC badge. */
  category?: string;
  /** Target platform — "ps4" | "ps5" | "" (unknown). From the parsed header
   *  on upload; inferred from the title-id prefix on refresh-from-disk.
   *  Drives the PS4/PS5 badge. */
  platform?: string;
  /** Signing class proven by the outer package envelope. Currently available
   * for PS5 FIH packages; PS4 CNT packages remain unknown unless cryptographically
   * inspected rather than being guessed from their extension. */
  authenticity?: "fake_debug" | "retail" | "unknown";
  /** Problems the parser found in the package itself — e.g. a param.json DRM
   *  type the console will refuse to run. Advisory: shown on the row so the
   *  user learns before a long upload and install, never a reason to block. */
  warnings?: string[];
  /** Transient per-row state (never persisted; recomputed each session). */
  status: PkgStatus;
  /** Bytes transferred so far (upload) — drives the row progress bar. */
  bytes?: number;
  /** Total bytes for the active upload. */
  totalBytes?: number;
  /** Smoothed upload rate (bytes/sec) for the active upload, from the same
   *  trailing window the Upload queue uses. 0 until two samples exist. */
  bytesPerSec?: number;
  /** Outcome of the last install attempt this session, for inline feedback.
   *  `warn` renders amber for either a may-not-launch success or an accepted
   *  request whose asynchronous completion could not be verified. */
  lastResult?: {
    ok: boolean;
    message: string;
    warn?: boolean;
    /** Nothing failed, but the install was not confirmed: the console may still be working on
     *  it, so the staged package is not spent yet. */
    unconfirmed?: boolean;
    /** Show "Retry with Stream" beside this failure (see `PkgInstallOutcome`). */
    retryWithStream?: boolean;
    /** The console refused this package from its own storage: Install switches route. */
    stagedRefused?: boolean;
    /** Windows: the link to the console, for the network fixes (see `PkgInstallOutcome`). */
    netDiag?: NetDiag;
  };
}

/** PS5 title ids look like `CUSA12345` / `PPSA01234` — four letters then five
 *  digits. A ContentID embeds one as its second dash-segment, e.g.
 *  `EP9000-CUSA00207_00-BLOODBORNE000000`. Returns it, or null. Exported for
 *  unit testing. */
export function titleIdFromContentId(contentId: string): string | null {
  if (!contentId) return null;
  const seg = contentId.split("-")[1]; // "CUSA00207_00"
  const id = seg?.split("_")[0] ?? "";
  return /^[A-Z]{4}\d{5}$/.test(id) ? id : null;
}

/** Target platform ("ps4" | "ps5" | "") from a title-id prefix — CUSA = PS4,
 *  PPSA = PS5. Mirrors the engine's `derive_platform` fallback for the
 *  refresh-from-disk path, where we list staged files without re-parsing the
 *  header. Exported for unit testing. */
export function platformFromTitleId(
  titleId: string | null | undefined,
): string {
  if (!titleId) return "";
  if (titleId.startsWith("CUSA")) return "ps4";
  if (titleId.startsWith("PPSA")) return "ps5";
  return "";
}

/** Install ordering for a staged library row: base (0) → update (1) → DLC (2).
 *  Mirrors `uploadQueue.installOrderPriority` but reads a `PkgEntry` (PARAM.SFO
 *  category `gd`/`gp`/`ac`, falling back to a `/updates/` or `/dlc/` path hint
 *  for headerless rows). `installAll` sorts by this so an add-on never installs
 *  before its base — Sony's installer accepts an update/DLC whose base isn't
 *  present yet but then lands nothing. Exported for unit testing. */
export function pkgEntryInstallOrder(
  e: Pick<PkgEntry, "category" | "path">,
): number {
  const cat = e.category;
  if (cat === "gp") return 1;
  if (cat === "ac") return 2;
  if (cat === "gd") return 0;
  if (/\/updates\//.test(e.path)) return 1;
  if (/\/dlc\//.test(e.path)) return 2;
  return 0;
}

/** Conflict key for mutually-exclusive package variants. Two updates for the
 * same title+version (or two DLC artifacts with the same ContentID) can both be
 * staged, but installing both automatically would just make the last one win. */
export function pkgAlternativeKey(
  e: Pick<PkgEntry, "category" | "titleId" | "contentId" | "appVer">,
): string | null {
  if (e.category === "gp") {
    const title = e.titleId || e.contentId;
    return title ? `patch:${title}:${e.appVer || "unknown"}` : null;
  }
  if (e.category === "ac" && e.contentId) {
    return `dlc:${e.contentId}`;
  }
  return null;
}

/** Stable value persisted as the user's per-console choice for an alternative
 * group. A sampled fingerprint survives path moves; legacy rows fall back to
 * their unique staged path. */
export function pkgEntryIdentity(
  e: Pick<PkgEntry, "fingerprint" | "path">,
): string {
  return e.fingerprint || e.path;
}

export type PkgAlternativeSelections = Record<string, string>;

/** Persisted marker for an explicit "leave this conflict group out" choice.
 * Fingerprints are hexadecimal and fallback identities are absolute PS5 paths,
 * so this value cannot collide with a real package identity. */
export const PKG_ALTERNATIVE_SKIP = "__ps5upload_skip__";

export interface PkgAlternativeGroup {
  key: string;
  entries: PkgEntry[];
}

/** Return only genuinely ambiguous groups (two or more exact artifacts).
 * Same-version patch variants and same-ContentID DLC repacks are alternatives;
 * different patch versions and independent DLC remain separate installables. */
export function pkgAlternativeGroups(
  entries: PkgEntry[],
): PkgAlternativeGroup[] {
  const grouped = new Map<string, PkgEntry[]>();
  for (const entry of entries) {
    const key = pkgAlternativeKey(entry);
    if (!key) continue;
    grouped.set(key, [...(grouped.get(key) ?? []), entry]);
  }
  return [...grouped.entries()]
    .filter(
      ([, group]) =>
        new Set(group.map((entry) => pkgEntryIdentity(entry))).size > 1,
    )
    .map(([key, group]) => ({ key, entries: group }));
}

export function pkgHasConflictingAlternative(
  entry: PkgEntry,
  entries: PkgEntry[],
): boolean {
  const key = pkgAlternativeKey(entry);
  if (!key) return false;
  return entries.some(
    (other) =>
      other.path !== entry.path &&
      pkgAlternativeKey(other) === key &&
      (other.fingerprint || other.path) !== (entry.fingerprint || entry.path),
  );
}

export interface PkgInstallAllPlan {
  targets: PkgEntry[];
  conflicts: PkgEntry[];
}

/** Build the safe Install-all plan. A valid per-console selection contributes
 * exactly one mutually-exclusive variant; unresolved groups remain staged and
 * are skipped. Independent DLC and different patch versions remain batchable. */
export function pkgInstallAllPlan(
  entries: PkgEntry[],
  selections: PkgAlternativeSelections = {},
): PkgInstallAllPlan {
  const staged = entries.filter((e) => e.status === "idle");
  const ready = staged.filter((e) => !e.installedHere);
  const variants = new Map<string, Set<string>>();
  // Include previously-installed sibling rows when deciding whether a ready
  // target is ambiguous. Otherwise: install OptionalFix once, add Backport,
  // then "Install all" would see only Backport as ready and silently replace
  // the active same-version patch—the exact last-one-wins bug this planner is
  // meant to prevent.
  for (const e of staged) {
    const key = pkgAlternativeKey(e);
    if (!key) continue;
    const identities = variants.get(key) ?? new Set<string>();
    identities.add(e.fingerprint || e.path);
    variants.set(key, identities);
  }
  const conflicts = ready.filter((e) => {
    const key = pkgAlternativeKey(e);
    if (!key || (variants.get(key)?.size ?? 0) <= 1) return false;
    const selected = selections[key];
    return !selected || !variants.get(key)?.has(selected);
  });
  const conflictPaths = new Set(conflicts.map((e) => e.path));
  const targets = ready
    .filter((e) => {
      if (conflictPaths.has(e.path)) return false;
      const key = pkgAlternativeKey(e);
      if (!key || (variants.get(key)?.size ?? 0) <= 1) return true;
      // A valid explicit choice resolves the group: install only that exact
      // artifact and leave every sibling safely staged.
      return pkgEntryIdentity(e) === selections[key];
    })
    .slice()
    .sort((a, b) => {
      const tier = pkgEntryInstallOrder(a) - pkgEntryInstallOrder(b);
      if (tier !== 0) return tier;
      if (a.category === "gp" && b.category === "gp") {
        return (a.appVer || "").localeCompare(b.appVer || "", undefined, {
          numeric: true,
        });
      }
      return 0;
    });
  return { targets, conflicts };
}

/**
 * Whether a library row should get the "installed"/"Reinstall" treatment
 * (badge + secondary button) for a given set of installed title ids.
 *
 * The console's `app_list` is keyed on TITLE id, which only proves the BASE
 * game is present — it says nothing about whether a specific update/DLC has
 * been applied, because an add-on shares the base game's title id (a patch
 * literally bumps the base title's version). So an installed base would
 * otherwise make a never-installed update read as "INSTALLED · Reinstall"
 * (hardware-reported). Only a base game is eligible; an add-on always reads as
 * installable. Exported for unit testing.
 */
export function pkgRowInstalled(
  entry: Pick<PkgEntry, "titleId" | "category" | "installedHere"> &
    Partial<Pick<PkgEntry, "size" | "fingerprint" | "contentId">>,
  installedTitleIds: Set<string>,
  artifacts?: Array<{
    kind: "base" | "patch" | "dlc";
    size: number;
    fingerprint: string;
    contentId: string;
  }>,
): boolean {
  const kind =
    entry.category === "gp"
      ? "patch"
      : entry.category === "ac"
        ? "dlc"
        : "base";
  if (artifacts) {
    const candidates = artifacts.filter((a) => a.kind === kind);
    const wanted = (entry.fingerprint ?? "").toLowerCase();
    // These exact bytes anywhere for the title are this package, whatever its category says: a PS5
    // update that carries the whole app lands as the app (the engine's `exact_bytes_installed`).
    if (/^[a-f0-9]{33,}$/.test(wanted) && artifacts.some((a) => a.fingerprint.toLowerCase() === wanted)) {
      return true;
    }
    // A PS5 debug package lands as its inner image, with another size and fingerprint: its
    // content id on the same kind of file is the proof (the engine's `artifact_identity_matches`).
    const ps5 = platformFromTitleId(entry.titleId) === "ps5";
    if (
      ps5 &&
      entry.contentId &&
      candidates.some((a) => a.contentId === entry.contentId && a.size > 0)
    ) {
      return true;
    }
    const exact = candidates.some((a) => {
      if (entry.fingerprint) {
        const expected = entry.fingerprint.toLowerCase();
        const actual = a.fingerprint.toLowerCase();
        // A cold scan can initially recover only the 128-bit directory token;
        // metadata enrichment replaces it with the full sampled fingerprint.
        // Matching that bounded prefix is still exact to the identity encoded
        // in the staging path and avoids a false "not installed" flash.
        if (/^[a-f0-9]{32}$/.test(expected)) {
          return actual.startsWith(expected);
        }
        return actual === expected;
      }
      if ((entry.size ?? 0) > 0 && a.size !== entry.size) return false;
      if (kind === "dlc" && entry.contentId && a.contentId) {
        return a.contentId === entry.contentId;
      }
      return true;
    });
    if (exact) return true;
    // A successful live inventory is authoritative. In particular, a base
    // title plus a different patch variant must not be labelled Reinstall.
    // The exception is what it cannot see: a PS5 update this app installed can land inside the
    // app itself, with no file of its own to find.
    if (isAddonCategory(entry.category)) {
      return (
        ps5 &&
        !!entry.installedHere &&
        candidates.length === 0 &&
        !!entry.titleId &&
        installedTitleIds.has(entry.titleId)
      );
    }
  } else if (entry.installedHere) {
    // Transitional/legacy hint only while the live inventory is still loading.
    return true;
  }
  // Otherwise only a base game can be confirmed from app_list — an add-on
  // shares the base's title id, so a present base must NOT make a
  // never-installed update/DLC read as installed (the 3.3.8 fix).
  return (
    !!entry.titleId &&
    installedTitleIds.has(entry.titleId) &&
    !isAddonCategory(entry.category)
  );
}

/** ContentID from a `<ContentID>.pkg` filename (strip the extension). */
function contentIdFromName(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith(".fpkg")) return name.slice(0, -5);
  return lower.endsWith(".pkg") ? name.slice(0, -4) : name;
}

// ── Title metadata cache ──────────────────────────────────────────────
// Filenames are `<ContentID>.pkg`, so the list always has the ContentID, but
// not a friendly title. We capture the parsed title at upload time and cache
// it (contentId → title) so rows show real names. A cache miss (uploaded on
// another machine, or cleared storage) just falls back to the ContentID.
const TITLE_CACHE_KEY = "ps5upload.pkg_library.titles.v1";

function loadTitleCache(): Record<string, string> {
  if (typeof window === "undefined") return {};
  try {
    const raw = safeGetItem(TITLE_CACHE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function cacheTitle(contentId: string, title: string): void {
  if (!contentId || !title) return;
  try {
    const c = loadTitleCache();
    c[contentId] = title;
    safeSetItem(TITLE_CACHE_KEY, JSON.stringify(c));
  } catch {
    /* best-effort */
  }
}

// ── Per-path metadata cache ───────────────────────────────────────────
// The staged file is renamed to `<ContentID>.pkg` (losing the user's original
// filename) and refresh-from-disk lists files without re-parsing them (so the
// version is unknown then too). Both are the only things that tell a game's
// updates apart — they share a ContentID *and* a PARAM.SFO title — so we
// capture them at upload and cache here. Keyed by console + on-PS5 path rather
// than ContentID, because a base and its update share a ContentID and two
// consoles can have the same staged path but different upload provenance.
const PATH_META_CACHE_KEY = "ps5upload.pkg_library.pathmeta.v1";

/** Per-staged-path metadata we can't recover from a bare dir listing. */
interface PkgPathMeta {
  /** Original uploaded filename, e.g. `Jak X… [v01.04].pkg`. */
  name?: string;
  /** Original computer-side path. This stays in localStorage on the uploader
   * and is never copied into PS5-side metadata. */
  sourcePath?: string;
  /** Upload completion time in Unix milliseconds. */
  uploadedAt?: number;
  /** PARAM.SFO `APP_VER`, e.g. `01.04` — the authoritative package version. */
  appVer?: string;
  /** Sampled BLAKE3 package identity; see `PkgEntry.fingerprint`. */
  fingerprint?: string;
  /** PARAM.SFO `CATEGORY` (`gd`/`gp`/`ac`) — authoritative, vs. the directory
   *  inference. Populated when we read the staged pkg off the console. */
  category?: string;
  /** Signing class captured while the computer-side package was parsed. */
  authenticity?: "fake_debug" | "retail" | "unknown";
  /** Parser warnings captured at the same time, so the row keeps showing them
   *  after a refresh-from-disk (the console-side pkg is never re-parsed). */
  warnings?: string[];
}

function loadPathMetaCache(): Record<string, PkgPathMeta> {
  if (typeof window === "undefined") return {};
  try {
    const raw = safeGetItem(PATH_META_CACHE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function pathMetaCacheKey(host: string, path: string): string {
  return `${hostOf(host)}\u0000${path}`;
}

function pathMetaFor(
  cache: Record<string, PkgPathMeta>,
  host: string,
  path: string,
): PkgPathMeta | undefined {
  // Fall back to the pre-5.1.8 path-only entry so existing filename/version
  // metadata is retained while all new writes remain console-specific.
  return cache[pathMetaCacheKey(host, path)] ?? cache[path];
}

function cachePathMeta(host: string, path: string, meta: PkgPathMeta): void {
  if (!host?.trim() || !path) return;
  try {
    const c = loadPathMetaCache();
    // Merge the legacy path-only row too. Otherwise the first partial 5.1.8
    // write (for example a newly discovered fingerprint) would create the
    // console-scoped key and accidentally shadow the old filename/version.
    const key = pathMetaCacheKey(host, path);
    c[key] = { ...c[path], ...c[key], ...meta };
    safeSetItem(PATH_META_CACHE_KEY, JSON.stringify(c));
  } catch {
    /* best-effort */
  }
}

// Per-console choices for mutually-exclusive variants. Patch alternatives
// with the same title/version can coexist in staging but only one can be
// active, so Install all needs an explicit intent rather than relying on list
// order. Scope by bare host because a Pro and a Phat may deliberately use
// different backports for the same title.
const ALTERNATIVE_SELECTIONS_CACHE_KEY =
  "ps5upload.pkg_library.alternative_selections.v1";

function loadAllAlternativeSelections(): Record<
  string,
  PkgAlternativeSelections
> {
  if (typeof window === "undefined") return {};
  try {
    const raw = safeGetItem(ALTERNATIVE_SELECTIONS_CACHE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function loadPkgAlternativeSelections(
  host: string,
): PkgAlternativeSelections {
  return { ...(loadAllAlternativeSelections()[hostOf(host)] ?? {}) };
}

export function recordPkgAlternativeSelection(
  host: string,
  key: string,
  identity: string,
): void {
  if (!host?.trim() || !key || !identity || typeof window === "undefined")
    return;
  try {
    const all = loadAllAlternativeSelections();
    const consoleSelections = { ...(all[hostOf(host)] ?? {}) };
    consoleSelections[key] = identity;
    all[hostOf(host)] = consoleSelections;
    safeSetItem(ALTERNATIVE_SELECTIONS_CACHE_KEY, JSON.stringify(all));
  } catch {
    /* best-effort */
  }
}

/** Remember an explicit opt-out. Deleting the key is not enough: the Install
 * Package screen safely auto-detects the currently installed artifact when no
 * choice exists, which would immediately select the checkbox again. */
export function skipPkgAlternativeSelection(host: string, key: string): void {
  if (!host?.trim() || !key || typeof window === "undefined") return;
  try {
    const all = loadAllAlternativeSelections();
    const consoleSelections = { ...(all[hostOf(host)] ?? {}) };
    consoleSelections[key] = PKG_ALTERNATIVE_SKIP;
    all[hostOf(host)] = consoleSelections;
    safeSetItem(ALTERNATIVE_SELECTIONS_CACHE_KEY, JSON.stringify(all));
  } catch {
    /* best-effort */
  }
}

// Per-CONSOLE record of which staged paths we've installed. Keyed by bare host
// (port-stripped) → the set of installed paths on THAT console. This must NOT
// live in the path-only PATH_META cache: staged packages land at identical
// paths on every console (e.g. the shared staging dir), so a path-keyed flag
// would make installing on one console light up "Reinstall" on all the others
// that happen to have the same file. The console's own app_list can't
// distinguish a specific update/DLC (it only tracks the base title id), so this
// is the authoritative per-console signal. Survives restarts.
const INSTALLED_CACHE_KEY = "ps5upload.pkg_library.installed.v1";

function loadInstalledCache(): Record<string, string[]> {
  if (typeof window === "undefined") return {};
  try {
    const raw = safeGetItem(INSTALLED_CACHE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/** Persistently mark the staged package at `path` as installed ON THIS CONSOLE,
 *  so its library row reads "Reinstall" instead of "Install" — scoped to `host`
 *  so the same file staged on a sibling console is unaffected. Called from both
 *  install paths (the library tab and the upload-queue finisher). */
export function recordPkgInstalled(
  host: string,
  path: string,
  replacedAlternativePaths: string[] = [],
): void {
  if (!path || typeof window === "undefined") return;
  try {
    const h = hostOf(host);
    const c = loadInstalledCache();
    const set = new Set(c[h] ?? []);
    for (const replaced of replacedAlternativePaths) set.delete(replaced);
    set.add(path);
    c[h] = [...set];
    safeSetItem(INSTALLED_CACHE_KEY, JSON.stringify(c));
  } catch {
    /* best-effort */
  }
}

/** Whether `path` was installed on `host` via the app (see recordPkgInstalled). */
export function isPkgInstalledHere(host: string, path: string): boolean {
  if (!path || typeof window === "undefined") return false;
  return (loadInstalledCache()[hostOf(host)] ?? []).includes(path);
}

/** The trailing path component of a local file path (handles both `/` and
 *  Windows `\\` separators). Used to capture the user's original .pkg
 *  filename at upload time. */
function basenameOf(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

interface SplitParseResponse {
  parts?: string[];
  total_size?: number;
  head?: {
    content_id?: string;
    title?: string;
    /** PARAM.SFO CATEGORY ("gd"/"gp"/"ac"). Already present in the
     *  engine's parse-split response (it serialises the full PkgMetadata);
     *  we just hadn't been reading it. */
    category?: string;
    /** PARAM.SFO APP_VER ("01.04") — the package's application version. */
    app_ver?: string;
    /** Sampled BLAKE3 identity returned by the package parser. */
    fingerprint?: string;
    /** Target platform for badging: "ps4" | "ps5" | "" (unknown). Derived
     *  engine-side from the header magic + title-id prefix. */
    platform?: string;
    /** BGFT type already resolved by the engine (PS4GD/PS4DP/PS5GD/PS5DP). */
    package_type?: string;
    /** Package-envelope signing class (`fake_debug`, `retail`, or `unknown`). */
    authenticity?: "fake_debug" | "retail" | "unknown";
    warnings?: string[];
    /** `param.json`'s `appSizeInGib` (the size the game declares), when it has one. */
    app_size_gib?: number;
  };
}

export interface PkgUploadOptions {
  /** What the person agreed to for this package already. */
  consent?: InstallConsent | null;
  /** Override the global auto-install preference for this upload. Stream's
   * explicit fallback uses true because the user already asked to install. */
  installAfterUpload?: boolean;
  /** Treat this exact variant as an explicit choice even when an alternative
   * with the same title/version is already staged. */
  selectVariant?: boolean;
  /** Told the on-console path as soon as it is known, before the upload
   * starts, so a caller can follow that row's progress. */
  onDest?: (destPath: string) => void;
}

function pkgError(e: unknown): string {
  return humanizePs5Error(e instanceof Error ? e.message : String(e));
}

/** Why an install from parts on the PS5 failed. `started`: the PS5 was reading the parts already, so
 *  an error that is not the helper's own answer (it restarted, the PS5 rests) says it stopped. */
function partsFailText(e: unknown, started: boolean): string {
  const raw = e instanceof Error ? e.message : String(e);
  if (raw.includes("pkg_install_parts_unsupported") || /HTTP 40[45]/.test(raw)) {
    return trStatic("fs_extract_free_old", "The helper on this PS5 is too old for this. Update the helper.");
  }
  const reason = /pkg_install_(image_mounted|stalled)/.exec(raw)?.[1] ?? (/pkg_install_(?:daemon_)?busy/.test(raw) ? "busy" : null);
  if (reason) return reasonGuidance(reason);
  const known = partsErrorText(raw);
  if (known) return tx(known.key, known.vars, raw);
  if (started && !raw.includes("pkg_install_") && raw !== "cancelled") {
    return trStatic("cw_pkg_err_parts_stopped", raw);
  }
  return pkgError(e);
}

/** Where a stream install gets its bytes. A local `.pkg` is read off this
 *  computer's disk; a `remote://` path is read off a saved server by the engine;
 *  a link is fetched from its origin by the engine (several connections at once).
 *  Everything downstream — the DPI hand-off, the transfer tracking, the
 *  completion check — is the same for all of them, which is why they share one
 *  code path. */
export type StreamInstallSource = string | { remoteUrl: string };

interface PkgLibraryState {
  /** Library contents, derived from the on-PS5 dir + transient row state. */
  entries: PkgEntry[];
  loading: boolean;
  error: string | null;
  /** True while this console's queue is running an install. The Install
   *  screen holds refreshes and package deletes until it settles. */
  installing: boolean;
  /** Human-readable "what's happening" line shown while an install or .pkg
   *  upload is QUEUED behind an active transfer (the PS5 can only do one at a
   *  time). Null when nothing is waiting. */
  busyNotice: string | null;
  /** A refresh asked for while an install ran: it was held (the package
   *  list is being written to) and runs as soon as the install ends. The
   *  Install screen says so instead of looking like Refresh did nothing. */
  refreshDeferred: boolean;
  /** The "download the link to this computer first" step, which runs before
   *  its install joins the queue — so it has no queue row to show it and
   *  needs its own line on the Install screen. Null when no download runs. */
  downloadNotice: string | null;

  /** True while `installAll` is driving a sequential batch. Cosmetic — it
   *  disables the Install-all button and shows batch progress; it does NOT
   *  gate the inner per-pkg `install()`, which self-serializes on `installing`. */
  installingAll: boolean;

  refresh: (host: string) => Promise<void>;
  /** An install run outside this store (the queue's package finisher) has ended: clears
   *  `installing` and runs the refresh held for it, as an install run here does. */
  endExternalInstall: () => void;
  addAndUpload: (
    localPath: string,
    host: string,
    options?: PkgUploadOptions,
  ) => Promise<void>;
  /** Queue an install of a staged library row on this console's queue and
   *  wait for it. */
  install: (path: string, host: string, consent?: InstallConsent | null) => Promise<InstallResult>;
  /** Re-queue a package the PS5 refused from its own storage through Stream. A no-op (with a
   *  message) while the package already has an install waiting or running. */
  retryWithStream: (path: string, host: string) => Promise<InstallResult>;
  // ── Executors: run ONE install now. Only the console queue calls these
  // (through the executor registered at the bottom of this file); the public
  // methods above and below queue instead. An executor that needs another
  // install path calls that path's executor, never its public method — a
  // queued install waiting on a second queued install would wait forever.
  _execLibrary: (
    path: string,
    host: string,
    hooks?: InstallHooks,
    forceStream?: boolean,
  ) => Promise<InstallResult>;
  _execStream: (
    source: StreamInstallSource,
    host: string,
    opts?: { onTask?: (taskId: string) => void },
    hooks?: InstallHooks,
  ) => Promise<InstallResult>;
  _execUrl: (
    url: string,
    host: string,
    opts?: { mode?: LinkInstallMode },
    hooks?: InstallHooks,
  ) => Promise<InstallResult>;
  _execExternal: (pkg: ExternalPkg, host: string, hooks?: InstallHooks, rename?: PkgRename) => Promise<InstallResult>;
  _execConsolePath: (path: string, host: string, hooks?: InstallHooks, rename?: PkgRename) => Promise<InstallResult>;
  /** A package in parts on the PS5, by its first part (#1317). */
  _execConsoleParts: (path: string, host: string, hooks?: InstallHooks) => Promise<InstallResult>;
  /** Upload a local .pkg to PS5 staging, then install that copy, and say how
   * it went. Convert's "Upload & install": the route that never asks the
   * console to reach this computer over HTTP. `onDest` names the staged row
   * (its `bytes`/`status` are the progress). */
  uploadInstall: (
    localPath: string,
    host: string,
    opts?: { onDest?: (destPath: string) => void },
  ) => Promise<{ ok: boolean; unverified?: true; message?: string }>;
  /** Stream & install (#81) a local PC-side `.pkg` WITHOUT uploading it
   *  to PS5 staging first. The engine serves the file over HTTP at
   *  `/pkg-host/{session}/` and the DPI daemon pulls it directly. Saves the
   *  staging upload (and the disk space) for the quick-install case. The
   *  pkg is NOT retained on the PS5 afterwards — nothing was staged.
   *  Shares the `installing` lock with `install()`.
   *  Returns `{ ok, message?, mayNotLaunch? }`. */
  installStream: (
    source: StreamInstallSource,
    host: string,
    /** `onTask` receives the id of the task that tracks this install, as soon as it exists,
     *  so a caller (Convert) can follow its progress. */
    opts?: {
      onTask?: (taskId: string) => void;
      /** What the queue row is called instead of the file's own name. */
      displayName?: string;
      category?: string;
      contentId?: string;
      /** What the person said yes to when they pressed Install. */
      consent?: InstallConsent;
      /** The package's size when the caller knows it (sizes the queue row). */
      sizeBytes?: number | null;
      /** False: add the install to the console's queue without starting it ("Add to queue"). */
      start?: boolean;
    },
  ) => Promise<{
    ok: boolean;
    message?: string;
    mayNotLaunch?: boolean;
    /** Taken by the PS5 but not confirmed: never delete or record as installed on it. */
    unverified?: true;
    /** True when the same package should be retried through staged/file mode,
     * which bypasses Sony's HTTP/proxy path. */
    stagedFallbackRecommended?: boolean;
    /** The PS5 could not reach this computer to fetch the package. */
    streamUnreachable?: boolean;
    /** Download-first only: a different file already has the download's name. The caller
     *  asks Resume or Replace and starts again with `existing`. */
    existingFile?: { path: string; existingBytes: number; total: number };
  }>;
  /** Install a package straight from an HTTP(S) link. The engine fetches it
   * from the origin over several connections at once and re-serves it to the
   * console on the LAN, so the download runs at the PC's line speed instead
   * of Sony's single-stream rate, and nothing is staged on either machine.
   * Delegates to `installStream`, so it shares the `installing` lock and the
   * same hand-off + verification. */
  installUrl: (
    url: string,
    host: string,
    opts?: {
      mode?: LinkInstallMode;
      displayName?: string;
      existing?: ExistingChoice;
      /** The size the link probe reported, if any (sizes the queue row). */
      sizeBytes?: number | null;
    },
  ) => ReturnType<PkgLibraryState["installStream"]>;
  /** Download a link to this computer's disk, then install the local file.
   *
   * The slow leg finishes before the console is involved, so an expiring
   * link, a dropped connection or a sleeping machine costs a retry of the
   * download rather than the whole install. Needs room for the package.
   * Delegates to `installStream` for the install itself, so it shares the
   * `installing` lock and the same hand-off and verification. */
  installDownloadedLink: (
    url: string,
    host: string,
    insecureTls: boolean,
    /** The user's name for the link: on the download's task and the install's queue row. */
    displayName?: string,
    /** What to do with a different file already under the download's name. */
    existing?: ExistingChoice,
  ) => ReturnType<PkgLibraryState["installStream"]>;
  /** Install every staged, not-yet-installed, idle row sequentially, in
   *  base → update → DLC order (`pkgEntryInstallOrder`). Each item runs the
   *  full readiness-gated `install()` cascade; one failure doesn't abort the
   *  rest. Ends with a single summary bell. No-op if a single install is
   *  already running. */
  installAll: (
    host: string,
    selections?: PkgAlternativeSelections,
    /** Optional live-inventory verdict from the UI. When supplied it replaces
     * legacy installedHere hints, which can be stale after one patch variant
     * replaces another. */
    installedPaths?: string[],
  ) => Promise<void>;
  remove: (path: string, host: string) => Promise<void>;
  /** Install a `.pkg` discovered on an external/USB drive. Sony's installer
   *  can't read the exfat USB mount directly (hardware-confirmed: it accepts
   *  the request but installs nothing), so this copies the file to internal
   *  staging on-console (fast, no upload), installs via the normal cascade,
   *  then deletes the copy. Shares the `installing` lock with `install()`.
   *  Returns `{ ok, message?, mayNotLaunch? }`. */
  installExternal: (
    pkg: ExternalPkg,
    host: string,
    /** `rename`: the name the game gets on the PS5 (#1230), given to the copy that is installed. */
    opts?: { rename?: PkgRename | null },
  ) => Promise<{
    ok: boolean;
    message?: string;
    mayNotLaunch?: boolean;
    /** Taken by the PS5 but not confirmed: never delete or record as installed on it. */
    unverified?: true;
  }>;
  /** Install a `.pkg` the user found while browsing the File System, at an
   *  arbitrary on-console path. Removable mounts (`/mnt/usb*`, `/mnt/ext*`)
   *  route through the copy-to-internal `installExternal` flow (Sony can't
   *  read exfat directly); anything already on internal storage installs in
   *  place with no copy. Lets users install straight from where a package
   *  sits instead of going through the External Packages scan. */
  installFromConsolePath: (
    path: string,
    host: string,
    /** `sizeBytes`: the file's size from the listing (sizes the queue row). */
    opts?: { sizeBytes?: number | null; rename?: PkgRename | null; /** `path` is the first part of a set (#1317). */ parts?: boolean },
  ) => Promise<{
    ok: boolean;
    message?: string;
    mayNotLaunch?: boolean;
    /** Taken by the PS5 but not confirmed: never delete or record as installed on it. */
    unverified?: true;
  }>;
  /** Delete (from the PS5) every staged package that has already been
   *  installed successfully — clears the spent-package clutter without
   *  touching anything mid-flight or not-yet-installed. */
  clearFinished: (host: string) => Promise<void>;
  /** Delete (from the PS5) every idle staged package — a full wipe of the
   *  staging library. Skips rows that are uploading/installing/queued. */
  clearAll: (host: string) => Promise<void>;
}

/** A library row is "finished" when it's settled (idle) AND its last
 *  install succeeded — i.e. a spent staged package safe to delete. */
export function isFinishedPkg(e: PkgEntry): boolean {
  return e.status === "idle" && e.lastResult?.ok === true && !e.lastResult.unconfirmed;
}

/** Merge a freshly-listed set with the current rows, preserving transient
 *  status (a row mid-upload/install must not be clobbered by a refresh). */
function mergeListing(prev: PkgEntry[], listed: PkgEntry[]): PkgEntry[] {
  const byPath = new Map(prev.map((e) => [e.path, e]));
  // Keep active (uploading) rows that aren't on disk yet.
  const active = prev.filter(
    (e) => e.status !== "idle" && !listed.some((l) => l.path === e.path),
  );
  const merged = listed.map((l) => {
    const old = byPath.get(l.path);
    if (old && old.status !== "idle") {
      // Preserve in-flight state but adopt the real on-disk size.
      return { ...old, size: l.size || old.size };
    }
    // Carry forward last install result for an idle row.
    return old?.lastResult ? { ...l, lastResult: old.lastResult } : l;
  });
  // `||` (not `??`) so an empty-string contentId (headerless pkg) falls
  // through to the filename instead of sorting as "".
  const label = (e: PkgEntry) =>
    (e.title || e.contentId || e.name).toLowerCase();
  return [...active, ...merged].sort((a, b) =>
    label(a).localeCompare(label(b)),
  );
}

// Ended by the host's clock while the window is hidden (see lib/wakeableSleep).
const sleep = wakeableSleep;

/** Gives a package on the PS5 its new name before it is installed (#1230). One that can't be named
 *  is installed with the name it has, and a notice says so: the install is what was asked for. */
async function nameBeforeInstall(host: string, path: string, label: string, rename: PkgRename): Promise<void> {
  try {
    await renameConsolePkg(host, path, rename);
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    log.warn("install", `name on the PS5 not changed for ${path}: ${reason}`);
    pushNotification("warning", label, {
      body: tx(
        "cw_pkg_name_kept",
        { reason },
        "Installed with the package's own name: the new name could not be used ({reason}).",
      ),
    });
  }
}

/** Delete a staged pkg with a few retries on a transient payload failure. Right
 *  after an install the staged file can be momentarily busy (Sony's installer
 *  is still releasing it), and a single attempt then surfaces a scary
 *  "fs_delete_failed". Retry a couple of times with a short backoff; throws the
 *  last error only if every attempt fails. */
async function fsDeleteWithRetry(addr: string, path: string): Promise<void> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await sleep(700);
    try {
      await fsDelete(addr, path);
      return;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

export interface PkgInstallOutcome {
  /** The install COMPLETED — the engine's unified verdict was `installed` (or
   *  `may_not_launch`, which still means the artifact is on disk). This is the
   *  ONLY state in which the staged pkg may be deleted. A failed verdict leaves
   *  this false so the pkg is KEPT. */
  installed: boolean;
  /** Installed only via the unlaunchable last-resort path (may not start on
   *  some firmware, notably FW 12.xx). Surface a caution, not a clean OK. */
  mayNotLaunch: boolean;
  /** Sony accepted it and nothing failed, but the engine could not confirm it finished: the
   *  console may still be working on it. Not a failure, and not `installed` either, so the
   *  package stays. `errMessage` says what to check. */
  unverified?: boolean;
  /** First error seen (empty when installed cleanly). */
  errMessage: string;
  /** It went through nexHEN's package installer, not ours (ours could not start). */
  viaNexhen?: boolean;
  /** The package_type the engine actually resolved the install to, from the
   *  staged pkg's own PARAM.SFO when the caller sent none. Authoritative over
   *  the caller's own `packageType` argument, which is frequently null (e.g.
   *  the upload-queue path never carries a category) — any later re-verify
   *  against the wrong (default "gd"/base) category would filter out the
   *  real DLC/patch artifact and either strand the row forever or, worse,
   *  match an unrelated already-installed base of the same size. */
  resolvedPackageType?: string;
  /** The engine says the PS5 refused this package from its own storage and it can safely be
   *  sent through Stream: the row offers "Retry with Stream". */
  retryWithStream?: boolean;
  /** The console refused the package from its own storage (0x80b2116f and kin). The staged
   *  route can still be tried again; Retry with Stream is offered beside it. */
  stagedRefused?: boolean;
  /** Windows: the adapter facing the console and its network category, when the console could
   *  not reach this computer. The row offers the fixes it implies. */
  netDiag?: NetDiag;
  /** The PS5 could not reach this computer to fetch the package (whatever language the message
   *  is in): the row offers the firewall fix. */
  streamUnreachable?: boolean;
  /** It never started: it looked too big and nobody said to go on. */
  noSpace?: boolean;
  /** Not installed for lack of room: what to free, for the row's Make room button. */
  room?: RoomNeeded;
  /** The engine would not replace the game the console has, and nobody said to go on. */
  alreadyInstalled?: boolean;
  /** The person stopped it. Not a failure to report. */
  stopped?: boolean;
}

/**
 * How often to poll `pkg_install_status` while tracking an install to
 * completion. The engine, not a client-side timer, decides when the install is
 * terminal: it polls the on-disk launch check + bytes-landing and reports
 * `done` (confirmed), `error`/`stalled` (terminal failure, pkg kept), or
 * `install` (still progressing — keep polling). So there is NO fixed client
 * deadline that could declare a large install "done" prematurely (the old
 * 100s-then-optimistic window is exactly what deleted the 25 GB Bloodborne pkg
 * mid-install). We poll until the engine says terminal, scaling to any size.
 */
const PKG_VERIFY_POLL_MS = 2_500;
// ── Console-readiness gate ───────────────────────────────────────────────────
// A console goes unresponsive on the AppListRegistered frame while it recovers
// from a prior install (the post-install SceShellUI black-screen blip). Firing
// an install into that window is what produces the transient rejections seen on
// hardware — DPI rc=0x80020002 and appinst 0x80b21106 — which clear once the
// console settles (the user's logs: rejected twice, then ok minutes later after
// they waited). We gate installs on a readiness probe and retry the transient.
const READY_POLL_MS = 1_500;
/** Cap on each readiness wait. We never hard-block forever — if the probe can't
 *  clear (e.g. an older payload that can't report registered apps), attempting
 *  the install is better than refusing to try, and `driveUnifiedInstall`'s retry of
 *  the transient refusal is the safety net for a genuinely-busy console. Kept modest (30s) so a
 *  console whose probe never clears adds a bounded delay, not a 90s stall; the
 *  real post-install blip settles well within this. */
const READY_WAIT_TIMEOUT_MS = 30_000;

/**
 * Poll the console-readiness probe (the AppListRegistered round-trip) until it
 * reports ready, or `timeoutMs` elapses. Returns true once ready, false on
 * timeout. The first probe runs with no delay — a settled console proceeds
 * instantly. `onWait` fires before each subsequent poll so the caller can
 * surface a "waiting for the PS5…" notice. Exported for the queue's pre-install
 * gate and for tests.
 */
export async function waitForConsoleReady(
  host: string,
  opts: { timeoutMs?: number; onWait?: (elapsedMs: number) => void } = {},
): Promise<boolean> {
  const timeoutMs = opts.timeoutMs ?? READY_WAIT_TIMEOUT_MS;
  const started = Date.now();
  // The deadline is wall clock: one probe can sit for 30 s on a helper that accepts and stays
  // silent, which is the very state this waits out.
  for (;;) {
    const left = timeoutMs - (Date.now() - started);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ready = await Promise.race([
      consoleReadiness(host),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), Math.max(left, READY_POLL_MS));
      }),
    ]);
    clearTimeout(timer);
    if (ready) return true;
    const elapsed = Date.now() - started;
    if (elapsed + READY_POLL_MS >= timeoutMs) return false;
    opts.onWait?.(elapsed);
    await sleep(READY_POLL_MS);
  }
}
/** DPI's synchronous rc=0 is only acceptance. Once the main payload is
 * restored, allow enough time for its live installed-artifact inventory to
 * observe the exact patch/DLC/base that landed. */
/** How long the post-install check waits with NO sign of the install writing
 *  before giving up. The window restarts on any growth, so this bounds a
 *  *stalled* install, never a slow one. */
const DPI_VERIFY_IDLE_MS = 3 * 60 * 1000;
/** Absolute ceiling for the post-install check, so a console that writes
 *  forever cannot pin the UI open indefinitely. Sized for a ~200-300 GB title
 *  on a slow internal copy. */
const DPI_VERIFY_MAX_MS = 4 * 60 * 60 * 1000;

/** Shown when an update was accepted and then silently discarded. The
 *  workaround is not guessable, so it has to be in the message. */
export const PKG_PATCH_DID_NOT_APPLY_HINT =
  "The PS5 accepted this update and then did nothing with it — the game is still on its previous version. This means the console could not match the update to the base game you have installed. Re-install the base game through ps5upload from the base package that goes with this update, then apply the update again.";

/** Shown when re-applying an already-installed update removed it. */
export const PKG_PATCH_REGRESSED_HINT =
  "Re-applying this update removed it — the game has gone back to its base version. The PS5's installer treats a re-applied update as one to undo. Apply the update once more to return to the updated version, and avoid re-installing an update the game already has.";

/**
 * One observation of an in-flight install, as the engine's status poll reports
 * it. `phase` is the engine's own state for the session:
 *
 *   `queued`   — the console hasn't asked for the package yet (Stream: nothing
 *                fetched; staged: BGFT registered but not downloading)
 *   `download` — bytes are moving. For a Stream install this is the console
 *                pulling from this computer, and `transferBytes` tracks it.
 *   `install`  — everything is transferred; Sony is writing to disk
 *   `done`     — verified complete
 *   `error`    — terminal failure, `stalled` distinguishes a flatline
 *
 * Exported so the install UI can name the state rather than guess at it.
 */
export interface InstallSample {
  phase: string;
  /** Bytes observed landing on the console (free-space drop / title-dir size). */
  installedBytes: number;
  /** Bytes the console has fetched from us. Stream installs only; 0 when staged. */
  transferBytes: number;
  total: number;
  /** `pkg-host` responses answered. 0 = the console never fetched anything. */
  servedRequests: number;
  /** Average bytes/sec on the DOWNLOAD leg of a link install (origin → this
   *  computer). Undefined for a staged install, which has no origin. Shown
   *  next to the console leg so a slow install says WHICH side is slow: the
   *  two look identical otherwise and need opposite fixes. */
  originRateBps?: number;
  stalled: boolean;
  acceptedUnverified: boolean;
  /** Replaces the derived line when set — used to say why the numbers above
   *  are no longer updating (e.g. the engine went away). */
  note?: string;
}

/** Seconds remaining as a short human string. Returns "" when there is no
 *  usable estimate, so callers can append it unconditionally. */
export function fmtEta(remainingBytes: number, bytesPerSec: number): string {
  if (!(bytesPerSec > 0) || !(remainingBytes > 0)) return "";
  const secs = remainingBytes / bytesPerSec;
  if (!Number.isFinite(secs)) return "";
  if (secs < 90) return tx("pkg.eta_s", { n: Math.max(1, Math.round(secs)) }, "{n}s left");
  if (secs < 5400) return tx("pkg.eta_m", { n: Math.round(secs / 60) }, "{n}m left");
  const h = Math.floor(secs / 3600);
  const m = Math.round((secs % 3600) / 60);
  return m > 0
    ? tx("pkg.eta_hm", { h, m }, "{h}h {m}m left")
    : tx("pkg.eta_h", { h }, "{h}h left");
}

/** Bytes as a short human string, in the app's one (IEC) unit system. */
const fmtBytes = formatBytes;

/**
 * Name the state a live install is in, and where its progress bar should point.
 *
 * The engine reports `queued` → `download` → `install`; the client used to
 * collapse all three into one static "Installing…" string, so a Stream install
 * looked identical whether the console had not started, was pulling gigabytes at
 * 90 MB/s, or was finished transferring and writing. Exported for unit testing.
 *
 * Progress is `max(transferBytes, installedBytes)` rather than either alone:
 * both are lower bounds on the same package measured against the same total, so
 * the max never runs backwards across the download→install handover.
 */
/** " at 12 MiB/s", or nothing. */
function speedText(bytesPerSec: number): string {
  return bytesPerSec > 0 ? ` ${tx("pkg.speed_at", { rate: fmtBytes(bytesPerSec) }, "at {rate}/s")}` : "";
}

/** The download leg of "Download through this computer": how far, how fast, how long. */
export function describeLinkDownload(
  written: number,
  total: number,
  bytesPerSec: number,
): string {
  const speed = speedText(bytesPerSec);
  if (total <= 0) {
    return (
      tx("pkg.link_download_unknown", { done: fmtBytes(written) }, "Downloading to this computer — {done}") +
      speed
    );
  }
  const pct = Math.min(100, Math.floor((100 * written) / total));
  const etaText = fmtEta(Math.max(0, total - written), bytesPerSec);
  return (
    tx(
      "pkg.link_download_progress",
      { pct, done: fmtBytes(written), total: fmtBytes(total) },
      "Downloading to this computer — {pct}% ({done} of {total})",
    ) +
    speed +
    (etaText ? ` · ${etaText}` : "")
  );
}

function installingPct(pct: number): string {
  return tx("pkg.installing_short", { pct }, "Installing on the PS5… {pct}%");
}

export function describeInstallSample(
  s: InstallSample,
  bytesPerSec = 0,
): { detail: string; current: number; pct: number } {
  const current = Math.max(s.transferBytes, s.installedBytes);
  const pct =
    s.total > 0 ? Math.min(100, Math.floor((100 * current) / s.total)) : 0;
  const speed = speedText(bytesPerSec);
  const etaText = fmtEta(Math.max(0, s.total - current), bytesPerSec);
  const eta = etaText ? ` · ${etaText}` : "";
  let detail: string;
  if (s.note) {
    // A caller-supplied explanation wins: the numbers below it are the last
    // ones we could read, and the note says why they aren't moving.
    return { detail: s.note, current, pct };
  }
  switch (s.phase) {
    case "queued":
      detail = trStatic("pkg.waiting_start", "Waiting for the PS5 to start…");
      break;
    case "download": {
      // For a link install, name both legs. The console leg alone cannot
      // explain a slow install: the download from the origin feeds it, and
      // when that is the constraint the PS5 figure just mirrors it.
      const legs =
        s.originRateBps && s.originRateBps > 0
          ? ` · ${tx("pkg.leg_download", { rate: fmtBytes(s.originRateBps) }, "downloading {rate}/s")}` +
            (bytesPerSec > 0
              ? `, ${tx("pkg.leg_send", { rate: fmtBytes(bytesPerSec) }, "sending {rate}/s")}`
              : "")
          : speed;
      detail =
        tx(
          "pkg.streaming_progress",
          { pct, done: fmtBytes(current), total: fmtBytes(s.total) },
          "Streaming to the PS5 — {pct}% ({done} of {total})",
        ) +
        legs +
        eta;
      break;
    }
    case "install":
      // Show the same bytes/rate/ETA the transfer phase does. This phase is
      // the longest part of a big install and used to be a bare percentage.
      detail =
        tx("pkg.installing_pct", { pct }, "The PS5 is installing the package — {pct}%") +
        (s.total > 0
          ? ` (${tx("pkg.done_of_total", { done: fmtBytes(current), total: fmtBytes(s.total) }, "{done} of {total}")})`
          : "") +
        speed +
        eta;
      break;
    default:
      detail = installingPct(pct);
      break;
  }
  return { detail, current, pct };
}


/** Feed an install's samples to the queue row as structured progress: the
 *  phase, the bytes, and a smoothed rate the row turns into speed and time
 *  left. A sample that carries a note (the numbers stopped moving, and why)
 *  goes to `onStatus` instead, as does the wait before the PS5 starts. */
export function installSampleFeed(
  hooks: InstallHooks | undefined,
): (sample: InstallSample) => void {
  const samples: RateSample[] = [{ ts: Date.now(), bytes: 0 }];
  return (s) => {
    if (!hooks) return;
    const now = Date.now();
    const current = Math.max(s.transferBytes, s.installedBytes);
    pushRateSample(samples, now, current);
    if (s.note) {
      hooks.onStatus(s.note);
      return;
    }
    if (s.phase === "queued" && current === 0) {
      hooks.onStatus(trStatic("pkg.waiting_start", "Waiting for the PS5 to start…"));
      return;
    }
    if (!(s.total > 0)) return;
    hooks.onProgress(Math.min(99, Math.floor((100 * current) / s.total)), {
      phase: s.phase === "download" ? "transfer" : "install",
      current,
      total: s.total,
      bytesPerSec: computeRate(samples, now),
      ...(s.originRateBps && s.originRateBps > 0
        ? { originBytesPerSec: s.originRateBps }
        : {}),
    });
  };
}

/** Confirm a DPI fallback by comparing the installed app.pkg/patch.pkg/DLC
 * artifact to the exact source identity. This closes the old gap where DPI
 * could apply a patch successfully but the UI still said "couldn't verify" —
 * or, worse, a pre-existing base/different patch could be mistaken for it. */
/** Exported for tests: the progress-aware post-install check. */
export async function verifyDpiInstalledArtifact(
  host: string,
  contentId: string | null,
  packageType: string,
  expected: PkgExpectedIdentity | undefined,
  onStatus?: (msg: string) => void,
  /** Deadline overrides. The defaults implement the growth-watching wait used
   *  right after an install (idle 3 min, ceiling 4 h). A caller that only
   *  wants a CHEAP PROBE — "is it registered right now?" — passes seconds
   *  here: the background re-verify does, because a probe that can occupy
   *  four hours at ~24 requests/min against the console's transfer port makes
   *  its own backoff schedule decorative and starves transfers. */
  opts?: { idleMs?: number; maxMs?: number },
): Promise<boolean> {
  const titleId = titleIdFromContentId(contentId || "");
  // Same predicate the re-verify scheduler checks up front, so the two can
  // never disagree about whether a probe is even possible.
  if (!titleId || !installReverifyProbeViable(contentId, expected)) return false;
  const category = packageType.endsWith("DP")
    ? "gp"
    : packageType.endsWith("AC")
      ? "ac"
      : "gd";
  // Wait on PROGRESS, not on a fixed clock. A flat 3-minute cap made this
  // size-dependent in exactly the way users reported: a small package finished
  // inside the window, while a large one was still being written when we gave
  // up, so ps5upload showed an error for an install the PS5 went on to
  // complete — and, because an unverified install must keep its staged copy,
  // left a package the user then had to delete by hand.
  //
  // Sony writes the title's files as it installs, so a growing artifact is
  // proof the install is alive. While it grows we keep waiting; we only stop
  // after the install has been completely still for `DPI_VERIFY_IDLE_MS`, or
  // at an absolute ceiling that a genuinely huge install should never reach.
  const startedAt = Date.now();
  const idleMs = opts?.idleMs ?? DPI_VERIFY_IDLE_MS;
  const hardDeadline = startedAt + (opts?.maxMs ?? DPI_VERIFY_MAX_MS);
  let idleDeadline = startedAt + idleMs;
  let bestSeenBytes = 0;
  let announcedProgress = false;
  onStatus?.(trStatic("pkg.verifying", "Verifying the exact installed package on the PS5…"));
  while (Date.now() < idleDeadline && Date.now() < hardDeadline) {
    try {
      const artifacts = await pkgInstalledInventory(
        transferAddr(host),
        titleId,
      );
      if (
        pkgRowInstalled(
          {
            titleId,
            category,
            contentId: contentId || undefined,
            size: expected?.size,
            fingerprint: expected?.fingerprint,
          },
          new Set<string>(),
          artifacts,
        )
      ) {
        return true;
      }
      // Not the finished article yet — but is it being written? Any growth in
      // this title's files resets the idle window, so a slow install is waited
      // out instead of being called a failure.
      const seenBytes = artifacts.reduce((sum, a) => sum + (a.size || 0), 0);
      if (seenBytes > bestSeenBytes) {
        bestSeenBytes = seenBytes;
        idleDeadline = Date.now() + idleMs;
        if (expected?.size && expected.size > 0) {
          const pct = Math.min(
            99,
            Math.floor((seenBytes / expected.size) * 100),
          );
          onStatus?.(
            tx(
              "pkg.still_writing_pct",
              { id: titleId, pct },
              "The PS5 is still writing {id} ({pct}%) — waiting for it to finish…",
            ),
          );
        } else {
          onStatus?.(tx("pkg.still_writing", { id: titleId }, "The PS5 is still writing {id} — waiting…"));
        }
        announcedProgress = true;
      }
    } catch {
      // The main payload is still restarting after DPI replaced it. Retry until
      // it is reachable; a transient restore gap is expected, not a failure.
      // It also must not burn the idle window — we cannot see progress while
      // the payload is down, so treat the blind period as neutral.
      idleDeadline = Math.max(idleDeadline, Date.now() + idleMs);
    }
    await sleep(PKG_VERIFY_POLL_MS);
  }
  if (announcedProgress) {
    log.info(
      "install",
      `verify gave up after ${Math.round((Date.now() - startedAt) / 1000)}s ` +
        `with ${bestSeenBytes} bytes written for ${titleId}`,
    );
  }
  return false;
}

/** Everything that must happen when an install is CONFIRMED, wherever the
 *  confirmation arrives from.
 *
 *  Two paths reach it: the Library's install action, and the background
 *  re-verify when a slow install finally registers. The re-verify used to call
 *  only `finishTask(done)`, so a late success produced a green Tasks row while
 *  the Library still showed the amber "couldn't confirm" state, still offered
 *  Install instead of Reinstall, and the staged pkg stayed on the console
 *  forever. Shared here so the two can't drift.
 *
 *  Best-effort by construction: nothing in here may throw into the caller —
 *  the install already succeeded.
 */
export async function finalizePkgInstallSuccess(args: {
  host: string;
  /** The staged pkg path on the console — the library row's key. */
  path: string;
  label: string;
  mayNotLaunch: boolean;
  /** The user's "Auto Delete after installation" preference for this install. */
  autoRemove: boolean;
}): Promise<void> {
  const { host, path, label, mayNotLaunch, autoRemove } = args;
  const store = pkgLibraryStore(host);
  const entries = () => store.getState().entries;
  const patch = (p: Partial<PkgEntry>) =>
    store.setState({
      entries: entries().map((e) => (e.path === path ? { ...e, ...p } : e)),
    });
  const entry = entries().find((e) => e.path === path);

  // Record THIS package as installed ON THIS CONSOLE (persisted) and
  // reflect it on the row, so an update/DLC that's been installed shows
  // "Reinstall" — not "Install" — even though app_list can't confirm an
  // add-on. Scoped to `host` so a sibling console with the same staged
  // file isn't wrongly marked installed.
  const installedAlternativeKey = entry ? pkgAlternativeKey(entry) : null;
  const replacedAlternativePaths = installedAlternativeKey
    ? entries()
        .filter(
          (candidate) =>
            candidate.path !== path &&
            pkgAlternativeKey(candidate) === installedAlternativeKey,
        )
        .map((candidate) => candidate.path)
    : [];
  recordPkgInstalled(host, path, replacedAlternativePaths);
  if (replacedAlternativePaths.length > 0) {
    const replaced = new Set(replacedAlternativePaths);
    store.setState({
      entries: entries().map((candidate) =>
        replaced.has(candidate.path)
          ? { ...candidate, installedHere: false }
          : candidate,
      ),
    });
  }
  patch({
    status: "idle",
    installedHere: true,
    lastResult: installedLastResult(mayNotLaunch),
  });
  // Notify on confirmed completion (the engine only reports installed
  // once the title actually registered on disk — i.e. it's ready to
  // play). Surfaces in the bell even if the user navigated away while a
  // large title finished, which is exactly when a heads-up is wanted.
  const installedId = titleIdFromContentId(entry?.contentId ?? "");
  pushNotification(mayNotLaunch ? "warning" : "success", tx("pkg.notify_installed", { label }, "{label} installed"), {
    jobOutcome: true,
    // Opens the game's page (play, saves, cheats) from the bell.
    ...(installedId ? { link: gamePath(installedId) } : {}),
    body: mayNotLaunch
      ? pkgMayNotLaunchMessage()
      : trStatic("pkg.notify_ready", "Installed on the PS5 and ready to play."),
  });
  // Flash a toast on the PS5 itself (sceNotificationSend) so the
  // confirmation shows on the console screen too — handy when the desktop
  // app isn't focused. Fire-and-forget; never let it affect the install.
  void toastPush(mgmtAddr(host), trStatic("pkg_installed_named", "{name} installed", { name: label }), {
    subtitle: mayNotLaunch
      ? trStatic("pkg_toast_may_need_installer", "Installed. It may need the PS5's Package Installer to launch.")
      : trStatic("pkg_toast_ready", "Ready to play"),
  }).catch(() => {});
  // Optional: auto-delete the spent staged .pkg so the library doesn't
  // accumulate installed packages. The ENGINE usually already removed the
  // staged file (delete_staging=autoRemove), so this mainly drops the
  // library ROW. Make it a QUIET best-effort: a brief settle lets Sony's
  // installer release the file (it can still hold it for a beat after the
  // title registers — the cause of the reported "Delete failed:
  // fs_delete_failed" toast), then a retrying delete; if it STILL fails,
  // we log and drop the row anyway rather than alarm the user mid-success
  // (the leftover is harmless staging that "Clear finished" sweeps).
  if (autoRemove && (await krakenGuard(host))(path)) {
    // A package Kraken Mount uses is the game itself (#894): kept, whatever Auto Delete says.
    log.info("install", `kept after install, Kraken Mount uses it: ${path}`);
  } else if (autoRemove) {
    log.info("install", `auto-deleting staged pkg after install: ${path}`);
    await sleep(800);
    try {
      await fsDeleteWithRetry(mgmtAddr(host), path);
    } catch (e) {
      log.info(
        "install",
        `post-install staged-pkg cleanup deferred (${pkgError(e)}): ${path}`,
      );
    }
    store.setState({ entries: entries().filter((e) => e.path !== path) });
  } else {
    log.info(
      "install",
      `keeping staged pkg after install (auto-delete off): ${path}`,
    );
  }
}

/** Delay before re-verify attempt `attempt` (0-based).
 *
 *  Pure so the schedule is testable without timers. Quick at first because a
 *  small package often registers within a minute, then backing off to a
 *  five-minute floor so a multi-hour install costs only a handful of probes.
 */
export function installReverifyDelaysMs(attempt: number): number {
  const schedule = [30_000, 60_000, 120_000, 300_000];
  return schedule[Math.min(attempt, schedule.length - 1)];
}

/** Total wall time the background re-verify keeps trying before it gives up
 *  and hands the row back to the user (spec §2: "for up to 30 minutes, then
 *  stop and leave the row in the unverified state with a manual Recheck
 *  action"). Without a cap the chain re-armed forever. */
export const INSTALL_REVERIFY_MAX_MS = 30 * 60 * 1000;

/** One re-verify probe is a cheap question — "is it registered NOW?" — not the
 *  growth-watching wait the post-install check performs. Seconds, not hours:
 *  this poller runs against the console's transfer port, and an ungated
 *  long-running poller is what once dropped exfat writes from 120 MB/s to
 *  10 MB/s. */
const INSTALL_REVERIFY_PROBE_MS = 15_000;

/** How long to wait before re-trying when a transfer to the same console is in
 *  flight. The tick is POSTPONED, not spent: an install that finishes during a
 *  25 GB upload must still be picked up afterwards. */
const INSTALL_REVERIFY_BUSY_RETRY_MS = 30_000;

/** Can the artifact probe ever succeed for this package?
 *
 *  `verifyDpiInstalledArtifact` compares the installed artifact against an
 *  exact identity, so with no derivable title id, and no fingerprint or size
 *  to match, it returns false at its first line — forever. Scheduling a
 *  re-verify against that is a row that can never resolve itself, so callers
 *  check this FIRST and finish the task instead.
 */
export function installReverifyProbeViable(
  contentId: string | null,
  expected: PkgExpectedIdentity | undefined,
): boolean {
  if (!titleIdFromContentId(contentId || "")) return false;
  return !!expected?.fingerprint || !!(expected?.size && expected.size > 0);
}

/** Keep asking whether an accepted-but-unverified install has registered.
 *
 *  Bounded on three axes, each of which was previously unbounded:
 *   - VIABILITY: if the probe provably cannot succeed (no title id, or neither
 *     fingerprint nor size), don't schedule at all — finish the task with a
 *     terminal state and tell the user where to look. A row parked against an
 *     impossible probe is inert until an app reload rewrites it.
 *   - TIME: at most `INSTALL_REVERIFY_MAX_MS` of wall clock, after which the
 *     row stays `awaiting` but carries a Recheck control the user can drive.
 *   - COST: each tick is a seconds-long probe, and it is postponed entirely
 *     while a transfer to the same console is running (`transferScreenBusy`,
 *     the same gate the mgmt-port pollers use).
 *
 *  Fire-and-forget. Never throws: a failure to verify leaves the row exactly
 *  as it was, which is the honest outcome.
 */
export function scheduleInstallReverify(args: {
  taskId: string;
  host: string;
  name: string;
  contentId: string | null;
  packageType: string;
  expected: PkgExpectedIdentity | undefined;
  /** Staged pkg path + flags, so a LATE success can run the same post-install
   *  work a normal completion does (library row, notification, cleanup). */
  path?: string;
  autoRemove?: boolean;
  mayNotLaunch?: boolean;
}): void {
  const tasks = () => useTaskStore.getState();
  if (!installReverifyProbeViable(args.contentId, args.expected)) {
    // Nothing to probe against. Don't pretend to keep checking: close the row
    // with an honest message so it is dismissible rather than permanent.
    log.info(
      "install",
      `re-verify not possible for ${args.name} (no title id / no size or fingerprint) — ` +
        `leaving the outcome to the PS5's notifications`,
    );
    // `unverified`, not `cancelled`: nothing was stopped. The console took
    // the install and is very likely completing it — we just have no way to
    // confirm that from here.
    tasks().finishTask(args.taskId, "unverified", {
      detail: trStatic(
        "pkg.reverify_impossible",
        PKG_REVERIFY_IMPOSSIBLE_HINT,
      ),
    });
    return;
  }
  const giveUpAt = Date.now() + INSTALL_REVERIFY_MAX_MS;
  let attempt = 0;
  // Out of automatic attempts. Leave the row `awaiting` (the install may
  // still be running) but hand the user the Recheck control so the row is
  // theirs to resolve instead of re-arming forever.
  const giveUp = () => {
    tasks().updateTask(args.taskId, {
      detail: trStatic("pkg.reverify_gave_up", PKG_REVERIFY_GAVE_UP_HINT),
      control: { owner: "pkg-install", taskId: args.taskId },
    });
  };
  const tick = async () => {
    // Stop if the user resolved the row by hand, or the app moved on.
    const task = tasks().tasks.find((t) => t.id === args.taskId);
    if (!task || task.status !== "awaiting") return;
    // Expiry is checked before the busy gate, not after it. A console with a
    // transfer that never ends would otherwise postpone every tick forever
    // and the row would never gain its Recheck control.
    if (Date.now() >= giveUpAt) {
      giveUp();
      return;
    }
    // Never compete with a transfer for the console's single-client transfer
    // port: postpone (don't consume) this tick.
    if (transferScreenBusy(args.host)) {
      setTimeout(() => void tick(), INSTALL_REVERIFY_BUSY_RETRY_MS);
      return;
    }
    let ok: boolean;
    try {
      ok = await verifyDpiInstalledArtifact(
        args.host,
        args.contentId,
        args.packageType,
        args.expected,
        undefined,
        { idleMs: INSTALL_REVERIFY_PROBE_MS, maxMs: INSTALL_REVERIFY_PROBE_MS },
      );
    } catch {
      ok = false;
    }
    if (ok) {
      // Flip the row first — the confirmation is already in hand — then run
      // the same post-install work a normal completion does. Without it the
      // Tasks row said done while the Library still showed "couldn't confirm"
      // + Install, and the staged pkg was never cleaned up.
      tasks().finishTask(args.taskId, "done");
      if (args.path) {
        void finalizePkgInstallSuccess({
          host: args.host,
          path: args.path,
          label: args.name,
          mayNotLaunch: args.mayNotLaunch === true,
          autoRemove: args.autoRemove === true,
        }).catch(() => {});
      }
      return;
    }
    if (Date.now() >= giveUpAt) {
      giveUp();
      return;
    }
    const delay = installReverifyDelaysMs(attempt);
    attempt += 1;
    setTimeout(() => void tick(), delay);
  };
  setTimeout(() => void tick(), installReverifyDelaysMs(0));
}

/** Re-run the background re-verify for an `awaiting` pkg-install row — the
 *  Recheck action on the Tasks screen. Reads everything it needs from the
 *  task's own payload, so it works after a navigation. */
export function retryInstallReverify(task: {
  id: string;
  label: string;
  consoleId: string;
  payload: Record<string, unknown>;
}): boolean {
  const payload = task.payload || {};
  const path =
    typeof payload.localPs5Path === "string" ? payload.localPs5Path : undefined;
  const contentId =
    typeof payload.contentId === "string" ? payload.contentId : null;
  const packageType =
    typeof payload.packageType === "string" ? payload.packageType : "";
  // The engine-resolved type from the original schedule, when it was
  // persisted (see runPkgInstall's `awaiting` transition). Preferred over the
  // caller's `packageType`, which is null on the upload-queue mainline and
  // would otherwise probe with the wrong artifact type — see the module doc
  // comment on `resolvedPackageType` and pkgLibrary.reverify.test.ts.
  const resolvedPackageType =
    typeof payload.resolvedPackageType === "string"
      ? payload.resolvedPackageType
      : undefined;
  const mayNotLaunch = payload.mayNotLaunch === true;
  const expected = payload.expected as PkgExpectedIdentity | undefined;
  if (!installReverifyProbeViable(contentId, expected)) return false;
  // Clear the give-up detail and control so the row reads as live again, and
  // so a second Recheck click can't start a concurrent chain on this task
  // while this one is still running its own 30-minute window.
  useTaskStore.getState().updateTask(task.id, {
    detail: path ?? task.label,
    control: undefined,
  });
  scheduleInstallReverify({
    taskId: task.id,
    host: task.consoleId,
    name: basenameOf(path || "") || task.label,
    contentId,
    packageType: resolvedPackageType ?? packageType ?? "",
    expected,
    path,
    autoRemove: payload.deleteStaging === true,
    mayNotLaunch,
  });
  return true;
}

/** How an install task is stopped: through the console queue item running it, when one is. An
 *  install started outside the queue has no handle here and stays without Cancel. */
function queueInstallControl(host: string): TaskControlRef | undefined {
  const itemId = runningInstallItem(host);
  return itemId ? { owner: "upload-queue", host: hostOf(host), itemId } : undefined;
}

/** Post to the ONE install endpoint and poll its status to a terminal phase,
 *  feeding live samples to the caller. The engine owns everything in between —
 *  the destructive-reinstall guard, installer-daemon bring-up, stream/loopback
 *  delivery, and post-install verify — so the client only
 *  starts the job and interprets the result. Returns the terminal
 *  `InstallStatus` (phase "done" or "failed"). Throws only when the endpoint is
 *  unreachable or refuses to start a job. */
async function driveUnifiedInstall(
  host: string,
  source: InstallSource,
  meta: {
    /** The game's name for the host's notifications (#457). */
    label?: string;
    contentId?: string | null;
    titleId?: string | null;
    packageAppVer?: string | null;
    /** The pkg's PARAM.SFO category (or the equivalent BGFT package_type — both
     *  end in gd/gp/ac, which is all the engine's guard inspects). Drives the
     *  destructive-reinstall guard. */
    category?: string | null;
    consent?: InstallConsent | null;
    options?: {
      delete_source_copy_after?: boolean;
      allow_destructive_reinstall?: boolean;
      force_stream?: boolean;
      /** A link: the engine downloads it and serves it to the PS5, instead of handing the
       *  PS5 the link ("Stream through this computer"). */
      proxy_link?: boolean;
      /** A link the engine fetches: skip its certificate check. */
      insecure_tls?: boolean;
    };
  },
  onSample?: (s: InstallSample) => void,
  onStatus?: (msg: string) => void,
): Promise<InstallStatus> {
  let options = { ...meta.options };
  for (let retries = 0; ; ) {
    // Not into the SceShellUI recovery after the last install (the source of transient
    // rejections), on every route. Best-effort: on timeout it goes ahead, and the retry below is
    // what catches a console still busy.
    await waitForConsoleReady(host, {
      onWait: () => onStatus?.(trStatic("pkg.waiting_ready", "Waiting for the PS5 to be ready…")),
    });
    const st = await runUnifiedInstallOnce(host, source, meta, options, onSample, onStatus);
    if (st.reason === "destructive_guard" && !options.allow_destructive_reinstall) {
      if (consentCovers(meta.consent, st.replaces) || (await askReinstall(meta.label || meta.titleId || "", st.replaces))) {
        options = { ...options, allow_destructive_reinstall: true };
        continue;
      }
      return st;
    }
    if (isTransientRefusal(st) && retries < TRANSIENT_REFUSAL_RETRIES) {
      retries += 1;
      log.info("install", `transient refusal ${hexCode(st.code)}: trying again (${retries})`);
      await sleep(TRANSIENT_REFUSAL_WAIT_MS);
      continue;
    }
    return st;
  }
}

function jobLostStatus(
  job: string,
  host: string,
  meta: { contentId?: string | null; titleId?: string | null },
  last: InstallStatus | null,
): InstallStatus {
  const now = Math.floor(Date.now() / 1000);
  return {
    job,
    ps5_addr: mgmtAddr(host),
    content_id: meta.contentId ?? "",
    title_id: meta.titleId ?? null,
    route: null,
    code: 0,
    hint: null,
    metrics: { total_bytes: 0, served_bytes: 0, throughput_mbps: 0, phase_ms: {}, retries: 0, sony_rc: 0 },
    app_ver_before: null,
    app_ver_after: null,
    patch_verdict: null,
    shortened: false,
    started_at: now,
    ...last,
    phase: "done",
    verdict: "unverified",
    reason: JOB_LOST,
    updated_at: now,
  };
}

/** Sony's "busy" (seen in the recovery after an install). Only before anything was fetched, so a
 *  retry can touch nothing. */
const TRANSIENT_REFUSAL = 0x80020002;
const TRANSIENT_REFUSAL_RETRIES = 3;
const TRANSIENT_REFUSAL_WAIT_MS = 5_000;

export function isTransientRefusal(st: Pick<InstallStatus, "code" | "phase" | "metrics">): boolean {
  return (
    st.phase === "failed" &&
    st.code >>> 0 === TRANSIENT_REFUSAL &&
    (st.metrics?.served_bytes ?? 0) === 0
  );
}

/** Whether what the engine's guard stopped at is what the person agreed to when they pressed
 *  Install. A yes to replacing the game covers a console that can't say whether it has it. */
function consentCovers(consent: InstallConsent | null | undefined, replaces: string | null | undefined): boolean {
  if (!consent?.replaces) return false;
  return consent.replaces === replaces || (consent.replaces === "game" && replaces === "unknown");
}

/** Asks before an install that replaces what is on the console. */
function askReinstall(label: string, replaces: string | null | undefined): Promise<boolean> {
  return askInstall(reinstallAsk(label, replaces));
}

/** The question before an install that replaces what is on the console. */
export function reinstallAsk(label: string, replaces: string | null | undefined): InstallAsk {
  return replaces === "update"
    ? {
        title: tx("pkg.reapply_title", { label }, "Apply {label} again?"),
        message: reapplyUpdateAskText(),
        confirmLabel: trStatic("pkg.reapply_confirm", "Apply anyway"),
        destructive: true,
      }
    : {
        title: tx("pkg.reinstall_title", { label }, "Reinstall {label}?"),
        message: replaces === "unknown" ? maybeInstalledText() : reinstallAskText(),
        confirmLabel:
          replaces === "unknown"
            ? trStatic("pkglib.baseMissing.installAnyway", "Install anyway")
            : trStatic("pkg.reinstall_confirm", "Reinstall"),
        destructive: true,
      };
}

function reinstallAskText(): string {
  return trStatic(
    "pkg.reinstall_body",
    "This game is installed already. Reinstalling removes the installed copy first, and if the install fails, no copy is left.",
  );
}

function reapplyUpdateAskText(): string {
  return trStatic(
    "pkg.reapply_body",
    "The game already has this update or a newer one. Applying it again can undo it, and the game can end up back on its base version.",
  );
}

async function runUnifiedInstallOnce(
  host: string,
  source: InstallSource,
  meta: { label?: string; contentId?: string | null; titleId?: string | null; packageAppVer?: string | null; category?: string | null },
  options: Record<string, unknown>,
  onSample?: (s: InstallSample) => void,
  onStatus?: (msg: string) => void,
): Promise<InstallStatus> {
  const start = await pkgInstall({
    ps5_addr: mgmtAddr(host),
    source,
    content_id: meta.contentId ?? "",
    title_id: meta.titleId ?? null,
    package_app_ver: meta.packageAppVer ?? null,
    category: meta.category ?? null,
    // The queue took this console's "install" turn as this window (takeMeshLock); the engine
    // holds the install's lease as the same window, or the console refuses it as "another
    // install is running" because of that very turn (#1080).
    lease_client: meshClientId(),
    // The trial switch (Settings › This PS5, the target console's own) only lets the engine
    // consider its last resort; the engine's own guards decide whether it runs.
    options: { ...options, ...installPathFallbackOptionsFor(host) },
  });
  if (!start.ok || !start.job) {
    throw new Error(
      start.error === "busy"
        ? trStatic("pkg.reason.busy", "Another install is running on this PS5. Wait for it to finish, then try again.")
        : start.error || trStatic("pkg.engine_refused_start", "The engine wouldn't start the install."),
    );
  }
  const job = start.job;
  reportInstallJob(host, job);
  labelEngineJob(job, "install", meta.label || meta.titleId || meta.contentId || "");
  // Poll until the engine's state machine is terminal. There is NO client-side
  // deadline: a large install writes for as long as it needs, and the engine
  // reports "done" only when its own verify agrees (the size-blind client timer
  // that deleted a 25 GB install mid-write is gone). A short error budget rides
  // out a transient engine blip instead of failing a live install.
  let errBudget = 8;
  let last: InstallStatus | null = null;
  for (;;) {
    let st: InstallStatus;
    try {
      st = await pkgInstallStatus(job);
      errBudget = 8;
      last = st;
    } catch (e) {
      // The engine restarted: its jobs are in memory, and the console's install goes on without
      // it. Neither a failure nor an error: nobody can say how it ends from here.
      if (/no such job/i.test(e instanceof Error ? e.message : String(e))) {
        return jobLostStatus(job, host, meta, last);
      }
      if (--errBudget <= 0) throw e;
      onStatus?.(trStatic("pkg.waiting_engine", "Waiting for the engine…"));
      await sleep(PKG_VERIFY_POLL_MS);
      continue;
    }
    const sample = sampleFromStatus(st);
    onSample?.(sample);
    const line = describeInstallSample(sample).detail;
    if (line) onStatus?.(line);
    if (st.phase === "done" || st.phase === "failed") return st;
    await sleep(PKG_VERIFY_POLL_MS, { poll: true });
  }
}

/** Map a PARAM.SFO CATEGORY to BGFT's package_type string. MUST mirror the
 *  engine's `derive_package_type` (ps5upload-pkg). The "…DP" suffix is what
 *  arms the payload's patch guard — a patch (`gp`) shares the base game's
 *  content_id, so re-registering it via the shellui-rpc / BGFT fallbacks WIPES
 *  the base. For a staged/local install the engine does NOT re-parse the pkg
 *  (the bytes are on the PS5), so this is the ONLY place the patch-ness reaches
 *  the payload: passing `null` (the old behaviour) made every patch look like a
 *  full game (PS4GD) and defeated the guard — a hardware-confirmed data-loss
 *  bug (a Jak X patch deleted the installed base). Returns null for unknown
 *  categories so the payload keeps its own default. */
export function pkgTypeForCategory(
  category?: string | null,
  platform?: string | null,
): string | null {
  const prefix = platform === "ps5" ? "PS5" : "PS4";
  switch (category) {
    case "gd":
      return `${prefix}GD`; // full game
    case "gp":
      return `${prefix}DP`; // patch (shares the base content_id — guarded)
    case "ac":
      return `${prefix}AC`; // add-on / DLC
    case "gde":
      return `${prefix}GDE`;
    case "la":
      return `${prefix}LA`;
    default:
      return null;
  }
}

export interface PkgExpectedIdentity {
  size?: number;
  fingerprint?: string;
}


/** Where an install's row goes when it ended unconfirmed: `awaiting` while it can still be
 *  checked in the background (the console fetched something, and there is a title or size to
 *  look for), else `unverified`, as the re-check itself ends when it can't look. It used to end
 *  `done` here (the job lost, or nothing served), which read as an install that worked. */
export function unverifiedInstallEnd(servedBytes: number, probeViable: boolean): "awaiting" | "unverified" {
  return servedBytes > 0 && probeViable ? "awaiting" : "unverified";
}

/**
 * Public install entrypoint. In addition to running the safety-gated install
 * cascade, mirror its lifecycle into the unified Tasks surface so a long PKG
 * install remains visible after the user navigates away from its source page.
 */
export async function runPkgInstall(
  host: string,
  localPs5Path: string,
  contentId: string | null,
  packageType: string | null,
  deleteStaging: boolean,
  onProgress?: (sample: InstallSample) => void,
  onStatus?: (msg: string) => void,
  expected?: PkgExpectedIdentity,
  /** `APP_VER` the package declares. Enables the post-install check that an
   *  update actually raised the installed version. */
  packageAppVer?: string,
  /** Skip the console-local attempt and send the package through Stream. */
  forceStream?: boolean,
  /** What the person already said yes to for this package. */
  consent?: InstallConsent | null,
): Promise<PkgInstallOutcome> {
  const name = basenameOf(localPs5Path) || contentId || "package";
  const tasks = useTaskStore.getState();
  const taskId = tasks.registerTask({
    kind: "pkg-install",
    origin: "pkg.install",
    label: tx("pkg.task_installing", { name }, "Installing {name}"),
    detail: localPs5Path,
    consoleId: host,
    payload: { localPs5Path, contentId, packageType, deleteStaging, expected },
    status: "running",
    control: queueInstallControl(host),
  });
  let latestProgress:
    { current: number; total: number; unit: "bytes" } | undefined;
  try {
    if (!consent?.space && expected?.size) {
      const warning = await declinedForSpace(host, name, expected.size);
      if (warning) {
        useTaskStore.getState().finishTask(taskId, "cancelled", { detail: warning });
        return { installed: false, mayNotLaunch: false, errMessage: warning, noSpace: true, room: roomForInstall(expected.size) };
      }
    }

    // Informational: say what the console already has, using the engine's own
    // verdict, before the install runs. A re-install is a legitimate repair.
    if (contentId) {
      const pre = await pkgInstallPreflight(host, contentId, {
        packageType,
        size: expected?.size,
        fingerprint: expected?.fingerprint,
      });
      if (pre?.state === "installed") {
        onStatus?.(alreadyInstalledLine(name, pre.installedVersion));
      } else if (pre?.state === "different_version_installed") {
        onStatus?.(tx("pkg.other_build_line", { name }, "{name}: another build is installed. Installing this one over it…"));
      }
    }

    const terminal = await driveUnifiedInstall(
      host,
      { console_path: localPs5Path },
      {
        label: name,
        contentId,
        titleId: titleIdFromContentId(contentId ?? "") ?? null,
        packageAppVer: packageAppVer ?? null,
        // The caller carries a BGFT package_type (e.g. "PS4DP"); it ends in
        // gd/gp/ac just like a PARAM.SFO category, which is all the engine's
        // destructive-reinstall guard inspects.
        category: packageType ?? null,
        consent,
        // The engine's guard stops what would replace an installed game or update, and
        // driveUnifiedInstall asks before going on.
        options: {
          ...(forceStream ? { force_stream: true } : {}),
        },
      },
      (sample) => {
        // The bytes the console has pulled so far (#981): installedBytes alone reads 0 while the
        // package streams, then jumps to the whole size, so the row showed no speed and then a
        // spike. The stream path reads the same max.
        latestProgress = {
          current: Math.max(sample.transferBytes, sample.installedBytes),
          total: sample.total,
          unit: "bytes",
        };
        useTaskStore.getState().updateTask(taskId, { progress: latestProgress });
        onProgress?.(sample);
      },
      (message) => {
        useTaskStore.getState().updateTask(taskId, { detail: message });
        onStatus?.(message);
      },
    );

    const result = await withSpaceCause(host, terminal, statusToOutcome(terminal));
    if (result.installed) {
      useTaskStore.getState().finishTask(taskId, "done", {
        progress: latestProgress
          ? { ...latestProgress, current: latestProgress.total }
          : undefined,
        detail: result.viaNexhen ? `${localPs5Path} · ${viaNexhenText()}` : localPs5Path,
      });
      // Auto-Delete: the engine will NOT delete a `console_path` source — it
      // treats an on-console file as the user's own (see the engine's
      // `finalize`). We staged this copy, so its cleanup is ours, and only
      // after a CONFIRMED install. Best-effort: a failed delete must never turn
      // a successful install into an error.
      if (deleteStaging && !(await krakenGuard(host))(localPs5Path)) {
        await fsDelete(mgmtAddr(host), localPs5Path).catch(() => {});
      }
    } else if (result.unverified) {
      // Not a failure, not confirmed either: the staged copy stays. When there is something to
      // check against, keep looking in the background: a large update can outlive the engine's
      // wait, and a late success runs the same finishing work a normal one does.
      const packageTypeSeen = terminal.package_type ?? packageType ?? "";
      const next = unverifiedInstallEnd(terminal.metrics.served_bytes, installReverifyProbeViable(contentId, expected));
      if (next === "awaiting") {
        useTaskStore.getState().updateTask(taskId, {
          status: "awaiting",
          detail: result.errMessage,
          payload: {
            localPs5Path,
            contentId,
            packageType,
            deleteStaging,
            expected,
            resolvedPackageType: packageTypeSeen,
          },
        });
        scheduleInstallReverify({
          taskId,
          host,
          name,
          contentId,
          packageType: packageTypeSeen,
          expected,
          path: localPs5Path,
          autoRemove: deleteStaging,
        });
      } else {
        useTaskStore.getState().finishTask(taskId, next, {
          progress: latestProgress,
          detail: result.errMessage,
        });
      }
    } else if (result.stopped) {
      useTaskStore.getState().finishTask(taskId, "cancelled", {
        progress: latestProgress,
        detail: result.errMessage,
      });
    } else {
      useTaskStore.getState().finishTask(taskId, "failed", {
        progress: latestProgress,
        detail: localPs5Path,
        lastError: {
          code: "INSTALL_FAILED",
          message: result.errMessage || installNotConfirmedText(),
          recoverable: true,
        },
      });
      showInstallFailureToast(
        name,
        result.errMessage || installNotConfirmedText(),
      );
    }
    return result;
  } catch (error) {
    const message = pkgError(error);
    useTaskStore.getState().finishTask(taskId, "failed", {
      progress: latestProgress,
      detail: localPs5Path,
      lastError: {
        code: "INSTALL_ERROR",
        message,
        recoverable: true,
      },
    });
    showInstallFailureToast(name, message);
    throw error;
  }
}

function installRejectedText(): string {
  return trStatic("pkg.rejected", "The install was rejected.");
}

function noHostResult(): { ok: false; message: string } {
  return { ok: false, message: trStatic("pkg.no_host", "No PS5 is selected.") };
}

function installNotConfirmedText(): string {
  return trStatic("pkg.not_confirmed", "The install was not confirmed.");
}

/** "… is already installed — reinstalling over it", with its version when known. */
function alreadyInstalledLine(name: string, version?: string | null): string {
  return version
    ? tx("pkg.reinstalling_version", { name, version }, "{name} is already installed (version {version}). Reinstalling over it…")
    : tx("pkg.reinstalling", { name }, "{name} is already installed. Reinstalling over it…");
}

/** Install failures must remain visible when the user has navigated away from
 * the originating screen. The task contains full diagnostics; this sticky
 * alert provides the missing foreground signal and a direct recovery path. */
function showInstallFailureToast(name: string, detail: string): void {
  const compact = detail.length > 260 ? `${detail.slice(0, 257)}…` : detail;
  useToastStore.getState().push({
    tone: "critical",
    message: tx("pkg.toast_not_verified", { name, detail: compact }, "{name} was not verified as installed. {detail}"),
    action: {
      label: trStatic("pkg.open_tasks", "Open Tasks"),
      onClick: () => {
        // The router's basename is not applied to a bare pushState: a web UI at a sub-path
        // would leave the app's URL space.
        const base = (import.meta.env.VITE_BASE_URL || "").replace(/\/+$/, "");
        window.history.pushState({}, "", `${base}/tasks`);
        window.dispatchEvent(new PopStateEvent("popstate"));
      },
    },
  });
}

/** AppShell and the Install page can both observe one native drag event while
 * navigation is settling. Deduplicate before the asynchronous header parse so
 * two callers cannot race past the later destination-path check and start two
 * writers for one staged file. */
const pkgAddsInFlight = new Set<string>();

/**
 * One isolated PkgLibrary store per PS5 console (see the registry below). The
 * store body is unchanged from the old single-instance design — making it a
 * factory is what gives each console its own `entries` + `installing` state, so
 * installing on console A never blocks console B. Every method still takes
 * `host` (it matches this instance's console) and uses it for addresses.
 */
const makePkgLibraryStore = () =>
  createStore<PkgLibraryState>((rawSet, get) => {
  // An install's progress writes land here too: a render loop elsewhere must not fail them
  // (lib/renderLoopGuard). The queue logs the loop's stack; this one only says it happened.
  const set = guardSet(rawSet, () => log.warn("pkglib", "render loop during a library update (kept going)"));
  // The console whose refresh was held for a running install (see refreshDeferred).
  let deferredHost: string | null = null;
  const endInstall = () => {
    set({ installing: false, busyNotice: null });
    if (deferredHost) {
      const h = deferredHost;
      deferredHost = null;
      set({ refreshDeferred: false });
      void get().refresh(h);
    }
  };
  return {
    entries: [],
    loading: false,
    error: null,
    installing: false,
    busyNotice: null,
    refreshDeferred: false,
    downloadNotice: null,
    installingAll: false,

    endExternalInstall: endInstall,

    async refresh(host) {
      if (!host?.trim()) return;
      if (get().installing) {
        deferredHost = host;
        set({ refreshDeferred: true });
        return;
      }
      set({ loading: true, error: null });
      const addr = mgmtAddr(host);
      const titles = loadTitleCache();
      const pathMeta = loadPathMetaCache();
      try {
        // List one dir, tolerating ENOENT (errno 2 — dir not created yet =
        // empty, not an error). `strict` re-throws any OTHER error so an
        // offline/refused console surfaces instead of silently wiping the
        // list; we use it only for the root dir. Sub-dir scans are
        // best-effort — a successful root list already proved reachability,
        // so a stray sub-dir error shouldn't blank the whole library.
        const listOne = async (dir: string, strict: boolean) => {
          try {
            return await fsListDir(addr, dir);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (/fs_list_dir_opendir_errno_2\b/.test(msg)) return [];
            if (strict) throw err;
            return [];
          }
        };
        // Base/unknown live at the library root; updates + DLC in their own
        // sub-dirs (see lib/pkgStagingPath). Scan all three so a base and its
        // update both show, each badged by the dir it came from.
        const entries: PkgEntry[] = [];
        const addFrom = (
          listed: Awaited<ReturnType<typeof listOne>>,
          subdir: string,
          dir: string,
        ) => {
          for (const e of listed) {
            if (e.kind !== "file" || !isInstallPackagePath(e.name)) {
              continue;
            }
            const contentId = contentIdFromName(e.name);
            const path = `${dir}/${e.name}`;
            const cached = pathMetaFor(pathMeta, host, path);
            entries.push({
              name: e.name,
              path,
              size: e.size,
              contentId,
              title: titles[contentId],
              originalName: cached?.name,
              sourcePath: cached?.sourcePath,
              uploadedAt:
                cached?.uploadedAt ??
                (typeof e.mtime === "number" && e.mtime > 0
                  ? e.mtime * 1000
                  : undefined),
              appVer: cached?.appVer,
              fingerprint:
                cached?.fingerprint ?? fingerprintFromStagingSubdir(subdir),
              installedHere: isPkgInstalledHere(host, path),
              titleId: titleIdFromContentId(contentId) ?? undefined,
              // Authoritative category (read off the console) when we have it,
              // else the directory inference (updates/ → gp, dlc/ → ac).
              category: cached?.category ?? categoryForSubdir(subdir),
              platform: platformFromTitleId(titleIdFromContentId(contentId)),
              authenticity: cached?.authenticity,
              warnings: cached?.warnings,
              status: "idle" as PkgStatus,
            });
          }
        };
        // Ensure the library dir exists so the root listing below never hits
        // ENOENT (which the engine surfaces as a noisy 502 + WARN). `fsMkdir`
        // is idempotent on the payload (EEXIST → success), so this is a no-op
        // once the library has been used.
        await fsMkdir(transferAddr(host), PKG_LIBRARY_DIR).catch(() => {});
        // Internal storage plus the package folder on every other drive, so
        // packages stay listed after the default drive changes. Base/unknown
        // pkgs live at a library root; updates + DLC each get a sub-dir (see
        // lib/pkgStagingPath). The internal root is listed strictly (it proves
        // the console is reachable); a drive without a library is just empty.
        const bases = libraryDirs(await readVolumes(host));
        for (const [i, base] of bases.entries()) {
          const rootList = await listOne(base, i === 0);
          addFrom(rootList, "", base);
          const presentDirs = new Set(
            rootList.filter((e) => e.kind === "dir").map((e) => e.name),
          );
          for (const subdir of ["updates", "dlc"]) {
            if (!presentDirs.has(subdir)) continue;
            const dir = `${base}/${subdir}`;
            const categoryList = await listOne(dir, false);
            // Legacy rows live directly in updates/ or dlc/. New rows keep the
            // canonical `<ContentID>.pkg` basename one level deeper, under their
            // exact package fingerprint, so same-version variants coexist.
            addFrom(categoryList, subdir, dir);
            for (const instance of categoryList.filter((e) => e.kind === "dir")) {
              const instanceDir = `${dir}/${instance.name}`;
              addFrom(
                await listOne(instanceDir, false),
                `${subdir}/${instance.name}`,
                instanceDir,
              );
            }
          }
        }
        set({ entries: mergeListing(get().entries, entries), loading: false });
        // Fill in the authoritative version/category/title for rows the
        // upload-time cache didn't capture (e.g. pkgs staged before this
        // existed) by reading each staged pkg off the console. Fire-and-forget
        // so the list shows immediately and rows upgrade in place.
        void enrichStagedMetadata(get, set, host);
      } catch (e) {
        set({ error: pkgError(e), loading: false });
      }
    },

    async addAndUpload(localPath, host, options) {
      if (!host?.trim()) return;
      const addKey = `${hostOf(host)}\u0000${localPath}`;
      if (pkgAddsInFlight.has(addKey)) return;
      pkgAddsInFlight.add(addKey);
      try {
        // An install running now is no obstacle: the upload is a row of the console's queue and
        // waits its turn there.
        set({ error: null });
        // 1. Parse the local .pkg header for ContentID + title, and reject inputs
        //    DPI can't take.
        let meta: SplitParseResponse;
        try {
          meta = (await invoke("pkg_metadata_split", {
            path: localPath,
          })) as SplitParseResponse;
        } catch (e) {
          set({ error: tx("upload_pkg_header_unreadable", { error: pkgError(e) }, "Couldn't read the .pkg header: {error}") });
          return;
        }
        if ((meta.parts?.length ?? 1) > 1) {
          set({
            error:
              "Split .pkg sets aren't supported by the DPI installer — pick the single lead .pkg.",
          });
          return;
        }
        const contentId = meta.head?.content_id ?? "";
        const title = meta.head?.title;
        const category = meta.head?.category;
        // Prefer the engine's parsed platform; fall back to the title-id prefix
        // (covers headerless / FIH pkgs whose ids we recovered another way).
        const platform =
          meta.head?.platform ||
          platformFromTitleId(titleIdFromContentId(contentId));
        const totalBytes = meta.total_size ?? 0;
        if (title) cacheTitle(contentId, title);
        // The user's original filename (e.g. `… [v01.04].pkg`) and the authoritative
        // PARAM.SFO version — the things that distinguish a game's updates, which
        // share a ContentID and a title. Captured here at upload (the only point we
        // parse the pkg) and cached by staged path for later refresh-from-disk.
        const originalName = basenameOf(localPath);
        const appVer = meta.head?.app_ver || undefined;
        const fingerprint = meta.head?.fingerprint || undefined;
        const authenticity = meta.head?.authenticity;
        const parseWarnings = meta.head?.warnings?.length
          ? meta.head.warnings
          : undefined;

        // 2. Name the on-PS5 file `<ContentID>.pkg` (Sony's installer keys on the
        //    basename matching the ContentID — see lib/pkgStagingPath). A base
        //    game and its update/DLC share that ContentID, so they're routed to
        //    distinct sub-directories (basename unchanged) to keep them from
        //    overwriting each other in the library.
        const basename = stagingBasename(
          contentId,
          Math.random().toString(36).slice(2),
          Date.now(),
        );
        const stagingDir = stagingDirectoryForPackage(category, fingerprint);
        // The console's default package drive, or internal storage when it
        // is not there right now.
        const chosenDrive = usePkgStorageStore.getState().defaultFor(host);
        const storage = resolvePkgStorage(chosenDrive, await readVolumes(host));
        if (storage.fellBack) {
          set({
            busyNotice: trStatic(
              "pkg_storage_fallback_body",
              "The default package drive ({drive}) isn't available, so this package goes to internal storage.",
            ).replace("{drive}", chosenDrive ?? ""),
          });
        }
        const libraryDir = storage.dir;
        const destPath = stagingDir
          ? `${libraryDir}/${stagingDir}/${basename}`
          : `${libraryDir}/${basename}`;
        options?.onDest?.(destPath);
        // Remember the filename + version for this staged path so the row can show
        // them (survives refresh-from-disk and app restarts via localStorage).
        cachePathMeta(host, destPath, {
          name: originalName,
          sourcePath: localPath,
          appVer,
          fingerprint,
          authenticity,
          warnings: parseWarnings,
        });

        // Refuse to re-add a pkg that's already uploading to the same path:
        // two concurrent transfers to one file would corrupt it, and the two
        // poll loops would fight over the same row's progress. (A headerless
        // pkg gets a unique random basename each time, so this only triggers
        // for a real ContentID being added twice mid-upload.)
        if (
          get().entries.some(
            (e) =>
              e.path === destPath &&
              (e.status === "uploading" || e.status === "queued"),
          )
        ) {
          // Native drag events can be observed once by AppShell during navigation
          // and once by this screen after it mounts. Treat an exact duplicate as
          // idempotent: the first transfer owns the row; the second event is not a
          // user-facing error and must never start a competing writer.
          return;
        }

        // Re-adding an exact artifact that is already staged is also idempotent.
        // Distinct variants have distinct fingerprint directories, so this only
        // suppresses a genuine duplicate — never an optional-fix/backport pair.
        if (
          get().entries.some(
            (e) =>
              e.path === destPath &&
              e.status === "idle" &&
              e.size === totalBytes,
          )
        ) {
          return;
        }

        // 3. Optimistic row — "queued" until the console queue uploads it.
        const optimistic: PkgEntry = {
          name: basename,
          path: destPath,
          size: totalBytes,
          contentId,
          title,
          originalName,
          sourcePath: localPath,
          appVer,
          fingerprint,
          titleId: titleIdFromContentId(contentId) ?? undefined,
          category,
          platform,
          authenticity,
          status: "queued",
          bytes: 0,
          totalBytes,
        };
        set({
          entries: [
            optimistic,
            ...get().entries.filter((e) => e.path !== destPath),
          ],
        });

        const patch = (p: Partial<PkgEntry>) =>
          set({
            entries: get().entries.map((e) =>
              e.path === destPath ? { ...e, ...p } : e,
            ),
          });

        // 4. Upload as a console-queue item. The queue owns the transfer port,
        //    the folder chain on the drive, the payload check and recovery, and
        //    runs it after whatever is already queued for this console. It only
        //    uploads: the install below keeps the same-version variant rules.
        try {
          const id = pkgQueue().add({
            sourceKind: "pkg",
            sourcePath: localPath,
            displayName: title || originalName,
            resolvedDest: destPath,
            addr: transferAddr(host),
            strategy: "overwrite",
            reconcileMode: "fast",
            excludes: [],
            mountAfterUpload: false,
            mountReadOnly: true,
            registerAfterUpload: false,
            contentId,
            category: category ?? null,
            installAfterUpload: false,
            deletePkgAfterInstall: false,
          });
          const uploaded = await new Promise<{ ok: boolean; message?: string }>(
            (resolve) => {
              let finished = false;
              let unsub: (() => void) | null = null;
              const finish = (r: { ok: boolean; message?: string }) => {
                if (finished) return;
                finished = true;
                unsub?.();
                resolve(r);
              };
              // Mirror the queue item onto this row while it waits and uploads.
              unsub = pkgQueue().watch(id, (q) => {
                if (!q) return finish({ ok: false, message: trStatic("pkg.removed_from_queue", "Removed from the queue.") });
                if (q.status === "pending") patch({ status: "queued" });
                else if (q.status === "running")
                  patch({
                    status: "uploading",
                    bytes: q.bytesSent,
                    totalBytes: q.totalBytes || totalBytes,
                    bytesPerSec: q.bytesPerSec,
                  });
                else if (q.status === "done") finish({ ok: true });
                else {
                  // The row here shows the failure; a queue row with its own
                  // Retry would stage a copy nothing is waiting for.
                  finish({ ok: false, message: q.error ?? "upload failed" });
                  pkgQueue().remove(id);
                }
              });
              // watch() reports at once, so the item may already be finished.
              if (finished) unsub();
            },
          );
          if (!uploaded.ok) throw new Error(uploaded.message);
          // Settle to idle and record the completion time before refreshing, so
          // the authoritative row immediately shows where/when it came from.
          const uploadedAt = Date.now();
          cachePathMeta(host, destPath, { uploadedAt });
          patch({ status: "idle", bytes: undefined, uploadedAt });
          await get().refresh(host);
          // Hands-off flow: once the .pkg has landed, kick the install without a
          // second manual click (opt-out via the Install Package screen). install()
          // owns its own waiting/queueing, the FW-12 notice, and — when
          // autoRemoveAfterInstall is on — the post-install cleanup, so "upload →
          // installed → staged copy removed" becomes one action. It never throws
          // (try/finally inside), so awaiting it here is safe; the caller already
          // treats addAndUpload as fire-and-forget.
          {
            const s = useInstallSettingsStore.getState();
            // Log the post-upload decision (install or not) with the settings that
            // drove it, so a "it auto-installed/deleted even though I disabled that"
            // report is answerable from the bundle alone.
            const shouldInstall =
              options?.installAfterUpload ?? s.autoInstallAfterUpload;
            log.info(
              "install",
              `staged pkg uploaded: ${destPath} — install-after-upload=${shouldInstall}, auto-delete=${s.autoRemoveAfterInstall}`,
            );
            if (shouldInstall) {
              const uploaded = get().entries.find((e) => e.path === destPath);
              if (
                uploaded &&
                pkgHasConflictingAlternative(uploaded, get().entries) &&
                !options?.selectVariant
              ) {
                patch({
                  lastResult: {
                    ok: false,
                    warn: true,
                    message: trStatic(
                      "pkg.variant_staged",
                      "Staged as an alternative variant. Choose which same-version patch/DLC matches this firmware; it was not auto-installed.",
                    ),
                  },
                });
                pushNotification("info", trStatic("pkg.variant_notify", "Package variant kept staged"), {
                  body: trStatic(
                    "pkg.variant_notify_body",
                    "Another same-version patch or DLC variant is already in the library. Install the intended one from its row; ps5upload will not silently make the last upload win.",
                  ),
                });
              } else {
                if (uploaded && options?.selectVariant) {
                  const key = pkgAlternativeKey(uploaded);
                  if (key) {
                    recordPkgAlternativeSelection(
                      host,
                      key,
                      pkgEntryIdentity(uploaded),
                    );
                  }
                }
                await get().install(destPath, host, options?.consent);
              }
            }
          }
        } catch (e) {
          // Drop the optimistic row and surface the error.
          set({
            entries: get().entries.filter((e2) => e2.path !== destPath),
            error: tx("pkg.upload_failed", { error: pkgError(e) }, "Upload failed: {error}"),
          });
        }
      } finally {
        pkgAddsInFlight.delete(addKey);
      }
    },

    async uploadInstall(localPath, host, opts) {
      let dest: string | null = null;
      set({ error: null });
      await get().addAndUpload(localPath, host, {
        // Installed below, so the result can be read back from the row.
        installAfterUpload: false,
        onDest: (d) => {
          dest = d;
          opts?.onDest?.(d);
        },
      });
      const failed = (fallback: string) => ({
        ok: false,
        message: get().error ?? fallback,
      });
      const row = () =>
        dest ? get().entries.find((e) => e.path === dest) : undefined;
      const staged = row();
      if (!dest || !staged) return failed("The upload did not finish.");
      if (staged.status !== "idle") return failed("The upload did not finish.");
      if (staged.lastResult && !staged.lastResult.ok) {
        return { ok: false, message: staged.lastResult.message };
      }
      // The install's own result — the row may be gone (auto-remove) or still
      // hold an earlier attempt's result.
      const result = await get().install(dest, host);
      // An unconfirmed install stays unconfirmed for the caller: it must not delete on it.
      if (result.ok) return result.unverified ? { ok: true, unverified: true as const, message: result.message } : { ok: true };
      return {
        ok: false,
        message: result.message ?? get().error ?? "The install did not finish.",
      };
    },

    async _execLibrary(path, host, hooks, forceStream) {
      // Runs from the console queue, one install at a time per console.
      set({ installing: true, busyNotice: null });
      let outcome: InstallResult;
      let actId: ReturnType<ReturnType<typeof useActivityHistoryStore.getState>["start"]> | null = null;
      const patch = (p: Partial<PkgEntry>) =>
        set({
          entries: get().entries.map((e) =>
            e.path === path ? { ...e, ...p } : e,
          ),
        });
      try {
        // Inside the try so any throw still hits `finally` and clears the
        // `installing` flag — otherwise a wedged flag would lock the screen.
        patch({ status: "installing", lastResult: undefined });

        if (forceStream) {
          const note = trStatic(
            "pkglib.stream_retry_note",
            "Sending the package through Stream from the PS5's own storage…",
          );
          set({ busyNotice: note });
          hooks?.onStatus(note);
        }

        // The library entry carries the content id parsed at upload time —
        // pass it so the engine doesn't need to re-read a PC-side file (the
        // pkg is already staged on the PS5). The install cascade itself lives in
        // the shared `runPkgInstall` helper (also used by the upload queue's pkg
        // finisher), so the mechanism stays identical across both surfaces.
        const entry = get().entries.find((e) => e.path === path);
        const label = entry?.title || entry?.contentId || basenameOf(path);

        // delete_staging = the user's Auto Delete preference: the engine keeps
        // the uploaded pkg when this is off (the separate client-side remove()
        // below is also gated on the same setting, so OFF means truly kept).
        const autoRemove =
          useInstallSettingsStore.getState().autoRemoveAfterInstall;
        // Surface the install in the global Activity bar at the bottom of the app
        // (with a live %), so it stays visible while the user browses other
        // screens — same treatment uploads/downloads already get.
        const feed = installSampleFeed(hooks);
        const activityId = useActivityHistoryStore
          .getState()
          .start("library-install", tx("pkg.task_installing", { name: label }, "Installing {name}"), {
            addr: mgmtAddr(host),
          });
        actId = activityId;
        const {
          installed,
          mayNotLaunch,
          unverified,
          errMessage: mainErr,
          retryWithStream,
          stagedRefused,
          netDiag,
          noSpace,
          room,
          alreadyInstalled,
          stopped,
        } = await runPkgInstall(
          host,
          path,
          entry?.contentId || null,
          pkgTypeForCategory(entry?.category, entry?.platform),
          autoRemove,
          // Live install %: a large title installs over minutes — feed both the
          // inline notice and the global Activity bar so progress shows
          // everywhere. Guarded so a 0 total can't divide.
          (sample) => {
            const { installedBytes, total } = sample;
            useActivityHistoryStore
              .getState()
              .update(activityId, { bytes: installedBytes, totalBytes: total });
            if (total > 0) {
              const pct = Math.min(
                99,
                Math.floor((installedBytes / total) * 100),
              );
              set({ busyNotice: installingPct(pct) });
            }
            feed(sample);
          },
          // Readiness-gate status (pre-install wait / DPI transient retry).
          (msg) => {
            set({ busyNotice: msg });
            hooks?.onStatus(msg);
          },
          { size: entry?.size, fingerprint: entry?.fingerprint },
          // Lets the engine confirm an update actually raised APP_VER instead
          // of trusting Sony's return code, which is 0 either way.
          entry?.appVer,
          forceStream,
          hooks?.consent,
        );
        useActivityHistoryStore
          .getState()
          .finish(activityId, installed || unverified ? "done" : "failed");

        if (stopped) {
          patch({ status: "idle", lastResult: undefined });
          outcome = { ok: false, message: mainErr };
          return outcome;
        }

        if (noSpace) {
          // Pre-flight free-space check (#115): the person was asked and did not go on.
          patch({
            status: "idle",
            lastResult: { ok: false, message: mainErr },
          });
          pushNotification("warning", tx("pkg.notify_no_space", { label }, "Not enough space for {label}"), {
            body: mainErr,
            // Clean up's planner, with the size filled in: it proposes what to clear, move or
            // uninstall, and offers to install this package again once it has run.
            link: spacePlanLink({
              neededBytes: entry?.size ?? 0,
              drive: "internal",
              retry: { kind: "pkg", path, label },
            }),
          });
          outcome = { ok: false, message: mainErr, ...(room ? { noSpace: room } : {}) };
          return outcome;
        }

        if (installed) {
          await finalizePkgInstallSuccess({
            host,
            path,
            label,
            mayNotLaunch,
            autoRemove,
          });
          outcome = { ok: true, mayNotLaunch };
        } else if (unverified) {
          // Not confirmed, so not recorded as installed and the package stays.
          patch({
            status: "idle",
            lastResult: { ok: true, warn: true, unconfirmed: true, message: mainErr },
          });
          pushNotification(
            "warning",
            trStatic("pkg.check_the_ps5", "{label}: check the PS5").replace("{label}", label),
            { jobOutcome: true, body: mainErr },
          );
          outcome = { ok: true, unverified: true as const, message: mainErr };
        } else {
          outcome = {
            ok: false,
            message: mainErr || installRejectedText(),
            ...(room ? { noSpace: room } : {}),
            ...(alreadyInstalled ? { alreadyInstalled } : {}),
          };
          // Failed verdict → the pkg was KEPT on the PS5 (never deleted on a
          // non-confirmed install), so re-running the install is the natural
          // next step. The engine resolves the install synchronously, so there
          // is no "accepted but still working" middle state to surface.
          log.info("install", `install not confirmed — staged pkg KEPT: ${path}`);
          patch({
            status: "idle",
            lastResult: {
              ok: false,
              message: mainErr || installRejectedText(),
              ...(retryWithStream ? { retryWithStream: true } : {}),
              ...(stagedRefused ? { stagedRefused: true } : {}),
              ...(netDiag ? { netDiag } : {}),
            },
          });
          // Surface failures in the bell too (success already notifies above).
          // Without this a failed item — an update or DLC especially — was silent
          // if the user navigated away from the Library tab mid-install.
          pushNotification("error", tx("pkg.notify_failed", { label }, "{label} install failed"), {
            jobOutcome: true,
            body: mainErr || trStatic("pkg.notify_failed_body", "The PS5 didn’t confirm the install. Try again."),
            link: installErrorLink(mainErr),
          });
        }
      } catch (e) {
        const message = pkgError(e);
        // A throw must not leave a running ghost in Activity.
        if (actId) useActivityHistoryStore.getState().finish(actId, "failed");
        patch({
          status: "idle",
          lastResult: { ok: false, message },
        });
        const entry = get().entries.find(
          (candidate) => candidate.path === path,
        );
        const label = entry?.title || entry?.contentId || basenameOf(path);
        pushNotification("error", tx("pkg.notify_failed", { label }, "{label} install failed"), {
          body: message,
          link: installErrorLink(message),
        });
        outcome = { ok: false, message };
      } finally {
        endInstall();
      }
      return outcome;
    },

    async install(path, host, consent) {
      if (!host?.trim()) return noHostResult();
      const entry = get().entries.find((e) => e.path === path);
      return enqueueInstall({
        host,
        request: { via: "library", path },
        displayName: entry?.title || entry?.contentId || basenameOf(path),
        contentId: entry?.contentId ?? null,
        category: entry?.category ?? null,
        sizeBytes: entry?.size ?? null,
        consent,
      }).done;
    },

    async retryWithStream(path, host) {
      if (!host?.trim()) return noHostResult();
      const entry = get().entries.find((e) => e.path === path);
      // Never start a second install of a package that is already waiting or running: the row
      // hides the button then, and this guards a double click that beats the re-render.
      if (entry && entry.status !== "idle") {
        return { ok: false, message: trStatic("pkg.already_in_progress", "This package already has an install in progress.") };
      }
      set({
        entries: get().entries.map((e) =>
          e.path === path ? { ...e, lastResult: undefined } : e,
        ),
      });
      return enqueueInstall({
        host,
        request: { via: "library", path, forceStream: true },
        displayName: entry?.title || entry?.contentId || basenameOf(path),
        contentId: entry?.contentId ?? null,
        category: entry?.category ?? null,
        sizeBytes: entry?.size ?? null,
      }).done;
    },

    async installAll(host, selections, installedPaths) {
      if (!host?.trim()) return;
      // One batch at a time; single installs already running just queue ahead.
      if (get().installingAll) return;

      // Snapshot the not-yet-installed, idle rows and order them base → update →
      // DLC so an add-on never installs before its base. `installedHere` is the
      // authoritative per-package signal (see pkgRowInstalled); a row mid-upload
      // or queued is skipped — installAll only drives ready staged packages.
      const liveInstalled = installedPaths
        ? new Set(installedPaths)
        : undefined;
      const planningEntries = liveInstalled
        ? get().entries.map((entry) => ({
            ...entry,
            installedHere: liveInstalled.has(entry.path),
          }))
        : get().entries;
      const { targets, conflicts } = pkgInstallAllPlan(
        planningEntries,
        selections,
      );

      if (targets.length === 0) {
        pushNotification(
          "info",
          conflicts.length
            ? trStatic("pkg.all_choose_variant", "Choose an update variant")
            : trStatic("pkg.all_nothing", "Nothing to install"),
          {
            body: conflicts.length
              ? trStatic(
                  "pkg.all_choose_variant_body",
                  "Conflicting same-version patch/DLC variants were kept staged. Install the one intended for this firmware from its row.",
                )
              : trStatic("pkg.all_nothing_body", "Every staged package is already installed on this console."),
          },
        );
        return;
      }

      set({ installingAll: true });
      let ok = 0;
      let failed = 0;
      let unconfirmed = 0;
      // One row in the activity bar for the batch; each install still shows its own.
      const n = targets.length;
      const batchTaskId = useTaskStore.getState().registerTask({
        kind: "install-batch",
        origin: "pkg.install-all",
        label: tx("pkg.all_task", { n }, "Install all ({n})"),
        consoleId: host,
      });
      try {
        // Queue every target at once; the console queue runs them one at a
        // time in base → update → DLC order and never refuses a busy console.
        let finished = 0;
        await Promise.all(
          targets.map((target) =>
            enqueueInstall({
              host,
              request: { via: "library", path: target.path },
              displayName: target.title || target.contentId || basenameOf(target.path),
              contentId: target.contentId ?? null,
              category: target.category ?? null,
              sizeBytes: target.size ?? null,
            }).done.then((r) => {
              // Taken by the PS5 but not confirmed: neither installed nor failed.
              if (r.ok && r.unverified) unconfirmed++;
              else if (r.ok) ok++;
              else failed++;
              finished++;
              useTaskStore.getState().updateTask(batchTaskId, {
                stage: tx("pkg.all_stage", { done: finished, n }, "Installed {done} of {n}"),
                progress: { current: finished, total: n, unit: "items" },
              });
            }),
          ),
        );
      } finally {
        set({ installingAll: false });
        useTaskStore.getState().updateTask(batchTaskId, {
          progress: { current: n, total: n, unit: "items" },
        });
        if (failed === 0) useTaskStore.getState().finishTask(batchTaskId, "done");
        else
          useTaskStore.getState().finishTask(batchTaskId, "failed", {
            lastError: {
              code: "INSTALL_BATCH_FAILED",
              message: tx("pkg.all_failed_count", { failed, total: ok + failed }, "{failed} of {total} failed"),
              recoverable: false,
            },
          });
      }

      // One summary bell for the whole batch (each item's own success/failure
      // bell still fires inside install(), matching the single-install UX).
      pushNotification(
        failed === 0 && conflicts.length === 0 && unconfirmed === 0 ? "success" : "warning",
        failed === 0 && conflicts.length === 0
          ? tx("pkg.all_done", { n: ok }, "Installed: {n}")
          : conflicts.length > 0 && failed === 0
            ? tx("pkg.all_done_conflicts", { n: ok, skipped: conflicts.length }, "Installed: {n}. Conflicting variants skipped: {skipped}")
            : tx("pkg.all_done_failed", { n: ok, total: ok + failed, failed }, "Installed {n} of {total}. Failed: {failed}"),
        {
          body:
            failed === 0 && conflicts.length === 0 && unconfirmed > 0
              ? tx(
                  "pkg.all_unconfirmed_body",
                  { n: unconfirmed },
                  "Not confirmed: {n}. Check Downloads on the PS5. Those packages were kept.",
                )
              : failed === 0 && conflicts.length === 0
              ? trStatic("pkg.all_done_body", "All staged packages installed.")
              : conflicts.length > 0 && failed === 0
                ? trStatic(
                    "pkg.all_conflicts_body",
                    "Choose the patch or DLC variant intended for this firmware and install it from its row.",
                  )
                : trStatic("pkg.all_failed_body", "Some packages didn't install. Check the rows marked failed and retry them."),
        },
      );
    },

    async installDownloadedLink(url, host, insecureTls, displayName, existing) {
      // Two legs, reported separately: people need to know which one is slow.
      // The download is the fragile one; once it finishes, the install is an
      // ordinary local-file install at LAN speed.
      //
      // The download leg is a task of its own, with a bar, a rate, an ETA and
      // a Cancel. Without one this mode sat silent for as long as the download
      // took — minutes for a big package — and read as "nothing is happening"
      // (reported from Discord: "waited 5 minutes, it doesn't appear on the PS5").
      let name = "package";
      try {
        name = basenameOf(new URL(url).pathname) || "package";
      } catch {
        /* the caller validated the URL; keep the generic name */
      }
      if (displayName?.trim()) name = displayName.trim();
      const tasks = useTaskStore.getState();
      const taskId = tasks.registerTask({
        kind: "download",
        origin: "pkg.url-download",
        label: tx("pkg.task_link_download", { name }, "Downloading {name} to this computer"),
        detail: trStatic("pkg.link_connecting", "Connecting to the link…"),
        consoleId: host,
        // Never record the URL: an install link can carry a signed token.
        payload: { remote: true },
        status: "running",
      });
      const fail = (message: string, cancelled = false) => {
        set({ downloadNotice: null });
        useTaskStore
          .getState()
          .finishTask(taskId, cancelled ? "cancelled" : "failed", {
            detail: message,
            ...(cancelled
              ? {}
              : { lastError: { code: "LINK_DOWNLOAD_FAILED", message, recoverable: true } }),
          });
        return { ok: false, message };
      };

      let started: LinkDownloadStart;
      try {
        started = await startLinkDownload({ url, insecureTls, destDir: null, existing });
      } catch (e) {
        return fail(pkgError(e));
      }
      if (started.kind === "exists") {
        // Not a failure of the link: the user decides what happens to the file in the way.
        set({ downloadNotice: null });
        useTaskStore.getState().finishTask(taskId, "cancelled", {
          detail: trStatic("pkg.link_name_taken", "A different file already has this name."),
        });
        return {
          ok: false,
          message: started.message,
          existingFile: {
            path: started.path,
            existingBytes: started.existingBytes,
            total: started.total,
          },
        };
      }
      // Already downloading (a second click, another tab): watch that download.
      const id = started.id;
      let path = started.kind === "started" ? started.path : "";
      if (started.kind === "attached") {
        log.info("install", "that link is already downloading; following it");
      }
      useTaskStore.getState().updateTask(taskId, {
        engineJobId: id,
        control: { owner: "link-download", downloadId: id },
      });

      const total = started.kind === "started" ? started.total : 0;
      log.info(
        "install",
        `downloading the link to this computer first (${fmtBytes(total)})`,
      );

      // Poll until it finishes. Deliberately no timeout on the transfer as a
      // whole: a 100 GB package over a slow link legitimately takes hours,
      // and the engine reports an error the moment one actually occurs.
      const rateSamples: RateSample[] = [{ ts: Date.now(), bytes: 0 }];
      // The finished file's size, for the install's queue row.
      let downloadedBytes: number;
      for (;;) {
        await new Promise((r) => setTimeout(r, 1000));
        let st: {
          path?: string;
          written?: number;
          total?: number;
          done?: boolean;
          cancelled?: boolean;
          error?: string | null;
        };
        try {
          st = (await invoke("pkg_remote_download_status", { id })) as typeof st;
        } catch (e) {
          return fail(pkgError(e));
        }
        if (st.error) {
          return fail(tx("pkg.link_download_failed", { error: st.error }, "The download failed: {error}"));
        }
        if (!path && st.path) path = st.path;
        if (st.cancelled) {
          return fail(trStatic("pkg.link_download_cancelled", "The download was cancelled."), true);
        }
        const written = st.written ?? 0;
        const size = st.total && st.total > 0 ? st.total : total;
        downloadedBytes = Math.max(written, size);
        const now = Date.now();
        pushRateSample(rateSamples, now, written);
        const bytesPerSec = computeRate(rateSamples, now);
        const detail = describeLinkDownload(written, size, bytesPerSec);
        // The install popup and the Install screen show this line, not the task list.
        set({ downloadNotice: detail });
        useTaskStore.getState().updateTask(taskId, {
          detail,
          ...(size > 0
            ? { progress: { current: written, total: size, unit: "bytes" as const } }
            : {}),
          ...(bytesPerSec > 0 ? { rate: { bytesPerSec } } : {}),
          ...(bytesPerSec > 0 && size > written
            ? { eta: (size - written) / bytesPerSec }
            : {}),
        });
        if (st.done) break;
      }

      set({ downloadNotice: null });
      useTaskStore.getState().finishTask(taskId, "done", {
        detail: trStatic("pkg.link_downloaded", "Downloaded. Installing on the PS5 from this computer…"),
      });
      log.info("install", "download finished; installing from the local file");
      // From here it is a local file, so the link can expire freely.
      return get().installStream(path, host, {
        ...(displayName?.trim() ? { displayName: displayName.trim() } : {}),
        sizeBytes: downloadedBytes > 0 ? downloadedBytes : null,
      });
    },
    async installUrl(url, host, opts) {
      const trimmed = url.trim();
      // A bad link is answered at once, not as a failed queue row.
      const invalid = invalidInstallUrl(trimmed);
      if (invalid) return { ok: false, message: invalid };
      const mode = opts?.mode ?? useLinkInstallPrefs.getState().modeFor(host);
      // Download first: the download needs only this computer, so it runs now
      // and the finished local file joins the queue (see installDownloadedLink).
      if (mode === "download") {
        return get().installDownloadedLink(
          trimmed,
          host,
          useLinkInstallPrefs.getState().insecureFor(host),
          opts?.displayName,
          opts?.existing,
        );
      }
      let name = "package";
      try {
        name = basenameOf(new URL(trimmed).pathname) || "package";
      } catch {
        /* _execUrl reports the invalid link */
      }
      // A redirect or an extensionless link says nothing in its own path; the probe's name does.
      if (opts?.displayName) name = opts.displayName;
      return enqueueInstall({
        host,
        request: {
          via: "link",
          url: trimmed,
          mode,
          insecureTls: useLinkInstallPrefs.getState().insecureFor(host),
        },
        displayName: name,
        sizeBytes: opts?.sizeBytes ?? null,
      }).done;
    },

    async _execUrl(url, host, opts, hooks) {
      const trimmed = url.trim();
      const invalid = invalidInstallUrl(trimmed);
      if (invalid) return { ok: false, message: invalid };
      const parsed = new URL(trimmed);
      const mode =
        opts?.mode ?? useLinkInstallPrefs.getState().modeFor(host);
      const insecureTls = useLinkInstallPrefs.getState().insecureFor(host);

      // "download" never reaches here: installUrl downloads first and queues
      // the local file. Calling installDownloadedLink from inside a queued
      // install would queue behind itself.
      void insecureTls;

      // Direct: hand the URL to the console's own installer via the DPI
      // daemon and get out of the way — this computer serves nothing and may
      // then sleep or close. Measured at ~90 MB/s from a LAN origin on FW
      // 5.10, against 108 for streaming, because the console opens only two
      // connections; on a slow or distant source that gap widens. Its
      // installer also refuses a link longer than 127 bytes.
      if (mode === "direct") {
        // Hand the URL straight to the console's own installer via the unified
        // endpoint (source: {url}). The engine brings up the daemon, swaps a
        // link over the installer's 127-byte limit for a short alias (see
        // shorten_for_installer — `shortened` in the terminal status), and
        // reports the daemon's verdict. For a bare URL there is no deep verify,
        // so the poll reaches a terminal state as soon as Sony accepts it.
        let name = "package";
        try {
          name = basenameOf(parsed.pathname) || "package";
        } catch {
          /* keep the generic name */
        }
        const directTask = useTaskStore.getState().registerTask({
          kind: "pkg-dpi-install",
          origin: "pkg.url-direct",
          label: tx("pkg.task_direct", { name }, "PS5 downloading {name}"),
          consoleId: host,
          payload: { remote: true, direct: true },
          status: "running",
          control: queueInstallControl(host),
        });
        try {
          const terminal = await driveUnifiedInstall(host, { url: trimmed }, {
            label: name,
            contentId: "",
            options: {},
          });
          const outcome = statusToOutcome(terminal);
          // A link the console fetches by itself is never confirmed here: `unverified` is its
          // normal ending, and falling through would download the same package a second time.
          if (outcome.installed || outcome.unverified) {
            useTaskStore.getState().finishTask(directTask, "done", {
              detail:
                "Handed to the PS5, which downloads and installs it on its own. " +
                "Its progress and speed show on the PS5 under Downloads, not here.",
            });
            return {
              ok: true,
              message: terminal.shortened
                ? "Sent to the PS5 — it downloads the package from the link itself. " +
                  "The link is longer than the PS5 accepts, so it goes through a short " +
                  "address on this computer: keep ps5upload running until the PS5 finishes."
                : "Sent to the PS5. It downloads and installs on its own from here — " +
                  "watch progress on the console. You can close ps5upload.",
            };
          }
          // The PS5 declined to fetch the link itself. Fall through to streaming
          // through this computer, which needs neither a console-reachable link
          // nor the daemon URL install.
          useTaskStore.getState().finishTask(directTask, "failed", {
            detail: outcome.errMessage,
            lastError: {
              code: "INSTALL_FAILED",
              message: outcome.errMessage,
              recoverable: true,
            },
          });
          log.info(
            "install",
            `the PS5 could not fetch that link itself (${outcome.errMessage}); downloading through this computer instead`,
          );
        } catch (e) {
          // Never let a failed direct attempt strand the row: mark it and let
          // the stream path below try instead.
          useTaskStore.getState().finishTask(directTask, "failed", {
            detail: pkgError(e),
          });
          log.info(
            "install",
            `direct link install could not start (${pkgError(e)}); downloading through this computer instead`,
          );
        }
      }
      return get()._execStream({ remoteUrl: trimmed }, host, undefined, hooks);
    },
    async _execStream(source, host, opts, hooks) {
      if (!host?.trim()) {
        return noHostResult();
      }
      // A link and a local file differ only in where the bytes come from and
      // what we call them; the install itself is one path.
      const remoteUrl =
        typeof source === "object" && "remoteUrl" in source ? source.remoteUrl : null;
      const localPcPath = typeof source === "string" ? source : null;
      // A package on a saved server: the engine reads it (header included) by its remote path.
      const serverPath = localPcPath && isRemotePath(localPcPath) ? localPcPath : null;
      // One on another PS5: the engine reads it there.
      const otherConsole = parseConsoleFilePath(localPcPath);
      const sourceName = remoteUrl
        ? basenameOf(new URL(remoteUrl).pathname) || "package"
        : basenameOf((localPcPath ?? "").replace(/\\/g, "/")) || "package";
      const tasks = useTaskStore.getState();
      const taskId = tasks.registerTask({
        kind: "pkg-dpi-install",
        origin: remoteUrl ? "pkg.url-install" : "pkg.stream-install",
        label: tx("pkg.task_stream", { name: sourceName }, "Stream-installing {name}"),
        detail: trStatic("pkg.stream_waiting", "Waiting to prepare the package…"),
        consoleId: host,
        // Never record the URL: an install link can carry a signed token and
        // task payloads reach the diagnostic bundle.
        // Never anything about a saved server beyond its name: task payloads are
        // shown and persisted.
        payload: remoteUrl
          ? { remote: true }
          : serverPath
              ? { remotePath: displayPath(serverPath, (id) => useConnectionsStore.getState().nameOf(id)) }
              : otherConsole
                ? { otherConsole: true }
                : { localPcPath },
        status: "queued",
        control: queueInstallControl(host),
      });
      opts?.onTask?.(taskId);
      let taskFinished = false;
      const finishStreamTask = <
        T extends { ok: boolean; message?: string; unverified?: boolean },
      >(
        result: T,
        cancelled = false,
      ): T => {
        if (taskFinished) return result;
        taskFinished = true;
        if (result.ok && result.unverified) {
          // The console took the package but its installer never confirmed it: not "verified".
          useTaskStore.getState().finishTask(taskId, "unverified", {
            detail: result.message,
          });
        } else if (result.ok) {
          const progress = useTaskStore.getState().getTask(taskId)?.progress;
          useTaskStore.getState().finishTask(taskId, "done", {
            detail: trStatic("pkg.stream_verified", "Installed and verified on the PS5."),
            progress: progress
              ? { ...progress, current: progress.total }
              : undefined,
          });
        } else if (cancelled) {
          useTaskStore.getState().finishTask(taskId, "cancelled", {
            detail: result.message || trStatic("pkg.cancelled", "Cancelled."),
          });
        } else {
          const message = result.message || "The install didn't complete.";
          useTaskStore.getState().finishTask(taskId, "failed", {
            detail: message,
            lastError: {
              code: "STREAM_INSTALL_FAILED",
              message,
              recoverable: true,
            },
          });
        }
        return result;
      };
      // Runs from the console queue, one install at a time per console.
      set({ installing: true, busyNotice: null });
      const clearBusy = () => endInstall();
      try {
        useTaskStore.getState().updateTask(taskId, {
          status: "running",
          detail: trStatic("pkg.reading_meta", "Reading package metadata…"),
        });

        // 1. Parse the PC-side pkg header for content_id + category. The
        //    engine needs the content_id to canonicalise the pkg-host URL
        //    filename (Sony's installer cross-checks it against the header).
        // For a link the engine identifies the package by reading a handful
        // of byte ranges from the origin — the same proxy the install will
        // then stream through — so a 100 GB URL is named in one round trip
        // and an HTML share page is rejected before anything is committed.
        let head: {
          content_id?: string;
          title?: string;
          category?: string;
          platform?: string;
          package_type?: string;
          fingerprint?: string;
          app_ver?: string;
          /** `param.json`'s `appSizeInGib`, when the package declares one. */
          app_size_gib?: number;
        };
        let totalBytes: number;
        if (serverPath) {
          // The engine reads the header off the share itself when the install
          // starts (the same ranges it then serves), so there is nothing to
          // probe here — a second read of the share would only add latency.
          head = {};
          totalBytes = 0;
        } else if (otherConsole) {
          // For the name and the room check. When it can't be read, the install says why.
          head = {};
          totalBytes = 0;
          try {
            const probe = (await invoke("pkg_console_probe", {
              host: otherConsole.console,
              path: otherConsole.path,
              parts: true,
            })) as typeof head & { total_size?: number };
            head = probe;
            totalBytes = probe.total_size ?? 0;
          } catch (e) {
            log.info("install", `the package on the other PS5 was not read ahead: ${pkgError(e)}`);
          }
        } else if (remoteUrl) {
          try {
            const probe = (await invoke("pkg_remote_probe", {
              url: remoteUrl,
              insecureTls: useLinkInstallPrefs.getState().insecureFor(host),
            })) as {
              total_size?: number;
              content_id?: string;
              title?: string;
              category?: string;
              platform?: string;
              package_type?: string;
              fingerprint?: string;
              app_ver?: string;
              app_size_gib?: number;
            };
            head = probe;
            totalBytes = probe.total_size ?? 0;
          } catch (e) {
            return finishStreamTask({
              ok: false,
              message: tx("pkg.link_unreadable", { error: pkgError(e) }, "Couldn't read a package from that link: {error}"),
            });
          }
        } else {
          let meta: SplitParseResponse;
          try {
            meta = (await invoke("pkg_metadata_split", {
              path: localPcPath,
            })) as SplitParseResponse;
          } catch (e) {
            return finishStreamTask({
              ok: false,
              message: tx("upload_pkg_header_unreadable", { error: pkgError(e) }, "Couldn't read the .pkg header: {error}"),
            });
          }
          // A split package (#1295) streams as one: the engine serves all its parts and
          // total_size counts them all.
          head = meta.head ?? {};
          totalBytes = meta.total_size ?? 0;
        }
        const contentId = head.content_id ?? "";
        const label = head.title || contentId || sourceName;
        const resolvedPackageType =
          head.package_type || pkgTypeForCategory(head.category, head.platform);
        useTaskStore.getState().updateTask(taskId, {
          label: tx("pkg.task_stream", { name: label }, "Stream-installing {name}"),
          detail: trStatic("pkg.preparing_installer", "Getting the PS5 installer ready…"),
          progress:
            totalBytes > 0
              ? { current: 0, total: totalBytes, unit: "bytes" }
              : undefined,
        });

        set({
          busyNotice: remoteUrl
            ? tx("pkg.notice_link", { label }, "Installing {label} from the link. This computer downloads it and feeds the PS5; nothing is copied to the PS5 first…")
            : tx("pkg.notice_stream", { label }, "Stream-installing {label}. The PS5 fetches it from this computer; nothing is copied to the PS5 first…"),
        });

        hooks?.onStatus(
          remoteUrl
            ? trStatic("pkg.reading_link", "Reading the package from the link…")
            : trStatic("pkg.preparing_installer", "Getting the PS5 installer ready…"),
        );

        const onStatus = (msg: string) => {
          set({ busyNotice: msg });
          hooks?.onStatus(msg);
          useTaskStore.getState().updateTask(taskId, { detail: msg });
        };

        // Ask the console what it already has, before moving a byte — the
        // engine's own verdict. Informational only: a re-install is a legitimate
        // repair, so a hit is reported, not refused.
        const pre = contentId
          ? await pkgInstallPreflight(host, contentId, {
              packageType: resolvedPackageType,
              size: totalBytes,
              fingerprint: head.fingerprint,
            })
          : null;
        if (pre?.state === "installed") {
          onStatus(alreadyInstalledLine(label, pre.installedVersion));
        } else if (pre?.state === "different_version_installed") {
          onStatus(tx("pkg.other_build_line", { name: label }, "{name}: another build is installed. Installing this one over it…"));
        }

        // Too big for any drive? The size is an estimate, so the person decides.
        const spaceWarning = hooks?.consent?.space
          ? null
          : await declinedForSpace(host, label, totalBytes, 0, head.app_size_gib);
        if (spaceWarning)
          return finishStreamTask({ ok: false, message: spaceWarning, noSpace: roomForInstall(totalBytes) });

        // 2. One call to the unified install endpoint. The engine creates the
        //    pkg-host serving session, hands the URL to the daemon, and verifies
        //    the result — the client only chooses the source and polls status.
        //    Nothing is staged on the PS5 for any of these sources.
        const installSource: InstallSource = remoteUrl
          ? { url: remoteUrl }
          : serverPath
            ? (() => {
                const rest = serverPath.slice("remote://".length);
                const slash = rest.indexOf("/");
                return {
                  remote: {
                    connection: slash < 0 ? rest : rest.slice(0, slash),
                    // Still percent-encoded: the engine re-parses a remote://
                    // string and decodes it once, matching parseRemotePath.
                    path: slash < 0 ? "" : rest.slice(slash + 1),
                  },
                };
              })()
            : otherConsole
              ? { other_console: otherConsole }
              : { host_file: localPcPath as string };

        const rateSamples: RateSample[] = [{ ts: Date.now(), bytes: 0 }];
        let lastDetail = "";
        let terminal: InstallStatus;
        try {
          terminal = await driveUnifiedInstall(
            host,
            installSource,
            {
              label,
              contentId: contentId || "",
              titleId: titleIdFromContentId(contentId ?? "") ?? null,
              // What lets the engine see whether an update really applied: Sony says 0 either way.
              packageAppVer: head.app_ver || null,
              consent: hooks?.consent,
              // The probe's package_type/category; ends in gd/gp/ac like a
              // PARAM.SFO category, which is all the engine's guard inspects.
              category: resolvedPackageType ?? null,
              // The engine's guard stops what would replace an installed game or update, and
              // driveUnifiedInstall asks before going on.
              options: {
                // A link in this mode is streamed THROUGH this computer: the engine fetches
                // it and serves it. Without the flag the engine handed the PS5 the link
                // first, so one only this computer can reach just failed.
                ...(remoteUrl
                  ? {
                      proxy_link: true,
                      insecure_tls: useLinkInstallPrefs.getState().insecureFor(host),
                    }
                  : {}),
              },
            },
            (sample) => {
              const now = Date.now();
              // Feed the SAME counter the progress line reads, so the rate keeps
              // moving across the download → install handover.
              pushRateSample(
                rateSamples,
                now,
                Math.max(sample.transferBytes, sample.installedBytes),
              );
              const bytesPerSec = computeRate(rateSamples, now);
              const { detail, current } = describeInstallSample(
                sample,
                bytesPerSec,
              );
              if (detail && detail !== lastDetail) {
                lastDetail = detail;
                set({ busyNotice: detail });
              }
              if (sample.note) {
                hooks?.onStatus(sample.note);
              } else if (sample.phase === "queued" && current === 0) {
                hooks?.onStatus(trStatic("pkg.waiting_start", "Waiting for the PS5 to start…"));
              } else if (sample.total > 0) {
                hooks?.onProgress(
                  Math.min(99, Math.floor((current / sample.total) * 100)),
                  {
                    phase: sample.phase === "download" ? "transfer" : "install",
                    current,
                    total: sample.total,
                    bytesPerSec,
                    ...(sample.originRateBps && sample.originRateBps > 0
                      ? { originBytesPerSec: sample.originRateBps }
                      : {}),
                  },
                );
              }
              useTaskStore.getState().updateTask(taskId, {
                detail,
                ...(sample.total > 0
                  ? {
                      progress: {
                        current,
                        total: sample.total,
                        unit: "bytes" as const,
                      },
                    }
                  : {}),
                ...(bytesPerSec > 0 ? { rate: { bytesPerSec } } : {}),
                ...(bytesPerSec > 0 && sample.total > current
                  ? { eta: (sample.total - current) / bytesPerSec }
                  : {}),
              });
            },
            onStatus,
          );
        } catch (e) {
          return finishStreamTask({ ok: false, message: pkgError(e) });
        }

        const outcome = await withSpaceCause(host, terminal, statusToOutcome(terminal));
        if (outcome.installed) {
          const installedId = titleIdFromContentId(contentId);
          pushNotification("success", tx("pkg.notify_installed", { label }, "{label} installed"), {
            jobOutcome: true,
            ...(installedId ? { link: gamePath(installedId) } : {}),
            body: outcome.viaNexhen
              ? viaNexhenText()
              : remoteUrl
              ? trStatic("pkg.notify_link_body", "Link install complete. Nothing was copied to the PS5 first.")
              : trStatic("pkg.notify_stream_body", "Stream install complete. Nothing was copied to the PS5 first."),
          });
          return finishStreamTask({
            ok: true,
            mayNotLaunch: outcome.mayNotLaunch,
          });
        }
        if (outcome.unverified) {
          return finishStreamTask({ ok: true, unverified: true as const, message: outcome.errMessage });
        }
        if (outcome.stopped) {
          return finishStreamTask({ ok: false, message: outcome.errMessage }, true);
        }
        return finishStreamTask({
          ok: false,
          stagedFallbackRecommended: true,
          ...(outcome.streamUnreachable ? { streamUnreachable: true } : {}),
          ...(outcome.room ? { noSpace: outcome.room } : {}),
          ...(outcome.alreadyInstalled ? { alreadyInstalled: true } : {}),
          message: outcome.errMessage || trStatic("pkg.not_complete", "The install didn't complete."),
        });
      } catch (e) {
        return finishStreamTask({ ok: false, message: pkgError(e) });
      } finally {
        if (!taskFinished) {
          finishStreamTask({
            ok: false,
            message: trStatic("pkg.stream_no_result", "The stream install ended without a result."),
          });
        }
        clearBusy();
      }
    },

    async installStream(source, host, opts) {
      if (!host?.trim()) return noHostResult();
      let name = "package";
      try {
        name =
          typeof source === "object"
            ? basenameOf(new URL(source.remoteUrl).pathname) || "package"
            : basenameOf(source.replace(/\\/g, "/")) || "package";
      } catch {
        /* keep the generic name */
      }
      if (opts?.displayName?.trim()) name = opts.displayName.trim();
      const request: InstallRequest =
        typeof source === "object"
          ? { via: "link", url: source.remoteUrl, mode: "stream", insecureTls: false }
          : { via: "stream", source };
      // Convert follows the install's task: hand it the id once the queue runs it.
      // A duplicate request joins the queued one and keeps its callback.
      const key = `${hostOf(host)}|${installRequestKey(request)}`;
      const onTask = opts?.onTask;
      const owns = !!onTask && !streamTaskCallbacks.has(key);
      if (owns) streamTaskCallbacks.set(key, onTask);
      try {
        return await enqueueInstall({
          host,
          request,
          displayName: name,
          category: opts?.category,
          contentId: opts?.contentId,
          sizeBytes: opts?.sizeBytes ?? null,
          start: opts?.start,
          consent: opts?.consent,
        }).done;
      } finally {
        // Removed without running (Stop, Clear, refused): don't leak it.
        if (owns && streamTaskCallbacks.get(key) === onTask) streamTaskCallbacks.delete(key);
      }
    },

    async installExternal(pkg, host, opts) {
      if (!host?.trim()) return noHostResult();
      return enqueueInstall({
        host,
        request: { via: "external", pkg, ...(opts?.rename ? { rename: opts.rename } : {}) },
        displayName: pkg.name,
        contentId: pkg.contentId || null,
        sizeBytes: pkg.size,
      }).done;
    },

    async _execExternal(pkg, host, hooks, rename) {
      if (!host?.trim()) return noHostResult();
      // Runs from the console queue, one install at a time per console.
      set({ installing: true, busyNotice: null });
      // The fast external scan often returns an EMPTY content id — it derives the
      // title id from the filename and skips the per-file header read. But Sony's
      // installer keys on the staged basename matching the content id, so staging
      // under a random fallback name gets rejected ("PKG header — wrongly named").
      // Read the real content id off the console first (best-effort) so the
      // staged copy is named `<ContentID>.pkg`, exactly like the upload flow.
      let contentId = pkg.contentId;
      if (!contentId) {
        try {
          const m = await pkgMetadataConsole(transferAddr(host), pkg.path);
          if (m?.contentId) contentId = m.contentId;
        } catch {
          // Best-effort enrichment: the engine still parses the completed
          // internal copy before installing it.
        }
      }
      // Stage to internal with the Sony-friendly `<ContentID>.pkg` basename
      // (falls back to a unique name for headerless pkgs).
      const basename = stagingBasename(
        contentId,
        Math.random().toString(36).slice(2),
        Date.now(),
      );
      const internalPath = `${PKG_TEMP_DIR}/${basename}`;
      const label = pkg.name || contentId || "package";
      let installAttempted = false;
      // Live install %, shared by the direct-from-USB and the copy-fallback paths.
      const feed = installSampleFeed(hooks);
      const onProgress = (sample: InstallSample) => {
        if (sample.total > 0) {
          const pct = Math.min(
            99,
            Math.floor((sample.installedBytes / sample.total) * 100),
          );
          set({ busyNotice: tx("pkg.usb_installing", { label, drive: pkg.drive, pct }, "Installing {label} from {drive}… {pct}%") });
        }
        feed(sample);
      };
      try {
        // The copy lands on internal storage first, then the install on the PS5's install drive.
        const spaceWarning = await declinedForSpace(host, label, pkg.size ?? 0, pkg.size ?? 0);
        if (spaceWarning) return { ok: false, message: spaceWarning, noSpace: roomForInstall(pkg.size ?? 0) };
        // Copy USB → internal, then install from there. We do NOT install
        // directly from the USB path: handing Sony's installer a `/mnt/usb…`
        // package registers it as a BGFT *download task* that streams the pkg off
        // USB at a crawl — a 25 GB game shows "Downloading… 50 hours left" and
        // leaves a broken, undeletable tile (HW-observed on Bloodborne, 3.3.4).
        // The internal copy is a TRANSIENT staging file (the USB original is
        // untouched) → clean it after.
        log.info(
          "install",
          `install-from-usb: copy→internal then install for ${pkg.path}`,
        );
        set({
          busyNotice: tx("pkg.usb_staging", { label, drive: pkg.drive }, "Copying {label} from {drive} to internal storage. The copy is removed after the install…"),
        });
        await fsMkdir(transferAddr(host), PKG_TEMP_DIR).catch(() => {});
        // Trackable op_id → the (drop-tolerant) copy drives a live % bar, and a
        // dropped connection no longer aborts a healthy 25 GB copy.
        const copyOpId = Math.floor(Math.random() * 0xff_ffff_ffff) + 1;
        let copying = true;
        const copyRate: RateSample[] = [{ ts: Date.now(), bytes: 0 }];
        hooks?.onStatus(
          tx("pkg.usb_copying", { drive: pkg.drive }, "Copying from {drive} to internal storage first. The copy is removed after the install."),
        );
        const pollCopy = (async () => {
          while (copying) {
            await sleep(1500);
            try {
              const s = await fsOpStatus(mgmtAddr(host), copyOpId);
              if (s.total_bytes > 0) {
                const pct = Math.min(
                  99,
                  Math.floor((s.bytes_copied / s.total_bytes) * 100),
                );
                set({
                  busyNotice: tx("pkg.usb_staging_pct", { label, drive: pkg.drive, pct }, "Copying {label} from {drive} to internal storage… {pct}%. The copy is removed after the install."),
                });
                const now = Date.now();
                pushRateSample(copyRate, now, s.bytes_copied);
                hooks?.onProgress(pct, {
                  phase: "stage",
                  current: s.bytes_copied,
                  total: s.total_bytes,
                  bytesPerSec: computeRate(copyRate, now),
                });
              }
            } catch {
              /* op not yet registered or already finished — ignore */
            }
          }
        })();
        try {
          try {
            await fsCopy(mgmtAddr(host), pkg.path, internalPath, copyOpId);
          } catch (e) {
            if (/fs_copy_dest_exists/.test(String(e))) {
              await fsDelete(mgmtAddr(host), internalPath).catch(() => {});
              await fsCopy(mgmtAddr(host), pkg.path, internalPath, copyOpId);
            } else {
              throw e;
            }
          }
        } finally {
          // Signal the progress poller to stop; it exits on its next tick. Don't
          // await it (it may be mid-sleep) — it's a harmless detached no-op once
          // `copying` is false.
          copying = false;
          void pollCopy;
        }
        set({ busyNotice: null });
        // Name on the PS5 (#1230): given to our copy, never to the file on the drive.
        if (rename) await nameBeforeInstall(host, internalPath, label, rename);

        installAttempted = true;
        const viaCopy = await runPkgInstall(
          host,
          internalPath,
          contentId || null,
          // External scan (USB/exFAT) carries no PARAM.SFO category, so the
          // package_type is unknown here. The engine reads the category straight
          // from the staged pkg to detect a patch and arm the data-loss guard.
          null,
          // deleteStaging=false: installExternal owns the internal copy's
          // cleanup itself (below, only on a CONFIRMED install), so it must not
          // ALSO ask runPkgInstall to delete the same path.
          false,
          onProgress,
          undefined,
          // The USB scan knows the pkg's size; without it the background
          // re-verify has nothing to match an installed artifact against and
          // could never confirm this install.
          pkg.size > 0 ? { size: pkg.size } : undefined,
          undefined,
          undefined,
          // Asked before the copy, which counted the install as well.
          { space: true },
        );
        // Only a CONFIRMED completion authorizes deletion. A request that Sony
        // merely accepted can still be installing (or can fail asynchronously),
        // and deleting here was the USB equivalent of the large-PKG data-loss
        // bug. The original USB file is untouched, and the internal copy remains
        // available for a retry until confirmed or the payload's stale sweep.
        if (viaCopy.installed) {
          await fsDelete(mgmtAddr(host), internalPath).catch(() => {});
        }

        if (viaCopy.unverified) return { ok: true, unverified: true as const, message: viaCopy.errMessage };
        return viaCopy.installed
          ? { ok: true, mayNotLaunch: viaCopy.mayNotLaunch }
          : {
              ok: false,
              message:
                (viaCopy.errMessage || installRejectedText()) +
                " " + tx("pkg.staging_kept", { path: internalPath }, "The copy on internal storage was kept at {path}."),
            };
      } catch (e) {
        // A partial copy is disposable, but once an install call has begun its
        // outcome may be unknown. Preserve the complete staging copy in that
        // case instead of risking deletion underneath Sony's async installer.
        if (!installAttempted) {
          await fsDelete(mgmtAddr(host), internalPath).catch(() => {});
        }
        return {
          ok: false,
          message:
            pkgError(e) +
            (installAttempted
              ? " " + tx("pkg.staging_kept", { path: internalPath }, "The copy on internal storage was kept at {path}.")
              : ""),
        };
      } finally {
        endInstall();
      }
    },

    async installFromConsolePath(path, host, opts) {
      if (!host?.trim()) return noHostResult();
      return enqueueInstall({
        host,
        request: {
          via: "console-path",
          path,
          ...(opts?.parts ? { parts: true as const } : opts?.rename ? { rename: opts.rename } : {}),
        },
        displayName: path.split("/").pop() || path,
        sizeBytes: opts?.sizeBytes ?? null,
      }).done;
    },

    async _execConsoleParts(path, host, hooks) {
      const name = path.split("/").pop() || path;
      if (!host?.trim()) return noHostResult();
      set({ installing: true, busyNotice: tx("pkg.installing_name", { name }, "Installing {name}…") });
      let started = false;
      try {
        const feed = installSampleFeed(hooks);
        const run = async (replace: boolean) => {
          const opId = Math.floor(Math.random() * 0xff_ffff_ffff) + 1;
          let running = true;
          void (async () => {
            while (running) {
              await sleep(1500);
              if (!running) return;
              try {
                const s = await fsOpStatus(mgmtAddr(host), opId);
                if (!running || !(s.total_bytes > 0)) continue;
                started = started || s.bytes_copied > 0;
                feed({
                  phase: "install",
                  installedBytes: s.bytes_copied,
                  transferBytes: 0,
                  total: s.total_bytes,
                  servedRequests: 0,
                  stalled: false,
                  acceptedUnverified: false,
                });
              } catch {
                /* not registered yet, or finished */
              }
            }
          })();
          try {
            return await pkgInstallParts(mgmtAddr(host), path, opId, replace);
          } finally {
            running = false;
          }
        };
        let r: Awaited<ReturnType<typeof run>>;
        try {
          r = await run(false);
        } catch (e) {
          if (!String(e).includes("pkg_install_already_installed")) throw e;
          if (!(await askReinstall(name, "game"))) return { ok: false, message: reasonGuidance("destructive_guard") };
          r = await run(true);
        }
        if (r.verdict === "installed") return { ok: true };
        return {
          ok: true,
          unverified: true as const,
          message: tx(
            "cw_pkg_done_delivered",
            { name },
            "“{name}” was handed to the console's installer. It can take a few more minutes to appear on the home screen.",
          ),
        };
      } catch (e) {
        return { ok: false, message: partsFailText(e, started) };
      } finally {
        endInstall();
      }
    },

    async _execConsolePath(path, host, hooks, rename) {
      const name = path.split("/").pop() || path;
      // Removable mounts can't be installed off directly (exfat + Sony's
      // installer) — reuse the staged copy-then-install path. Derive the
      // mount root so the staging notice names the right drive.
      const mountRoot = removableMountRoot(path);
      if (mountRoot) {
        return get()._execExternal(
          {
            path,
            drive: mountRoot,
            name,
            size: 0,
            contentId: "",
            titleId: "",
            platform: "",
          },
          host,
          hooks,
          rename,
        );
      }
      // Already on internal storage (/data, /user, …): Sony can read it in
      // place, so install directly with no wasteful copy.
      if (!host?.trim()) return noHostResult();
      set({ installing: true, busyNotice: null });
      try {
        set({ busyNotice: tx("pkg.installing_name", { name }, "Installing {name}…") });
        // (Their own file: the dialog said the name is changed in it.)
        if (rename) await nameBeforeInstall(host, path, name, rename);
        // In-place install of a pkg the user pointed at on the console's disk
        // (e.g. from the File System browser). It's THEIR file at THEIR path, not
        // a staging copy we made — never delete it. deleteStaging: false.
        const { installed, mayNotLaunch, unverified, errMessage, room } = await runPkgInstall(
          host,
          path,
          null,
            // In-place install of a user-pointed path: we never parsed this pkg, so
            // the package_type is unknown. The engine reads the category from the
            // staged pkg itself to detect a patch and arm the data-loss guard.
            null,
            false,
            installSampleFeed(hooks),
            (msg) => hooks?.onStatus(msg),
          );
        if (unverified) return { ok: true, unverified: true as const, message: errMessage };
        return installed
          ? { ok: true, mayNotLaunch }
          : {
              ok: false,
              message: errMessage || installRejectedText(),
              ...(room ? { noSpace: room } : {}),
            };
      } catch (e) {
        return { ok: false, message: pkgError(e) };
      } finally {
        endInstall();
      }
    },

    async remove(path, host) {
      if (!host?.trim()) return;
      // Optimistic removal — drop the row immediately, restore on failure.
      const prev = get().entries;
      const removed = prev.find((e) => e.path === path);
      set({ entries: prev.filter((e) => e.path !== path), error: null });
      try {
        await fsDeleteWithRetry(mgmtAddr(host), path);
      } catch (e) {
        // Put back this one row, into the list as it is now. Restoring the whole list from before
        // undid everything since: a row added by an upload vanished, another delete came back.
        set((s) => ({
          entries:
            !removed || s.entries.some((x) => x.path === path) ? s.entries : [...s.entries, removed],
          error: tx("pkg.delete_failed", { error: pkgError(e) }, "Delete failed: {error}"),
        }));
      }
    },

    async clearFinished(host) {
      // Not a row whose install is waiting again in the console queue (a Reinstall behind an
      // upload): it reads finished until that install starts, and deleting its file fails it.
      const queued = new Set(pkgQueue().queuedInstallPaths(host));
      await bulkDelete(get, set, host, (e) => isFinishedPkg(e) && !queued.has(e.path));
    },

    async clearAll(host) {
      // Only idle rows — never yank a file out from under an in-flight
      // upload/install (status uploading/installing/queued).
      // Nor from under an install still waiting its turn in the console queue: its row reads
      // idle until the install starts.
      const queued = new Set(pkgQueue().queuedInstallPaths(host));
      await bulkDelete(get, set, host, (e) => e.status === "idle" && !queued.has(e.path));
    },
  };
  });

/**
 * Per-console store registry. One isolated PkgLibrary store instance per PS5
 * host (port-stripped) — each console's library + install state is fully
 * independent and runs in parallel, so an install on one console never blocks
 * another. This is the literal "a separate ps5upload per console" model.
 */
export type PkgLibraryStore = ReturnType<typeof makePkgLibraryStore>;
const pkgLibraryStores = new Map<string, PkgLibraryStore>();

/** Get (creating on first use) the isolated store for one console. */
export function pkgLibraryStore(host: string): PkgLibraryStore {
  const key = hostOf(host) || "_unset_";
  let s = pkgLibraryStores.get(key);
  if (!s) {
    s = makePkgLibraryStore();
    pkgLibraryStores.set(key, s);
  }
  return s;
}

/**
 * Drop the cached store for a console. Call when a roster profile is removed
 * or re-pointed at a new IP, so a later console that REUSES that IP starts
 * clean instead of inheriting the old console's transient state (entries are
 * re-listed from the live PS5 on mount, but `installing` / `lastResult` /
 * `busyNotice` would otherwise carry over). No-op if nothing is cached for the
 * host. The next `pkgLibraryStore(host)` lazily creates a fresh instance.
 */
export function evictPkgLibraryStore(host: string): void {
  pkgLibraryStores.delete(hostOf(host) || "_unset_");
}

/**
 * Hook: subscribe to ONE console's PkgLibrary store. Pass the host so each
 * Install Package view binds to that console's isolated state. (Replaces the
 * old global `usePkgLibrary(selector)` — the host argument is what makes the
 * per-console isolation work.)
 */
export function usePkgLibrary<T>(
  host: string,
  selector: (s: PkgLibraryState) => T,
): T {
  return useStore(pkgLibraryStore(host), selector);
}

/** Per-session dedupe for on-console metadata enrichment, keyed by
 *  `host:path`, so repeated refreshes don't re-read the same staged pkg. */
const metaEnrichAttempted = new Set<string>();

/**
 * Fill in each staged pkg's authoritative version / category / title by
 * reading it off the console — for rows the upload-time cache didn't capture
 * (notably pkgs staged before that cache existed, which otherwise never show a
 * version). Reads one pkg at a time (gentle on the FS RPC), skips rows already
 * known or already tried this session, and bails the moment an install starts
 * (the payload is swapped then, so a read would be unsafe). Results are cached
 * by path so a later session — and `mergeListing` — keep them without re-reading.
 */
async function enrichStagedMetadata(
  get: () => PkgLibraryState,
  set: (
    partial:
      | Partial<PkgLibraryState>
      | ((s: PkgLibraryState) => Partial<PkgLibraryState>),
  ) => void,
  host: string,
): Promise<void> {
  if (!host?.trim()) return;
  // Snapshot the paths to enrich; the entries array is replaced as we go.
  const targets = get().entries.filter(
    (e) =>
      e.status === "idle" &&
      (!e.appVer || (e.fingerprint?.length ?? 0) < 64) &&
      !metaEnrichAttempted.has(`${hostOf(host)}:${e.path}`),
  );
  for (const t of targets) {
    if (get().installing) return; // never read while the payload is swapped
    const key = `${hostOf(host)}:${t.path}`;
    metaEnrichAttempted.add(key);
    const m = await pkgMetadataConsole(transferAddr(host), t.path, t.size);
    if (!m || (!m.appVer && !m.category && !m.title && !m.fingerprint))
      continue;
    // Persist so a restart (and mergeListing) keep it without re-reading.
    cachePathMeta(host, t.path, {
      appVer: m.appVer || undefined,
      category: m.category || undefined,
      fingerprint: m.fingerprint || undefined,
      authenticity: m.authenticity,
    });
    set((s) => ({
      entries: s.entries.map((x) =>
        x.path === t.path
          ? {
              ...x,
              appVer: x.appVer || m.appVer || undefined,
              category: m.category || x.category,
              title: x.title || m.title || undefined,
              fingerprint: m.fingerprint || x.fingerprint,
              authenticity: m.authenticity,
            }
          : x,
      ),
    }));
  }
}

/** Shared optimistic bulk-delete for clearFinished/clearAll. Drops the
 *  matching rows immediately, deletes each on the PS5 concurrently, and
 *  restores only the ones whose delete failed (so a partial failure
 *  leaves the list accurate). Pure-ish: takes the store's get/set so it
 *  unit-tests against the store with a mocked fsDelete. */
async function bulkDelete(
  get: () => PkgLibraryState,
  set: (
    partial:
      | Partial<PkgLibraryState>
      | ((s: PkgLibraryState) => Partial<PkgLibraryState>),
  ) => void,
  host: string,
  pred: (e: PkgEntry) => boolean,
): Promise<void> {
  if (!host?.trim()) return;
  // Never a package Kraken Mount mounts, or one in a folder it scans: that file IS the game (#894).
  const keeps = await krakenGuard(host);
  const prev = get().entries;
  const kept = prev.filter((e) => pred(e) && keeps(e.path));
  const targets = prev.filter((e) => pred(e) && !keeps(e.path));
  if (kept.length > 0) {
    log.info("pkg", `bulk delete kept ${kept.length} package(s) Kraken Mount uses`);
    pushNotification(
      "info",
      tx(
        "pkg.kept_kraken",
        { n: kept.length },
        "{n} package(s) were kept: Kraken Mount uses them, so deleting them would remove the game.",
      ),
    );
  }
  if (targets.length === 0) return;
  const targetPaths = new Set(targets.map((e) => e.path));
  // Optimistic: drop all targets up front.
  set({ entries: prev.filter((e) => !targetPaths.has(e.path)), error: null });
  const addr = mgmtAddr(host);
  const failed: PkgEntry[] = [];
  await Promise.all(
    targets.map(async (e) => {
      try {
        await fsDelete(addr, e.path);
      } catch {
        failed.push(e);
      }
    }),
  );
  if (failed.length > 0) {
    const failedPaths = new Set(failed.map((e) => e.path));
    // Re-insert the rows we couldn't delete, de-duped against whatever
    // the list looks like now (a concurrent refresh may have re-added
    // some), and surface a single summary error.
    set((s) => ({
      entries: [
        ...s.entries.filter((e) => !failedPaths.has(e.path)),
        ...failed,
      ],
      error: tx("pkg.delete_failed_count", { n: failed.length }, "Files that could not be deleted: {n}"),
    }));
  }
}

/** Convert's `onTask` for a queued stream install, keyed by the request, until
 *  the queue runs it (the queue item itself carries no callbacks). */
const streamTaskCallbacks = new Map<string, (taskId: string) => void>();

function installRequestKey(r: InstallRequest): string {
  return r.via === "stream" ? `pc:${r.source}` : r.via === "link" ? `url:${r.url}` : "";
}

// The console queue runs installs through this executor, on the store of the
// console the item belongs to.
// An install the queue finds running after a reload: ask the engine how its job ended.
registerInstallJobResolver(async (job) => {
  let st: InstallStatus;
  try {
    st = await pkgInstallStatus(job);
  } catch (e) {
    // Only the engine saying it has no such job means gone (see pkgInstallStatus).
    return /no such job/i.test(e instanceof Error ? e.message : String(e))
      ? { state: "gone" }
      : { state: "unanswered" };
  }
  if (st.phase === "done" || st.phase === "failed") {
    const o = statusToOutcome(st);
    return {
      state: "finished",
      result: o.unverified
        ? { ok: true, unverified: true as const, message: o.errMessage }
        : o.installed
          ? { ok: true, mayNotLaunch: o.mayNotLaunch }
          : { ok: false, message: o.errMessage || "The install didn't complete." },
    };
  }
  const s = sampleFromStatus(st);
  return {
    state: "running",
    pct: s.total > 0 ? Math.min(99, Math.round((s.installedBytes / s.total) * 100)) : 0,
  };
});

registerInstallExecutor(async (req, host, hooks) => {
  const store = pkgLibraryStore(host).getState();
  switch (req.via) {
    case "library":
      return store._execLibrary(req.path, host, hooks, req.forceStream);
    case "console-path":
      if (req.parts) return store._execConsoleParts(req.path, host, hooks);
      return store._execConsolePath(req.path, host, hooks, req.rename);
    case "external":
      return store._execExternal(req.pkg, host, hooks, req.rename);
    case "stream": {
      const key = `${hostOf(host)}|${installRequestKey(req)}`;
      const onTask = streamTaskCallbacks.get(key);
      streamTaskCallbacks.delete(key);
      return store._execStream(req.source, host, onTask ? { onTask } : undefined, hooks);
    }
    case "link": {
      if (req.mode === "stream") {
        const key = `${hostOf(host)}|${installRequestKey(req)}`;
        const onTask = streamTaskCallbacks.get(key);
        streamTaskCallbacks.delete(key);
        return store._execStream({ remoteUrl: req.url }, host, onTask ? { onTask } : undefined, hooks);
      }
      return store._execUrl(req.url, host, { mode: req.mode }, hooks);
    }
  }
});

/** Why a package link can't be installed, or null when it looks usable. The
 *  engine re-validates (it is also a plain HTTP API), but rejecting here keeps
 *  the user's mistake a local message instead of a round trip. */
function invalidInstallUrl(trimmed: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "Enter a valid HTTP or HTTPS package URL.";
  }
  const hasControlChars = [...trimmed].some((ch) => {
    const code = ch.charCodeAt(0);
    return code < 32 || code === 127;
  });
  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    !parsed.hostname ||
    parsed.hash ||
    hasControlChars ||
    new TextEncoder().encode(trimmed).length > 4093
  ) {
    return "Enter an HTTP(S) package URL with no fragment or control characters (max 4093 bytes).";
  }
  return null;
}
