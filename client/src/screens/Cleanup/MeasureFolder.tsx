import { useCallback, useEffect, useRef, useState } from "react";
import { Ruler, Square } from "lucide-react";

import { folderSizesApi, type MeasureQueue } from "../../api/folderSizes";
import { Button, Spinner } from "../../components";
import { useTr } from "../../state/lang";
import { useFolderSizes, useFolderSizesStore } from "../../state/folderSizes";

function inQueue(q: MeasureQueue | undefined, path: string): boolean {
  return !!q && (q.running?.path === path || q.queued.some((i) => i.path === path));
}

/** Measure one game's folder, only when asked; `onKnown` once its size is there. */
export function MeasureFolder({
  addr,
  path,
  name,
  onKnown,
}: {
  addr: string;
  path: string;
  /** The game, for screen readers: a list can hold several of these buttons. */
  name: string;
  onKnown: () => void;
}) {
  const tr = useTr();
  const cut = path.lastIndexOf("/");
  const parent = path.slice(0, cut) || "/";
  const [asked, setAsked] = useState(false);
  const [failed, setFailed] = useState(false);
  // Nothing is asked of the PS5 or polled until the button is pressed.
  // (No listing is fetched along with it: its older queue, answered late, would look like the end.)
  const { queue } = useFolderSizes(asked ? addr : null, parent, null);
  const measuring = asked && inQueue(queue, path);

  const stopped = useRef(false);
  /** The queue let go of the folder: its size is there now, or it could not be measured. */
  const finish = useCallback(
    async (live: () => boolean) => {
      const now = await folderSizesApi.get(addr, parent).catch(() => null);
      if (!live()) return;
      // Still in it: a look at the queue from before this folder was added came in late.
      if (inQueue(now?.queue, path)) return void useFolderSizesStore.getState().load(addr, parent);
      const got = now?.children[path.slice(cut + 1)];
      setAsked(false);
      if (got) onKnown();
      else setFailed(!stopped.current);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [addr, parent, path],
  );

  useEffect(() => {
    if (!asked) return;
    let live = true;
    const store = useFolderSizesStore.getState();
    store.measure(addr, [path]).then(
      () => {
        const q = useFolderSizesStore.getState().queues[addr];
        // Over before the answer came: nothing left to wait for.
        if (live && !inQueue(q, path)) void finish(() => live);
      },
      () => {
        if (!live) return;
        setAsked(false);
        setFailed(true);
      },
    );
    return () => {
      live = false;
    };
  }, [asked, addr, path, finish]);

  const was = useRef(false);
  useEffect(() => {
    const ended = was.current && !measuring;
    was.current = measuring;
    if (!ended) return;
    let live = true;
    void finish(() => live);
    return () => {
      live = false;
    };
  }, [measuring, finish]);

  if (asked)
    return (
      <span className="inline-flex items-center gap-2 text-xs text-[var(--color-muted)]" role="status">
        <Spinner size={12} />
        {tr("fs_size_measuring", undefined, "Measuring…")}
        <Button
          variant="ghost"
          size="sm"
          leftIcon={<Square size={10} />}
          onClick={() => {
            stopped.current = true;
            void useFolderSizesStore.getState().cancel(addr, [path]).catch(() => {});
          }}
        >
          {tr("fs_measure_stop", undefined, "Stop measuring")}
        </Button>
      </span>
    );
  return (
    <span className="inline-flex flex-wrap items-center gap-2 text-xs">
      <Button
        variant="secondary"
        size="sm"
        leftIcon={<Ruler size={12} />}
        aria-label={`${tr("fs_measure_size", undefined, "Measure size")}: ${name}`}
        onClick={() => {
          stopped.current = false;
          setFailed(false);
          setAsked(true);
        }}
        data-testid="measure-game"
      >
        {tr("fs_measure_size", undefined, "Measure size")}
      </Button>
      {failed && (
        <span role="alert" className="text-[var(--color-bad)]">
          {tr("fs_measure_failed", undefined, "Could not measure the folder size")}
        </span>
      )}
    </span>
  );
}
