// Deleting a package file on one of the PS5's drives: the file only, never what is installed
// from it. Used by a game's Add-ons / Updates tabs and by the list of packages found on drives.

import { fsDelete } from "../../api/ps5";
import type { ConfirmOptions } from "../../components/ConfirmDialog";
import { transferAddr } from "../../lib/addr";
import { formatBytes } from "../../lib/format";
import { humanizeCaught } from "../../lib/humanizeError";
import { audit } from "../../state/auditLog";
import type { Translator } from "../../state/lang";
import { pushNotification } from "../../state/notifications";
import { withConsolePrefix } from "../../state/roster";

/** Asks, then deletes. Resolves to whether the file is gone. */
export async function deletePackageFile(
  host: string,
  pkg: { path: string; size: number; drive: string },
  confirm: (o: ConfirmOptions) => Promise<boolean>,
  tr: Translator,
): Promise<boolean> {
  const name = pkg.path.split("/").pop() || pkg.path;
  const ok = await confirm({
    title: tr("collection.delete_one_title", { name }, "Delete “{name}” for good?"),
    message: tr(
      "game_pkgs_delete_file_body",
      { size: formatBytes(pkg.size), drive: pkg.drive },
      "{size} on the PS5's {drive}. The file can't be brought back. What you installed from it stays installed.",
    ),
    confirmLabel: tr("collection.delete_go", undefined, "Delete for good"),
    destructive: true,
  });
  if (!ok) return false;
  try {
    await fsDelete(transferAddr(host), pkg.path);
    audit("fs_delete", withConsolePrefix(host, pkg.path));
    pushNotification(
      "info",
      withConsolePrefix(host, tr("collection.delete_done", { n: 1 }, "Deleted {n} for good")),
      { body: pkg.path },
    );
    return true;
  } catch (e) {
    pushNotification(
      "error",
      withConsolePrefix(host, tr("collection.delete_failed", { n: 1 }, "{n} could not be deleted")),
      { body: `${name}: ${humanizeCaught(e)}` },
    );
    return false;
  }
}
