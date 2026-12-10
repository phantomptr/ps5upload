/**
 * Keeps only the newest of overlapping async requests: `begin()` before each, and on its answer
 * `isCurrent(token)`; an older answer that lands after a newer request started is dropped, so a
 * slow check of game A can never overwrite the check of game B chosen after it.
 */
export function createLatest() {
  let current = 0;
  return {
    begin: (): number => ++current,
    isCurrent: (token: number): boolean => token === current,
    /** Make every request in flight stale (e.g. the source was cleared). */
    invalidate: (): void => {
      current += 1;
    },
  };
}

export type Latest = ReturnType<typeof createLatest>;

/**
 * Runs `work` as the newest request of `latest` and gives its outcome, or "stale" when a newer
 * request began (or all were invalidated) before it settled, whether it then succeeded or failed.
 * A caller applies only a current outcome: "Load more" of one folder answered after another
 * folder was opened must change nothing.
 */
export async function settleLatest<T>(
  latest: Latest,
  work: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; error: unknown } | "stale"> {
  const token = latest.begin();
  try {
    const value = await work();
    return latest.isCurrent(token) ? { ok: true, value } : "stale";
  } catch (error) {
    return latest.isCurrent(token) ? { ok: false, error } : "stale";
  }
}
