// What the PS5 already has of a picked package, and how much room it needs (state/pkgChecks).

import type { Volume } from "../../api/ps5";
import { formatBytes } from "../../lib/format";
import { driveList, installDrives, installNeedBytes, shortInstallDrives, spaceNeedsAsking } from "../../lib/installSpace";
import { installedText } from "../../lib/packageChecks";
import { useTr } from "../../state/lang";
import type { PkgFacts } from "../../state/pkgChecks";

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
