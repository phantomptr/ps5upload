import { useEffect, useRef } from "react";
import { create } from "zustand";

import { hostOf } from "../../../lib/addr";
import { PLAY_TAB_KEY } from "../../../lib/consoleRoutes";
import { safeSetItem } from "../../../lib/safeStorage";
import type { LaunchTarget } from "../../../lib/useGameLaunch";
import { useConnectionStore } from "../../../state/connection";

/** How long a woken console has to bring its helper back before the wait says it needs sending. */
export const HELPER_WAIT_MS = 120_000;
/** How long the launch waits for the helper in all: the box over the picture says so all along, and
 *  the game starts when the helper answers. After this it gives up: a game must not start on a
 *  person who went on to something else. */
export const HELPER_KEEP_MS = 10 * 60_000;

/** How long a request from another screen may wait for Play to take it. Play takes it as it opens:
 *  one still there after this was never seen, and must not start anything later. */
export const REQUEST_FRESH_MS = 15_000;
/** Play left with a request under way: how long it is still what the person wants on return. */
export const REQUEST_AWAY_MS = HELPER_WAIT_MS;
/** Nothing streams nor starts any more: how long before the request is let go (a restart at
 *  another bitrate has a moment of nothing between its two streams). */
const NOTHING_MS = 2_000;

/** Where a "play on the stream" is. */
export type StreamLaunchStage =
  /** The stream is starting (it wakes the console and signs the user in). */
  | "stream"
  /** The stream plays; the console's helper is not back yet (it is sent again after a wake). */
  | "helper"
  /** The title is being started (and confirmed running). */
  | "launch"
  | "failed";

/** Why a "play on the stream" stopped. A stream that fails is not one of these: the Play
 *  screen's error card says that, with the console's code (#1016). */
export type StreamLaunchFailure = "not_connected" | "no_helper";

export interface StreamLaunch extends LaunchTarget {
  /** The console to play it on (bare host). */
  host: string;
  stage: StreamLaunchStage;
  /** Why it stopped (stage "failed"). Worded where it shows, in the language on screen then. */
  error?: StreamLaunchFailure;
  /** The helper is not coming back by itself (stage "helper", after HELPER_WAIT_MS). */
  helperLate?: boolean;
  /** When it was asked for. */
  at: number;
  /** Play has it (the stream panel saw it). */
  taken?: boolean;
  /** Its stream was asked for, once. */
  begun?: boolean;
  /** When Play was left with it under way. */
  leftAt?: number;
}

/** A request nobody is waiting for any more: never seen by Play in time, or Play was left long ago. */
export function launchExpired(p: StreamLaunch, now = Date.now()): boolean {
  return p.leftAt ? now - p.leftAt > REQUEST_AWAY_MS : !p.taken && now - p.at > REQUEST_FRESH_MS;
}

interface State {
  pending: StreamLaunch | null;
  /** A console (its roster host) whose stream was asked for from another screen, with no game
   *  to start. The stream panel takes it and starts through its own guards (leave a friend's
   *  game first, a payload that blocks the picture), which a direct store start would skip. */
  streamOnly: string | null;
  /** When that stream was asked for. */
  streamOnlyAt: number;
  requestStream: (host: string) => void;
  /** Hand the stream-only request over (once): the host, or null when there is none. */
  takeStream: () => string | null;
  request: (host: string, t: LaunchTarget) => void;
  set: (p: Partial<StreamLaunch>) => void;
  clear: () => void;
}

/** What was asked for that Play has not taken yet: its console, and when (a request's identity).
 *  Play shows the stream's own tab for it, whatever tab was open last. */
export function waitingAsk(s: Pick<State, "pending" | "streamOnly" | "streamOnlyAt">, now = Date.now()): { host: string; at: number } | null {
  if (s.streamOnly) return now - s.streamOnlyAt > REQUEST_FRESH_MS ? null : { host: hostOf(s.streamOnly) || s.streamOnly, at: s.streamOnlyAt };
  const p = s.pending;
  return p && !p.taken && p.stage !== "failed" && !launchExpired(p, now) ? { host: p.host, at: p.at } : null;
}

/** One "play on the stream" at a time: the latest request replaces an earlier one. */
export const useStreamLaunch = create<State>((set, get) => ({
  pending: null,
  streamOnly: null,
  streamOnlyAt: 0,
  requestStream: (host) => {
    // Play opens on the last tab used: that is the stream's now.
    safeSetItem(PLAY_TAB_KEY, "mine");
    set({ streamOnly: host, streamOnlyAt: Date.now() });
  },
  takeStream: () => {
    const { streamOnly: host, streamOnlyAt } = get();
    if (host) set({ streamOnly: null });
    return host && Date.now() - streamOnlyAt <= REQUEST_FRESH_MS ? host : null;
  },
  request: (host, t) => {
    safeSetItem(PLAY_TAB_KEY, "mine");
    set({ pending: { ...t, host: hostOf(host) || host, stage: "stream", at: Date.now() } });
  },
  set: (p) => set((s) => (s.pending ? { pending: { ...s.pending, ...p } } : s)),
  clear: () => set({ pending: null }),
}));

