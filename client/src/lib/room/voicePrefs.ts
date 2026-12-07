// This device's own choices for room voice and chat, kept between visits: how the mic works
// ("Mic on/off", the default, sends only speech; "Push to talk" sends while the key or button is
// held), and whether the first-time tip for chatting and talking was shown here.

import { safeGetItem, safeSetItem } from "../safeStorage";

export type VoiceHow = "open" | "ptt";

const HOW_KEY = "ps5upload.room.voiceHow";
const TIP_KEY = "ps5upload.room.tipSeen";

/** "open" (Mic on/off with voice detection) unless this device chose push to talk. */
export function voiceHow(): VoiceHow {
  return safeGetItem(HOW_KEY) === "ptt" ? "ptt" : "open";
}

export function setVoiceHow(how: VoiceHow): void {
  safeSetItem(HOW_KEY, how);
}

/** The first-time "how to chat and talk here" tip: shown once per device. */
export function roomTipSeen(): boolean {
  return safeGetItem(TIP_KEY) === "1";
}

export function markRoomTipSeen(): void {
  safeSetItem(TIP_KEY, "1");
}
