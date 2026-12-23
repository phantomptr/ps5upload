import { useEffect, useMemo } from "react";

import { gameOfWork } from "../lib/gameOfWork";
import { collectionGames, loadCollection, useCollectionStore } from "../state/collection";
import type { Task } from "../state/tasks";

/** The Collection's game a job is about, when it has a picture to show. */
export function useWorkGame(task: Pick<Task, "label" | "detail" | "payload"> | null) {
  const library = useCollectionStore((s) => s.library);
  useEffect(() => {
    if (!useCollectionStore.getState().library) void loadCollection();
  }, []);
  const games = useMemo(
    () => collectionGames(library).filter((g) => g.local_cover || g.cover_url),
    [library],
  );
  const label = task?.label;
  const detail = task?.detail;
  // Only the texts: a job's progress changes many times a second, its game never does.
  return useMemo(() => (label || detail ? gameOfWork([label, detail], games) : null), [label, detail, games]);
}
