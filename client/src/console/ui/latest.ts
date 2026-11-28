/**
 * Keeps answers in the order their requests started. A poll's read can still be on its way when a
 * button makes the page read again (after Cancel, Clear, a switch); the older answer then arrives
 * last and would put the old state back on screen. Number each request with `start()` as it goes
 * out and show its answer only when `take(n)` says so: an answer to a request that started before
 * one already shown is dropped.
 */
export interface Latest {
  start(): number;
  take(n: number): boolean;
}

export function latestOnly(): Latest {
  let started = 0;
  let shown = 0;
  return {
    start: () => ++started,
    take: (n) => {
      if (n < shown) return false;
      shown = n;
      return true;
    },
  };
}
