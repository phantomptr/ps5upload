// Send text to the PS5 (#1446): a line typed into the text field that is open on the console
// (engine vinput_text.rs). No answer holds the text, and nothing here logs it.

import { engineFetch } from "../lib/engineFetch";
import { getEngineUrl } from "../state/engine";

export interface SendTextLayout {
  id: string;
  /** The printable ASCII characters this keyboard has no plain key for. */
  cant_type: string;
}

export interface SendTextSetup {
  /** Why it can't be done now (a code), or null. */
  err: string | null;
  max_chars: number;
  layouts: SendTextLayout[];
  /** The layout the PS5's own keyboard setting names; null when it can't be read. */
  ps5_layout: string | null;
}

export interface SendTextState {
  state: "idle" | "starting" | "typing" | "done" | "stopped" | "failed";
  typed: number;
  total: number;
  err: string | null;
}

/** The engine's refusal, by its code. */
export class SendTextError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

async function ask<T>(path: string, init?: { method: string; body?: unknown }): Promise<T> {
  const res = await engineFetch(`${getEngineUrl()}/api/ps5/vinput/text${path}`, {
    method: init?.method ?? "GET",
    ...(init?.body === undefined
      ? {}
      : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(init.body) }),
  });
  const answer = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok || !answer) throw new SendTextError(answer?.error || "engine");
  return answer;
}

const at = (host: string) => `?host=${encodeURIComponent(host)}`;

export const sendTextApi = {
  setup: (host: string) => ask<SendTextSetup>(`/setup${at(host)}`),
  start: (host: string, text: string, layout: string, enter: boolean) =>
    ask<SendTextState>("", { method: "POST", body: { host, text, layout, enter } }),
  status: (host: string) => ask<SendTextState>(at(host)),
  stop: (host: string) => ask<{ running: boolean }>(at(host), { method: "DELETE" }),
};
