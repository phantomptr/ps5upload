/**
 * The saved archive passwords (api/archivePasswords) as this window knows them: how many there
 * are, and each by its length. The passwords themselves stay with the engine, which tries them
 * before it asks for one (#1436).
 *
 * `saved` is null until the engine was asked, and stays null for an engine that keeps no such
 * list (an older one): nothing about saved passwords is shown then.
 */
import { create } from "zustand";

import {
  archivePasswordsApi,
  type SavedArchivePassword,
  type SavedArchivePasswords,
} from "../api/archivePasswords";

interface Store {
  saved: SavedArchivePasswords | null;
}

export const useArchivePasswordsStore = create<Store>(() => ({ saved: null }));

let asking: Promise<void> | null = null;

/** One look at the engine, shared by everyone who asks meanwhile. A failure leaves all as it is. */
export function loadArchivePasswords(): Promise<void> {
  asking ??= archivePasswordsApi
    .list()
    .then(
      (saved) => useArchivePasswordsStore.setState({ saved }),
      () => {},
    )
    .finally(() => {
      asking = null;
    });
  return asking;
}

/** Runs a change and takes the list from the engine's answer. Throws what the engine said. */
export async function changeArchivePasswords(change: () => Promise<SavedArchivePasswords>): Promise<void> {
  useArchivePasswordsStore.setState({ saved: await change() });
}

/** "Remember this password": asks the engine to save one that was typed for `archivePath`. The
 *  engine does not save one that archive refuses; the prompt then comes again by itself, so
 *  nothing is said here either way. */
export async function rememberArchivePassword(password: string, archivePath?: string | null): Promise<void> {
  try {
    await changeArchivePasswords(() => archivePasswordsApi.add(password, archivePath));
  } catch {
    // Not saved: a wrong password, a full list, or an engine that is not answering.
  }
}

/** Whether "Remember this password" is offered: the engine keeps such a list, and it has room. */
export function canRememberArchivePassword(saved: SavedArchivePasswords | null): boolean {
  return !!saved && saved.count < saved.max;
}

/** The most dots a saved password is shown with. */
const DOTS = 16;

/** A saved password as it is shown: a dot for each character (sixteen at most), with its last
 *  character where the engine gives it. Never more of it: the engine sends no more. */
export function maskedArchivePassword(p: SavedArchivePassword): string {
  const shown = Math.min(Math.max(0, p.length), DOTS);
  const end = p.ends_with ?? "";
  return `${"•".repeat(Math.max(0, shown - (end ? 1 : 0)))}${p.length > shown ? "…" : ""}${end}`;
}
