// "Copy to… › Another version of this game" on a PS4 save: pick the other version, confirm, wait.
import { useState } from "react";
import { Check, Gamepad2 } from "lucide-react";

import type { SaveEntry } from "../../api/ps5";
import { Button, Modal } from "../../components";
import { humanizeCaught } from "../../lib/humanizeError";
import { useTr } from "../../state/lang";
import type { ConvertTarget } from "./convertTargets";
import { useSaveGameName } from "./gameNames";

export type ConvertState =
  | { step: "pick" }
  | { step: "confirm"; target: SaveEntry }
  | { step: "busy"; target: SaveEntry }
  | { step: "done"; target: SaveEntry }
  | { step: "failed"; target: SaveEntry; error: string };

export type ConvertEvent =
  | { type: "pick"; target: SaveEntry }
  | { type: "back" | "start" | "done" }
  | { type: "failed"; error: string };

/** The dialog's next step; an event the step doesn't expect changes nothing. */
export function convertStep(s: ConvertState, e: ConvertEvent): ConvertState {
  if (e.type === "pick") return s.step === "pick" ? { step: "confirm", target: e.target } : s;
  if (e.type === "back") return s.step === "confirm" || s.step === "failed" ? { step: "pick" } : s;
  if (e.type === "start") return s.step === "confirm" ? { step: "busy", target: s.target } : s;
  if (s.step !== "busy") return s;
  if (e.type === "done") return { step: "done", target: s.target };
  return e.type === "failed" ? { step: "failed", target: s.target, error: e.error } : s;
}

/** "Space Game (CUSA05678)", or the title ID alone while the name is unknown. */
function useLabel(titleId: string): string {
  const { name } = useSaveGameName(titleId);
  return name ? `${name} (${titleId})` : titleId;
}

function Target({ save, onPick }: { save: SaveEntry; onPick: (s: SaveEntry) => void }) {
  const label = useLabel(save.title_id);
  return (
    <li>
      <button
        type="button"
        data-testid="convert-target"
        onClick={() => onPick(save)}
        className="flex w-full items-center gap-2 rounded-[var(--radius-field)] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-start text-sm hover:bg-[var(--color-surface-raised)]"
      >
        <Gamepad2 size={14} className="shrink-0" aria-hidden />
        {label}
      </button>
    </li>
  );
}

export default function ConvertDialog({
  from,
  targets,
  run,
  onClose,
  onDone,
}: {
  from: SaveEntry;
  targets: ConvertTarget[];
  run: (to: SaveEntry) => Promise<void>;
  onClose: () => void;
  onDone: () => void;
}) {
  const tr = useTr();
  const [state, setState] = useState<ConvertState>({ step: "pick" });
  const go = (e: ConvertEvent) => setState((s) => convertStep(s, e));
  const source = useLabel(from.title_id);
  const target = useLabel(state.step === "pick" ? from.title_id : state.target.title_id);
  const confirm = async (to: SaveEntry) => {
    go({ type: "start" });
    try {
      await run(to);
      go({ type: "done" });
      onDone();
    } catch (e) {
      go({ type: "failed", error: humanizeCaught(e) });
    }
  };
  const back = (
    <Button variant="ghost" size="sm" onClick={() => go({ type: "back" })}>
      {tr("saves_copy_back", undefined, "Back")}
    </Button>
  );
  const close = (
    <Button variant="secondary" size="sm" onClick={onClose}>
      {tr("saves_copy_close", undefined, "Close")}
    </Button>
  );
  let body;
  if (state.step === "pick") {
    body = (
      <>
        <p className="text-sm">
          {tr("saves_convert_pick", { source }, "Copy this user's save of {source} over their save of:")}
        </p>
        {targets.length > 0 ? (
          <ul className="flex max-h-72 flex-col gap-1 overflow-y-auto">
            {targets.map((t) => (
              <Target key={t.save.title_id} save={t.save} onPick={(s) => go({ type: "pick", target: s })} />
            ))}
          </ul>
        ) : (
          <p className="text-sm text-[var(--color-muted)]">
            {tr("saves_convert_none", undefined, "This user has no save of another PS4 game.")}
          </p>
        )}
        <p className="text-xs text-[var(--color-muted)]">
          {tr(
            "saves_convert_hint",
            undefined,
            "Not listed? Start that version once as this user and save, in every slot this save uses.",
          )}
        </p>
      </>
    );
  } else if (state.step === "confirm") {
    body = (
      <>
        <p className="text-sm">
          {tr(
            "saves_convert_confirm",
            { source, target },
            "Replace this user's save of {target} with their save of {source}? The save of {target} is backed up first.",
          )}
        </p>
        <div className="flex justify-end gap-2">
          {back}
          <Button variant="danger" size="sm" onClick={() => void confirm(state.target)} data-testid="convert-replace">
            {tr("saves_copy_replace", undefined, "Replace save")}
          </Button>
        </div>
      </>
    );
  } else if (state.step === "busy") {
    body = <p className="text-sm" role="status">{tr("saves_copy_busy", undefined, "Copying the save. Keep the app open.")}</p>;
  } else if (state.step === "done") {
    body = (
      <>
        <p className="flex items-start gap-2 text-sm">
          <Check size={14} className="mt-0.5 shrink-0 text-[var(--color-good)]" aria-hidden />
          {tr(
            "saves_convert_done",
            { target },
            "Done. Start {target} to load the save. If it doesn't load, put the old one back with Restore….",
          )}
        </p>
        <div className="flex justify-end">{close}</div>
      </>
    );
  } else {
    body = (
      <>
        <p className="text-sm text-[var(--color-bad)]" role="alert">
          {tr("saves_copy_failed", { error: state.error }, "Couldn't copy the save: {error}")}
        </p>
        <div className="flex justify-end gap-2">
          {back}
          {close}
        </div>
      </>
    );
  }
  return (
    <Modal
      open
      onClose={() => state.step !== "busy" && onClose()}
      closeOnScrim={state.step !== "busy"}
      title={tr("saves_convert_title", undefined, "Copy to another version of the game")}
      size="md"
      bodyClassName="flex flex-col gap-3 p-4 sm:p-5"
    >
      {body}
    </Modal>
  );
}
