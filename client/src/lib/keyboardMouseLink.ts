// The PS5's mouse and keyboard from this device with no stream: the engine's
// `/api/ps5/vinput/ws` (vinput_api.rs), opened again when it drops.

import { KbmSender, readKbmStatus, type KbmStatus } from "./kbmInput";

/** A closed socket is opened again this much later. */
const RECONNECT_MS = 2000;

export class KeyboardMouseLink {
  private ws: WebSocket | null = null;
  private retry = 0;
  readonly sender = new KbmSender({
    send: (m) => {
      if (this.ws?.readyState !== WebSocket.OPEN) return false;
      this.ws.send(m instanceof Uint8Array ? m : JSON.stringify(m));
      return true;
    },
  });

  constructor(private readonly url: string) {}

  /** Opens it; `onStatus` gets what the engine says (null: not connected). Returns the close. */
  start(onStatus: (s: KbmStatus | null) => void): () => void {
    let gone = false;
    const open = () => {
      const s = new WebSocket(this.url);
      this.ws = s;
      s.onmessage = (e) => {
        if (gone || typeof e.data !== "string") return;
        try {
          const next = readKbmStatus((JSON.parse(e.data) as { kbm?: unknown }).kbm);
          if (next) onStatus(next);
        } catch {
          // Not a message of ours.
        }
      };
      s.onclose = () => {
        if (gone || this.ws !== s) return;
        this.ws = null;
        // The PS5 let go of everything with the socket: the next one starts with nothing held.
        this.sender.releaseAll();
        onStatus(null);
        this.retry = window.setTimeout(open, RECONNECT_MS);
      };
    };
    open();
    return () => {
      gone = true;
      window.clearTimeout(this.retry);
      this.sender.dispose();
      this.ws?.close();
      this.ws = null;
    };
  }
}
