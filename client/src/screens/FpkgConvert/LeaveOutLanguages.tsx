// "Leave out languages (advanced)" under ③ Options (#1221): off unless the user opens it, asks
// for the list and ticks a language. Only for the one game checked under ①; never remembered.

import { useState } from "react";

import { fpkg, type LanguageGroup } from "../../api/fpkg";
import { Button } from "../../components";
import { formatBytes } from "../../lib/format";
import { useLangStore, useTr } from "../../state/lang";

/** The language's name in the app's language ("Französisch"), the engine's English name when
 *  the browser has none for the code. */
export function languageName(code: string, english: string, uiLang: string): string {
  try {
    const name = new Intl.DisplayNames([uiLang, "en"], { type: "language" }).of(code);
    return name && name.toLowerCase() !== code.toLowerCase() ? name : english;
  } catch {
    return english;
  }
}

/** The picked languages' names, joined for a sentence. */
export function pickedNames(picked: string[], found: LanguageGroup[] | null, uiLang: string): string {
  return picked
    .map((c) => languageName(c, found?.find((g) => g.code === c)?.name ?? c, uiLang))
    .join(", ");
}

/** What leaving out `picked` saves, in bytes. */
export function savedBytes(picked: string[], found: LanguageGroup[]): number {
  return found.filter((g) => picked.includes(g.code)).reduce((sum, g) => sum + g.bytes, 0);
}

export function LeaveOutLanguages({
  source,
  password,
  picked,
  onChange,
}: {
  /** The game checked under ①, as a build takes it. */
  source: string;
  /** A .rar read in place needs its password to be listed. */
  password?: string;
  picked: string[];
  /** The codes to leave out, with the list they were picked from (for the run's summary). */
  onChange: (codes: string[], found: LanguageGroup[]) => void;
}) {
  const tr = useTr();
  const uiLang = useLangStore((s) => s.lang);
  const [found, setFound] = useState<LanguageGroup[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const find = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await fpkg.languages(source, password);
      setFound(r.languages ?? []);
      // Nothing stays ticked from a list that is no longer shown.
      onChange([], r.languages ?? []);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const toggle = (code: string, on: boolean) => {
    if (!found) return;
    const next = on ? [...picked.filter((c) => c !== code), code] : picked.filter((c) => c !== code);
    onChange(next, found);
  };

  return (
    <details className="text-sm" data-testid="leave-out-languages">
      <summary className="cursor-pointer select-none">
        {tr("fpkg.langs.title", undefined, "Leave out languages (advanced)")}
        {picked.length > 0 && (
          <span className="ml-2 text-xs text-[var(--color-warn)]" data-testid="leave-out-languages-count">
            {tr("fpkg.langs.picked", { names: pickedNames(picked, found, uiLang) }, "Leaving out: {names}")}
          </span>
        )}
      </summary>
      <div className="mt-2 space-y-2">
        <div className="text-xs text-[var(--color-muted)]">
          {tr(
            "fpkg.langs.intro",
            undefined,
            "Makes the result smaller by leaving out voice and text files for languages you don't use. Only file and folder names are matched, so check the list.",
          )}
        </div>
        <div className="text-xs text-[var(--color-warn)]" data-testid="leave-out-languages-risk">
          {tr(
            "fpkg.langs.risk",
            undefined,
            "Risky: the game may crash, freeze while loading, or have no voices or text if it needs a file left out, or if the PS5's language is changed later. A game update may fail or need the files back. Your game folder is not changed: keep it.",
          )}
        </div>
        <Button onClick={() => void find()} disabled={busy || !source} data-testid="leave-out-languages-find">
          {busy ? tr("fpkg.langs.finding", undefined, "Looking…") : tr("fpkg.langs.find", undefined, "Find languages")}
        </Button>
        {error && (
          <div className="text-xs text-[var(--color-warn)]">
            {tr("fpkg.langs.failed", { error }, "Could not list the languages: {error}")}
          </div>
        )}
        {found && found.length === 0 && (
          <div className="text-xs text-[var(--color-muted)]" data-testid="leave-out-languages-none">
            {tr("fpkg.langs.none", undefined, "No files named for a language were found.")}
          </div>
        )}
        {found && found.length > 0 && (
          <ul className="space-y-1" data-testid="leave-out-languages-list">
            {found.map((g) => (
              <li key={g.code}>
                <label className="flex items-start gap-2">
                  <input
                    type="checkbox"
                    className="mt-1"
                    checked={picked.includes(g.code)}
                    onChange={(e) => toggle(g.code, e.target.checked)}
                    data-testid={`leave-out-language-${g.code}`}
                  />
                  <span>
                    <span className="font-medium">{languageName(g.code, g.name, uiLang)}</span>{" "}
                    <span className="text-xs text-[var(--color-muted)]">
                      {tr("fpkg.langs.row", { files: g.files, size: formatBytes(g.bytes) }, "{files} files, {size}")}
                    </span>
                    {g.examples.length > 0 && (
                      <span className="block break-all text-xs text-[var(--color-muted)]">
                        {tr("fpkg.langs.examples", { paths: g.examples.join(", ") }, "For example: {paths}")}
                      </span>
                    )}
                  </span>
                </label>
              </li>
            ))}
          </ul>
        )}
        {found && picked.length > 0 && (
          <div className="text-xs text-[var(--color-warn)]" data-testid="leave-out-languages-saves">
            {tr(
              "fpkg.langs.saves",
              { size: formatBytes(savedBytes(picked, found)) },
              "Saves about {size}. If the game misbehaves, make it again with nothing ticked.",
            )}
          </div>
        )}
      </div>
    </details>
  );
}
