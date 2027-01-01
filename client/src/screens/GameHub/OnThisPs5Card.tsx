import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Eye,
  EyeOff,
  FilePlus2,
  Gamepad2,
  HardDriveDownload,
  Layers,
  LibraryBig,
  Pause,
  Play,
  ShieldCheck,
  Trash2,
} from "lucide-react";

import {
  appdbQuery,
  appResume,
  appSuspend,
  appUninstallSource,
  appUnregister,
  fsChmod,
  fsDelete,
  krakenRemove,
  sdkScan,
  type InstalledTitle,
  type SdkScanResponse,
} from "../../api/ps5";
import { type FakelibChoice, hasFakelibFolder, readFakelibLists, setFakelibChoice } from "../../api/fakelibOff";
import { hiddenIcons, setIconHidden } from "../../api/hiddenIcons";
import { Button, Card, ErrorCard } from "../../components";
// Direct import to avoid the barrel's circular-dep warning at build.
import { useConfirm } from "../../components/ConfirmDialog";
import { mgmtAddr, transferAddr } from "../../lib/addr";
import { isBackportEligible, overlayBlocksTitle } from "../../lib/backport";
import { krakenGameFor, krakenTitleIds } from "../../lib/mounter";
import { isSmpMountSource } from "../../lib/mountPaths";
import { gamesWithCopy } from "../../lib/spacePlan";
import { humanizePs5Error, humanizeUninstallError } from "../../lib/humanizeError";
import { useStaleHostGuard, type HostProbe } from "../../lib/staleHostGuard";
import { audit } from "../../state/auditLog";
import { useCollectionStore } from "../../state/collection";
import { useConnectionStore } from "../../state/connection";
import {
  EMPTY_CORPUS,
  loadFakelibCorpus,
  type FakelibCorpus,
} from "../../state/fakelibCorpus";
import { useTr } from "../../state/lang";
import { libraryForHost, registeredForImage, useLibraryStore } from "../../state/library";
import { pushNotification } from "../../state/notifications";
import { withConsolePrefix } from "../../state/roster";
import { BackportPanel } from "../Backport/BackportPanel";
import { DisplacedInstallNotice } from "./DisplacedInstallNotice";
import { DumpThisGame, isDumpable, useTitleDumpJobs } from "./DumpThisGame";
import { GameLibsCrashHint, gameLibsChoices, gameLibsLabel, gameLibsState } from "./gameLibraries";
import { useCollectionItems, useCollectionLoaded } from "./collectionLink";
import { GameLocations, useConsoleInstall } from "./GameLocations";
import { InstalledKindBadge, installedKindOf } from "./installedKind";
import { readRunningApps } from "./runningAppsRead";
import { OwnLibrariesPanel } from "./OwnLibraries";
import { SmpNeededWarning, useSmpState } from "./SmpNeeded";
import { asksAboutSource, uninstallChoices } from "./uninstallChoice";
import { gameLocations } from "./whereStored";

/** A game installed from a package is gone once uninstalled: say so when the Collection on
 *  this computer (once read) has no copy of it to install again. */
function noCopyWarning(t: InstalledTitle, tr: ReturnType<typeof useTr>): string {
  const library = useCollectionStore.getState().library;
  if (!library?.games || gamesWithCopy(library.games).has(t.titleId.toUpperCase())) return "";
  return (
    " " +
    tr(
      "installed_uninstall_no_copy",
      undefined,
      "Your Collection on this computer has no copy of this game: keep its package somewhere before you uninstall.",
    )
  );
}

/**
 * The game as the connected PS5 has it installed: how it got there, and the upkeep that is
 * about this console's copy (hide its icon, fix its folder's permissions, backport it, copy it
 * to the Collection, dump it to a drive, suspend or resume it while it runs, uninstall it).
 * Play and Close game are on its console row above.
 */
