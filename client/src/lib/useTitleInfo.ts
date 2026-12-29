import { useEffect, useState, useSyncExternalStore, type RefObject } from "react";

import {
  fetchTitleInfo,
  onTitleLookupRound,
  rankOnScreen,
  titleLookupRound,
  type TitleInfo,
} from "./titleDetails";

/**
 * Resolve a title id to its display name + cover art (best-effort).
 *
 * Wraps {@link fetchTitleInfo} — which is cache-first and only scrapes the
 * upstream on a miss — in a hook with AbortController cleanup, so screens can
 * show "Saros (PPSA07631)" instead of a bare id and fall back to a CDN cover
 * for games the console has no local art for. Returns null until resolved (or
 * permanently, for ids with no upstream); callers should fall back to the raw
 * id in that case. A title that could not be fetched is asked for again once
 * the internet may be back.
 *
 * `shownIn`: the element that shows it, for a row of a long list: the rows on
 * the screen get their names first.
 */
export function useTitleInfo(
  titleId: string | null | undefined,
  shownIn?: RefObject<Element | null>,
): TitleInfo | null {
  const [found, setFound] = useState<{ titleId: string; info: TitleInfo | null } | null>(null);
  const round = useSyncExternalStore(onTitleLookupRound, titleLookupRound, titleLookupRound);
  useEffect(() => {
    if (!titleId) return;
    const controller = new AbortController();
    void fetchTitleInfo(titleId, controller.signal, { rank: () => rankOnScreen(shownIn?.current) })
      .then((info) => {
        if (!controller.signal.aborted) setFound({ titleId, info });
      })
      .catch(() => {
        // Best-effort: a failed lookup just leaves the bare id showing.
      });
    return () => controller.abort();
  }, [titleId, round, shownIn]);
  return found && found.titleId === titleId ? found.info : null;
}
