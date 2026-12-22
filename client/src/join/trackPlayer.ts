// An internet guest's picture as a WebRTC video track (#762's design): the engine sends the
// console's pictures as RTP (join_net/rtc.rs), and the browser's own jitter buffer, retransmission
// requests (NACK), keyframe requests (PLI) and decoder play them in a <video>. The sound comes as
// an Opus track beside it when the engine sends one (#720: the browser's jitter buffer, loss
// concealment and lip sync, where the page's own player stuttered on an iPhone), played by the
// same <video>; otherwise it stays on the data channel and plays through the page's own player
// (pad/watchPlayer) as before. The status and the controller stay on the channel. When the engine sends no track (an older engine, the host's
// setting off, an H.265 session this browser has no track for) the same player shows the pictures
// from the channel: this wraps it, and shows whichever is in use.

import type { TrackMedia } from "../lib/joinProtocol";
import type { MsePlayer, SoundReport, WatchPlayer } from "../pad/watchPlayer";

type Inbound = Record<string, number | undefined>;

/** The track's numbers as the page's report to the host (`{"stats": …}`, join.rs PageReport):
 *  the browser's inbound-rtp totals, the decode time and jitter buffer delay averaged since the
 *  last report. Read on demand; getStats is asynchronous, so a report is the last one read. */
export class TrackStats {
  private last: Record<string, number | string> | null = null;
  private was: Inbound = {};

  constructor(private readonly receiver: RTCRtpReceiver) {}

  get frames(): number {
    // The page's report asks this first and sends nothing while it is 0: with no read yet it
    // would stay 0 for good (every guest on the track: "the page never reported its picture").
    if (!this.last) this.read();
    return Number(this.last?.frames ?? 0);
  }

  /** Times the player started the picture again because it stood still (TrackPlayer). */
  restarts = 0;
  /** The track's bytes in so far, by [`poll`] (the report's own read keeps its averages). */
  bytes = 0;

  /** A read of the bytes in only, for the player's watch. */
  poll(): void {
    void this.receiver
      .getStats()
      .then((r) => {
        r.forEach((s: Inbound & { type?: string; kind?: string }) => {
          if (s.type === "inbound-rtp" && s.kind === "video") this.bytes = s.bytesReceived ?? 0;
        });
      })
      .catch(() => {});
  }

  /** The browser's numbers into the report's names. */
  static report(s: Inbound, was: Inbound): Record<string, number | string> {
    const n = (k: string) => s[k] ?? 0;
    const d = (k: string) => n(k) - (was[k] ?? 0);
    const per = (sum: string, count: string) => (d(count) > 0 ? Math.round((d(sum) / d(count)) * 10000) / 10 : 0);
    return {
      frames: n("framesDecoded"),
      dropped: n("framesDropped"),
      stalls: n("freezeCount"),
      stall_ms: Math.round(n("totalFreezesDuration") * 1000),
      decode_ms: per("totalDecodeTime", "framesDecoded"),
      jitter_ms: per("jitterBufferDelay", "jitterBufferEmittedCount"),
      nacks: n("nackCount"),
      plis: n("pliCount"),
      decoder: "track",
    };
  }

  /** The last report, and a new read for the next one. */
  snapshot(): Record<string, number | string> | null {
    this.read();
    const last = this.last;
    return last && this.restarts ? { ...last, restarts: this.restarts } : last;
  }

  private read(): void {
    void this.receiver
      .getStats()
      .then((r) => {
        r.forEach((s: Inbound & { type?: string; kind?: string }) => {
          if (s.type !== "inbound-rtp" || s.kind !== "video") return;
          this.last = TrackStats.report(s, this.was);
          this.was = { ...s };
        });
      })
      .catch(() => {});
  }
}

/** Seconds with no new picture on screen before the player starts it again from its stream. */
export const STILL_S = 3;
/** Restarts in a row that brought no new picture before it is left alone: more would only keep
 *  cutting the sound. A picture that moves again counts anew. */
export const RESTARTS_MAX = 5;

export class TrackPlayer {
  readonly video = document.createElement("video");
  private readonly wrap = document.createElement("div");
  private media: TrackMedia | null = null;
  private trackStats: TrackStats | null = null;
  /** The sound plays from the <video> (the audio track). */
  private audio = false;
  /** The guest started the sound (a tap: browsers play sound only after one) and muted it. */
  private soundOn = false;
  private muted = false;
  /** The picture standing still: checked every second while the track plays. */
  private watch: ReturnType<typeof setInterval> | null = null;
  private lastShown = 0;
  private stillFor = 0;
  private sinceRestart = 0;
  private restartsInRow = 0;

  constructor(readonly inner: WatchPlayer | MsePlayer) {
    const v = this.video;
    v.muted = v.autoplay = v.playsInline = true;
    v.className = "block h-full w-full object-contain";
    v.dataset.testid = "track-video";
    this.wrap.className = "h-full w-full";
    this.wrap.append(v, inner.element);
    // A live picture has no pause: a browser that paused it (an iPhone's, when the page moves the
    // picture or changes what's around it) gets it going again at once.
    v.addEventListener("pause", () => {
      if (this.media) this.play();
    });
    // Each picture put on screen, where the browser says so (Safari 15.4+, Chrome).
    const rvfc = (v as HTMLVideoElement & { requestVideoFrameCallback?: (cb: () => void) => number }).requestVideoFrameCallback;
    if (typeof rvfc === "function") {
      const shown = () => {
        this.lastShown++;
        rvfc.call(v, shown);
      };
      rvfc.call(v, shown);
    }
    this.setTrack(null);
  }