export function OnThisPs5Card({
  host,
  consoleName,
  title,
  allTitles,
  running,
  openBackport,
  onLaunch,
  onChanged,
}: {
  /** The connected console (its helper answers). */
  host: string;
  consoleName: string;
  title: InstalledTitle;
  /** Every title the console has installed: what a backport's library scan may walk. */
  allTitles: InstalledTitle[];
  running: boolean;
  /** Open the backport panel once (the Collection's "Backport…" lands here with it). */
  openBackport?: boolean;
  onLaunch: () => void;
  /** After an uninstall: read the console again. */
  onChanged: () => void;
}) {
  const tr = useTr();
  const guard = useStaleHostGuard();
  const { confirm, choose, dialog } = useConfirm();
  const kind = installedKindOf(title);
  // Read for a disk image (is ShadowMount+ there?) and for an installed-looking title, which may
  // be one Kraken Mount mounts: it leaves no mount.lnk of ours, so it reads as installed.
  const smp = useSmpState(kind === "disc" || kind === "installed" ? host : "");
  const smpStatus = smp.status === "checking" ? null : smp.status;
  const krakenTitle = !title.system && krakenTitleIds(smpStatus).has(title.titleId.toUpperCase());
  const krakenGame = krakenTitle ? krakenGameFor(smpStatus, title.titleId) : null;
  // Where it is stored (#1445): its package on the PS5, and its folders and images on the drives.
  const installRead = useConsoleInstall(
    host,
    title.titleId,
    `${title.origin}|${title.source}|${title.installedAt ?? ""}`,
    !title.system,
  );
  const drives = useLibraryStore((s) => libraryForHost(s, host));
  const located = useMemo(
    () =>
      title.system
        ? null
        : gameLocations(title, drives, { pkg: installRead.install?.pkg, kraken: krakenGame?.path }),
    [title, drives, installRead.install, krakenGame?.path],
  );
  // "Not found" only once everything that could say it has answered.
  const allRead =
    installRead.done &&
    smp.status !== "checking" &&
    (!title.source || (drives.entries !== null && !drives.loading));
  const ps5Kernel = useConnectionStore((s) => s.ps5Kernel);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<{ title: string; detail: string } | null>(null);
  /** Whether its home-screen icon is hidden; undefined when the console cannot say. */
  const [hidden, setHidden] = useState<boolean | undefined>(undefined);
  /** The game's own libraries (its fakelib folder, #1064): its setting, and whether its last run
   *  crashed with them in place; undefined when it has none, or the console cannot say. */
  const [libs, setLibs] = useState<{ choice: FakelibChoice; crashed: boolean } | undefined>(undefined);
  const [sdk, setSdk] = useState<SdkScanResponse>({ titles: [] });
  const [backportOpen, setBackportOpen] = useState(false);
  const [corpus, setCorpus] = useState<FakelibCorpus>(EMPTY_CORPUS);
  const [dumpOpen, setDumpOpen] = useState(false);
  const [ownLibsOpen, setOwnLibsOpen] = useState(false);
  const dumpable = isDumpable(title);
  // One dump of a game at a time: while one is queued or running, its row says so.
  const dumping = useTitleDumpJobs(host, title.titleId).some(
    (j) => j.state === "waiting" || j.state === "running",
  );
  useCollectionLoaded();
  const copyItems = useCollectionItems(host, title, { copyOnly: true });

  // What the console says about the icon and the executable's SDK: best-effort, each.
  useEffect(() => {
    let cancelled = false;
    setHidden(undefined);
    setLibs(undefined);
    setSdk({ titles: [] });
    if (!title.system) {
      const addr = mgmtAddr(host);
      Promise.all([
        readFakelibLists(addr),
        hasFakelibFolder(addr, title.titleId, title.source).catch(() => false),
      ])
        .then(([lists, present]) => {
          if (!cancelled) setLibs(gameLibsState(lists, title.titleId, present));
        })
        .catch(() => {});
    }
    hiddenIcons(host)
      .then((ids) => {
        if (!cancelled) setHidden(ids.includes(title.titleId));
      })
      .catch(() => {});
    if (title.source) {
      sdkScan(mgmtAddr(host))
        .then((r) => {
          if (!cancelled) setSdk(r);
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
    };
  }, [host, title.titleId, title.source, title.system]);

  const sdkRow = useMemo(
    () => (sdk.titles ?? []).find((r) => r.title_id === title.titleId),
    [sdk, title.titleId],
  );
  const backportEligible = isBackportEligible(title, sdkRow, ps5Kernel);
  // A system library of the person's own, for a PS5 game.
  const ownLibs = !title.system && title.titleId.toUpperCase().startsWith("PPSA");
  // Why one would not be used now: libraries are off for this game, or the helper can't place them.
  const ownLibsNote =
    libs?.choice === "off"
      ? gameLibsLabel("off", tr)
      : sdk.overlay?.state === "error" && overlayBlocksTitle(sdk.overlay, title.titleId)
        ? tr("backport_overlay_unavailable", undefined, "Library overlay is not available")
        : undefined;

  // Handed over for backporting: open the panel once.
  const handed = useRef(false);
  useEffect(() => {
    if (openBackport && !handed.current) {
      handed.current = true;
      setBackportOpen(true);
    }
  }, [openBackport]);
  // The corpus is the user's own libraries; read again whenever the panel opens.
  const refreshCorpus = useCallback(() => loadFakelibCorpus().then(setCorpus), []);
  useEffect(() => {
    if (backportOpen) void refreshCorpus();
  }, [backportOpen, refreshCorpus]);
  const scanTitles = useMemo(
    () =>
      allTitles
        .filter((t) => !!t.source && !t.system)
        .map((t) => ({
          title_id: t.titleId,
          title_name: t.titleName,
          image_backed: t.imageBacked,
          source: t.source,
        })),
    [allTitles],
  );

  /** A failed uninstall stays on this card; with another PS5's tab in front it is also said there. */
  const uninstallFailed = (probe: HostProbe, name: string, e: unknown) => {
    const failure = {
      // Sony's 0x80B2xxxx codes read as install failures in the shared wording: an uninstall
      // says what it is.
      title: tr("installed_uninstall_failed", { name }, `Couldn't uninstall ${name}`),
      detail: humanizeUninstallError(e instanceof Error ? e.message : String(e)),
    };
    setActionError(failure);
    if (probe.isStale())
      pushNotification("error", withConsolePrefix(probe.host, failure.title), { body: failure.detail });
  };

  /** A game Kraken Mount mounts is removed through it: it takes the title off the home screen
   *  and deletes the package or folder it mounts from. Unregistering it ourselves would only
   *  last until its next scan, which registers the title again while the source is there. */
  const removeThroughKraken = async (path: string) => {
    const probe = guard.capture();
    const t = title;
    const ok = await confirm({
      title: tr("installed_kraken_remove_title", { name: t.titleName }, `Remove ${t.titleName}?`),
      message: tr(
        "installed_kraken_remove_body",
        { path },
        "Kraken Mount mounts this game from {path}. Removing it takes the game off the home screen and DELETES {path} from the PS5. Saves are kept.",
      ),
      confirmLabel: tr("installed_kraken_remove_confirm", undefined, "Remove and delete"),
      destructive: true,
    });
    if (!ok || probe.isStale()) return;
    setBusy("uninstall");
    setActionError(null);
    try {
      await krakenRemove(mgmtAddr(probe.host), t.titleId, path);
      audit("app_uninstall", withConsolePrefix(probe.host, t.titleName), { context: t.titleId });
      onChanged();
    } catch (e) {
      uninstallFailed(probe, t.titleName, e);
    } finally {
      setBusy(null);
    }
  };

  /** ShadowMount+ mounted this game from a disk image (#879): its registration points under
   *  SMP's image mount root, and SMP registers it again on its next scan. */
  const smpTitle = !krakenTitle && isSmpMountSource(title.source);
  /** The image it mounted, when the scan of the PS5's drives found exactly one for this title. */
  const smpImage = useLibraryStore((s) => {
    const slot = libraryForHost(s, host);
    const images = (slot.entries ?? []).filter(
      (e) => e.kind === "image" && registeredForImage(slot.registeredBySource, e.path)?.titleId === title.titleId,
    );
    return images.length === 1 ? images[0].path : null;
  });

  const uninstall = async () => {
    if (krakenGame?.path) {
      await removeThroughKraken(krakenGame.path);
      return;
    }
    const probe = guard.capture();
    const t = title;
    const confirmTitle = tr(
      "installed_uninstall_confirm_title",
      { name: t.titleName },
      `Uninstall ${t.titleName}?`,
    );
    // A game played from a folder or a disk image: ask whether that goes too. Already gone, or not
    // safe to delete: the plain question below.
    let deleteSource: string | undefined;
    // ShadowMount+'s own mount can't be taken down from here, but it lets it go once the image is
    // gone: the image is deleted after the uninstall, as its row under "On the PS5's drives" does.
    let deleteImage: string | undefined;
    let choices: ReturnType<typeof uninstallChoices> = null;
    // Registered from a folder once, and installed from a package as well (#1416): the package goes.
    let packageToo = false;
    if (asksAboutSource(t, { kraken: krakenTitle, smp: smpTitle })) {
      setBusy("uninstall");
      const src = await appUninstallSource(probe.host, t.titleId);
      setBusy(null);
      if (probe.isStale()) return;
      choices = uninstallChoices(src, tr);
      packageToo = src.reason === "package_installed";
      if (choices) {
        const picked = await choose({
          title: confirmTitle,
          message: tr(
            "installed_uninstall_confirm_choose",
            undefined,
            "This takes the game off the home screen. Its files can stay on the drive, or be deleted to free the space. Saves are kept either way.",
          ),
          choices,
          confirmLabel: tr("installed_uninstall", undefined, "Uninstall"),
          destructive: true,
        });
        if (picked === null || probe.isStale()) return;
        if (picked === "delete") deleteSource = src.path;
      }
    } else if (smpTitle && smpImage) {
      choices = [
        {
          value: "keep",
          label: tr("installed_uninstall_only", undefined, "Uninstall only"),
          detail: tr(
            "installed_uninstall_smp_keep_detail",
            { path: smpImage },
            "Keep {path}. ShadowMount+ adds the game back while the image is in one of its scan folders.",
          ),
        },
        {
          value: "delete",
          label: tr("installed_uninstall_delete_image", undefined, "Uninstall and delete the disk image"),
          detail: smpImage,
        },
      ];
      const picked = await choose({
        title: confirmTitle,
        message: tr(
          "installed_uninstall_confirm_choose",
          undefined,
          "This takes the game off the home screen. Its files can stay on the drive, or be deleted to free the space. Saves are kept either way.",
        ),
        choices,
        confirmLabel: tr("installed_uninstall", undefined, "Uninstall"),
        destructive: true,
      });
      if (picked === null || probe.isStale()) return;
      if (picked === "delete") deleteImage = smpImage;
    }
    const ok =
      !!choices ||
      (await confirm({
      title: confirmTitle,
      message: t.system
        ? tr(
            "installed_uninstall_confirm_system",
            { id: t.titleId },
            `${t.titleId} is a SYSTEM app. Removing it can destabilize the console and may require a reinstall to recover. Only continue if you know exactly what this package is.`,
          )
        : krakenTitle
          ? tr(
              "installed_uninstall_confirm_kraken",
              undefined,
              "Kraken Mount put this game on the home screen. Its page doesn't answer from this computer, so this only takes the title off the home screen, and Kraken Mount registers it again on its next scan while its package or folder is still in a scan folder. Delete or move that to keep it off.",
            )
          : smpTitle
          ? tr(
              "installed_uninstall_confirm_smp",
              undefined,
              "ShadowMount+ put this game on the home screen from a disk image. This removes it from the home screen, but ShadowMount+ adds it back on its next scan while the image is in one of its scan folders. Delete or move the image to keep it off. The image is not deleted.",
            )
          : t.origin === "registered" && !packageToo
          ? tr(
              "installed_uninstall_confirm_registered",
              undefined,
              "This unmounts and removes the title from the home screen. Your source files/image on disk are not deleted.",
            )
          : tr(
              "installed_uninstall_confirm_pkg",
              undefined,
              "This removes the installed title from the PS5. You can reinstall it later from the package.",
            ) + noCopyWarning(t, tr),
      confirmLabel: tr("installed_uninstall", undefined, "Uninstall"),
      destructive: true,
    }));
    if (!ok || probe.isStale()) return;
    setBusy("uninstall");
    setActionError(null);
    try {
      // The question spoke of this folder or image title alone (its files stay, or go with it):
      // then only its registration is taken off. A package of the same game that the check
      // above could not see is refused by the PS5's helper, by name, instead of uninstalled.
      const ownRowOnly = t.origin === "registered" && !packageToo && !krakenTitle && !smpTitle;
      const res = await appUnregister(
        transferAddr(probe.host),
        t.titleId,
        deleteSource ? { deleteSource } : ownRowOnly ? { registrationOnly: true } : undefined,
      );
      audit("app_uninstall", withConsolePrefix(probe.host, t.titleName), {
        context: t.titleId,
      });
      let imageError: string | undefined;
      // (Still listed: the image may still be mounted, so it stays.)
      if (deleteImage && !res.stillPresent) {
        try {
          await fsDelete(transferAddr(probe.host), deleteImage);
          audit("fs_delete", withConsolePrefix(probe.host, deleteImage), { context: t.titleId });
        } catch (e) {
          imageError = e instanceof Error ? e.message : String(e);
        }
      }
      if (deleteSource && res.sourceDeleted) {
        audit("fs_delete", withConsolePrefix(probe.host, deleteSource), { context: t.titleId });
      }
      if ((deleteSource && !res.sourceDeleted) || imageError !== undefined) {
        // Uninstalled, but the files stayed: say so, with why.
        pushNotification("warning", withConsolePrefix(probe.host, t.titleName), {
          body: tr(
            "installed_uninstall_source_kept",
            {
              name: t.titleName,
              path: deleteSource ?? deleteImage ?? "",
              reason:
                res.sourceError === "uninstall_not_finished"
                  ? tr("installed_uninstall_not_finished", undefined, "the PS5 still lists the game")
                  : humanizePs5Error(imageError ?? res.sourceError ?? ""),
            },
            "{name} was uninstalled, but {path} was not deleted ({reason}). Delete it in Files to free the space.",
          ),
        });
      }
      if (res.unverified) {
        // #879: app.db could not be read: the removal is not confirmed, so never "done".
        pushNotification("warning", withConsolePrefix(probe.host, t.titleName), {
          body: tr(
            "installed_uninstall_unverified",
            { name: t.titleName },
            `The PS5 accepted the uninstall of ${t.titleName}, but the app could not read the console's title list to confirm it is gone. Refresh in a moment and check the home screen.`,
          ),
        });
      } else if (res.shadowMount && !res.stillPresent && (!deleteImage || imageError !== undefined)) {
        // #879: ShadowMount+ registers it again on its next scan while its image is there.
        const image = res.image ?? t.source ?? t.titleId;
        pushNotification("warning", withConsolePrefix(probe.host, t.titleName), {
          body: tr(
            "installed_uninstall_smp_returns",
            { name: t.titleName, image },
            `${t.titleName} was removed from the home screen, but ShadowMount+ adds it back on its next scan while ${image} is in one of its scan folders. Delete or move that image to keep it off.`,
          ),
        });
      } else if (res.stillPresent) {
        // #476: the PS5 accepted, but the game is still there: say so rather than drop it.
        pushNotification("warning", withConsolePrefix(probe.host, t.titleName), {
          body: tr(
            "installed_uninstall_still_present",
            { name: t.titleName },
            `The PS5 accepted the uninstall, but ${t.titleName} is still on the console. A large game can take a few minutes to remove: refresh in a moment. If it stays, delete it from the PS5's Settings → Storage.`,
          ),
        });
      }
      onChanged();
    } catch (e) {
      uninstallFailed(probe, t.titleName, e);
    } finally {
      setBusy(null);
    }
  };

  /** Hide or show the home-screen icon (#407): only app.db's visible flag changes. */
  const toggleHidden = async () => {
    if (hidden === undefined) return;
    const probe = guard.capture();
    const hide = !hidden;
    setBusy("hide");
    setActionError(null);
    try {
      await setIconHidden(probe.host, title.titleId, hide);
      audit(hide ? "app_icon_hide" : "app_icon_show", withConsolePrefix(probe.host, title.titleName), {
        context: title.titleId,
      });
      if (probe.isStale()) return;
      setHidden(hide);
      // No question first: this undoes from the same menu. It still says what it did and did not do.
      if (hide) {
        pushNotification("success", withConsolePrefix(probe.host, title.titleName), {
          body: tr(
            "installed_hide_confirm_body",
            undefined,
            "Only its icon is hidden: it stays installed, keeps its saves, and you can still start it from here. Show it again from this menu. The PS5's home screen updates the next time you open and close any app.",
          ),
        });
      }
    } catch (e) {
      if (probe.isStale()) return;
      const raw = e instanceof Error ? e.message : String(e);
      setActionError({
        title: hide
          ? tr("installed_hide_failed", { name: title.titleName }, `Couldn't hide ${title.titleName}`)
          : tr("installed_show_failed", { name: title.titleName }, `Couldn't show ${title.titleName}`),
        detail: humanizePs5Error(raw),
      });
    } finally {
      setBusy(null);
    }
  };

  /** Set the game's own libraries (its fakelib folder) for its next start (#1064): used (the
   *  default), off for this game, or on for this game. */
  const setLibsChoice = async (choice: FakelibChoice) => {
    if (libs === undefined) return;
    const probe = guard.capture();
    setBusy("libs");
    setActionError(null);
    try {
      await setFakelibChoice(mgmtAddr(probe.host), title.titleId, choice);
      // "on" was the name of turning them back on (now the default), before there was a forced on.
      const kind = choice === "off" ? "game_libraries_off" : choice === "on" ? "game_libraries_forced_on" : "game_libraries_on";
      audit(kind, withConsolePrefix(probe.host, title.titleName), {
        context: title.titleId,
      });
      if (probe.isStale()) return;
      setLibs({ choice, crashed: false });
      pushNotification("success", withConsolePrefix(probe.host, title.titleName), {
        body:
          choice === "off"
            ? tr(
                "game_libs_off_done",
                undefined,
                "The PS5Upload helper will no longer put this game's own libraries (its fakelib folder) in place when it starts. This takes effect the next time the game starts. If the game no longer starts, turn them back on from this page.",
              )
            : choice === "on"
              ? tr(
                  "game_libs_forced_on_done",
                  undefined,
                  "The PS5Upload helper will always put this game's own libraries (its fakelib folder) in place when it starts, from the next time it starts.",
                )
              : tr(
                  "game_libs_on_done",
                  undefined,
                  "The PS5Upload helper will put this game's own libraries (its fakelib folder) in place again the next time it starts.",
                ),
      });
    } catch (e) {
      if (probe.isStale()) return;
      const raw = e instanceof Error ? e.message : String(e);
      setActionError({
        title: tr("game_libs_failed", { name: title.titleName }, `Couldn't change the game libraries setting for ${title.titleName}`),
        detail: humanizePs5Error(raw),
      });
    } finally {
      setBusy(null);
    }
  };

  /** Ask which setting the game's libraries should have, starting on the one they have now. */
  const pickLibs = async () => {
    if (libs === undefined) return;
    const picked = await choose({
      title: tr("game_libs_choose_title", { name: title.titleName }, `Game libraries for ${title.titleName}`),
      message: tr(
        "game_libs_hint",
        undefined,
        "This game has its own libraries (a fakelib folder, from a backport). The PS5Upload helper puts them in place of the system ones when the game starts. If the game crashes only while the helper runs, turn them off.",
      ),
      choices: gameLibsChoices(tr),
      initialChoice: libs.choice,
      confirmLabel: tr("game_libs_choose_save", undefined, "Save"),
    });
    if (picked === "default" || picked === "off" || picked === "on") await setLibsChoice(picked);
  };

  const fixPermissions = async () => {
    if (!title.source) return;
    const probe = guard.capture();
    setBusy("chmod");
    try {
      await fsChmod(transferAddr(probe.host), title.source, "0777", true);
      if (probe.isStale()) return;
      pushNotification("success", withConsolePrefix(probe.host, title.titleName), {
        body: tr(
          "installed_fix_permissions_done",
          undefined,
          "Permissions fixed: every file in this game's folder is now 0777. Press Play.",
        ),
      });
    } catch (e) {
      if (probe.isStale()) return;
      const raw = e instanceof Error ? e.message : String(e);
      pushNotification("error", withConsolePrefix(probe.host, title.titleName), {
        body: humanizePs5Error(raw),
      });
    } finally {
      setBusy(null);
    }
  };

  /** Suspend or resume the running game: find its app id, then ask. */
  const lifecycle = async (which: "suspend" | "resume") => {
    const addr = mgmtAddr(host);
    const label =
      which === "suspend"
        ? tr("running_apps_suspend", undefined, "Suspend")
        : tr("running_apps_resume", undefined, "Resume");
    setBusy(which);
    try {
      const { rows } = await readRunningApps(
        addr,
        () => appdbQuery(addr).then((r) => r.apps),
      );
      const row = rows.find((r) => r.title_id?.toUpperCase() === title.titleId.toUpperCase());
      if (!row) throw new Error(tr("game_ps5_not_running", undefined, "The PS5 does not list this game as running."));
      const ack = await (which === "suspend" ? appSuspend : appResume)(addr, row.app_id);
      if (!ack.ok) throw new Error(ack.err ?? "unknown error");
      pushNotification("info", withConsolePrefix(host, `${label}: ${title.titleName}`));
    } catch (e) {
      pushNotification("error", withConsolePrefix(host, `${label}: ${title.titleName}`), {
        body: humanizePs5Error(e instanceof Error ? e.message : String(e)),
      });
    } finally {
      setBusy(null);
    }
  };

  return (
    <Card>
      {dialog}
      {backportOpen && (
        <BackportPanel
          open
          host={host}
          title={title}
          sets={corpus.sets}
          corpusRoot={corpus.root}
          onCorpusChanged={() => void refreshCorpus()}
          scanTitles={scanTitles}
          scan={sdk}
          onClose={() => setBackportOpen(false)}
          onLaunch={() => onLaunch()}
        />
      )}
      <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-1" data-testid="game-on-this-ps5">
        <h2 className="flex items-center gap-3 text-[1.0625rem] font-semibold tracking-[-0.01em]">
          <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-[var(--color-accent-soft)] text-[var(--color-accent-bright)]">
            <Gamepad2 size={15} aria-hidden />
          </span>
          {tr("game_tab_on", { name: consoleName }, "On {name}")}
        </h2>
        <InstalledKindBadge title={title} kraken={krakenTitle} />
        {hidden && (
          <span
            className="inline-flex items-center gap-1 text-xs text-[var(--color-muted)]"
            title={tr(
              "installed_hidden_tooltip",
              undefined,
              "Hidden from the PS5 home screen. It is still installed; show it again from ⋯.",
            )}
          >
            <EyeOff size={11} aria-hidden />
            {tr("installed_hidden_badge", undefined, "Hidden")}
          </span>
        )}
      </div>
      {located && (
        <GameLocations places={located.places} unknown={located.unknown && allRead} volumes={drives.volumes} />
      )}
      {kind === "disc" && smp.absent && (
        <div className="mb-3">
          <SmpNeededWarning host={host} count={1} />
        </div>
      )}
      {!title.system && (
        <DisplacedInstallNotice found={installRead.displaced} name={title.titleName} />
      )}
      {actionError && (
        <div className="mb-3">
          <ErrorCard title={actionError.title} detail={actionError.detail} />
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {running && (
          <>
            <Button
              size="sm"
              variant="secondary"
              leftIcon={<Pause size={13} />}
              loading={busy === "suspend"}
              disabled={busy !== null}
              onClick={() => void lifecycle("suspend")}
            >
              {tr("running_apps_suspend", undefined, "Suspend")}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              leftIcon={<Play size={13} />}
              loading={busy === "resume"}
              disabled={busy !== null}
              onClick={() => void lifecycle("resume")}
            >
              {tr("running_apps_resume", undefined, "Resume")}
            </Button>
          </>
        )}
        {backportEligible && (
          <Button
            size="sm"
            variant="secondary"
            leftIcon={<Layers size={13} />}
            onClick={() => setBackportOpen(true)}
          >
            {tr("backport_action", undefined, "Backport")}
          </Button>
        )}
        {copyItems.map((it) => (
          <Button
            key={it.label}
            size="sm"
            variant="secondary"
            leftIcon={it.icon}
            title={it.title}
            onClick={it.onSelect}
          >
            {it.label}
          </Button>
        ))}
        {dumpable && (
          <Button
            size="sm"
            variant="secondary"
            leftIcon={<HardDriveDownload size={13} />}
            aria-expanded={dumpOpen}
            disabled={dumping}
            title={tr(
              "dump_this_game_hint",
              undefined,
              "Copy this game's files to a USB drive or the console, as a plain copy or with its executables decrypted.",
            )}
            onClick={() => setDumpOpen((o) => !o)}
            data-testid="dump-this-game"
          >
            {tr("dump_this_game", undefined, "Dump this game")}
          </Button>
        )}
        {hidden !== undefined && !title.system && (
          <Button
            size="sm"
            variant="ghost"
            leftIcon={hidden ? <Eye size={13} /> : <EyeOff size={13} />}
            loading={busy === "hide"}
            disabled={busy !== null}
            onClick={() => void toggleHidden()}
          >
            {hidden
              ? tr("installed_show_on_home", undefined, "Show on home screen")
              : tr("installed_hide_from_home", undefined, "Hide from home screen")}
          </Button>
        )}
        {libs !== undefined && (
          <Button
            size="sm"
            variant="ghost"
            leftIcon={<LibraryBig size={13} />}
            loading={busy === "libs" && !libs.crashed}
            disabled={busy !== null}
            title={tr(
              "game_libs_hint",
              undefined,
              "This game has its own libraries (a fakelib folder, from a backport). The PS5Upload helper puts them in place of the system ones when the game starts. If the game crashes only while the helper runs, turn them off.",
            )}
            onClick={() => void pickLibs()}
            data-testid="game-libs-toggle"
          >
            {gameLibsLabel(libs.choice, tr)}
          </Button>
        )}
        {ownLibs && (
          <Button
            size="sm"
            variant="ghost"
            leftIcon={<FilePlus2 size={13} />}
            aria-expanded={ownLibsOpen}
            onClick={() => setOwnLibsOpen((o) => !o)}
            data-testid="own-libraries-open"
          >
            {tr("own_libs_add", undefined, "Add a system library…")}
          </Button>
        )}
        {title.source && (
          <Button
            size="sm"
            variant="ghost"
            leftIcon={<ShieldCheck size={13} />}
            loading={busy === "chmod"}
            disabled={busy !== null}
            title={tr(
              "installed_fix_permissions",
              undefined,
              "Fix permissions: make this game's folder readable and runnable by the PS5 (chmod 777)",
            )}
            onClick={() => void fixPermissions()}
          >
            {tr("installed_fix_permissions_short", undefined, "Fix permissions")}
          </Button>
        )}
        <Button
          size="sm"
          variant="danger"
          leftIcon={<Trash2 size={13} />}
          loading={busy === "uninstall"}
          // Until the mounter check answers, a Kraken-mounted title reads as installed, and a
          // plain unregister would be the wrong uninstall for it. Not while the game runs: its
          // files are in use (the drive rows' Delete says the same).
          disabled={busy !== null || smp.status === "checking" || running}
          title={running ? tr("library_close_game_first", undefined, "This game is running. Close it first.") : undefined}
          onClick={() => void uninstall()}
        >
          {tr("installed_uninstall", undefined, "Uninstall")}
        </Button>
      </div>
      {libs?.crashed && (
        <GameLibsCrashHint
          busy={busy === "libs"}
          disabled={busy !== null}
          onTurnOff={() => void setLibsChoice("off")}
        />
      )}
      {/* What was added is listed without a press; only a game with libraries can have any. */}
      {ownLibs && (ownLibsOpen || (libs !== undefined && !!title.source)) && (
        <OwnLibrariesPanel
          key={`${host}|${title.titleId}`}
          host={host}
          titleId={title.titleId}
          name={title.titleName}
          open={ownLibsOpen}
          running={running}
          note={ownLibsNote}
          onAdded={() => setLibs((now) => now ?? { choice: "default", crashed: false })}
        />
      )}
      {sdk.truncated && !sdkRow && title.source && (
        <p className="mt-2 text-xs text-[var(--color-muted)]">
          {tr(
            "sdk_scan_truncated_note",
            undefined,
            "This PS5 has more games than the app can check at once, so it couldn't tell whether this game needs backporting.",
          )}
        </p>
      )}
      {dumpable && (
        <DumpThisGame
          host={host}
          title={title}
          open={dumpOpen && !dumping}
          onStarted={() => setDumpOpen(false)}
        />
      )}
    </Card>
  );
}
