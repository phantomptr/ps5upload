import { kbmErrorBlock, type KbmBlock, type KbmStatus } from "../../lib/kbmInput";
import type { KbmConsoleCaps } from "../../state/kbm";

/** What the Keyboard & mouse page (KeyboardMouse.tsx) shows. */
export type KeyboardMouseStage =
  | "ready"
  | "no_ps5"
  | "app_only"
  | "connecting"
  | "starting"
  | "streaming"
  | "taken"
  | "no_user"
  | { blocked: KbmBlock };

export function keyboardMouseStage(s: {
  host: string;
  /** The engine runs on this device (it takes this input from nowhere else). */
  here: boolean;
  caps: KbmConsoleCaps | null;
  status: KbmStatus | null;
  taken: boolean;
  blocked: KbmBlock;
}): KeyboardMouseStage {
  if (!s.here) return "app_only";
  if (!s.host) return "no_ps5";
  if (!s.caps) return "connecting";
  if (s.status?.err === "rp_session_owns_input") return "streaming";
  if (s.taken) return "taken";
  if (s.status?.err === "vinput_no_user") return "no_user";
  if (s.caps.companion === "starting" || s.status?.err === "vinput_starting") return "starting";
  if (!s.caps.mouse) return { blocked: s.blocked };
  if (s.status?.on && s.status.mouse) return "ready";
  // The helper went away, or could not make the mouse after all: said, not "Connecting…" for ever.
  const block = s.status?.on ? kbmErrorBlock(s.status.err) : null;
  return block ? { blocked: block } : "connecting";
}
