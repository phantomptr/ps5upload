import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { MessageCircle, Mic, MicOff, Users, X } from "lucide-react";

import { PingBars } from "../components/PingBars";
import { RoomChatBar } from "../components/RoomChatBar";
import { RoomChatBox } from "../components/RoomChatBox";
import { quickText, unread, hideRude } from "../lib/room/chat";
import { RoomVoice, micAvailability } from "../lib/room/roomVoice";
import { voiceForTier } from "../lib/room/voice";
import { typingIn, useVoiceControls, VoiceKeys } from "../lib/room/voiceControls";
import { markRoomTipSeen, roomTipSeen } from "../lib/room/voicePrefs";
import { useTr } from "../state/lang";
import { readTier } from "./routeTier";
import { commsRefusedText, useRoomLink, type RoomLink } from "./roomLink";
import { useRoomPad } from "./roomPad";
import { useRoomStripWidth } from "./roomStrip";

/** How long a chat line stays over the game. */
const LINE_MS = 6000;

/**
 * The room over the game (design 7.2, 7.5, 7A): a strip top-right with this device's ping, the
 * host's PS5 link, who is talking, chat (with an unread count) and the mic; the newest chat lines
 * over the game (fading after 6 s); the chat bar (Enter on a computer) and a drawer (a sheet on a
 * phone) with the seats, the whole chat, the mic choice, per-person volume and voice numbers.
 * Guests use it over their game; the host over their own full-screen game (with `voice`, their
 * room-long voice). Nothing shows for a host without rooms.
 */
