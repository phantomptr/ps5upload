// Choosing, making and sharing the keys on Touchpad & keyboard (#1200): part of its settings.

import { useState } from "react";

import { writeClipboard } from "../../lib/clipboard";
import { fromText, READY_MADE, toText, type KeyLayout } from "../../lib/keyLayouts";
import { findLayout, newLayoutId, useKeyLayouts } from "../../state/keyLayouts";
import { useTr, type Translator } from "../../state/lang";

export function layoutName(tr: Translator, l: KeyLayout): string {
  if (l.id === "game") return tr("kl_ready_game", undefined, "Game keys (WASD)");
  if (l.id === "menu") return tr("kl_ready_menu", undefined, "Arrows and Enter");
  if (l.id === "full") return tr("kl_ready_full", undefined, "Full keyboard");
  return l.name || tr("kl_unnamed", undefined, "My keys");
}

export function KeyLayoutPanel({ onEdit }: { onEdit: (l: KeyLayout) => void }) {
  const tr = useTr();
  const { mine, chosen, choose, save, remove } = useKeyLayouts();
  const now = findLayout(mine, chosen);
  const own = !!now && mine.some((l) => l.id === now.id);
  const [pasting, setPasting] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [sure, setSure] = useState(false);
  const small = "min-h-9 rounded-full bg-white/15 px-3 text-xs disabled:opacity-40";
  const calm = () => {
    setNote(null);
    setSure(false);
    setPasting(false);
  };
  return (
    <div className="space-y-2 border-t border-white/15 pt-3" data-testid="key-layouts">
      <label className="flex flex-col gap-1">
        {tr("kl_title", undefined, "Keys on the touchpad")}
        <select
          value={now?.id ?? ""}
          onChange={(e) => {
            calm();
            choose(e.target.value);
          }}
          className="h-10 rounded-lg border border-white/30 bg-black px-2 text-sm"
        >
          <option value="">{tr("kl_none", undefined, "None")}</option>
          {[...READY_MADE, ...mine].map((l) => (
            <option key={l.id} value={l.id}>
              {layoutName(tr, l)}
            </option>
          ))}
        </select>
      </label>
      {own && now && (
        <input
          type="text"
          value={now.name}
          maxLength={40}
          placeholder={tr("kl_unnamed", undefined, "My keys")}
          aria-label={tr("kl_name", undefined, "Layout name")}
          onChange={(e) => save({ ...now, name: e.target.value })}
          className="h-9 w-full select-text rounded-lg border border-white/30 bg-black px-2 text-base"
        />
      )}
      <div className="flex flex-wrap gap-1.5">
        <button
          type="button"
          className={small}
          onClick={() => {
            calm();
            // A ready-made one, or none, is edited as the person's own copy.
            if (own && now) onEdit(now);
            else onEdit({ id: newLayoutId(), name: now ? layoutName(tr, now) : "", up: now?.up ?? [], side: now?.side ?? [] });
          }}
        >
          {now ? tr("kl_edit", undefined, "Edit keys") : tr("kl_new", undefined, "Make my own")}
        </button>
        {now && (
          <button
            type="button"
            className={small}
            onClick={() => {
              calm();
              void writeClipboard(toText({ ...now, name: layoutName(tr, now) })).then((ok) =>
                setNote(
                  ok
                    ? tr("kl_shared", undefined, "Copied. Send it to a friend: they choose Paste a layout.")
                    : tr("kl_not_copied", undefined, "It could not be copied here."),
                ),
              );
            }}
          >
            {tr("kl_share", undefined, "Copy to share")}
          </button>
        )}
        <button
          type="button"
          className={small}
          onClick={() => {
            const open = !pasting;
            calm();
            setPasting(open);
          }}
        >
          {tr("kl_paste", undefined, "Paste a layout")}
        </button>
        {own && now && (
          <button
            type="button"
            className={`${small} ${sure ? "bg-red-600" : ""}`}
            onClick={() => {
              if (!sure) return setSure(true);
              calm();
              remove(now.id);
            }}
          >
            {sure ? tr("kl_delete_sure", undefined, "Tap again to delete") : tr("delete", undefined, "Delete")}
          </button>
        )}
      </div>
      {pasting && (
        <textarea
          rows={2}
          autoFocus
          aria-label={tr("kl_paste_here", undefined, "Paste the text you were sent")}
          placeholder={tr("kl_paste_here", undefined, "Paste the text you were sent")}
          className="w-full select-text rounded-lg border border-white/30 bg-black px-2 py-1 text-base [-webkit-touch-callout:default]"
          onChange={(e) => {
            const text = e.target.value;
            if (!text.trim()) return;
            const l = fromText(text, newLayoutId());
            if (!l) return setNote(tr("kl_bad", undefined, "That isn't a layout from PS5Upload."));
            calm();
            save(l);
          }}
        />
      )}
      {note && (
        <p role="status" className="text-xs text-white/70">
          {note}
        </p>
      )}
    </div>
  );
}
