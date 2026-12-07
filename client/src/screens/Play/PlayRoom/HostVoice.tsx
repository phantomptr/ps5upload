import { useEffect, useState, useSyncExternalStore } from "react";
import { Mic, MicOff } from "lucide-react";

import { Button } from "../../../components";
import { VoiceHowChoice, VoiceTrouble } from "../../../join/RoomOverlay";
import { commsRefusedText, useRoomLink } from "../../../join/roomLink";
import { hostRoom } from "../../../lib/room/hostRoom";
import { hostVoice, setHostVoiceMode } from "../../../lib/room/hostVoice";
import { micAvailability } from "../../../lib/room/roomVoice";
import { useVoiceControls } from "../../../lib/room/voiceControls";
import { useTr } from "../../../state/lang";
import { SecureVersionLink, useEngineHttps } from "../../Settings/SecureConnection";

/** The host on the engine's web page over plain http: the mic needs the secure page. */
export function HostInsecureVoiceNote() {
  const tr = useTr();
  const https = useEngineHttps();
  return (
    <div className="space-y-1" data-testid="room-host-voice-insecure">
      <p>{tr("room_voice_insecure_host", undefined, "Voice needs a secure page, and this one came over plain http.")}</p>
      <SecureVersionLink https={https} />
      {!https && <p>{tr("room_voice_insecure_host_fix", undefined, "Open the web page as https, or as http://localhost on the engine's computer.")}</p>}
    </div>
  );
}

/**
 * The host's own voice in their room (design 7A.5, desktop/phone host): the mic (off until turned
 * on), Mic on/off or push to talk (` or TOUCHPAD + R1, or the Hold to talk button), who is
 * talking, each person's volume here, and the voice numbers. The voice lives as long as the room
 * (lib/room/hostVoice.ts): closing this panel leaves the mic as it is.
 */
export function HostVoice({ ensureNotice, voiceMode }: { ensureNotice: () => Promise<boolean>; voiceMode: "off" | "ptt" | "open" }) {
  const tr = useTr();
  const snap = useRoomLink(hostRoom);
  const voice = hostVoice();
  const mic = useSyncExternalStore(voice.subscribe, voice.getState, voice.getState);
  useSyncExternalStore(voice.subscribe, voice.getVersion, voice.getVersion);
  useEffect(() => setHostVoiceMode(voiceMode), [voiceMode]);
  const start = async () => {
    if (!(await ensureNotice())) return;
    hostRoom.acceptNotice();
    await voice.start();
  };
  useVoiceControls({ on: voiceMode !== "off", voice, bus: hostRoom.chords, mayTalk: voiceMode !== "off", start, onChat: () => {} });
  const [stats, setStats] = useState({ inKbps: 0, outKbps: 0 });
  useEffect(() => {
    const t = setInterval(() => setStats(voice.meter.read()), 1000);
    return () => clearInterval(t);
  }, [voice]);
  if (voiceMode === "off") return null;
  const ptt = voice.ptt;
  const toggle = async () => {
    if (mic === "live") return voice.stop();
    await start();
  };
  const refused = snap.refused ? commsRefusedText(tr, snap.refused) : null;
  const others = snap.people.filter((p) => p.sid !== snap.you);
  return (
    <section className="space-y-2" data-testid="room-host-voice" data-state={mic}>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant={mic === "live" ? "primary" : "secondary"} leftIcon={mic === "live" ? <Mic size={14} /> : <MicOff size={14} />} onClick={() => void toggle()} data-testid="room-host-mic">
          {mic === "live" ? tr("room_mic_off", undefined, "Mic off") : tr("room_mic_on", undefined, "Mic on")}
        </Button>
        {mic === "live" && ptt && (
          <button
            type="button"
            className={`select-none rounded-full border border-[var(--color-border)] px-3 py-1 text-xs ${voice.talk.held ? "bg-[var(--color-good)] text-white" : ""}`}
            onPointerDown={() => voice.hold(true)}
            onPointerUp={() => voice.hold(false)}
            onPointerLeave={() => voice.hold(false)}
            onPointerCancel={() => voice.hold(false)}
            data-testid="room-host-ptt"
          >
            {tr("room_hold_to_talk", undefined, "Hold to talk")}
          </button>
        )}
        <span className="text-xs tabular-nums text-[var(--color-muted)]" data-testid="room-host-voice-stats">
          {tr("room_voice_stats", { in: stats.inKbps, out: stats.outKbps }, `Voice ${stats.inKbps} kb/s in · ${stats.outKbps} out`)}
        </span>
      </div>
      <div className="text-xs text-[var(--color-muted)]">
        <VoiceHowChoice voice={voice} />
      </div>
      {mic === "live" && !ptt && (
        <p className="text-xs text-[var(--color-muted)]">{tr("room_open_mic_hint", undefined, "Open mic. Use headphones so others don't hear the game twice.")}</p>
      )}
      <VoiceTrouble state={mic} avail={micAvailability()} insecureNote={<HostInsecureVoiceNote />} className="text-xs text-[var(--color-warn)]" />
      {refused && <p className="text-xs text-[var(--color-warn)]">{refused}</p>}
      {others.length > 0 && (
        <ul className="space-y-1 text-sm">
          {others.map((p) => {
            const pv = voice.person(p.sid);
            return (
              <li key={p.sid} className="flex items-center gap-2">
                <span className={`min-w-0 flex-1 truncate ${snap.speaking.includes(p.sid) ? "rounded px-1 ring-2 ring-[var(--color-good)]" : ""}`}>{p.name}</span>
                <input
                  type="range"
                  min={0}
                  max={200}
                  step={10}
                  value={pv.pct}
                  onChange={(e) => voice.setPerson(p.sid, { pct: Number(e.target.value) })}
                  aria-label={tr("room_volume_of", { name: p.name }, `${p.name}'s volume`)}
                  className="w-24"
                />
                <button type="button" className="text-xs underline" onClick={() => voice.setPerson(p.sid, { muted: !pv.muted })}>
                  {pv.muted ? tr("room_unmute", undefined, "Unmute") : tr("room_mute", undefined, "Mute")}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
