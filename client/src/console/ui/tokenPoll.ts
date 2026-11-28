import { onTokenExpired } from "../api";
import { pollWhileVisible, type VisibilityDoc } from "./visiblePoll";

/**
 * pollWhileVisible that ends for good once the token is gone (a 401: the helper restarted, or the
 * token ran out). Every read after that would 401 again, and each 401 tells the whole page "the
 * token expired" once more, until the page reloads (the banner says so). Returns the stop function.
 */
export function pollWhileSignedIn(fn: () => unknown, ms: number, doc?: VisibilityDoc): () => void {
  const stop = doc ? pollWhileVisible(fn, ms, doc) : pollWhileVisible(fn, ms);
  const off = onTokenExpired(stop);
  return () => {
    off();
    stop();
  };
}
