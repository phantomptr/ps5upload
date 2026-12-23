import { useEffect, useMemo, useState } from "react";
import { gamesApi } from "../../api/games";
import { ASK_KINDS, phrases, understand, type Asked, type AskWords, type Named } from "../../lib/ask/understand";
import en from "../../i18n/locales/en";
import { hostOf } from "../../lib/addr";
import { collectionGames, useCollectionStore } from "../../state/collection";
import { useRosterStore } from "../../state/roster";
import { useLangStore, useTr, type Translator } from "../../state/lang";

/** English is always listened for too: people mix it in, and names of things are often English. */
const ENGLISH: AskWords = Object.fromEntries(ASK_KINDS.map((k) => [k, phrases((en as Record<string, string>)[`ask_words_${k}`] ?? "")]));

function wordsOf(tr: Translator): AskWords {
  return Object.fromEntries(ASK_KINDS.map((k) => [k, phrases(tr(`ask_words_${k}`, undefined, ""))]));
}

/** The games a sentence can name: the Collection's, and what the engine last saw installed on every
 *  saved PS5. Read each time the bar opens; no PS5 is asked. */
function useNames(open: boolean): Named[] {
  const library = useCollectionStore((s) => s.library);
  const [installed, setInstalled] = useState<Array<{ title_id: string; title: string }>>([]);
  useEffect(() => {
    if (!open) return;
    let live = true;
    gamesApi
      .installed()
      .then((l) => live && setInstalled(l))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [open]);
  return useMemo(() => {
    const all = new Map<string, Named>();
    const put = (id: string, name: string) => {
      if (id && name && !all.has(id.toUpperCase())) all.set(id.toUpperCase(), { id, names: [name] });
    };
    for (const g of collectionGames(library)) put(g.game_id, g.title);
    for (const g of installed) put(g.title_id, g.title);
    return [...all.values()];
  }, [library, installed]);
}

/** What `query` asks for, while the bar is open. */
export function useAsk(open: boolean, query: string): { asked: Asked[]; games: Named[] } {
  const tr = useTr();
  const lang = useLangStore((s) => s.lang);
  const consoles = useRosterStore((s) => s.profiles);
  const games = useNames(open);
  const words = useMemo(() => (lang === "en" ? [ENGLISH] : [wordsOf(tr), ENGLISH]), [lang, tr]);
  const named = useMemo(() => consoles.map((c) => ({ id: c.id, names: [c.name, hostOf(c.host)].filter(Boolean) })), [consoles]);
  const asked = useMemo(() => (open ? understand(query, words, named, games) : []), [open, query, words, named, games]);
  return { asked, games };
}
