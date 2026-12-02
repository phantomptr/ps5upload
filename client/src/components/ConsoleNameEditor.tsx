import { useEffect, useRef, useState } from "react";
import { Check, X } from "lucide-react";

import { CONSOLE_NAME_MAX, defaultConsoleName } from "../state/roster";
import { useTr } from "../state/lang";

/**
 * A console's name, edited in place (#1061): on its tab at the top of the window and in Manage
 * PS5s. Enter or the check saves, Escape or the cross puts the old name back. An empty field saves
 * as the default name ("PS5 (address)"), which the field shows while it is empty.
 *
 * Leaving the field (a click elsewhere) also cancels: nothing is renamed without the person saying
 * so. The two buttons keep the field focused when pressed, so pressing one is not a leave.
 */
export function ConsoleNameEditor({
  name,
  host,
  onSave,
  onCancel,
  className = "",
  testId,
}: {
  name: string;
  host: string;
  onSave: (name: string) => void;
  onCancel: () => void;
  className?: string;
  testId?: string;
}) {
  const tr = useTr();
  const [value, setValue] = useState(name);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const done = useRef(false);
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    el.select();
  }, []);

  const save = () => {
    if (done.current) return;
    done.current = true;
    onSave(value);
  };
  const cancel = () => {
    if (done.current) return;
    done.current = true;
    onCancel();
  };
  const fallback = defaultConsoleName(host);
  // A pressed button keeps focus on the field (WebKit does not focus a pressed button, so a
  // blur would come first and cancel).
  const keepFocus = (e: React.MouseEvent) => e.preventDefault();

  return (
    <div
      className={`flex shrink-0 select-text items-center gap-1 rounded-full border border-[var(--color-accent)] bg-[var(--color-surface-raised)] py-0.5 ps-1 pe-0.5 ${className}`}
      data-testid={testId}
      onBlur={(e) => {
        if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
        cancel();
      }}
    >
      <input
        ref={inputRef}
        value={value}
        maxLength={CONSOLE_NAME_MAX}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            save();
          } else if (e.key === "Escape") {
            // Only the field: a dialog around it stays open.
            e.preventDefault();
            e.stopPropagation();
            cancel();
          }
        }}
        placeholder={fallback}
        aria-label={tr("console_rename_field", { name }, "New name for {name}")}
        title={tr("console_rename_empty_hint", { name: fallback }, "Leave it empty to use {name}")}
        dir="auto"
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        enterKeyHint="done"
        className="w-36 min-w-0 rounded-full bg-[var(--color-surface)] px-3 py-1 text-sm outline-none sm:w-44"
        data-testid={testId ? `${testId}-input` : undefined}
      />
      <button
        type="button"
        onMouseDown={keepFocus}
        onClick={save}
        aria-label={tr("save", undefined, "Save")}
        title={tr("save", undefined, "Save")}
        className="grid h-7 w-7 shrink-0 place-items-center rounded-full text-[var(--color-good)] hover:bg-[var(--color-surface-3)]"
        data-testid={testId ? `${testId}-save` : undefined}
      >
        <Check size={15} aria-hidden />
      </button>
      <button
        type="button"
        onMouseDown={keepFocus}
        onClick={cancel}
        aria-label={tr("cancel", undefined, "Cancel")}
        title={tr("cancel", undefined, "Cancel")}
        className="grid h-7 w-7 shrink-0 place-items-center rounded-full text-[var(--color-muted)] hover:bg-[var(--color-surface-3)]"
        data-testid={testId ? `${testId}-cancel` : undefined}
      >
        <X size={15} aria-hidden />
      </button>
    </div>
  );
}
