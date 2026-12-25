// Getting np-fake-signin for "Sign in" without the user picking a file.
//
// The built-in Payloads list stays a list of links: the app never downloads from it. "Sign in"
// instead adds np-fake-signin's project to the user's own payload sources (Payloads › Your payload
// sources), the one path in the app that downloads a payload: on a press only, https only, from the
// project's own host, checked against the size its release gives, with the SHA-256 shown. The PS5
// build is the file picked (`np-fake-signin-ps5.elf`); the PS4 build is never taken.

import {
  addPayloadSource,
  downloadPayloadSource,
  listPayloadSources,
  type PayloadSource,
} from "../../api/payloadSources";
import type { Translator } from "../../state/lang";
import { NP_FAKE_SIGNIN_PAGE, NP_FAKE_SIGNIN_RELEASES } from "./npSignIn";

/** The release file np-fake-signin publishes for the PS5 (its releases also carry a -ps4 one). */
export const NP_FAKE_SIGNIN_FILE = "np-fake-signin-ps5.elf";

/** The oldest release whose PS5 build signs in (older copies crashed on the PS5, #990). */
export const NP_MIN_VERSION = "1.4";

/** The copy "Sign in" sends. */
export interface NpBuild {
  /** Where it is, on the engine's computer: what the send reads. */
  path: string;
  /** The release it came from ("v1.4"). */
  tag: string;
  fileName: string;
  sha256: string;
  /** The project could not be asked just now, so the copy already here is used. */
  stale: boolean;
}

/** Why there is no copy to send: `old` (the newest release is older than NP_MIN_VERSION),
 *  `wrong_file` (the file is not the PS5 build), or `fetch` (the project could not be read or the
 *  download failed: `detail` is the engine's words). */
export class NpFetchError extends Error {
  readonly why: "old" | "wrong_file" | "fetch";
  readonly detail: string;
  constructor(why: "old" | "wrong_file" | "fetch", detail: string) {
    super(detail);
    this.name = "NpFetchError";
    this.why = why;
    this.detail = detail;
  }
}

export interface NpFetchDeps {
  list: (check: boolean) => Promise<PayloadSource[]>;
  add: (url: string, fileName: string) => Promise<PayloadSource>;
  download: (id: string) => Promise<PayloadSource>;
}

const defaultDeps: NpFetchDeps = {
  list: (check) => listPayloadSources(check),
  add: addPayloadSource,
  download: downloadPayloadSource,
};

/** "v1.4", "1.4.0", "V2" as numbers; null when it has none. */
export function versionParts(tag: string): number[] | null {
  const m = tag.trim().match(/(\d+(?:\.\d+)*)/);
  return m ? m[1].split(".").map((n) => Number(n)) : null;
}

/** The release is NP_MIN_VERSION or later. A tag with no number in it is not judged (true). */
export function versionOk(tag: string, min = NP_MIN_VERSION): boolean {
  const a = versionParts(tag);
  const b = versionParts(min) ?? [];
  if (!a) return true;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return true;
}

/** The PS5 build by its name: names the PS5 and not the PS4. */
export function isPs5Build(fileName: string): boolean {
  const n = fileName.toLowerCase();
  return n.endsWith(".elf") && n.includes("ps5") && !n.includes("ps4");
}

const projectKey = (url: string) => url.trim().toLowerCase().replace(/\/+$/, "").replace(/\.git$/, "");

/** np-fake-signin among the user's sources, if it is there. */
export function npSourceOf(sources: readonly PayloadSource[]): PayloadSource | null {
  const want = projectKey(NP_FAKE_SIGNIN_PAGE);
  return sources.find((s) => projectKey(s.project_url) === want) ?? null;
}

function buildOf(s: PayloadSource, stale: boolean): NpBuild {
  const have = s.have;
  if (!have) throw new NpFetchError("fetch", s.error?.message ?? "no copy was downloaded");
  if (!isPs5Build(have.file_name)) throw new NpFetchError("wrong_file", have.file_name);
  if (have.tag && !versionOk(have.tag)) throw new NpFetchError("old", have.tag);
  return { path: have.path, tag: have.tag, fileName: have.file_name, sha256: have.sha256, stale };
}

const detailOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The copy already on this computer, without asking the network (null: none yet). */
export async function npBuildHere(deps: NpFetchDeps = defaultDeps): Promise<NpBuild | null> {
  try {
    const s = npSourceOf(await deps.list(false));
    return s?.have && isPs5Build(s.have.file_name) ? buildOf(s, false) : null;
  } catch {
    return null;
  }
}

