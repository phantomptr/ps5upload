// Taking copies away: preview (the engine checks every path is a copy it knows, unchanged and not
// in use), confirm, apply. A copy on this computer goes to the Trash (or for good where there is
// none and the user allowed it); one on a saved server is always deleted for good, and the
// question says so. The engine rescans afterwards; reloading follows that scan.

import { collection, CollectionApiError, type TrashPreview, type TrashProblem } from "../../api/collection";
import type { ConfirmOptions } from "../../components/ConfirmDialog";
import { formatCollectionBytes } from "../../lib/collectionView";
import { loadCollection } from "../../state/collection";
import { copyInUse } from "../../state/copyActivity";
import type { Translator } from "../../state/lang";
import { pushNotification } from "../../state/notifications";
import { humanizeCaught } from "../../lib/humanizeError";
import { isRemotePath } from "../../lib/remotePath";

const baseName = (path: string) => path.split(/[\\/]/).pop() || path;

/** Why a copy stayed, in plain words with what to do. `raw` is the system's own sentence, for a
 *  reason the app has no words for. */
export function reasonText(
  tr: Translator,
  code: string | undefined,
  o: { name: string; server?: string | null; remote: boolean; raw: string },
): string {
  const server = o.server || tr("collection.remove_the_server", undefined, "The server");
  switch (code) {
    case "read_only":
      return o.remote
        ? tr(
            "collection.remove_read_only_server",
            { server },
            "{server} doesn't let PS5Upload change files in this folder. Let the user you signed in with delete files there, or delete the copy on the server itself.",
          )
        : tr(
            "collection.remove_read_only_local",
            undefined,
            "PS5Upload can't change files in this folder: it is read-only here. In Docker, take “:ro” off that folder's line; otherwise check the folder's permissions. Then try again.",
          );
    case "in_use":
      return tr(
        "collection.remove_in_use",
        { name: o.name },
        "{name} is in use: it is being sent, installed, shared, converted or checked, or it waits in the queue. Let that finish, or stop it, then try again.",
      );
    case "offline":
      return tr(
        "collection.remove_offline",
        { server },
        "{server} stopped answering. Check that it is on and reachable, then try again.",
      );
    case "changed":
    case "gone":
      return tr(
        "collection.trash_changed",
        undefined,
        "A copy changed since the last scan. Scan again, then try again.",
      );
    case "holds_root":
    case "holds_others":
      return tr(
        "collection.remove_holds_others",
        { name: o.name },
        "{name} also holds another copy or folder of your Collection, so it was left alone. Move that out first, then try again.",
      );
    case "has_links":
      return tr(
        "collection.remove_has_links",
        { name: o.name },
        "{name} holds a link to another folder, so it was left alone. Delete it where it is stored.",
      );
    default:
      return humanizeCaught(o.raw);
  }
}

/** One copy that stayed, or went only in part: why, and which files are still there. */
export function problemText(tr: Translator, p: TrashProblem): string {
  const why = reasonText(tr, p.code, {
    name: p.name,
    server: p.server,
    remote: isRemotePath(p.path),
    raw: p.error,
  });
  if (p.removed_count === 0) return `${p.name}: ${why}`;
  const some = p.left.slice(0, 5).map(baseName).join(", ");
  return `${p.name}: ${why} ${tr(
    "collection.remove_partly",
    {
      done: p.removed_count,
      total: p.removed_count + p.left_count,
      files: p.left_count > 5 ? `${some}…` : some,
    },
    "{done} of {total} files were already deleted. Still there: {files}",
  )}`;
}

