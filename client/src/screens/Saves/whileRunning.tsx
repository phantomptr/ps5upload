import type { ReactNode } from "react";

import type { RunningAnswer, WhileRunning } from "../../api/saveBackup";
import { useConfirm, type ConfirmChoice } from "../../components/ConfirmDialog";
import { useTr } from "../../state/lang";
import { useSaveGameName } from "./gameNames";

type Tr = ReturnType<typeof useTr>;

/** What a Back up now of a running game's save offers, the first one picked to start with. */
export function runningChoices(tr: Tr): ConfirmChoice[] {
  return [
    { value: "later", label: tr("saves_running_later", undefined, "When the game is closed") },
    { value: "now", label: tr("saves_running_now", undefined, "Back up now anyway") },
  ];
}

/** Backs up through `send`; when the engine says the save's game is running, `choose` asks what to
 *  do before anything is copied. Null: the person cancelled. */
export async function backUpAsking<T extends RunningAnswer>(
  send: (whileRunning: WhileRunning) => Promise<T>,
  choose: () => Promise<string | null>,
): Promise<T | null> {
  const first = await send("ask");
  if (!first.running) return first;
  const picked = await choose();
  return picked === "later" || picked === "now" ? send(picked) : null;
}

/** [`backUpAsking`] with its dialog (`dialog` goes in the tree). */
export function useBackUpAsking(): {
  backUp: <T extends RunningAnswer>(
    game: () => string | Promise<string>,
    send: (whileRunning: WhileRunning) => Promise<T>,
  ) => Promise<T | null>;
  dialog: ReactNode;
} {
  const tr = useTr();
  const { choose, dialog } = useConfirm();
  return {
    backUp: (game, send) =>
      backUpAsking(send, async () =>
        choose({
          title: tr("saves_running_title", { game: await game() }, "{game} is running"),
          message: tr(
            "saves_running_body",
            undefined,
            "It may be saving right now. When should its save be backed up?",
          ),
          choices: runningChoices(tr),
        }),
      ),
    dialog,
  };
}

/** "Will be backed up when the game is closed". */
export function waitsText(tr: Tr): string {
  return tr("saves_running_waits", undefined, "Will be backed up when the game is closed");
}

/** The games a Back up now of every save left for when they are closed. */
export function RunWaits({ waiting }: { waiting: Record<string, string[]> | undefined }) {
  const titles = [...new Set(Object.values(waiting ?? {}).flat())];
  if (titles.length === 0) return null;
  return (
    <ul className="mt-1 text-xs text-[var(--color-muted)]" data-testid="backup-run-waiting">
      {titles.map((id) => (
        <RunWait key={id} titleId={id} />
      ))}
    </ul>
  );
}

function RunWait({ titleId }: { titleId: string }) {
  const tr = useTr();
  const { name } = useSaveGameName(titleId);
  return (
    <li className="break-words">
      {name ?? titleId}: {waitsText(tr)}
    </li>
  );
}
