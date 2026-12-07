// The host's own room voice, for as long as their room is open (not as long as a panel is): the
// Room panel, the full-screen game and the shortcuts all use this one. It is turned off when the
// room's voice goes off or the room closes (endHostVoice), never because a panel closed.

import { hostRoom } from "./hostRoom";
import { RoomVoice } from "./roomVoice";

let voice: RoomVoice | null = null;
let unwatch: (() => void) | null = null;

/** The host's voice (made on first use). */
export function hostVoice(): RoomVoice {
  if (voice) return voice;
  const v = new RoomVoice({ sendBinary: (b) => hostRoom.sendBinary(b), mic: (m) => hostRoom.mic(m) });
  voice = v;
  hostRoom.onVoice = (d) => v.onBundle(d);
  // The engine's word on the room's voice and this host's rate, whoever is on screen.
  const follow = () => {
    const s = hostRoom.snap();
    const mode = s.voiceMode ?? s.comms?.voice ?? null;
    if (mode) v.setTalk({ room: mode, hostMuted: false, paused: s.voicePaused || s.kbps === 0 });
    if (s.kbps > 0) v.setRate(s.kbps, s.frameMs);
    // The room's voice went off (or the room closed and the engine said so): the mic too.
    if (mode === "off" && v.getState() === "live") v.stop();
    // One host voice at a time: PS5Upload Play on the TV turned the host's mic on there, so this
    // computer's mic stops (turning it on here takes it back). Only when that happens, not on
    // every update while the engine has not yet heard this computer's own "on".
    if (s.micFrom === "tv" && lastFrom !== "tv" && v.getState() === "live") v.stop();
    lastFrom = s.micFrom;
  };
  let lastFrom = hostRoom.snap().micFrom;
  unwatch = hostRoom.subscribe(follow);
  follow();
  return v;
}

/** The room's mode as the host's own settings say it (before the engine's word arrives). */
export function setHostVoiceMode(mode: "off" | "ptt" | "open"): void {
  const v = hostVoice();
  if (!hostRoom.snap().voiceMode) v.setTalk({ room: mode });
  if (mode === "off" && v.getState() === "live") v.stop();
}

/** The room closed (or this page's Play Together ended): the mic off, the voice let go. */
export function endHostVoice(): void {
  if (!voice) return;
  unwatch?.();
  unwatch = null;
  hostRoom.onVoice = null;
  voice.close();
  voice = null;
}