export function RoomOverlay({
  link,
  ownRttMs,
  ownTier,
  ensureNotice,
  onRules,
  touch = false,
  voice: shared,
  host = false,
  insecureNote,
}: {
  link: RoomLink;
  /** This page's own reading, when the room push hasn't said yet. */
  ownRttMs: number | null;
  ownTier: string | null;
  /** Shows the responsibility notice when this device hasn't accepted it (true once accepted). */
  ensureNotice: (what: "chat" | "voice") => Promise<boolean>;
  onRules: () => void;
  /** Touch controls are on screen: a phone's layout (big mic, chat sheet, lines at the top). */
  touch?: boolean;
  /** A voice that outlives this view (the host's); else this view has its own. */
  voice?: RoomVoice;
  /** The host's own view of their room. */
  host?: boolean;
  /** What to say when the page is not secure (the mic needs https). */
  insecureNote?: ReactNode;
}) {
  const tr = useTr();
  const snap = useRoomLink(link);
  const room = snap.room;
  const [open, setOpen] = useState(false);
  const [bar, setBar] = useState(false);
  const [tip, setTip] = useState(false);
  // People hidden on this device (by name): their voice muted, their chat lines not shown here.
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());
  const [told, setTold] = useState<ReadonlySet<number>>(() => new Set());
  const own = useMemo(() => (shared ? null : new RoomVoice({ sendBinary: (b) => link.sendBinary(b), mic: (m) => link.mic(m) })), [link, shared]);
  const voice = (shared ?? own)!;
  const micState = useSyncExternalStore(voice.subscribe, voice.getState, voice.getState);
  // Held / how / volumes: redraw on every change.
  useSyncExternalStore(voice.subscribe, voice.getVersion, voice.getVersion);
  useEffect(() => {
    if (!own) return;
    link.onVoice = (d) => own.onBundle(d);
    return () => {
      link.onVoice = null;
      own.close();
    };
  }, [link, own]);
  // The room's rules for talking, and this connection's tier (Poor pauses voice). The host's
  // shared voice follows the room by itself (lib/room/hostVoice.ts).
  const youTier = readTier(room?.you?.tier ?? ownTier);
  useEffect(() => {
    if (!own) return;
    own.setTalk({
      room: snap.voiceMode ?? room?.voice ?? "off",
      hostMuted: snap.muted.voice,
      paused: snap.voicePaused || snap.kbps === 0 || voiceForTier(youTier).paused,
    });
    if (snap.kbps > 0) own.setRate(snap.kbps, snap.frameMs);
  }, [own, snap.voiceMode, room?.voice, snap.muted.voice, snap.voicePaused, youTier, snap.kbps, snap.frameMs]);
  // The notice on this device, then the engine told (it sends chat and voice only after).
  const notice = async (what: "chat" | "voice"): Promise<boolean> => {
    const ok = await ensureNotice(what);
    if (ok && (!snap.comms?.accepted || snap.needNotice)) link.acceptNotice();
    return ok;
  };
  const noticeRef = useRef(notice);
  useEffect(() => {
    noticeRef.current = notice;
  });
  const startMic = useCallback(async () => {
    if (!(await noticeRef.current("voice"))) return;
    await voice.start();
  }, [voice]);
  const shown = !!(room || snap.comms);
  const chatMode = snap.comms?.chat ?? room?.chat ?? "off";
  const chatOn = chatMode !== "off";
  const caps = snap.comms?.caps ?? room?.caps ?? [];
  const voiceOn = (snap.voiceMode ?? room?.voice ?? "off") !== "off" && caps.includes("voice");
  // A viewer listens; the mic is theirs only when the host lets them talk.
  const viewer = snap.viewer;
  const micOn = voiceOn && (!viewer || viewer.talk);
  // TOUCHPAD + △ opens the chat (a drawer: a controller can pick a quick message there).
  const onChat = useCallback(() => {
    setBar(false);
    setOpen((o) => !o);
  }, []);
  // The big button's hold: a tap let go before the mic is on leaves it silent.
  const startRef = useRef(startMic);
  useEffect(() => {
    startRef.current = startMic;
  });
  const touchKeys = useMemo(() => new VoiceKeys(voice, startRef), [voice]);
  useEffect(() => () => touchKeys.talkUp(), [touchKeys]);
  useVoiceControls({ on: shown && (chatOn || voiceOn), voice, bus: link.chords, mayTalk: micOn, start: startMic, onChat });
  // Enter opens the chat bar (a computer): before the game's own key handling, never while typing.
  useEffect(() => {
    if (!shown || !chatOn || touch || bar || open) return;
    const down = (e: KeyboardEvent) => {
      if (e.key !== "Enter" || e.repeat || e.ctrlKey || e.metaKey || e.altKey || typingIn(e.target)) return;
      const t = e.target as Element | null;
      if (t?.closest?.("button, a, [role='button']")) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      setBar(true);
    };
    window.addEventListener("keydown", down, true);
    return () => window.removeEventListener("keydown", down, true);
  }, [shown, chatOn, touch, bar, open]);
  const [now, setNow] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    if (open) link.markSeen();
  }, [open, snap.lines.length, link]);
  useEffect(() => {
    if (!micOn && micState === "live" && !shared) voice.stop();
  }, [micOn, micState, voice, shared]);
  // The first time this device is in a room: how to chat and talk here.
  useEffect(() => {
    if (shown && (chatOn || voiceOn) && !roomTipSeen()) setTip(true);
  }, [shown, chatOn, voiceOn]);
  // The top bar keeps this much clear, so the strip is never drawn over it.
  const strip = useRef<HTMLDivElement>(null);
  const pad = useRoomPad(strip, shown && touch);
  // (Under the touchpad it is away from the bar, which then keeps its whole width.)
  useRoomStripWidth(strip, shown && pad?.at !== "under");
  // A swipe down on the phone's sheet closes it.
  const swipe = useRef<number | null>(null);
  if (!shown) return null;
  const refusedLine = snap.refused && now - snap.refused.at < 4000 ? commsRefusedText(tr, snap.refused) : null;
  const seats = room?.players.length
    ? room.players.map((p, i) => ({ key: `${p.seat ?? i}-${p.name}`, name: p.name, seat: p.seat, you: p.you, color: p.color, sid: snap.people.find((x) => x.name === p.name)?.sid ?? null }))
    : snap.people.map((p) => ({ key: `s${p.sid}`, name: p.name, seat: p.player, you: p.sid === snap.you, color: null as [number, number, number] | null, sid: p.sid }));
  const unreadN = unread(snap.lines, snap.seen);
  const recent = snap.lines.filter((l) => now - l.at < LINE_MS && !hidden.has(l.from)).slice(touch ? -2 : -3);
  const publicRoom = room?.visibility === "public";
  const avail = micAvailability();
  const ptt = voice.ptt;
  const roomPtt = voice.talk.room === "ptt";
  const live = micState === "live";
  // Sending now: the mic on (Mic on/off), or the talk key held (push to talk).
  const onAir = live && (!ptt || voice.talk.held);
  const talkers = snap.speaking
    .filter((sid) => sid !== snap.you)
    .map((sid) => snap.people.find((p) => p.sid === sid)?.name)
    .filter((n): n is string => !!n && !hidden.has(n));
  const toggleMic = async () => {
    if (live) return voice.stop();
    await startMic();
  };
  // A phone: one big mic button (tap: on/off; push to talk: press and hold), a red dot while it
  // sends. With the on-screen controller it is part of the strip, clear of the buttons (#1236).
  const bigMic = micOn && touch && !open && (
    <button
      type="button"
      className={`pointer-events-auto ${pad ? "relative h-11 w-11 shrink-0" : "absolute end-3 top-1/3 z-30 h-14 w-14"} flex select-none items-center justify-center rounded-full text-white shadow-lg [-webkit-touch-callout:none] ${onAir ? "bg-red-600" : live ? "bg-black/70 ring-2 ring-white/60" : "bg-black/60"}`}
      onPointerDown={(e) => {
        e.stopPropagation();
        if (ptt) void touchKeys.talkDown();
      }}
      onPointerUp={(e) => {
        e.stopPropagation();
        if (ptt) touchKeys.talkUp();
      }}
      onPointerCancel={() => ptt && touchKeys.talkUp()}
      onClick={(e) => {
        e.stopPropagation();
        if (!ptt) void toggleMic();
      }}
      onContextMenu={(e) => e.preventDefault()}
      aria-pressed={live}
      aria-label={ptt ? tr("room_hold_to_talk", undefined, "Hold to talk") : live ? tr("room_mic_off", undefined, "Mic off") : tr("room_mic_on", undefined, "Mic on")}
      data-testid="room-big-mic"
      data-state={micState}
    >
      {live ? <Mic size={pad ? 20 : 26} /> : <MicOff size={pad ? 20 : 26} />}
      {onAir && <span className="absolute end-1 top-1 h-3 w-3 rounded-full border-2 border-white bg-red-500" aria-hidden data-testid="room-big-mic-live" />}
    </button>
  );
  const chip = "pointer-events-auto flex items-center gap-1.5 rounded-full bg-black/60 px-2.5 py-1 text-xs text-white";
  const lineText = (l: (typeof recent)[number]) => (l.quick != null ? quickText(tr, l.quick) : publicRoom ? hideRude(l.text ?? "") : l.text);
  return (
    <>
      <div
        ref={strip}
        // Under the touchpad it is drawn over the page's card (which opens in the middle when the
        // picture is touched or a mouse moves over it), so chat and the mic can always be reached.
        className={`pointer-events-none absolute flex flex-wrap items-center gap-1.5 ${
          pad?.at === "under" ? "z-30 inset-x-[30%] justify-center" : "z-20 end-2 top-2 max-w-[min(60%,26rem)] justify-end"
        }`}
        style={pad?.at === "under" ? { top: pad.top } : undefined}
        // A press on the strip is the strip's, not a tap on the game: that tap shows the page's
        // card, which could open under the finger and take the release (the chat never opened).
        onPointerDown={(e) => e.stopPropagation()}
        data-testid="room-strip"
        data-pad={pad?.at}
      >
        {!host && (
          <span className={chip} data-testid="room-strip-you">
            {tr("room_you", undefined, "You")}
            <PingBars compact tier={youTier} ms={room?.you?.rttMs ?? ownRttMs} testId="room-strip-you-bars" />
          </span>
        )}
        {room?.hostLink && (
          <span className={chip} data-testid="room-strip-host">
            {tr("rooms_host_ps5", undefined, "Host's PS5")}
            <PingBars compact tier={readTier(room.hostLink.tier)} ms={room.hostLink.rttMs} testId="room-strip-host-bars" />
          </span>
        )}
        {voiceOn && talkers.length > 0 && (
          <span className={`${chip} max-w-[12rem]`} aria-label={tr("room_talking_now", undefined, "Talking")} data-testid="room-strip-talking">
            <Mic size={12} className="shrink-0 text-green-400" aria-hidden />
            <span className="truncate text-[11px]">{talkers.join(", ")}</span>
          </span>
        )}
        {(chatOn || voiceOn) && (
          <button type="button" className={pad ? `${chip} min-h-11 min-w-11 justify-center` : chip} onClick={() => setOpen(true)} aria-label={tr("room_chat", undefined, "Chat")} data-testid="room-strip-chat">
            <MessageCircle size={touch ? (pad ? 20 : 18) : 14} />
            {unreadN > 0 && (
              <span className="rounded-full bg-red-500 px-1.5 text-[10px] font-bold" data-testid="room-strip-unread">
                {unreadN}
              </span>
            )}
          </button>
        )}
        {micOn && !touch && (
          <button
            type="button"
            className={`${chip} ${onAir ? "ring-2 ring-red-500" : ""}`}
            onClick={() => void toggleMic()}
            aria-pressed={live}
            aria-label={live ? tr("room_mic_off", undefined, "Mic off") : tr("room_mic_on", undefined, "Mic on")}
            data-testid="room-strip-mic"
            data-state={micState}
          >
            {live ? <Mic size={14} /> : <MicOff size={14} />}
            {onAir && <span className="h-2 w-2 rounded-full bg-red-500" aria-hidden />}
          </button>
        )}
        {micOn && !touch && live && ptt && (
          <button
            type="button"
            className={`${chip} select-none ${voice.talk.held ? "bg-green-600" : ""}`}
            onPointerDown={(e) => {
              e.stopPropagation();
              voice.hold(true);
            }}
            onPointerUp={() => voice.hold(false)}
            onPointerLeave={() => voice.hold(false)}
            onPointerCancel={() => voice.hold(false)}
            data-testid="room-strip-ptt"
          >
            {tr("room_hold_to_talk", undefined, "Hold to talk")}
          </button>
        )}
        {pad && bigMic}
      </div>
      {/* A phone with no on-screen controller: the big mic button on its own. */}
      {!pad && bigMic}
      {!viewer && snap.readyUntil != null && now < snap.readyUntil && !snap.saidReady && (
        <div className="pointer-events-auto absolute left-1/2 top-12 z-30 -translate-x-1/2 rounded-full bg-black/80 px-4 py-2 text-sm text-white" data-testid="room-ready">
          <button type="button" className="font-semibold" onClick={() => link.ready()} data-testid="room-ready-yes">
            {tr("room_ready_q", undefined, "Ready?")} ✓
          </button>
        </div>
      )}
      {refusedLine && !open && (
        <p className="pointer-events-none absolute left-1/2 top-12 z-30 -translate-x-1/2 rounded-full bg-black/80 px-3 py-1 text-xs text-white" data-testid="room-refused">
          {refusedLine}
        </p>
      )}
      {!open && !bar && recent.length > 0 && (
        <ul
          className={`pointer-events-none absolute start-2 z-20 max-w-[70%] space-y-0.5 text-xs text-white ${touch ? "top-12" : "bottom-14"}`}
          data-testid="room-chat-recent"
        >
          {recent.map((l) => (
            <li
              key={l.n}
              className="anim-rise w-fit rounded bg-black/55 px-2 py-0.5 transition-opacity duration-1000 [overflow-wrap:anywhere]"
              style={{ opacity: now - l.at > LINE_MS - 1500 ? 0 : 1 }}
            >
              <b>{l.mine ? tr("room_chat_you", undefined, "You") : l.from}:</b> {lineText(l)}
            </li>
          ))}
        </ul>
      )}
      {bar && chatOn && !snap.muted.chat && (
        <RoomChatBar mode={chatMode} publicRoom={publicRoom} ensureNotice={() => notice("chat")} onSend={(m) => void link.chat(m)} onClose={() => setBar(false)} />
      )}
      {tip && !open && (
        <div
          className="anim-rise pointer-events-auto absolute left-1/2 top-14 z-40 w-[min(22rem,calc(100%-1.5rem))] -translate-x-1/2 space-y-1.5 rounded-xl bg-black/85 p-3 text-xs text-white shadow-lg"
          // Under the chat and mic it is about (44 px high, and a gap).
          style={pad?.at === "under" ? { top: pad.top + 52 } : undefined}
          onPointerDown={(e) => e.stopPropagation()}
          data-testid="room-tip"
        >
          <p className="text-sm font-semibold">{tr("room_tip_title", undefined, "Chat and talk here")}</p>
          {touch ? (
            <p>{tr("room_tip_touch", undefined, "Tap the chat button at the top to chat. Tap the mic button to talk.")}</p>
          ) : (
            <p>{tr("room_tip_keys", undefined, "Keyboard: Enter to chat. Tap ` to turn your mic on or off (hold it in push to talk).")}</p>
          )}
          <p>{tr("room_tip_pad", undefined, "Controller: TOUCHPAD + △ chat · TOUCHPAD + L1 mic on/off · hold TOUCHPAD + R1 to talk.")}</p>
          <button
            type="button"
            className="rounded-full bg-white/20 px-3 py-1 font-semibold hover:bg-white/30"
            onClick={() => {
              markRoomTipSeen();
              setTip(false);
            }}
            data-testid="room-tip-ok"
          >
            {tr("room_tip_ok", undefined, "Got it")}
          </button>
        </div>
      )}
      {open && (
        <div
          className={
            touch
              ? "anim-sheet pointer-events-auto absolute inset-x-0 bottom-0 z-50 max-h-[80%] space-y-3 overflow-y-auto rounded-t-2xl bg-neutral-950/95 p-4 pt-2 text-white"
              : "pointer-events-auto absolute inset-y-0 end-0 z-40 w-full max-w-sm space-y-3 overflow-y-auto bg-neutral-950/95 p-4 text-white"
          }
          data-testid="room-drawer"
          data-sheet={touch ? "" : undefined}
          onPointerDown={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            // Keys in the drawer stay there (none reach the game); Esc closes it.
            e.stopPropagation();
            if (e.key === "Escape") setOpen(false);
          }}
          onKeyUp={(e) => e.stopPropagation()}
          onTouchStart={(e) => {
            const el = e.currentTarget;
            swipe.current = el.scrollTop <= 0 ? e.touches[0].clientY : null;
          }}
          onTouchMove={(e) => {
            if (touch && swipe.current != null && e.touches[0].clientY - swipe.current > 70) {
              swipe.current = null;
              setOpen(false);
            }
          }}
        >
          {touch && <div className="mx-auto h-1.5 w-10 rounded-full bg-white/30" aria-hidden />}
          <div className="flex items-center gap-2">
            <Users size={16} />
            <h3 className="min-w-0 flex-1 truncate text-sm font-semibold">{room?.name ?? tr("room_title", undefined, "Play Room")}</h3>
            <button type="button" onClick={() => setOpen(false)} aria-label={tr("rp_phone_close", undefined, "Close")} className="rounded p-1 hover:bg-white/10" data-testid="room-drawer-close">
              <X size={16} />
            </button>
          </div>
          {chatOn && (
            <RoomChatBox
              dark
              lines={snap.lines}
              mode={chatMode}
              mutedByHost={snap.muted.chat}
              publicRoom={publicRoom}
              rude={publicRoom}
              ensureNotice={() => notice("chat")}
              onSend={(m) => void link.chat(m)}
              hidden={hidden}
            />
          )}
          <ul className="space-y-1 text-sm" data-testid="room-drawer-seats">
            {seats.map((p) => {
              const id = p.sid ?? -1;
              const speaking = p.sid != null && snap.speaking.includes(p.sid);
              const pv = voice.person(id);
              return (
                <li key={p.key} className="flex items-center gap-2">
                  <span className="inline-block h-2.5 w-2.5 rounded-full" style={{ background: p.color ? `rgb(${p.color.join(",")})` : "#888" }} />
                  <span className={`min-w-0 flex-1 truncate ${speaking ? "rounded px-1 ring-2 ring-green-400" : ""}`}>
                    {p.seat ? `${p.seat} · ` : ""}
                    {p.name}
                    {p.you ? ` (${tr("room_you", undefined, "You")})` : ""}
                  </span>
                  {voiceOn && !p.you && p.sid != null && (
                    <>
                      <input
                        type="range"
                        min={0}
                        max={200}
                        step={10}
                        value={pv.pct}
                        onChange={(e) => voice.setPerson(id, { pct: Number(e.target.value) })}
                        aria-label={tr("room_volume_of", { name: p.name }, `${p.name}'s volume`)}
                        className="w-20"
                      />
                      <button type="button" className="text-xs underline" onClick={() => voice.setPerson(id, { muted: !pv.muted })}>
                        {pv.muted ? tr("room_unmute", undefined, "Unmute") : tr("room_mute", undefined, "Mute")}
                      </button>
                    </>
                  )}
                  {!p.you && (
                    <button
                      type="button"
                      className="text-xs underline"
                      onClick={() => {
                        const on = !hidden.has(p.name);
                        const next = new Set(hidden);
                        if (on) next.add(p.name);
                        else next.delete(p.name);
                        setHidden(next);
                        if (p.sid != null) voice.setPerson(p.sid, { muted: on });
                      }}
                      data-testid="room-hide-person"
                    >
                      {hidden.has(p.name) ? tr("room_show_person", undefined, "Show") : tr("room_hide_person", undefined, "Hide")}
                    </button>
                  )}
                  {!host && !p.you && p.sid != null && p.sid !== 0 && (
                    <button
                      type="button"
                      className="text-xs underline disabled:no-underline disabled:opacity-50"
                      disabled={told.has(p.sid)}
                      onClick={() => {
                        if (p.sid != null && link.flag(p.sid)) setTold(new Set([...told, p.sid]));
                      }}
                      data-testid="room-tell-host"
                    >
                      {told.has(p.sid) ? tr("room_told_host", undefined, "Host told") : tr("room_tell_host", undefined, "Tell the host")}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
          {!!room?.viewers.length && (
            <p className="text-xs text-white/70" data-testid="room-drawer-viewers">
              {tr("join_watching", undefined, "Watching")}:{" "}
              {room.viewers.map((v) => (v.you ? `${v.name} (${tr("room_you", undefined, "You")})` : v.name)).join(", ")}
            </p>
          )}
          {voiceOn && !micOn && (
            <p className="text-xs text-white/70" data-testid="room-voice-listen">
              {tr("room_voice_listen", undefined, "You're listening. The host decides which viewers may talk.")}
            </p>
          )}
          {micOn && (
            <div className="space-y-1.5 text-xs text-white/70" data-testid="room-drawer-voice">
              <VoiceHowChoice voice={voice} dark />
              {touch && (
                <button type="button" className="rounded-full bg-white/15 px-3 py-1 text-white" onClick={() => void toggleMic()} data-testid="room-drawer-mic">
                  {live ? tr("room_mic_off", undefined, "Mic off") : tr("room_mic_on", undefined, "Mic on")}
                </button>
              )}
              <VoiceTrouble state={micState} avail={avail} insecureNote={insecureNote} />
              {snap.muted.voice && <p>{tr("room_voice_host_muted", undefined, "The host muted your mic")}</p>}
              {voice.talk.paused && <p>{tr("room_voice_paused", undefined, "Voice paused: your connection needs it for the game")}</p>}
              {live && !ptt && <p>{tr("room_open_mic_hint", undefined, "Open mic. Use headphones so others don't hear the game twice.")}</p>}
              {roomPtt && <p>{tr("room_voice_room_ptt", undefined, "This room uses push to talk.")}</p>}
              <VoiceStats voice={voice} />
            </div>
          )}
          {refusedLine && <p className="text-xs text-amber-300" data-testid="room-drawer-refused">{refusedLine}</p>}
          <button type="button" className="text-xs text-white/60 underline" onClick={onRules} data-testid="room-rules">
            {tr("room_notice_link", undefined, "Rules & responsibility")}
          </button>
        </div>
      )}
    </>
  );
}

/** "Mic on/off" (only speech goes) or "Push to talk", kept on this device. */
export function VoiceHowChoice({ voice, dark = false }: { voice: RoomVoice; dark?: boolean }) {
  const tr = useTr();
  useSyncExternalStore(voice.subscribe, voice.getVersion, voice.getVersion);
  const roomPtt = voice.talk.room === "ptt";
  const how = roomPtt ? "ptt" : voice.talk.how;
  const base = "rounded-full px-3 py-1 text-xs disabled:opacity-50";
  const on = dark ? "bg-white text-black" : "bg-[var(--color-accent-solid)] text-white";
  const off = dark ? "bg-white/15 text-white" : "border border-[var(--color-border)]";
  return (
    <div className="space-y-1" data-testid="room-voice-how">
      <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label={tr("room_voice_how", undefined, "How your mic works")}>
        {(["open", "ptt"] as const).map((h) => (
          <button
            key={h}
            type="button"
            role="radio"
            aria-checked={how === h}
            disabled={roomPtt && h === "open"}
            className={`${base} ${how === h ? on : off}`}
            onClick={() => voice.setHow(h)}
            data-testid={`room-voice-how-${h}`}
          >
            {h === "open" ? tr("room_voice_how_open", undefined, "Mic on/off") : tr("room_voice_how_ptt", undefined, "Push to talk")}
          </button>
        ))}
      </div>
      <p>
        {how === "open"
          ? tr("room_voice_how_open_hint", undefined, "Only your voice is sent, never silence. Tap ` or TOUCHPAD + L1 to turn the mic on or off.")
          : tr("room_voice_how_ptt_hint", undefined, "Hold ` or TOUCHPAD + R1 to talk.")}
      </p>
    </div>
  );
}

/** Why the mic can't go on here, in words: blocked, an http page, a browser without voice. */
export function VoiceTrouble({
  state,
  avail,
  insecureNote,
  className = "",
}: {
  state: string;
  avail: "ok" | "insecure" | "unsupported";
  insecureNote?: ReactNode;
  className?: string;
}) {
  const tr = useTr();
  if (state === "denied")
    return <p className={className}>{tr("room_voice_denied", undefined, "The microphone is blocked for this page. Allow it in the browser's settings.")}</p>;
  if (avail === "insecure" || state === "insecure")
    return <div className={className} data-testid="room-voice-insecure">{insecureNote ?? <p>{tr("room_voice_insecure", undefined, "To talk too, open the secure invite link.")}</p>}</div>;
  if (avail === "unsupported" || state === "unsupported")
    return (
      <p className={className} data-testid="room-voice-unsupported">
        {tr("room_voice_unsupported", undefined, "Voice can't run in this device's browser. Chat still works.")}
      </p>
    );
  if (state === "error") return <p className={className}>{tr("room_voice_error", undefined, "The mic didn't start. Check that no other app is using it.")}</p>;
  return null;
}

/** "Voice 24 kb/s in · 12 out" for the stats (design 7A.1b, Measured). */
function VoiceStats({ voice }: { voice: RoomVoice }) {
  const tr = useTr();
  const [m, setM] = useState({ inKbps: 0, outKbps: 0 });
  useEffect(() => {
    const t = setInterval(() => setM(voice.meter.read()), 1000);
    return () => clearInterval(t);
  }, [voice]);
  return (
    <p className="tabular-nums" data-testid="room-voice-stats">
      {tr("room_voice_stats", { in: m.inKbps, out: m.outKbps }, `Voice ${m.inKbps} kb/s in · ${m.outKbps} out`)}
    </p>
  );
}
