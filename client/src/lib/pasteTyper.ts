// Pasted text as key presses, one character at a time: a whole page of them at once could be
// more than a phone's link to the computer carries, and keys would go missing.

import { charToKey, pressKey, type KeyTarget } from "./charToHid";

/** One character this often (40 a second). */
export const PASTE_EVERY_MS = 25;
/** The most one paste types: past this it would run for minutes. */
export const PASTE_MAX = 2000;

/** What a paste types, and what the PS5's keyboard has no key for. Line ends at the end go: the
 *  Enter they would press sends a half-finished message. */
export function readPaste(text: string): { typed: string; skipped: string } {
  let typed = "";
  let skipped = "";
  for (const ch of text.replace(/\r\n?/g, "\n").replace(/\n+$/, "").slice(0, PASTE_MAX)) {
    if (charToKey(ch)) typed += ch;
    else skipped += ch;
  }
  return { typed, skipped };
}

export class PasteTyper {
  private queue: string[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private to: KeyTarget | null = null;

  get busy(): boolean {
    return this.queue.length > 0;
  }

  /** Types `text` (after what is still being typed). Nothing stays held between two characters. */
  type(to: KeyTarget, text: string): void {
    this.to = to;
    this.queue.push(...text);
    if (this.timer !== null || !this.queue.length) return;
    this.step();
    if (this.queue.length) this.timer = setInterval(() => this.step(), PASTE_EVERY_MS);
  }

  private step(): void {
    const ch = this.queue.shift();
    const k = ch === undefined ? null : charToKey(ch);
    if (k && this.to) pressKey(this.to, k.code, k.shift);
    if (!this.queue.length) this.stop();
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    this.queue = [];
    this.to = null;
  }
}
