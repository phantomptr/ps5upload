import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { Check, Loader2, Sparkles } from "lucide-react";
import { QUESTIONS, ABOUT_A_GAME, type Asked, type Named } from "../../lib/ask/understand";
import { shellErrorText } from "../../lib/shellError";
import { log } from "../../state/logs";
import { collectionGames, useCollectionStore } from "../../state/collection";
import { useRosterStore } from "../../state/roster";
import { COVER_THUMB_PX, CollectionCover } from "../../screens/Collection/CollectionCover";
import { useTr } from "../../state/lang";
import { Button } from "../Button";
import { answerTo, taskFor } from "./tasks";

/**
 * One thing the Ask bar understood, as a card: what will happen, on which PS5, and one button to do
 * it. A question is answered in place. Nothing runs before the press, and what ends the jailbreak or
 * cuts something off is asked once more.
 */
export function AskCard({ asked, games, first, onClose }: { asked: Asked; games: Named[]; first: boolean; onClose: () => void }) {
  const tr = useTr();
  const navigate = useNavigate();
  const consoles = useRosterStore((s) => s.profiles);
  const selected = useRosterStore((s) => s.active_id);
  const select = useRosterStore((s) => s.setActive);
  const library = useCollectionStore((s) => s.library);
  const [picked, setPicked] = useState<{ console?: string; game?: string }>({});
  const [step, setStep] = useState<"ask" | "sure" | "busy" | "done">("ask");
  const [said, setSaid] = useState<{ ok: boolean; text: string } | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // The one named, else the one in use, else the only one there is.
  const ps5 = consoles.find((c) => c.id === (picked.console ?? asked.console ?? selected)) ?? (consoles.length === 1 ? consoles[0] : undefined);
  const needsGame = ABOUT_A_GAME.has(asked.kind);
  const nameOf = (id: string) => games.find((g) => g.id === id)?.names[0] ?? id;
  const gameId = picked.game ?? (asked.games.length === 1 ? asked.games[0] : null);
  const about = ps5
    ? { tr, navigate, id: ps5.id, host: ps5.host, name: ps5.name || ps5.host, game: gameId ? { id: gameId, name: nameOf(gameId) } : null }
    : null;
  const art = gameId ? collectionGames(library).find((g) => g.game_id === gameId && (g.local_cover || g.cover_url)) : undefined;
  const question = QUESTIONS.has(asked.kind);
  const answer = useAnswer(question && about ? asked.kind : null, about, nameOf);
  const task = about && !question ? taskFor(asked.kind, about) : null;

  const box = `surface-panel flex gap-3 p-3 ${first ? "border-[var(--color-accent)]" : ""}`;
  const chips = (list: { id: string; label: string }[], on: string | null, pick: (id: string) => void, label: string) => (
    <div role="group" aria-label={label} className="mt-2 flex flex-wrap gap-1.5">
      {list.map((c) => (
        <button key={c.id} type="button" aria-pressed={c.id === on} onClick={() => pick(c.id)} className={`chip min-h-8 px-3 text-xs ${c.id === on ? "bg-[var(--color-accent-soft)] font-semibold" : ""}`}>
          <span dir="auto">{c.label}</span>
        </button>
      ))}
    </div>
  );
  const pickConsole = (id: string) => {
    setPicked((p) => ({ ...p, console: id }));
    setStep("ask");
    setSaid(null);
  };

  if (!consoles.length) return null;
  // The game is not known: what was looked for, and where games are.
  if (needsGame && !asked.games.length)
    return asked.rest ? (
      <p className="px-3 py-2 text-sm text-[var(--color-muted)]" data-testid="ask-no-game">
        {tr("ask_no_game", { game: asked.rest }, "No game called “{game}” was found on your PS5s or in your Collection.")}
      </p>
    ) : null;

  const run = async () => {
    if (!task || !about) return;
    if (task.sure && step === "ask") return setStep("sure");
    setStep("busy");
    setSaid(null);
    log.info("ask", asked.kind);
    try {
      // The page it opens is about this PS5.
      if (task.leaves && about.id !== selected) select(about.id);
      const text = await task.run();
      if (task.leaves && text === null) return onClose();
      if (!alive.current) return;
      setSaid({ ok: true, text: text ?? tr("ask_done", undefined, "Done.") });
      setStep("done");
    } catch (e) {
      if (!alive.current) return;
      setSaid({ ok: false, text: shellErrorText(e instanceof Error ? e.message : String(e), tr) });
      setStep("ask");
    }
  };

  const title = question ? (answer?.title ?? "") : (task?.title ?? tr("ask_which_game", undefined, "Which game?"));
  return (
    <section className={box} aria-label={title} data-testid={`ask-${asked.kind}`}>
      {art ? (
        <span className="h-12 w-12 shrink-0 overflow-hidden rounded-lg" aria-hidden>
          <CollectionCover game={art} size={COVER_THUMB_PX} />
        </span>
      ) : (
        <span className="grid h-12 w-12 shrink-0 place-items-center rounded-lg bg-[var(--color-accent-soft)] text-[var(--color-accent-bright)]">
          <Sparkles size={20} aria-hidden />
        </span>
      )}
      <div className="min-w-0 flex-1">
        <h3 className="text-sm font-semibold" dir="auto">
          {title}
        </h3>
        {question && (
          <p role="status" className="mt-0.5 whitespace-pre-line text-base" data-testid="ask-answer">
            {answer?.text ?? <Loader2 className="h-4 w-4 animate-spin" aria-label={tr("ask_looking", undefined, "Looking…")} />}
          </p>
        )}
        {task?.body && step !== "done" && <p className="mt-0.5 text-xs text-[var(--color-muted)]">{task.body}</p>}
        {consoles.length > 1 && !asked.console && step !== "done" && chips(consoles.map((c) => ({ id: c.id, label: c.name || c.host })), ps5?.id ?? null, pickConsole, tr("ask_which_console", undefined, "Which PS5?"))}
        {needsGame && asked.games.length > 1 && chips(asked.games.map((id) => ({ id, label: nameOf(id) })), gameId, (id) => setPicked((p) => ({ ...p, game: id })), tr("ask_which_game", undefined, "Which game?"))}
        {said && (
          <p role={said.ok ? "status" : "alert"} className={`error-text mt-1 text-sm ${said.ok ? "text-[var(--color-good)]" : "text-[var(--color-bad)]"}`}>
            {said.ok && <Check className="me-1 inline h-4 w-4" aria-hidden />}
            {said.text}
          </p>
        )}
        {task && step !== "done" && (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Button size="sm" variant={task.danger ? "danger" : "primary"} loading={step === "busy"} disabled={step === "busy"} onClick={() => void run()} data-testid={first ? "ask-go" : undefined}>
              {step === "sure" ? tr("ask_sure", { action: task.go }, "{action}: are you sure?") : task.go}
            </Button>
            {step === "sure" && (
              <Button size="sm" variant="ghost" onClick={() => setStep("ask")}>
                {tr("cancel", undefined, "Cancel")}
              </Button>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

type About = Parameters<typeof answerTo>[1];

/** The answer to a question, read once for each PS5 it is asked of. */
function useAnswer(kind: Asked["kind"] | null, about: About | null, nameOf: (id: string) => string): { title: string; text: string } | null {
  const [got, setGot] = useState<{ of: string; title: string; text: string } | null>(null);
  const of = kind && about ? `${kind} ${about.host}` : "";
  const now = useRef({ about, nameOf });
  useEffect(() => {
    now.current = { about, nameOf };
  });
  useEffect(() => {
    const { about: a, nameOf: n } = now.current;
    if (!of || !kind || !a) return;
    let live = true;
    // The person may still be typing: one look once they stop.
    const id = window.setTimeout(() => {
      answerTo(kind, a, n)
        .catch((e: unknown) => ({ title: a.name, text: shellErrorText(e instanceof Error ? e.message : String(e), a.tr) }))
        .then((r) => live && setGot({ of, ...r }));
    }, 250);
    return () => {
      live = false;
      window.clearTimeout(id);
    };
  }, [of, kind]);
  return got && got.of === of ? got : null;
}