/** The question before anything goes: what, how big, from where, and whether it can come back. */
export function removalQuestion(tr: Translator, preview: TrashPreview): ConfirmOptions {
  const { items } = preview;
  const n = items.length;
  const size = formatCollectionBytes(preview.total_bytes);
  const servers = [...new Set(items.map((i) => i.server).filter((s): s is string => !!s))].join(", ");
  // An engine from before copies on servers could go gives the items no mode of their own.
  const forGood = items.some((i) => (i.mode ?? preview.mode) === "delete");
  const allOnServers = items.every((i) => !!i.server);
  const toTrash = items.some((i) => (i.mode ?? preview.mode) === "trash");
  // A split package or a `.rar` set is one copy of several files: all of them go.
  const notes = [
    items.some((i) => i.folder)
      ? tr("collection.delete_folder_note", undefined, "The whole game folder goes, with everything in it.")
      : null,
    items.some((i) => (i.parts?.length ?? 0) > 0)
      ? tr("collection.trash_parts_note", undefined, "Every file of a split copy goes with it.")
      : null,
  ].filter(Boolean);
  const body = !forGood
    ? tr(
        "collection.trash_body",
        { size },
        "{size} in total. They can be put back from the Trash until it is emptied.",
      )
    : allOnServers
      ? tr(
          "collection.delete_server_body",
          { size, server: servers },
          "{size} on {server}. A server has no Trash: the files are deleted there and can't be brought back.",
        )
      : servers && toTrash
        ? tr(
            "collection.delete_mixed_body",
            { size, server: servers },
            "{size} in total. What is on {server} is deleted for good and can't be brought back. The rest goes to the Trash.",
          )
        : tr(
            "collection.delete_body",
            { size },
            "{size} in total. This engine has no Trash: the files are deleted and cannot be brought back.",
          );
  return {
    title: forGood
      ? n === 1
        ? tr("collection.delete_one_title", { name: items[0].name }, "Delete “{name}” for good?")
        : tr("collection.delete_n_title", { n }, "Delete {n} copies for good?")
      : n === 1
        ? tr("collection.trash_one_title", { name: items[0].name }, "Move “{name}” to the Trash?")
        : tr("collection.trash_n_title", { n }, "Move {n} copies to the Trash?"),
    message: [body, ...notes].join(" "),
    // Which ones, when the title can't name them.
    details: n > 1 ? items.map((i) => (i.server ? `${i.name} (${i.server})` : i.name)) : undefined,
    confirmLabel: forGood
      ? tr("collection.delete_go", undefined, "Delete for good")
      : tr("collection.trash_go", undefined, "Move to Trash"),
    destructive: true,
  };
}

/** What stayed and why, for the page the question was asked on; null when there is nothing to say. */
export interface RemovalTrouble {
  title: string;
  detail?: string;
}

/** `onStart` hears that the user said yes and the files are going now. */
export async function trashCopies(
  paths: string[],
  confirm: (o: ConfirmOptions) => Promise<boolean>,
  tr: Translator,
  onStart?: () => void,
): Promise<RemovalTrouble | null> {
  const trouble = (title: string, detail?: string): RemovalTrouble => {
    pushNotification("error", title, detail ? { body: detail } : undefined);
    return { title, detail };
  };
  // This window's own queue and conversions, which the engine may not have started yet.
  const usedHere = () => {
    const path = paths.find(copyInUse);
    return path ? reasonText(tr, "in_use", { name: baseName(path), remote: false, raw: "" }) : null;
  };
  const used = usedHere();
  if (used) return trouble(used);
  let preview;
  try {
    preview = await collection.trashPreview(paths);
  } catch (e) {
    return trouble(
      e instanceof CollectionApiError && e.code
        ? reasonText(tr, e.code, {
            name: e.copy ?? baseName(paths[0]),
            remote: paths.some(isRemotePath),
            raw: e.message,
          })
        : humanizeCaught(e),
    );
  }
  if (!preview.available) {
    return trouble(
      tr(
        "collection.trash_unavailable_v2",
        undefined,
        "This engine has no Trash. To delete copies from here, turn on “Allow deleting copies for good” in Collection → Folders.",
      ),
    );
  }
  const forGood = preview.mode === "delete";
  if (!(await confirm(removalQuestion(tr, preview)))) return null;
  const usedNow = usedHere();
  if (usedNow) return trouble(usedNow);
  onStart?.();
  let left: RemovalTrouble | null = null;
  try {
    const r = await collection.trashApply(preview.token);
    if (r.failed.length > 0) {
      left = trouble(
        forGood
          ? tr("collection.delete_failed", { n: r.failed.length }, "{n} could not be deleted")
          : tr("collection.trash_failed", { n: r.failed.length }, "{n} could not be moved to the Trash"),
        (r.problems?.length ? r.problems.map((p) => problemText(tr, p)) : r.failed).join("\n"),
      );
    }
    if (r.moved.length > 0) {
      pushNotification(
        "info",
        forGood
          ? tr("collection.delete_done", { n: r.moved.length }, "Deleted {n} for good")
          : tr("collection.trash_done", { n: r.moved.length }, "Moved {n} to the Trash"),
      );
    }
  } catch (e) {
    left = trouble(humanizeCaught(e));
  }
  await loadCollection();
  return left;
}
