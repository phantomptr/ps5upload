// The room's talk keys, the same everywhere: ` on a keyboard (a tap turns the mic on or off; in
// push to talk, held is talking), and on a controller TOUCHPAD + L1 (mic on/off), TOUCHPAD + R1
// held (talk) and TOUCHPAD + △ (chat), from the pad loops through the room link's chord bus.

import { useEffect, useMemo, useRef } from "react";

import type { ChordBus } from "./padChords";
import type { RoomVoice } from "./roomVoice";
import { DEFAULT_PTT_KEY, releasePttOnLeave, setPttKeyInUse } from "./voice";

/** What a press does, without React (tested). */
export class VoiceKeys {
  private want = false;
  /** The mic was turned on only for this hold (Mic on/off with the mic off): off again after. */
  private justForHold = false;

  constructor(
    readonly voice: RoomVoice,
    /** Turn the mic on (the notice first when this device hasn't accepted it). */
    private readonly starter: { readonly current: () => Promise<void> },
  ) {}

  get live(): boolean {
    return this.voice.getState() === "live";
  }

  async toggle(): Promise<void> {
    if (this.live) {
      this.justForHold = false;
      this.voice.stop();
      return;
    }
    await this.starter.current();
  }

  /** Talk key down (` held in push to talk, TOUCHPAD + R1). */
  async talkDown(): Promise<void> {
    this.want = true;
    if (this.live) {
      this.voice.hold(true);
      return;
    }
    this.justForHold = !this.voice.ptt;
    await this.starter.current();
    if (!this.live) {
      this.justForHold = false;
      return;
    }
    if (this.want) this.voice.hold(true);
    else this.talkUp();
  }

  talkUp(): void {
    this.want = false;
    this.voice.hold(false);
    if (this.justForHold && this.live) {
      this.justForHold = false;
      this.voice.stop();
    }
  }

  /** The keyboard: ` tapped (Mic on/off) or held (push to talk). */
  key(down: boolean, repeat: boolean): void {
    if (this.voice.ptt) {
      if (down && !repeat) void this.talkDown();
      else if (!down) this.talkUp();
      return;
    }
    if (down && !repeat) void this.toggle();
  }
}

/** True for a key typed into a field (the chat bar, a name box): never a talk key. */
export function typingIn(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  if (!el || typeof el !== "object") return false;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || !!el.isContentEditable;
}

// Two views of one voice (the host's Room panel and their full-screen game) may both be up: the
// newest one answers the keys, so a press never toggles twice.
const owners = new Map<RoomVoice, symbol[]>();

function own(voice: RoomVoice, id: symbol): () => void {
  owners.set(voice, [...(owners.get(voice) ?? []), id]);
  return () => {
    const left = (owners.get(voice) ?? []).filter((x) => x !== id);
    if (left.length) owners.set(voice, left);
    else owners.delete(voice);
  };
}

/** This view answers the keys for `voice` (the newest one up). */
export function answers(voice: RoomVoice, id: symbol): boolean {
  const list = owners.get(voice);
  return !!list && list[list.length - 1] === id;
}

/** Wires a room view's keys and controller chords to its voice and chat while `on`. */
export function useVoiceControls(o: {
  on: boolean;
  voice: RoomVoice;
  bus: ChordBus;
  /** May this person talk at all (voice on in the room, a viewer the host lets talk). */
  mayTalk: boolean;
  start: () => Promise<void>;
  onChat: () => void;
}): void {
  const { on, voice, bus, mayTalk } = o;
  const startRef = useRef(o.start);
  const chatRef = useRef(o.onChat);
  useEffect(() => {
    startRef.current = o.start;
    chatRef.current = o.onChat;
  });
  const keys = useMemo(() => new VoiceKeys(voice, startRef), [voice]);
  const [id] = useMemo(() => [Symbol("room-view")], []);
  useEffect(() => (on ? own(voice, id) : undefined), [on, voice, id]);
  // Controller chords (the pad loop holds their buttons back from the game while this listens).
  useEffect(() => {
    if (!on) return;
    const off = bus.on((e) => {
      if (!answers(voice, id)) return;
      if (e === "chat") return chatRef.current();
      if (!mayTalk) return;
      if (e === "mic") void keys.toggle();
      else if (e === "talk_down") void keys.talkDown();
      else keys.talkUp();
    });
    // No talk_up comes once this stops listening: let go here, or the mic stays open.
    return () => {
      off();
      keys.talkUp();
    };
  }, [on, bus, mayTalk, voice, keys, id]);
  // The ` key: before the game's own key handling (capture), never while typing.
  useEffect(() => {
    if (!on || !mayTalk) return;
    setPttKeyInUse(DEFAULT_PTT_KEY);
    const handle = (e: KeyboardEvent, down: boolean) => {
      if (!answers(voice, id) || e.code !== DEFAULT_PTT_KEY || typingIn(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      keys.key(down, e.repeat);
    };
    const down = (e: KeyboardEvent) => handle(e, true);
    const up = (e: KeyboardEvent) => handle(e, false);
    window.addEventListener("keydown", down, true);
    window.addEventListener("keyup", up, true);
    // No key-up arrives once the window is left: let go, or the mic stays open.
    const undoLeave = releasePttOnLeave(() => keys.talkUp());
    return () => {
      window.removeEventListener("keydown", down, true);
      window.removeEventListener("keyup", up, true);
      undoLeave();
      if (!owners.has(voice)) setPttKeyInUse(null);
    };
  }, [on, mayTalk, voice, keys, id]);
}
