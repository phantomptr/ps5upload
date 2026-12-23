// What the PS5 already has of a picked package, and how much room it needs (state/pkgChecks).

import type { Volume } from "../../api/ps5";
import { formatBytes } from "../../lib/format";
import { driveList, installDrives, installNeedBytes, shortInstallDrives, spaceNeedsAsking } from "../../lib/installSpace";
import { installedText } from "../../lib/packageChecks";
import { Button } from "../../components";
import type { ReachState } from "../../state/installWay";
import { useTr } from "../../state/lang";
import type { PkgFacts } from "../../state/pkgChecks";
import { NetworkFixActions } from "../InstallPackage/NetworkFixActions";

export function PkgFactLine({ facts }: { facts: PkgFacts | null }) {
  const tr = useTr();
  if (!facts) return null;
  return (
    <div
      data-testid="pkg-fact"
      className={`text-xs ${facts.verdict === "ok" ? "text-[var(--color-muted)]" : "text-[var(--color-warn)]"}`}
    >
      {installedText(tr, facts)}
    </div>
  );
}

/** About how much room the packages need, and whether any drive has it. */
export function PkgRoomLine({ bytes, volumes }: { bytes: number; volumes: readonly Volume[] | null }) {
  const tr = useTr();
  if (!(bytes > 0)) return null;
  const drives = installDrives(volumes ?? []);
  const need = formatBytes(installNeedBytes(bytes));
  const short = drives.length > 0 && spaceNeedsAsking(drives, bytes);
  return (
    <div
      data-testid="pkg-room"
      className={`text-xs ${short ? "text-[var(--color-warn)]" : "text-[var(--color-muted)]"}`}
    >
      {short
        ? tr(
            "pkg_room_short",
            { need, drives: driveList(shortInstallDrives(drives, bytes)) },
            "Needs about {need} free to install. The PS5 has less: {drives}.",
          )
        : tr("pkg_room_needed", { need }, "Needs about {need} free to install.")}
    </div>
  );
}

/** Install will copy the package to the PS5 first, because the PS5 can't connect to this computer:
 *  why, the network fix where there is one, and Check again after it. */
export function InstallWayNote({ reach, checking, checkAgain }: ReachState) {
  const tr = useTr();
  if (!reach?.blocked) return null;
  return (
    <div
      data-testid="install-way-upload"
      className="rounded-[var(--radius-field)] bg-[var(--color-warn)]/10 p-3 text-xs text-[var(--color-warn)]"
    >
      <p>
        {tr(
          "pkg_way_upload",
          undefined,
          "The PS5 can't connect to this computer, so Install copies the package to the PS5 first and then installs it. Most often this computer's firewall is in the way.",
        )}
      </p>
      {reach.reach?.detail && <p className="mt-1">{reach.reach.detail}</p>}
      <NetworkFixActions diag={reach.netDiag} />
      <Button className="mt-1.5" size="sm" variant="secondary" loading={checking} onClick={checkAgain}>
        {tr("pkg_way_check_again", undefined, "Check again")}
      </Button>
    </div>
  );
}