/** What the runner needs from the stream panel. */
export interface RunnerDeps {
  /** The stream is up with this console (the picture shows). */
  playingHost: string | null;
  /** A stream is on (any console, any phase). */
  streamingHost: string | null;
  /** The stream stopped or did not start (the Play screen's error card says why). */
  streamFailed: boolean;
  /** A start is under way with no stream yet (looking for blockers, asking about one, waiting for
   *  the PS5 to free its last session). */
  starting?: boolean;
  /** Start (or switch to) the stream with `host`. Resolves once it was asked for. */
  startStream: (host: string) => Promise<void>;
  /** Start the title on the connected console (useGameLaunch's launch). */
  launch: (t: LaunchTarget) => Promise<void>;
}

/**
 * Carries a pending "play on the stream" through: stream → helper → launch. Lives in the stream
 * panel, which owns both the stream and the launcher. Each step starts once; a failure stays on
 * screen until dismissed.
 */
export function useStreamLaunchRunner(d: RunnerDeps) {
  const pending = useStreamLaunch((s) => s.pending);
  const helperUp = useConnectionStore((s) =>
    pending ? s.runtimeByHost[pending.host]?.payloadStatus === "up" : false,
  );
  const connectedHost = useConnectionStore((s) => hostOf(s.host ?? ""));
  const started = useRef<string | null>(null);
  const launched = useRef<string | null>(null);
  const helperSince = useRef(0);
  const deps = useRef(d);
  useEffect(() => {
    deps.current = d;
  });

  useEffect(() => {
    if (!pending || pending.stage === "failed") return;
    const st = useStreamLaunch.getState();
    if (launchExpired(pending)) {
      st.clear();
      return;
    }
    if (!pending.taken || pending.leftAt) st.set({ taken: true, leftAt: undefined });
    const key = `${pending.host}|${pending.titleId}`;
    // The launch goes to the connected console: it must be the streamed one.
    if (connectedHost !== pending.host) {
      st.set({ stage: "failed", error: "not_connected" });
      return;
    }
    if (d.playingHost !== pending.host) {
      // Asked for, and it failed: no stage to wait on any more. (An error from before the request
      // does not count: the start below clears it.) The error card above the picture says why,
      // with the console's code: the box over the picture saying it again was one copy too many,
      // and worded once at failure time, it kept the language of that moment (#1016).
      if (started.current === key && d.streamFailed) {
        st.clear();
        return;
      }
      if (d.streamingHost === pending.host) {
        if (!pending.begun) st.set({ begun: true });
      } else if (started.current !== key && !pending.begun) {
        started.current = key;
        const { at } = pending;
        void deps.current.startStream(pending.host).finally(() => {
          if (useStreamLaunch.getState().pending?.at === at) useStreamLaunch.getState().set({ begun: true });
        });
      }
      if (pending.stage !== "stream") st.set({ stage: "stream" });
      return;
    }
    if (!helperUp) {
      if (pending.stage !== "helper") {
        helperSince.current = Date.now();
        st.set({ stage: "helper", helperLate: false });
      }
      return;
    }
    if (launched.current === key) return;
    launched.current = key;
    st.set({ stage: "launch" });
    void deps.current
      .launch({ titleId: pending.titleId, titleName: pending.titleName, source: pending.source })
      .finally(() => {
        // The launcher reports its own outcome (Now playing, a slow start, a refusal).
        if (useStreamLaunch.getState().pending?.titleId === pending.titleId) st.clear();
        launched.current = null;
        started.current = null;
      });
  }, [pending, helperUp, connectedHost, d.playingHost, d.streamingHost, d.streamFailed]);

  // Its stream was asked for and nothing came of it (No to leaving a friend's game, a start called
  // off, the stream stopped): the request goes with it, or a later Start would start this game.
  const gone = !!pending?.begun && pending.stage !== "failed" && d.streamingHost !== pending.host && d.playingHost !== pending.host && !d.starting;
  useEffect(() => {
    if (!gone) return;
    const t = window.setTimeout(() => useStreamLaunch.getState().clear(), NOTHING_MS);
    return () => window.clearTimeout(t);
  }, [gone]);

  // Play left with it under way: remembered, so it is not picked up long after.
  useEffect(
    () => () => {
      if (useStreamLaunch.getState().pending) useStreamLaunch.getState().set({ leftAt: Date.now() });
    },
    [],
  );

  // Waiting on the helper: said to need sending after a while, and given up in the end.
  useEffect(() => {
    if (pending?.stage !== "helper") return;
    // (Play left and come back to: counted from here.)
    if (!helperSince.current) helperSince.current = Date.now();
    const after = (ms: number, p: Partial<StreamLaunch>) =>
      window.setTimeout(() => {
        if (useStreamLaunch.getState().pending?.stage === "helper") useStreamLaunch.getState().set(p);
      }, Math.max(0, ms - (Date.now() - helperSince.current)));
    const late = after(HELPER_WAIT_MS, { helperLate: true });
    const end = after(HELPER_KEEP_MS, { stage: "failed", error: "no_helper" });
    return () => {
      window.clearTimeout(late);
      window.clearTimeout(end);
    };
  }, [pending?.stage]);

  // Dismissing a failure (or a new request) starts over.
  useEffect(() => {
    if (!pending) {
      started.current = null;
      launched.current = null;
    }
  }, [pending]);
}