  get element(): HTMLElement {
    return this.wrap;
  }

  /** The track's picture is on screen: decoded and sized (frame counts come only with a stats
   *  read, which a viewer's page doesn't make). */
  get showing(): boolean {
    return !!this.media && this.video.readyState >= 2 && this.video.videoWidth > 0;
  }

  /** What the picture did: the track's numbers while it plays, else the channel player's. */
  get stats(): { frames: number; snapshot(): Record<string, number | string> | null } {
    return this.trackStats ?? this.inner.stats;
  }

  /** The pictures on this track (a new connection brings a new one), or on the channel (null);
   *  `audio`: the sound on its audio track too. */
  setTrack(m: TrackMedia | null, audio = false): void {
    this.media = m;
    this.audio = !!m && audio;
    this.applySound();
    this.trackStats = m ? new TrackStats(m.receiver) : null;
    this.video.style.display = m ? "" : "none";
    this.inner.element.style.display = m ? "none" : "";
    if (this.video.srcObject !== (m?.stream ?? null)) this.video.srcObject = m?.stream ?? null;
    if (m) this.play();
    this.watchPicture(!!m);
  }

  /** While the track plays: every second, a paused picture is played again, and one that put no
   *  new picture on screen for [`STILL_S`] seconds while the stream's bytes kept coming is started
   *  again from its stream (an iPhone's browser left the first try's picture frozen until the
   *  page was opened again). Nothing coming in is the link's, not the page's: left alone. */
  private watchPicture(on: boolean): void {
    if (this.watch) clearInterval(this.watch);
    this.watch = null;
    this.stillFor = this.sinceRestart = this.restartsInRow = 0;
    if (!on || typeof setInterval === "undefined") return;
    let seen = this.lastShown;
    let time = -1;
    let bytes = 0;
    this.watch = setInterval(() => {
      const v = this.video;
      const st = this.trackStats;
      if (!this.media || !st) return;
      if (v.paused) this.play();
      this.sinceRestart++;
      st.poll();
      const coming = st.bytes > bytes;
      bytes = st.bytes;
      // Out of sight (another tab, another app) a browser puts no picture on screen: that is not
      // a frozen one, and starting it again every few seconds cut the sound each time.
      const hidden = typeof document !== "undefined" && document.hidden;
      // A new picture shown (or, without the browser's per-picture call, the clock moving).
      const moved = seen !== this.lastShown || (this.lastShown === 0 && v.currentTime !== time);
      seen = this.lastShown;
      time = v.currentTime;
      if (moved) this.restartsInRow = 0;
      this.stillFor = moved || !coming || hidden ? 0 : this.stillFor + 1;
      // Not before the first picture had time to come, and at most every few seconds.
      if (this.stillFor >= STILL_S && this.sinceRestart >= STILL_S && this.restartsInRow < RESTARTS_MAX) this.restart();
    }, 1000);
  }

  private restart(): void {
    const m = this.media;
    if (!m) return;
    this.stillFor = this.sinceRestart = 0;
    this.restartsInRow++;
    if (this.trackStats) this.trackStats.restarts++;
    this.video.srcObject = null;
    this.video.srcObject = m.stream;
    this.play();
  }

  private play(): void {
    try {
      void this.video.play()?.catch?.(() => {});
    } catch {
      // No media here (a test page).
    }
  }

  /** One binary message from the engine: on the track, its pictures never come here (only the
   *  sound does, unless it is on the audio track as well). */
  onMessage(buf: ArrayBuffer): void {
    const kind = new Uint8Array(buf)[0];
    if (this.media && kind <= 1) return;
    if (this.audio && (kind === 3 || kind === 4)) return;
    this.inner.onMessage(buf);
  }

  /** The <video>'s own sound: on only with the audio track, after the guest's tap, unmuted. */
  private applySound(): void {
    this.video.muted = !(this.audio && this.soundOn && !this.muted);
  }

  setHevc(h: boolean): void {
    this.inner.setHevc(h);
  }

  set onSoundFail(f: (() => void) | null) {
    this.inner.onSoundFail = f;
  }

  /** The sound always plays through the channel's player. */
  soundReport(): SoundReport | null {
    return this.inner.soundReport();
  }

  startSound(): void {
    this.inner.startSound();
    this.soundOn = true;
    this.applySound();
    if (this.media) this.play();
  }

  setMuted(m: boolean): void {
    this.inner.setMuted(m);
    this.muted = m;
    this.applySound();
  }

  resumeSound(): void {
    this.inner.resumeSound();
    if (this.media && this.video.paused) this.play();
  }

  stop(): void {
    this.watchPicture(false);
    this.inner.stop();
    this.video.srcObject = null;
  }
}
