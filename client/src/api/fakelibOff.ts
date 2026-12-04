// A game's "Game libraries" switch (#1064). When a game with a `fakelib` folder starts, the
// PS5Upload helper puts that folder in place of the system libraries. A backport made for an older
// firmware can carry libraries that break the game on a newer one (it crashes loading its save),
// and an installed package's folder cannot be renamed. So the helper keeps lists on the console,
// one title id per line (payload/src/fakelib_overlay.c):
//   fakelib_off.txt    the games whose libraries it leaves alone (the app writes this one)
//   fakelib_on.txt     the games whose libraries it uses even where a default would skip them
//                      (the app writes this one; older helpers and apps do not know it)
//   fakelib_seen.txt   the games it has seen start with a fakelib folder (the helper writes this)
//   fakelib_crash.txt  the games whose last run ended in a crash with their libraries mounted by
//                      the helper, "<id> # <unix seconds>" (the helper writes it; the app takes a
//                      game out once the player picks a setting)

import { fsPathPresent, fsReadPreview, fsWriteText } from "./ps5";

export const FAKELIB_OFF_PATH = "/data/ps5upload/fakelib_off.txt";
export const FAKELIB_ON_PATH = "/data/ps5upload/fakelib_on.txt";
export const FAKELIB_SEEN_PATH = "/data/ps5upload/fakelib_seen.txt";
export const FAKELIB_CRASH_PATH = "/data/ps5upload/fakelib_crash.txt";

/** A game's setting: its libraries used (the default), off for this game, or on for this game. */
export type FakelibChoice = "default" | "off" | "on";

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
  /** Games whose libraries the helper uses even where a default would skip them. */
  on: string[];
  /** Games the helper has seen start with a fakelib folder. */
  seen: string[];
  /** Games whose last run ended in a crash with their libraries in place. */
  crashed: string[];
}

/** The game's setting as the helper reads it: off wins when a game is on both lists (an older
 *  app, which only knows the off list, turned it off after a newer one turned it on). */
export function fakelibChoiceOf(lists: Pick<FakelibLists, "off" | "on">, titleId: string): FakelibChoice {
  const id = titleId.trim().toUpperCase();
  if (lists.off.includes(id)) return "off";
  if (lists.on.includes(id)) return "on";
  return "default";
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
  // Lists an older helper never writes: one that cannot be read names nobody, so the switch
  // still shows with what the two above say.
  const [on, crashed] = await Promise.all([
    readList(addr, FAKELIB_ON_PATH).catch(() => ""),
    readList(addr, FAKELIB_CRASH_PATH).catch(() => ""),
  ]);
  return { off: parseTitleList(off), on: parseTitleList(on), seen: parseTitleList(seen), crashed: parseTitleList(crashed) };
}

async function setListed(addr: string, path: string, titleId: string, listed: boolean): Promise<void> {
  const next = withTitleListed(await readList(addr, path), titleId, listed);
  if (next === null) return;
  const w = await fsWriteText(addr, path, next);
  if (!w.ok) throw new Error(w.err ?? "the console refused the write");
}

/** Set a game's libraries to `choice`. Takes effect the next time the game starts. The two lists
 *  are written in the order that never passes through a setting the player did not pick on the
 *  way (off wins while a game is on both): turning off adds to the off list first, anything else
 *  sets the on list first. Then the game's crash note is taken out: the player has chosen. */
export async function setFakelibChoice(addr: string, titleId: string, choice: FakelibChoice): Promise<void> {
  if (choice === "off") {
    await setListed(addr, FAKELIB_OFF_PATH, titleId, true);
    await setListed(addr, FAKELIB_ON_PATH, titleId, false);
  } else {
    await setListed(addr, FAKELIB_ON_PATH, titleId, choice === "on");
    await setListed(addr, FAKELIB_OFF_PATH, titleId, false);
  }
  await clearFakelibCrash(addr, titleId).catch(() => {});
}

/** Take the game out of the helper's crash notes, so the suggestion goes away. */
export async function clearFakelibCrash(addr: string, titleId: string): Promise<void> {
  await setListed(addr, FAKELIB_CRASH_PATH, titleId, false);
}
