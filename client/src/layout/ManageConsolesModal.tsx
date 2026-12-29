import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { ChevronDown, ChevronRight, ChevronUp, Pencil, Plus } from "lucide-react";

import { ConsoleNameEditor } from "../components/ConsoleNameEditor";
import { Modal } from "../components/Modal";
import { useActiveProfile, useRosterStore } from "../state/roster";
import { useTr } from "../state/lang";
import { ConsoleAvatar, useConsoleNow } from "./ConsoleAvatar";

/** What the console is doing, in words. */
function NowLine({ host }: { host: string }) {
  return <div className="truncate text-xs text-[var(--color-muted)]">{useConsoleNow(host).text}</div>;
}

/** Manage PS5s: the order of the list (every list of consoles follows it), each console's
 *  name (renamed in place, #1061), and a way to each console's card, where it is re-addressed or
 *  removed. */
export function ManageConsolesModal({ onClose }: { onClose: () => void }) {
  const tr = useTr();
  const navigate = useNavigate();
  const profiles = useRosterStore((s) => s.profiles);
  const reorder = useRosterStore((s) => s.reorder);
  const rename = useRosterStore((s) => s.rename);
  const active = useActiveProfile();
  const [renaming, setRenaming] = useState<string | null>(null);
  // Focus goes back to the row's Rename button when the field closes.
  const listRef = useRef<HTMLUListElement | null>(null);
  const refocus = useRef<string | null>(null);
  useEffect(() => {
    if (renaming || !refocus.current) return;
    const id = refocus.current;
    refocus.current = null;
    listRef.current?.querySelector<HTMLElement>(`[data-rename-for="${CSS.escape(id)}"]`)?.focus();
  }, [renaming]);
  const endRename = (id: string, name?: string) => {
    if (name !== undefined) rename(id, name);
    refocus.current = id;
    setRenaming(null);
  };

  return (
    <Modal open onClose={onClose} title={tr("roster_manage_title", undefined, "Manage PS5s")} size="md" bodyClassName="">
      <div className="p-4 text-sm" data-testid="roster-manage-modal">
        <ul className="space-y-2" ref={listRef}>
          {profiles.map((p, index) => (
            <li
              key={p.id}
              className={`flex flex-wrap items-center gap-2 rounded-[var(--radius-field)] border p-2.5 text-xs ${
                p.id === active?.id ? "border-[var(--color-accent)]" : "border-[var(--color-border)]"
              }`}
            >
              <div className="flex shrink-0 flex-col">
                <button
                  type="button"
                  disabled={index === 0}
                  onClick={() => reorder(index, index - 1)}
                  aria-label={tr("roster_move_up_aria", { name: p.name }, `Move ${p.name} up`)}
                  title={tr("roster_move_up", undefined, "Move up")}
                  className="rounded-full p-1 text-[var(--color-muted)] hover:bg-[var(--color-surface)] hover:text-[var(--color-text)] disabled:cursor-not-allowed disabled:opacity-30"
                >
                  <ChevronUp size={13} />
                </button>
                <button
                  type="button"
                  disabled={index === profiles.length - 1}
                  onClick={() => reorder(index, index + 1)}
                  aria-label={tr("roster_move_down_aria", { name: p.name }, `Move ${p.name} down`)}
                  title={tr("roster_move_down", undefined, "Move down")}
                  className="rounded-full p-1 text-[var(--color-muted)] hover:bg-[var(--color-surface)] hover:text-[var(--color-text)] disabled:cursor-not-allowed disabled:opacity-30"
                >
                  <ChevronDown size={13} />
                </button>
              </div>
              <ConsoleAvatar host={p.host} name={p.name} size={32} />
              <div className="min-w-0 flex-1 basis-[10rem]">
                {renaming === p.id ? (
                  <ConsoleNameEditor
                    name={p.name}
                    host={p.host}
                    onSave={(name) => endRename(p.id, name)}
                    onCancel={() => endRename(p.id)}
                    className="mb-1 max-w-full"
                    testId="roster-rename-editor"
                  />
                ) : (
                  <div dir="auto" className="truncate font-medium rtl:[text-align:right]" data-testid="roster-name">
                    {p.name}
                  </div>
                )}
                <NowLine host={p.host} />
              </div>
              {renaming !== p.id && (
                <button
                  type="button"
                  onClick={() => setRenaming(p.id)}
                  aria-label={tr("console_rename_aria", { name: p.name }, "Rename {name}")}
                  title={tr("console_rename_aria", { name: p.name }, "Rename {name}")}
                  className="inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium text-[var(--color-muted)] hover:bg-[var(--color-surface)] hover:text-[var(--color-text)]"
                  data-rename-for={p.id}
                  data-testid="roster-rename"
                >
                  <Pencil size={12} aria-hidden />
                  {tr("cs_card_rename", undefined, "Rename")}
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  onClose();
                  navigate(`/connection?console=${encodeURIComponent(p.id)}`);
                }}
                className="inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium text-[var(--color-accent-bright)] hover:bg-[var(--color-accent-soft)]"
                data-testid="roster-open-card"
              >
                {tr("cs_pick_open", undefined, "Open")}
                <ChevronRight size={12} className="rtl:rotate-180" />
              </button>
            </li>
          ))}
        </ul>
        <button
          type="button"
          onClick={() => {
            onClose();
            navigate("/connection?add=1");
          }}
          className="mt-3 inline-flex items-center gap-1.5 rounded-full bg-[image:var(--accent-fill)] px-3 py-1.5 text-xs font-semibold text-[var(--color-accent-contrast)] shadow-[var(--accent-glow)] hover:brightness-105"
        >
          <Plus size={12} />
          {tr("cs_add_title", undefined, "Add a PS5")}
        </button>
      </div>
    </Modal>
  );
}
