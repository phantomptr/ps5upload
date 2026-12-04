// A game's "Game libraries" switch (#1064). When a game with a `fakelib` folder starts, the
// PS5Upload helper puts that folder in place of the system libraries. A backport made for an older
// firmware can carry libraries that break the game on a newer one (it crashes loading its save),
// and an installed package's folder cannot be renamed. So the helper keeps two lists on the
// console, one title id per line (payload/src/fakelib_overlay.c):
//   fakelib_off.txt   the games whose libraries it leaves alone (the app writes this one)
//   fakelib_seen.txt  the games it has seen start with a fakelib folder (the helper writes this)

import { fsPathPresent, fsReadPreview, fsWriteText } from "./ps5";

export const FAKELIB_OFF_PATH = "/data/ps5upload/fakelib_off.txt";
export const FAKELIB_SEEN_PATH = "/data/ps5upload/fakelib_seen.txt";

/** The title ids on a list, upper-cased. '#' starts a comment, as the helper reads it. */
export function parseTitleList(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split("\n")) {
    const id = raw.split("#")[0].trim().toUpperCase();
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

/** The list with `titleId` added (`on`) or removed, or null when it already says so. Other lines,
 *  comments included, are kept as they are. */
export function withTitleListed(text: string, titleId: string, on: boolean): string | null {
  const id = titleId.trim().toUpperCase();
  const listed = parseTitleList(text).includes(id);
  if (listed === on) return null;
  if (on) return (text && !text.endsWith("\n") ? `${text}\n` : text) + `${id}\n`;
  return text
    .split("\n")
    .filter((line) => line.split("#")[0].trim().toUpperCase() !== id)
    .join("\n");
}

function decode(b64: string): string {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/** A list's text: "" only when the file is really not there. A read that fails throws, so a
 *  write never replaces a list it could not read. */
async function readList(addr: string, path: string): Promise<string> {
  if (!(await fsPathPresent(addr, path))) return "";
  const r = await fsReadPreview(addr, path);
  return r.base64 ? decode(r.base64) : "";
}

export interface FakelibLists {
  /** Games whose libraries the helper leaves alone. */
  off: string[];
  /** Games the helper has seen start with a fakelib folder. */
  seen: string[];
}

/** Where an installed game's `fakelib` folder can be looked at without starting it: the game's
 *  contents as the PS5 mounts them (an installed package, or a folder game PS5Upload registered),
 *  its app folder, and the folder it was registered from when the app knows it. */
export function fakelibCandidates(titleId: string, source?: string | null): string[] {
  const id = titleId.trim().toUpperCase();
  const out = [`/system_ex/app/${id}/fakelib`, `/user/app/${id}/fakelib`];
  const src = source?.trim().replace(/\/+$/, "");
  if (src && src.startsWith("/")) out.push(`${src}/fakelib`);
  return [...new Set(out)];
}

/** Does the installed game have a `fakelib` folder? Each place is asked on its own; one that
 *  cannot be read counts as "not there", so one failing path never hides the switch. */
export async function hasFakelibFolder(addr: string, titleId: string, source?: string | null): Promise<boolean> {
  const found = await Promise.all(
    fakelibCandidates(titleId, source).map((p) => fsPathPresent(addr, p).catch(() => false)),
  );
  return found.some(Boolean);
}

export async function readFakelibLists(addr: string): Promise<FakelibLists> {
  const [off, seen] = await Promise.all([readList(addr, FAKELIB_OFF_PATH), readList(addr, FAKELIB_SEEN_PATH)]);
  return { off: parseTitleList(off), seen: parseTitleList(seen) };
}

/** Turn a game's libraries off (`off`) or back on. Takes effect the next time the game starts. */
export async function setFakelibOff(addr: string, titleId: string, off: boolean): Promise<void> {
  const next = withTitleListed(await readList(addr, FAKELIB_OFF_PATH), titleId, off);
  if (next === null) return;
  const w = await fsWriteText(addr, FAKELIB_OFF_PATH, next);
  if (!w.ok) throw new Error(w.err ?? "the console refused the write");
}
