import { useState, type ReactNode } from "react";
import { X } from "lucide-react";

import { useTr } from "../../state/lang";

/** What was closed, until the app restarts: it lies over the PS5's own menus, and who plays without
 *  sound on purpose does not need it each session (#1254). Another reason still shows. */
const closed = new Set<string>();

/** Why a stream is silent, over the picture, with a button to close it. Key it by `reason`. */
export function SoundNote({ reason, low, testId, children }: { reason: string; low: boolean; testId: string; children: ReactNode }) {
  const tr = useTr();
  const [gone, setGone] = useState(() => closed.has(reason));
  if (gone) return null;
  return (
    <div
      className={`absolute right-3 z-20 flex max-w-[70%] items-start gap-2 rounded-2xl bg-black/70 px-3 py-1 text-xs text-white/90 ${low ? "top-16" : "top-3"}`}
      data-testid={testId}
      data-reason={reason}
      role="status"
    >
      <span className="min-w-0">🔇 {children}</span>
      <button
        type="button"
        className="shrink-0 rounded-full p-1 hover:bg-white/15"
        aria-label={tr("dismiss", undefined, "Dismiss")}
        data-testid={`${testId}-dismiss`}
        onClick={() => {
          closed.add(reason);
          setGone(true);
        }}
      >
        <X size={14} />
      </button>
    </div>
  );
}