/** The newest PS5 build of np-fake-signin: the copy here when it is the newest release, else
 *  downloaded now. Adds the project to the user's payload sources the first time. When the project
 *  can't be asked (offline, its host's rate limit), a copy already here is used (`stale`). */
export async function fetchNpFakeSignin(deps: NpFetchDeps = defaultDeps): Promise<NpBuild> {
  let src: PayloadSource | null;
  try {
    src = npSourceOf(await deps.list(true));
    // Added by hand with another file (the PS4 build): the PS5 one is what a PS5 runs.
    if (!src || src.file_name !== NP_FAKE_SIGNIN_FILE) {
      src = await deps.add(NP_FAKE_SIGNIN_PAGE, NP_FAKE_SIGNIN_FILE);
    }
  } catch (e) {
    throw new NpFetchError("fetch", detailOf(e));
  }
  const current =
    !!src.have && src.have.file_name === NP_FAKE_SIGNIN_FILE && !src.update_available && !!src.latest;
  if (current) return buildOf(src, false);
  try {
    return buildOf(await deps.download(src.id), false);
  } catch (e) {
    if (e instanceof NpFetchError && e.why !== "fetch") throw e;
    // The project can't be reached right now: a PS5 build already here still signs in.
    if (src.have && isPs5Build(src.have.file_name)) return buildOf(src, true);
    throw e instanceof NpFetchError ? e : new NpFetchError("fetch", detailOf(e));
  }
}

/** The copy "Sign in" sends: the project's newest PS5 build (`project`, the default) or a file the
 *  user picks (`file`, "Use a file instead…"). Null: the pick was cancelled. A failed fetch throws
 *  (NpFetchError); the screen says why and offers the file instead. */
export interface SignInCopy {
  path: string;
  /** The project's build sent, or null for a picked file (its version can't be told). */
  build: NpBuild | null;
  from: "project" | "file";
}

export async function signInCopy(
  from: "project" | "file",
  get: { fetch: () => Promise<NpBuild>; pick: () => Promise<string | null> },
): Promise<SignInCopy | null> {
  if (from === "file") {
    const path = await get.pick();
    return path ? { path, build: null, from } : null;
  }
  const build = await get.fetch();
  return { path: build.path, build, from };
}

/** Why the project's build could not be had, in the user's words. */
export function npFetchErrorText(tr: Translator, e: unknown, desktop = true): string {
  // #1290: the web UI (Docker) has no "Use a file instead…", so its text must not send people
  // to it.
  if (!desktop) {
    return tr(
      "profile.np.fetch_web",
      {
        error:
          e instanceof NpFetchError && e.why === "old"
            ? `${e.detail} < ${NP_MIN_VERSION}`
            : detailOf(e),
        page: NP_FAKE_SIGNIN_RELEASES,
        file: NP_FAKE_SIGNIN_FILE,
        min: NP_MIN_VERSION,
      },
      "Couldn't get np-fake-signin from its project page ({error}). A file you download yourself can only be sent from the PS5Upload desktop app: download {file} ({min} or later) from {page}, then press Use a file instead… on the desktop app's Accounts page.",
    );
  }
  if (e instanceof NpFetchError && e.why === "old") {
    return tr(
      "profile.np.fetch_old",
      { version: e.detail, min: NP_MIN_VERSION },
      "The newest np-fake-signin on its project page is {version}, and the PS5 needs {min} or later. Use a file instead… with a newer PS5 build.",
    );
  }
  // The project's host lets only a web browser download the file (#1112): no point retrying.
  if (/in a browser|HTTP 403/i.test(detailOf(e))) {
    return tr(
      "profile.np.fetch_browser_only",
      { page: NP_FAKE_SIGNIN_RELEASES, file: NP_FAKE_SIGNIN_FILE, min: NP_MIN_VERSION },
      "np-fake-signin's project page only lets a web browser download it right now. Open {page} in a browser, download {file} ({min} or later) from its releases, then press Use a file instead… and pick that file.",
    );
  }
  return tr(
    "profile.np.fetch_failed",
    { error: detailOf(e) },
    "Couldn't get np-fake-signin from its project page ({error}). Check this computer's internet connection and try again. Or download the PS5 build from the project page yourself and press Use a file instead… (desktop app).",
  );
}
