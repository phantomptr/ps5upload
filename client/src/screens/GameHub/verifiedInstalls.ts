import type { QueueItem } from "../../state/uploadQueue";
import { installKey } from "../../state/uploadQueue";
import { hostOf } from "../../lib/addr";
import { compareVersions } from "../../lib/versionNumbers";
import { type FoundPackage, sourceRequest } from "./addonSources";
import { addonLabel, type InstalledAddon } from "./installedAddons";

/**
 * Install keys of this console's installs that ended confirmed on the console after `since`
 * (ms). The engine checks the console itself at the end of an install (the package's files, or
 * the add-on's metadata folder), so a row can say Installed from that check at once instead of
 * waiting for its own read of the console. An install the engine could not confirm
 * (`unverified`) or that failed does not count. Installs that ended before `since` are already
 * in what the tab read.
 */
export function verifiedInstallKeys(
  items: readonly QueueItem[],
  host: string,
  since: number,
): Set<string> {
  const h = hostOf(host);
  const out = new Set<string>();
  for (const it of items) {
    if (it.sourceKind !== "install" || !it.install) continue;
    if (hostOf(it.addr) !== h || it.status !== "done") continue;
    if (it.installPhase !== "done" && it.installPhase !== "warn") continue;
    if ((it.completedAt ?? 0) < since) continue;
    out.add(installKey(it.install));
  }
  return out;
}

/** The add-ons the console has: those it was read to have, plus each add-on whose package was
 *  just installed and confirmed (`verified`) and is not in that read yet. */
export function withVerifiedAddons(
  installed: InstalledAddon[],
  found: FoundPackage[],
  verified: ReadonlySet<string>,
): InstalledAddon[] {
  if (verified.size === 0) return installed;
  const have = new Set(installed.map((a) => a.label.toUpperCase()));
  const out = [...installed];
  for (const f of found) {
    if (f.kind !== "dlc" || !verified.has(installKey(sourceRequest(f.source))))
      continue;
    const label = addonLabel(f.contentId);
    if (!label || have.has(label.toUpperCase())) continue;
    have.add(label.toUpperCase());
    out.push({
      label,
      name: f.title.trim() || label,
      contentId: f.contentId,
      size: f.source.size ?? 0,
      path: "",
      drive: "",
    });
  }
  return out;
}

/** The update version the console has: the one it reported, or a newer update that was just
 *  installed and confirmed. */
export function versionWithVerified(
  consoleVersion: string | null,
  found: FoundPackage[],
  verified: ReadonlySet<string>,
): string | null {
  let v = consoleVersion;
  for (const f of found) {
    if (f.kind !== "patch" || !f.source.version) continue;
    if (!verified.has(installKey(sourceRequest(f.source)))) continue;
    if (!v || compareVersions(f.source.version, v) > 0) v = f.source.version;
  }
  return v;
}
