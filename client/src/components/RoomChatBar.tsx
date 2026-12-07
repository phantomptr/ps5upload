import { useEffect, useRef, useState } from "react";
import { Send } from "lucide-react";

import { ChatPace, cleanChat, MAX_CHAT, QUICK_IDS, quickText, type ChatMode } from "../lib/room/chat";
import { useTr } from "../state/lang";

/**
 * The chat bar over the bottom of the game (a computer): Enter opened it, Enter sends, Esc closes.
 * Every key typed here stays here (none reaches the game). In a room with quick messages only,
 * it is the row of quick messages.
 */
export function RoomChatBar({
  mode,
  publicRoom,
  onSend,
  ensureNotice,
  onClose,
}: {
  mode: Exclude<ChatMode, "off">;
  publicRoom: boolean;
  onSend: (m: { quick: number } | { text: string }) => void | Promise<unknown>;
  ensureNotice: () => Promise<boolean>;
  onClose: () => void;
}) {
  const tr = useTr();
  const [text, setText] = useState("");
  const [slow, setSlow] = useState(false);
  const pace = useRef(new ChatPace());
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // The typing box when the room takes typed lines, else the first quick message.
    const el = box.current?.querySelector<HTMLElement>("input") ?? box.current?.querySelector<HTMLElement>("button");
    el?.focus();
  }, []);
  const send = async (m: { quick: number } | { text: string }) => {
    if (!(await ensureNotice())) return;
    if (!pace.current.take()) {
      setSlow(true);
      window.setTimeout(() => setSlow(false), 2000);
      return;
    }
    await onSend(m);
    onClose();
  };
  // Keys belong to the bar while it is open: none reach the game's keyboard controller.
  const keep = (e: React.KeyboardEvent) => {
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    }
  };
  return (
    <div
      ref={box}
      className="anim-rise pointer-events-auto absolute inset-x-2 bottom-3 z-40 mx-auto max-w-xl space-y-1.5 rounded-xl bg-black/80 p-2 text-white shadow-lg"
      onKeyDown={keep}
      onKeyUp={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      data-testid="room-chat-bar"
    >
      <div className="flex gap-1 overflow-x-auto pb-0.5" role="group" aria-label={tr("room_quick", undefined, "Quick messages")}>
        {QUICK_IDS.map((id) => (
          <button
            key={id}
            type="button"
            className="shrink-0 rounded-full bg-white/15 px-2.5 py-1 text-xs hover:bg-white/25 focus:bg-white/30 focus:outline-none"
            onClick={() => void send({ quick: id })}
            data-testid={`room-chat-bar-quick-${id}`}
          >
            {quickText(tr, id)}
          </button>
        ))}
      </div>
      {mode === "on" && (
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const t = cleanChat(text, { publicRoom });
            if (!t) return onClose();
            void send({ text: t });
          }}
        >
          <input
            value={text}
            onChange={(e) => setText(e.target.value)}
            maxLength={MAX_CHAT}
            placeholder={tr("room_chat_type", undefined, "Type a message…")}
            aria-label={tr("room_chat_type", undefined, "Type a message…")}
            className="min-w-0 flex-1 rounded-lg border border-white/20 bg-black px-3 py-1.5 text-sm outline-none focus:border-white/60"
            data-testid="room-chat-bar-input"
          />
          <button type="submit" className="rounded-full bg-white/15 px-3 text-xs hover:bg-white/25" aria-label={tr("room_chat_send", undefined, "Send")}>
            <Send size={14} />
          </button>
        </form>
      )}
      <p className="text-[11px] text-white/60">
        {slow ? <span className="text-amber-300">{tr("room_chat_slow", undefined, "Slow down")}</span> : tr("room_chat_bar_hint", undefined, "Enter sends · Esc closes")}
      </p>
    </div>
  );
}
