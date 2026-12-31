// Send text to the PS5 (#1446): the open dialog's PS5, and the keyboard type picked for each PS5 on
// this device. The text itself is only in the dialog, while it is open: never here, never stored.

import { create } from "zustand";

import { hostOf } from "../lib/addr";
import { safeGetItem, safeSetItem } from "../lib/safeStorage";
import { sendTextApi, type SendTextState } from "../api/sendText";

const KEY = "ps5upload.send_text_layout.v1";

function load(): Record<string, string> {
  try {
    const raw = JSON.parse(safeGetItem(KEY) ?? "{}") as Record<string, unknown>;
    return Object.fromEntries(Object.entries(raw ?? {}).filter((e): e is [string, string] => typeof e[1] === "string"));
  } catch {
    return {};
  }
}

interface State {
  /** The PS5 the dialog is open for. */
  host: string | null;
  layouts: Record<string, string>;
  open: (host: string) => void;
  close: () => void;
  setLayout: (host: string, layout: string) => void;
}

export const useSendTextStore = create<State>((set, get) => ({
  host: null,
  layouts: load(),
  open: (host) => set({ host }),
  close: () => set({ host: null }),
  setLayout: (host, layout) => {
    const layouts = { ...get().layouts, [hostOf(host)]: layout };
    set({ layouts });
    safeSetItem(KEY, JSON.stringify(layouts));
  },
}));

export function openSendText(host: string): void {
  useSendTextStore.getState().open(host);
}

/** The keyboard type to start with: the person's own pick, else what the PS5 says, else none. */
export function layoutFor(
  layouts: Record<string, string>,
  host: string,
  known: readonly { id: string }[],
  ps5: string | null,
): string {
  const picked = layouts[hostOf(host)];
  return [picked, ps5].find((id) => !!id && known.some((l) => l.id === id)) ?? "";
}

export const running = (s: SendTextState | null) => s?.state === "starting" || s?.state === "typing";

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Follows the typing to its end. A status that can't be read is asked for again a few times: the
 *  engine types on without us. */
export async function followSendText(
  host: string,
  first: SendTextState,
  onState: (s: SendTextState) => void,
  pollMs = 500,
): Promise<SendTextState> {
  let now = first;
  let missed = 0;
  onState(now);
  while (running(now)) {
    await wait(pollMs);
    try {
      now = await sendTextApi.status(host);
      missed = 0;
      onState(now);
    } catch (e) {
      if (++missed >= 5) throw e;
    }
  }
  return now;
}
