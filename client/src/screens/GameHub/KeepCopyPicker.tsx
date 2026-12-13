import { useEffect, useState } from "react";
import { Trash2 } from "lucide-react";

import type { CollectionLocation } from "../../api/collection";
import { Button, Modal } from "../../components";
import { formatCollectionBytes, locationKind } from "../../lib/collectionView";
import { displayPath, isRemotePath } from "../../lib/remotePath";
import { useCollectionStore } from "../../state/collection";
import { useConnectionsStore } from "../../state/connections";
import { useTr } from "../../state/lang";

/** The copies that go when `picked[i]` stays of `sets[i]`: every other copy of each set. */
export function othersOf(
  sets: CollectionLocation[][],
  picked: (CollectionLocation | null)[],
): CollectionLocation[] {
  return sets.flatMap((set, i) => set.filter((l) => l !== picked[i]));
}

/**
 * Duplicate cleanup when the copies are not known to be the same (#1096): the user picks the copy
 * of each release to keep; nothing is picked at first. The others go to the Trash.
 */
export function KeepCopyPicker({
  title,
  sets,
  onClose,
  onTrash,
}: {
  title: string;
  /** Each release with more than one copy. */
  sets: CollectionLocation[][];
  onClose: () => void;
  onTrash: (paths: string[]) => void;
}) {
  const tr = useTr();
  const [picked, setPicked] = useState<(CollectionLocation | null)[]>(() =>
    sets.map(() => null),
  );
  const ready = picked.every((l) => l != null);
  const others = ready ? othersOf(sets, picked) : [];
  const bytes = others.reduce((n, l) => n + l.size_bytes, 0);
  const nameOf = useConnectionsStore((s) => s.nameOf);
  const { loaded, load } = useConnectionsStore.getState();
  useEffect(() => {
    if (!loaded) void load();
  }, [loaded, load]);
  const noTrash = useCollectionStore((s) => s.settings?.trash_available === false);
  const onServer = (l: CollectionLocation) => isRemotePath(l.absolute_path);
  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      title={tr(
        "collection.pick_title",
        { name: title },
        "Which copy of {name} do you want to keep?",
      )}
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <Button size="sm" variant="secondary" onClick={onClose}>
            {tr("cancel", undefined, "Cancel")}
          </Button>
          <Button
            size="sm"
            variant="danger"
            leftIcon={<Trash2 size={13} />}
            disabled={!ready}
            data-testid="keep-copy-go"
            onClick={() => {
              onClose();
              onTrash(others.map((l) => l.absolute_path));
            }}
          >
            {ready && (noTrash || others.some(onServer))
              ? tr(
                  "collection.pick_go_delete",
                  { size: formatCollectionBytes(bytes) },
                  "Delete the others, free {size}",
                )
              : ready
              ? tr(
                  "collection.pick_go",
                  { size: formatCollectionBytes(bytes) },
                  "Move the others to the Trash, free {size}",
                )
              : tr("collection.pick_none", undefined, "Pick a copy to keep")}
          </Button>
        </div>
      }
    >
      <p className="mb-3 text-sm text-[var(--color-muted)]">
        {tr(
          "collection.pick_note",
          undefined,
          "PS5Upload keeps one copy by itself only when the copies are exactly the same. Pick the one to keep; the others go to the Trash. Updates and DLC stay.",
        )}
{" "}
        {sets.flat().some(onServer) &&
          tr(
            "collection.pick_server_note",
            undefined,
            "A copy on a server is deleted for good: a server has no Trash.",
          )}
      </p>
      {sets.map((set, i) => (
        <ul
          key={i}
          role="radiogroup"
          className="mb-3 flex flex-col gap-1.5"
          data-testid="keep-copy-list"
        >
          {set.map((l) => (
            <li key={`${l.root}|${l.path}`}>
              <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-[var(--color-border)] p-2.5 text-sm hover:bg-[var(--color-surface-2)]">
                <input
                  type="radio"
                  name={`keep-copy-${i}`}
                  className="mt-1"
                  checked={picked[i] === l}
                  onChange={() =>
                    setPicked(picked.map((x, k) => (k === i ? l : x)))
                  }
                />
                <span className="flex min-w-0 flex-col">
                  <span className="font-medium text-[var(--color-text)]">
                    {locationKind(l.type)} · {formatCollectionBytes(l.size_bytes)}
                  </span>
                  <span
                    className="break-all text-xs text-[var(--color-muted)]"
                    dir="auto"
                  >
                    {displayPath(l.absolute_path, nameOf)}
                  </span>
                </span>
              </label>
            </li>
          ))}
        </ul>
      ))}
    </Modal>
  );
}
