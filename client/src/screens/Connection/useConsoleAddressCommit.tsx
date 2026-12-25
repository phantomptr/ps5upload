import { useCallback, useRef, useState } from "react";

import { Button, Modal } from "../../components";
import { moveActiveConsole } from "../../state/movedConsole";
import { addConsoleByAddress, addressChoiceNeeded } from "../../state/roster";
import { useConnectionStore } from "../../state/connection";
import { useTr } from "../../state/lang";

export type AddressChoice = "add" | "move" | "cancel";

/** "Is this a different PS5?": the question for an address that may be a saved PS5's new one. */
export function AddressChoiceDialog({
  old,
  next,
  onAnswer,
}: {
  old: string;
  /** The address in question; null while nothing is asked. */
  next: string | null;
  onAnswer: (c: AddressChoice) => void;
}) {
  const tr = useTr();
  return (
    <Modal
      open={next !== null}
      onClose={() => onAnswer("cancel")}
      title={tr("connection_address_choice_title", undefined, "Is this a different PS5?")}
      size="sm"
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={() => onAnswer("cancel")}>
            {tr("cancel", undefined, "Cancel")}
          </Button>
          <Button variant="secondary" size="sm" onClick={() => onAnswer("move")} data-testid="address-choice-move">
            {tr("connection_address_choice_move", undefined, "Same PS5, new address")}
          </Button>
          <Button variant="primary" size="sm" onClick={() => onAnswer("add")} data-testid="address-choice-add">
            {tr("connection_address_choice_add", undefined, "Add as another PS5")}
          </Button>
        </div>
      }
    >
      <p className="text-sm">
        {tr(
          "connection_address_choice_body",
          { old, next: next ?? "" },
          "{next} is not in your list of consoles. Add it as another PS5, or tell the app the PS5 at {old} has moved there? A move keeps its wake and Remote Play keys.",
        )}
      </p>
    </Modal>
  );
}

/**
 * Committing a typed address. An address the roster has not got, on a console the app has seen,
 * may be another PS5 or the same one somewhere new. Re-pointing without asking threw the first
 * console out of the roster and left its wake and Remote Play keys on the second, so the person
 * says which. A console never seen has nothing to lose, so a typo there is just corrected.
 *
 * `commit` resolves false when they cancelled: the address did not change.
 */
export function useConsoleAddressCommit(): {
  commit: (value: string, beforeChange?: () => void) => Promise<boolean>;
  dialog: React.ReactNode;
} {
  const [asking, setAsking] = useState<{ value: string; answer: (c: AddressChoice) => void } | null>(null);
  // Blur fires as the dialog takes focus: one question per commit.
  const open = useRef(false);
  const commit = useCallback(async (value: string, beforeChange?: () => void) => {
    if (open.current) return false;
    let choice: AddressChoice = "move";
    if (addressChoiceNeeded(value)) {
      open.current = true;
      choice = await new Promise<AddressChoice>((answer) => setAsking({ value, answer }));
      open.current = false;
      setAsking(null);
    }
    if (choice === "cancel") return false;
    beforeChange?.();
    if (choice === "add") addConsoleByAddress(value);
    else moveActiveConsole(value);
    return true;
  }, []);
  const current = useConnectionStore((s) => s.host);
  const dialog = (
    <AddressChoiceDialog old={current} next={asking?.value ?? null} onAnswer={(c) => asking?.answer(c)} />
  );
  return { commit, dialog };
}
