// The Rooms list's own refresh (RoomsBrowserCore): how often it asks again while it is on show,
// and what "Updated … ago" counts. The hub's list is cached there, so asking sooner than this
// gives the same answer; a page that can't reach it asks less and less often.

/** Between two quiet refreshes while the list is on show. */
export const REFRESH_EVERY_MS = 60_000;
/** The soonest a refresh follows the last one when the page is looked at again. */
export const REFRESH_BACK_MS = 30_000;
/** The longest wait after tries that failed. */
export const REFRESH_MAX_MS = 5 * 60_000;

/** The wait before the next quiet refresh: doubled for each try in a row that failed. */
export function refreshDelayMs(fails: number, back = false): number {
  if (fails <= 0) return back ? REFRESH_BACK_MS : REFRESH_EVERY_MS;
  return Math.min(REFRESH_MAX_MS, REFRESH_EVERY_MS * 2 ** Math.min(fails, 8));
}

/** Whole minutes since the list was read (0: "just now"). */
export function minutesSince(readAt: number, now: number): number {
  return Math.max(0, Math.floor((now - readAt) / 60_000));
}
