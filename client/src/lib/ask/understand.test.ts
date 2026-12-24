import { describe, expect, it } from "vitest";
import cases from "./cases.json";
import { ABOUT_A_GAME, ASK_KINDS, phrases, plain, understand, type AskWords, type Named } from "./understand";

const w = (o: Record<string, string>): AskWords => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, phrases(v)]));
const EN = w({
  wake: "wake, wake up, turn on, switch on, power on",
  rest: "rest mode, rest, sleep, standby",
  restart: "restart, reboot",
  shutdown: "shut down, turn off, switch off, power off",
  space: "space, free space, storage, how full",
  temps: "temperature, temperatures, hot, warm",
  running: "running, what is running, which game",
  progress: "upload progress, how far, progress",
  install: "install",
  play: "play, start, launch, open",
  close: "close, quit, stop the game",
  backup: "back up, backup, save backup, back up saves",
  uninstall: "uninstall, delete the game, remove the game",
  pause: "pause",
  resume: "resume, continue, go on",
  helper: "send helper, send the helper",
});
const DE = w({ wake: "aufwecken, wecke, einschalten", shutdown: "ausschalten, herunterfahren", space: "platz, speicherplatz", install: "installiere, installieren", play: "spiele, starte" });
const JA = w({ wake: "起こして, スリープ解除", space: "空き容量, 容量", install: "インストール", backup: "バックアップ" });
const KO = w({ install: "설치", space: "공간, 용량" });
const CONSOLES: Named[] = [
  { id: "a", names: ["Living room", "192.168.1.50"] },
  { id: "b", names: ["PS4 Pro", "192.168.1.51"] },
  { id: "c", names: ["PS4 Slim", "192.168.1.52"] },
];
const GAMES: Named[] = [
  { id: "ff7", names: ["FINAL FANTASY VII REMAKE"] },
  { id: "ff15", names: ["FINAL FANTASY XV"] },
  { id: "gta", names: ["Grand Theft Auto V"] },
  { id: "neon", names: ["Neon Drift™"] },
  { id: "umi", names: ["星の海"] },
];
const ask = (s: string, words = [EN]) => understand(s, words, CONSOLES, GAMES);

describe("what a sentence asks for", () => {
  it("finds the task and the console, by its name, a part of it or its address", () => {
    expect(ask("wake the living room")[0]).toMatchObject({ kind: "wake", console: "a" });
    expect(ask("please turn on the Pro")[0]).toMatchObject({ kind: "wake", console: "b" });
    expect(ask("restart 192.168.1.52")[0]).toMatchObject({ kind: "restart", console: "c" });
    // "PS4" fits two of them: none is guessed.
    expect(ask("put my ps4 in rest mode")[0]).toMatchObject({ kind: "rest", console: null });
  });

  it("does not take one task for its opposite", () => {
    expect(ask("turn off the slim").map((a) => a.kind)).toEqual(["shutdown"]);
    expect(ask("turn on the slim").map((a) => a.kind)).toEqual(["wake"]);
    expect(ask("uninstall neon drift").map((a) => a.kind)).toEqual(["uninstall"]);
    // The same beginning, another word.
    expect(ask("restart the slim").map((a) => a.kind)).toEqual(["restart"]);
  });

  it("finds a game by a part of its name, a number or its first letters", () => {
    expect(ask("install neon drift on the pro")[0]).toMatchObject({ kind: "install", console: "b", games: ["neon"] });
    expect(ask("play final fantasy 7")[0]).toMatchObject({ kind: "play", games: ["ff7"] });
    expect(ask("play gtav")[0].games).toEqual(["gta"]);
    expect(ask("play gta")[0].games).toEqual(["gta"]);
    // It fits two: both are offered, none is chosen.
    expect(ask("uninstall final fantasy")[0].games).toEqual(["ff15", "ff7"]);
  });

  it("says what was looked for when no game is called that", () => {
    expect(ask("install Bloodborne on the living room")[0]).toMatchObject({ kind: "install", games: [], rest: "bloodborne", console: "a" });
  });

  it("knows a question from a task", () => {
    expect(ask("how much space is left on the pro?")[0]).toMatchObject({ kind: "space", console: "b" });
    expect(ask("is the ps4 hot")[0].kind).toBe("temps");
  });

  it("leaves what is no task to the search", () => {
    for (const s of ["", "a", "settings", "screenshots", "saves", "192.168.1.50"]) expect(ask(s), s).toEqual([]);
  });

  it("listens in the person's language and in English", () => {
    expect(ask("Wecke das PS4 Pro auf", [DE, EN])[0]).toMatchObject({ kind: "wake", console: "b" });
    expect(ask("Wie viel Speicherplatz ist frei?", [DE, EN])[0].kind).toBe("space");
    expect(ask("installiere Neon Drift", [DE, EN])[0]).toMatchObject({ kind: "install", games: ["neon"] });
    expect(ask("星の海をインストールして", [JA, EN])[0]).toMatchObject({ kind: "install", games: ["umi"] });
    expect(ask("空き容量は？", [JA, EN])[0].kind).toBe("space");
    expect(ask("Neon Drift 설치해 줘", [KO, EN])[0]).toMatchObject({ kind: "install" });
  });

  it("reads names without accents and signs", () => {
    expect(plain("Café™ ÉTÉ — İzmir")).toBe("cafe ete izmir");
    expect(plain("FINAL FANTASY VII")).toBe("final fantasy 7");
    // A name inside another script is a word of its own, on both sides, also a single letter.
    expect(plain("Proを起動")).toBe("pro を起動");
    expect(plain("唤醒Pro主机")).toBe("唤醒 pro 主机");
    expect(plain("を1を2を")).toBe("を 1 を 2 を");
  });

  it("stays quick with a large collection", () => {
    const many: Named[] = Array.from({ length: 4000 }, (_, i) => ({ id: String(i), names: [`Some Long Game Name Number ${i}`] }));
    const t = performance.now();
    understand("install some long game name number 3999 on the living room", [EN, DE], CONSOLES, many);
    expect(performance.now() - t).toBeLessThan(400);
  });
});

describe("the words of every language", () => {
  const locales = import.meta.glob<{ default: Record<string, string> }>("../../i18n/locales/*.ts", { eager: true });
  const wordsOf = (lang: string): AskWords => {
    const t = locales[`../../i18n/locales/${lang}.ts`].default;
    return Object.fromEntries(ASK_KINDS.map((k) => [k, phrases(t[`ask_words_${k}`])]));
  };
  const named = [{ id: "pro", names: ["Pro"] }];
  const games = [{ id: "neon", names: ["Neon Drift"] }];
  for (const [lang, list] of Object.entries(cases as unknown as Record<string, [string, string][]>))
    it(`${lang}: ${list.length} sentences lead to their task, console and game`, () => {
      const words = [wordsOf(lang), wordsOf("en")];
      for (const [sentence, kind] of list) {
        const first = understand(sentence, words, named, games)[0];
        expect(first?.kind, sentence).toBe(kind);
        if (sentence.includes("Pro")) expect(first.console, sentence).toBe("pro");
        if (sentence.includes("Neon Drift") && ABOUT_A_GAME.has(first.kind)) expect(first.games, sentence).toEqual(["neon"]);
      }
    });
  it("en: what was mistaken before", () => {
    const first = (s: string) => understand(s, [wordsOf("en")], named, games)[0]?.kind;
    expect(first("wake the Pro from rest mode")).toBe("wake");
    expect(first("is the install done?")).toBe("progress");
    expect(first("what's running on the Pro")).toBe("running");
  });
});
