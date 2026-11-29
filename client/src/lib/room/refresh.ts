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

/** After the first try that got no list at all the next one comes soon ("trying again in a
 *  moment" is true); the ones after it wait as any failed refresh does. */
export const RETRY_SOON_MS = 20_000;
/** The soonest a try follows a failed one when the page is looked at again or the device is back
 *  online: a phone that was put away mid-ask asks again at once, a flapping network makes no burst. */
export const RETRY_KICK_MS = 2_000;

/**
 * The wait before the next try while the list shows "can't reach" in place of rooms. `kicked`:
 * the page just came back to the front, or the browser said it is online again. Never sooner
 * than the rooms service asked for (`retryMs`, its Retry-After).
 */
export function missRetryDelayMs(fails: number, kicked = false, retryMs = 0): number {
  const own = kicked ? RETRY_KICK_MS : fails <= 1 ? RETRY_SOON_MS : refreshDelayMs(fails - 1);
  return Math.max(own, retryMs > 0 ? retryMs : 0);
}

/** Whole minutes since the list was read (0: "just now"). */
export function minutesSince(readAt: number, now: number): number {
  return Math.max(0, Math.floor((now - readAt) / 60_000));
}
