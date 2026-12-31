// The archive passwords a person saved (`/api/archive-passwords`, engine archive_passwords.rs).
// The engine keeps them, sealed, on its own computer and tries them itself before it asks for
// one (#1436). No answer has a password: each is shown by its length and, when it is long
// enough, its last character.

import { ENGINE_TIMEOUT_MS, engineFetch } from "../lib/engineFetch";
import { getEngineUrl } from "../state/engine";

export interface SavedArchivePassword {
  id: string;
  /** In characters. */
  length: number;
  /** Its last character; left out of a short one. */
  ends_with?: string;
  added_at_ms: number;
}

export interface SavedArchivePasswords {
  count: number;
  max: number;
  /** False: the engine could not write them down, so they end with it. */
  kept: boolean;
  passwords: SavedArchivePassword[];
}

/** An engine from before the routes: it answers 404 for them, as for any route it does not have. */
export class NoArchivePasswords extends Error {}

async function ask(path: string, method: "GET" | "POST" | "DELETE", body?: unknown): Promise<SavedArchivePasswords> {
  const res = await engineFetch(`${getEngineUrl()}/api/archive-passwords${path}`, {
    timeoutMs: ENGINE_TIMEOUT_MS,
    method,
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const answer = (await res.json().catch(() => null)) as (SavedArchivePasswords & { error?: string; code?: string }) | null;
  if (res.ok && answer) {
    // An answer without the list is no list: shown, it took the whole Upload & Install screen down.
    if (!Array.isArray(answer.passwords)) throw new NoArchivePasswords("no list in the answer");
    return answer;
  }
  const said = answer?.error || `HTTP ${res.status}`;
  if (res.status === 404 && answer?.code !== "no_such_password") throw new NoArchivePasswords(said);
  throw new Error(said);
}

export const archivePasswordsApi = {
  list: () => ask("", "GET"),
  /** `archivePath`: the RAR the password was typed for, on the engine's computer. The engine
   *  then saves it only if that archive does not refuse it. */
  add: (password: string, archivePath?: string | null) =>
    ask("", "POST", { password, ...(archivePath ? { archive_path: archivePath } : {}) }),
  remove: (id: string) => ask(`/${encodeURIComponent(id)}`, "DELETE"),
  clear: () => ask("", "DELETE"),
};
