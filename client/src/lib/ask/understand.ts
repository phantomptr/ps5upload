/**
 * The Ask bar without any AI: what a sentence in the person's own words asks for ("wake the living
 * room", "how much space is left", "install Neon Drift"). Pure: no network, nothing runs here. It
 * finds tasks (by the words of the person's language, and English), a console and a game in the
 * sentence, and says how sure it is. The card it ends in (components/ask) says what will happen and
 * waits for a press.
 *
 * Shared by PS4Upload and PS5Upload: nothing in this file knows which console it is.
 */

export const ASK_KINDS = [
  "wake",
  "rest",
  "restart",
  "shutdown",
  "space",
  "temps",
  "running",
  "progress",
  "install",
  "play",
  "close",
  "backup",
  "uninstall",
  "pause",
  "resume",
  "helper",
] as const;
export type AskKind = (typeof ASK_KINDS)[number];

/** Questions only look something up: they are answered at once, with nothing to press. */
export const QUESTIONS: ReadonlySet<AskKind> = new Set(["space", "temps", "running", "progress"]);
/** Tasks about one game. */
export const ABOUT_A_GAME: ReadonlySet<AskKind> = new Set(["install", "play", "uninstall"]);

/** A console or a game: what it is called. */
export interface Named {
  id: string;
  names: string[];
}

export interface Asked {
  kind: AskKind;
  /** The console named in the sentence; null: none was, or it could be two. */
  console: string | null;
  /** The games it may be about, best first: more than one when the name fits several. */
  games: string[];
  /** What is left of the sentence for a game's name, when no game was found. */
  rest: string;
  score: number;
}

/** Each task's phrases, one language's. */
export type AskWords = Partial<Record<AskKind, readonly string[]>>;

/** "wake, wake up, turn on" as the translations have them. */
export function phrases(list: string): string[] {
  return list
    .split(/[,،、，]/)
    .map((p) => p.trim())
    .filter(Boolean);
}

const ROMAN: Record<string, string> = { ii: "2", iii: "3", iv: "4", vi: "6", vii: "7", viii: "8", ix: "9", xi: "11", xii: "12", xiii: "13", xiv: "14", xv: "15", xvi: "16" };

const SPACED = "[\\p{Script=Latin}\\p{Script=Cyrillic}\\p{N}]";
const JOINED = "[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Thai}\\p{Script=Hangul}]";
/** Where a name meets letters of another script with no space: Pro|を, 唤醒|Pro, Pro|에. Two
 *  patterns that keep the letter before the seam, not one that looks behind it: WebKit before Safari
 *  16.4 (macOS before 13.3, whatever Safari is installed there) cannot build a lookbehind. This runs
 *  while the app loads, so the app never started (#1332). */
const SEAM_IN = new RegExp(`(${SPACED})(?=${JOINED})`, "gu");
const SEAM_OUT = new RegExp(`(${JOINED})(?=${SPACED})`, "gu");

/** Lower case, no accents, no signs; Roman numbers as digits ("Final Fantasy VII" is found by 7). */
export function plain(s: string): string {
  return s
    .replace(/[™®©]/g, "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f\u064b-\u0652]/g, "")
    .replace(/ı/g, "i")
    .replace(/ß/g, "ss")
    .normalize("NFC")
    // "Pro'yu", "what's": the word stands alone, its ending is a word of its own.
    .replace(/['’`]/g, " ")
    .replace(SEAM_IN, "$1 ")
    .replace(SEAM_OUT, "$1 ")
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim()
    .split(" ")
    .map((w) => ROMAN[w] ?? w)
    .join(" ");
}

/** Scripts written without spaces between words. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;

/** Whether `word` of the sentence is `want`: the same, or the same beginning with an ending of its
 *  own (install, installs, installiere; a short word only as it is). */
function same(word: string, want: string): boolean {
  if (word === want) return true;
  if (want.length >= 4 && word.startsWith(want) && word.length - want.length <= 4) return true;
  // Hangul syllables carry several letters: two of them are a stem, and particles follow.
  return /^\p{Script=Hangul}{2,}$/u.test(want) && word.startsWith(want);
}

/** The words of `text` that `phrase` uses, or null when it is not in there. */
function find(text: string, words: string[], phrase: string): Set<number> | null {
  if (UNSPACED.test(phrase)) {
    const said = text.replace(/ /g, "");
    const want = phrase.replace(/ /g, "");
    let at = said.indexOf(want);
    // Thai writes some vowels before the letter they belong to: ปิด (close) is not in เปิด (open).
    while (at > 0 && /[เแโใไ]/.test(said[at - 1]) && /\p{Script=Thai}/u.test(want[0])) at = said.indexOf(want, at + 1);
    return at < 0 ? null : new Set();
  }
  const used = new Set<number>();
  for (const want of phrase.split(" ")) {
    const i = words.findIndex((w, k) => !used.has(k) && same(w, want));
    if (i < 0) return null;
    used.add(i);
  }
  return used;
}

/** Names everybody's console has: they tell none apart. */
const COMMON = new Set(["ps4", "ps5", "playstation", "console", "my", "the"]);

/** The one console the sentence names, and the words that did. */
function consoleIn(text: string, words: string[], consoles: readonly Named[]): { id: string | null; used: Set<number> } {
  let best: { id: string; used: Set<number>; score: number } | null = null;
  let tie = false;
  for (const c of consoles) {
    for (const raw of c.names) {
      const name = plain(raw);
      if (!name) continue;
      const parts = name.split(" ").filter((p) => !COMMON.has(p) || name.split(" ").length === 1);
      let used: Set<number> | null = null;
      let score = 0;
      if (UNSPACED.test(name)) {
        if (text.replace(/ /g, "").includes(name.replace(/ /g, ""))) {
          used = new Set();
          score = name.length + 1;
        }
      } else {
        const hit = parts.flatMap((p) => {
          const i = words.indexOf(p);
          return i < 0 ? [] : [i];
        });
        // The whole name, or a part of it no shorter than three letters ("Pro" for "PS4 Pro").
        if (hit.length === parts.length && hit.length) score = 10 + hit.length;
        else if (hit.some((i) => words[i].length >= 3 && !/^\d+$/.test(words[i]))) score = hit.length;
        if (score) used = new Set(hit);
      }
      if (!used || !score) continue;
      if (!best || score > best.score) {
        best = { id: c.id, used, score };
        tie = false;
      } else if (score === best.score && c.id !== best.id) tie = true;
    }
  }
  return best && !tie ? { id: best.id, used: best.used } : { id: null, used: new Set() };
}

/** Little words that are never part of what a game is called on their own. */
const FILLERS = new Set(
  "a an the my on in to for of from please can you could i want and it is le la les un une el los der die das den auf im mein meine mi il lo gli su o os as no na um uma na w do meu minha moj moja".split(" "),
);

/** The games `left` (what the sentence says besides the task and the console) may mean. */
function gamesIn(left: string[], text: string, games: readonly Named[]): string[] {
  const said = left.filter((w) => !FILLERS.has(w));
  const found: { id: string; score: number; length: number }[] = [];
  for (const g of games) {
    let score = 0;
    let length = 0;
    for (const raw of g.names) {
      const name = plain(raw);
      if (!name) continue;
      let s = 0;
      if (UNSPACED.test(name)) {
        if (text.replace(/ /g, "").includes(name.replace(/ /g, ""))) s = 1;
      } else if (said.length) {
        const title = name.split(" ");
        const short = title.map((w) => w[0]).join("");
        const known = said.filter((w) => title.some((t) => t === w || (w.length >= 3 && t.startsWith(w))) || (w.length >= 2 && (w === short || (short.startsWith(w) && w.length >= 3))));
        // Every word said is in the title: how much of the title that is decides between two.
        if (known.length === said.length) s = 0.5 + 0.5 * Math.min(1, known.join("").length / title.join("").length);
        // The whole title is in the sentence, with other words around it.
        else if (title.length > 1 && title.every((t) => left.includes(t))) s = 0.9;
      }
      if (s > score) {
        score = s;
        length = name.length;
      }
    }
    if (score) found.push({ id: g.id, score, length });
  }
  found.sort((a, b) => b.score - a.score || a.length - b.length);
  // A clear winner stands alone.
  if (found.length > 1 && found[0].score === 1 && found[1].score < 1) return [found[0].id];
  return found.slice(0, 5).map((f) => f.id);
}

/**
 * What `sentence` asks for, best first; empty when it is no task (then it is a search). `words`:
 * the phrases of each language to listen for, the person's own first.
 */
export function understand(sentence: string, words: readonly AskWords[], consoles: readonly Named[], games: readonly Named[]): Asked[] {
  const text = plain(sentence);
  if (text.length < 2) return [];
  const all = text.split(" ");
  const best = new Map<AskKind, { used: Set<number>; size: number }>();
  for (const language of words) {
    for (const kind of ASK_KINDS) {
      for (const p of language[kind] ?? []) {
        const phrase = plain(p);
        if (!phrase) continue;
        const used = find(text, all, phrase);
        // Longer phrases say more: "turn off" is not "turn on", "back up saves" is not "saves".
        const size = phrase.replace(/ /g, "").length + phrase.split(" ").length;
        if (used && size > (best.get(kind)?.size ?? 0)) best.set(kind, { used, size });
      }
    }
  }
  // The same words said more by a longer phrase: "restart" is not also "rest".
  for (const [kind, a] of [...best])
    if (a.used.size && [...best.values()].some((b) => b.size > a.size && [...a.used].every((i) => b.used.has(i)))) best.delete(kind);
  const out: Asked[] = [];
  for (const [kind, { used, size }] of best) {
    const console = consoleIn(text, all, consoles);
    const left = all.filter((_, i) => !used.has(i) && !console.used.has(i));
    const wants = ABOUT_A_GAME.has(kind) || kind === "backup";
    const about = wants ? gamesIn(left, text, games) : [];
    // A task about a game counts for more with one found, and for less with none.
    const sure = ABOUT_A_GAME.has(kind) ? (about.length ? 3 : -3) : 0;
    out.push({
      kind,
      console: console.id,
      games: about,
      rest: left.filter((w) => !FILLERS.has(w)).join(" "),
      score: size + sure,
    });
  }
  out.sort((a, b) => b.score - a.score);
  // Only what is about as sure as the best.
  return out.filter((a) => a.score >= out[0].score * 0.6).slice(0, 3);
}
