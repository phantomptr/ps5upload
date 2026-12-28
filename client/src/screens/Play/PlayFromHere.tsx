import { useEffect, useState, useSyncExternalStore } from "react";
import { MonitorDown, Play } from "lucide-react";

import { Button, Input, Select, Spinner } from "../../components";
import { useConfirm } from "../../components/ConfirmDialog";
import { readAnyCode, typedAnyCode } from "../../join/anyCode";
import { JoinView } from "../../join/JoinView";
import { canCheckCodes, forgetSelfDevice, lastConsole, loadSelfDevice, normalizeSelfCode, setSoftCrypto, type SelfDevice } from "../../join/selfCode";
import { findSelf } from "../../join/selfFind";
import { targetHost, type SelfPlay, type SelfStart, type SelfTarget } from "../../join/selfSession";
import { beforeJoinProblem, findProblem, problemText, rememberTitle, startText, type Problem } from "../../join/selfWords";
import { activeJoin, useJoinStore } from "../../state/joinSession";
import { useJoinPresence } from "../../state/joinPresence";
import { getEngineUrl } from "../../state/engine";
import { useTr } from "../../state/lang";
import { pushNotification } from "../../state/notifications";
import { useRemotePlayStore } from "../../state/remotePlay";
import { appFullscreen } from "./JoinAFriend";
import { useRoomsSource } from "./PlayRoom/RoomsTab";

/** What a code looks like (letters and digits, never words). */
const CODE_SHAPE = "XXXXX-XXXXX";

/** "That didn't connect" and "waiting too long", as on the website's pages. */
const GIVE_UP_MS = 30_000;

/** The last problem of a way in, kept while the screen is elsewhere. */
let lastProblem: Problem | null = null;

const noSelf = { subscribe: () => () => {}, get: () => null };
export function useSelfSnap(self: SelfPlay | null) {
  return useSyncExternalStore(self?.subscribe ?? noSelf.subscribe, () => self?.snapshot ?? null);
}

/**
 * Play on this device: the person's own PS5, hosted by their other PS5Upload (at home, or another
 * house): a code from there, or straight in when that one remembers this device. The game shows in
 * the same player as a friend's (`SelfStage`).
 */
export function PlayFromHere({ code, onRoomCode, onStarted }: { code?: string | null; onRoomCode: (text: string) => void; onStarted: () => void }) {
  const tr = useTr();
  const { confirm, dialog } = useConfirm();
  const { hub } = useRoomsSource();
  const [dev, setDev] = useState<SelfDevice | null>(() => loadSelfDevice());
  const [other, setOther] = useState(false);
  const [text, setText] = useState(code ? typedAnyCode(code) : "");
  const [problem, setProblem] = useState<Problem | null>(() => lastProblem);
  const [busy, setBusy] = useState(false);
  const [pick, setPick] = useState<string | null>(null);
  useEffect(() => {
    if (!code) return;
    setText(typedAnyCode(code));
    setOther(true);
  }, [code]);
  const say = (p: Problem | null) => {
    lastProblem = p;
    setProblem(p);
  };
  // A web UI over plain http has no WebCrypto: the same checks in JavaScript, loaded only there.
  const ready = async () => {
    if (!canCheckCodes()) setSoftCrypto((await import("../../join/selfSoftCrypto")).softCrypto);
  };
  /** One stream at a time here: what runs is said, and stopped only with a yes. */
  const okHere = async (host: string): Promise<boolean> => {
    const rp = useRemotePlayStore.getState();
    const own = rp.stream && rp.phase !== null && rp.phase !== "ended" ? rp.target?.name || rp.target?.host || "PS5" : null;
    if (own !== null) {
      if (
        !(await confirm({
          title: tr("ad_confirm_stop", { host, console: own }, `Playing ${host} here stops Play here on ${own}. Continue?`),
          confirmLabel: tr("join_confirm_continue", undefined, "Continue"),
        }))
      )
        return false;
      rp.stop();
      for (let i = 0; i < 50 && useRemotePlayStore.getState().stream; i++) await new Promise((r) => window.setTimeout(r, 100));
      if (useRemotePlayStore.getState().stream) {
        pushNotification("warning", tr("join_rp_still_stopping", undefined, "Remote Play is still stopping. Try again in a moment."));
        return false;
      }
    }
    const joined = activeJoin();
    if (joined && !useJoinStore.getState().self) {
      const friend = joined.host || tr("join_host_fallback", undefined, "your friend");
      return confirm({
        title: tr("join_confirm_switch", { host: friend, other: host }, `Leave ${friend}'s game and join ${host}?`),
        confirmLabel: tr("join_confirm_continue", undefined, "Continue"),
      });
    }
    return true;
  };
  const play = async (target: SelfTarget) => {
    if (!(await okHere(targetHost(target) || "PS5"))) return;
    say(null);
    useJoinStore.getState().joinSelf(target);
    onStarted();
  };
  const go = async () => {
    const any = readAnyCode(text);
    // A room code or an invite typed here: that is Rooms' to open.
    if (any.kind === "room" || any.kind === "link") return onRoomCode(text);
    if (any.kind !== "self") return say({ k: "wrong", triesLeft: null });
    setBusy(true);
    say(null);
    try {
      await ready();
      const r = await findSelf(any.code, getEngineUrl(), { viaEngine: true });
      if (r.kind !== "found") return say(findProblem(r));
      await play({ kind: "code", ticket: r.ticket, hub: r.ticket.hub ?? hub });
    } finally {
      setBusy(false);
    }
  };
  const again = async (d: SelfDevice) => {
    setBusy(true);
    try {
      await ready();
      await play({ kind: "device", dev: d, console: pick ?? lastConsole(d)?.id ?? null });
    } finally {
      setBusy(false);
    }
  };
  const consoles = dev?.consoles ?? [];
  const error = problem ? problemText(tr, problem) : undefined;
  const ready_ = dev && !other;
  return (
    <section className="flex min-w-0 flex-col gap-3 rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface-raised)] p-5" data-testid="here">
      <div className="flex min-w-0 items-start gap-3">
        <MonitorDown size={20} aria-hidden className="mt-0.5 shrink-0 text-[var(--color-accent)]" />
        <div className="min-w-0 flex-1 space-y-1">
          <h2 className="text-base font-semibold">{tr("ad_in_title", undefined, "Play on this device")}</h2>
          <p className="text-sm text-[var(--color-muted)]">{tr("ad_in_body", undefined, "Play a PS5 at another place, with a code from PS5Upload there.")}</p>
        </div>
      </div>
      {ready_ ? (
        <div className="space-y-3">
          {consoles.length > 1 ? (
            <Select
              label="PS5"
              value={pick ?? lastConsole(dev)?.id ?? ""}
              onChange={(e) => setPick(e.target.value)}
              options={consoles.map((c) => ({ value: c.id, label: c.name }))}
              data-testid="here-which"
            />
          ) : null}
          <p className="text-sm font-medium" data-testid="here-ready">
            {lastConsole(dev)?.name ?? dev.host}
            {lastConsole(dev) && dev.host ? <span className="text-[var(--color-muted)]"> · {dev.host}</span> : null}
          </p>
          {error && (
            <p className="text-sm text-[var(--color-warn)]" role="alert" data-testid="here-error">
              {error}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="primary" leftIcon={busy ? <Spinner size={14} /> : <Play size={14} />} disabled={busy} onClick={() => void again(dev)} data-testid="here-play">
              {problem ? tr("join_retry", undefined, "Try again") : tr("play_title", undefined, "Play")}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setOther(true)} data-testid="here-other">
              {tr("me_new_code", undefined, "Use a new code")}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() =>
                void confirm({
                  title: tr("me_forget_confirm", undefined, "Forget this PS5 here? You need a new code to play it from this device again."),
                  confirmLabel: tr("pfd_forget", undefined, "Forget"),
                }).then((ok) => {
                  if (!ok) return;
                  forgetSelfDevice();
                  setDev(null);
                  say(null);
                })
              }
              data-testid="here-forget"
            >
              {tr("pfd_forget", undefined, "Forget")}
            </Button>
          </div>
        </div>
      ) : (
        <form
          className="space-y-3"
          autoComplete="off"
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy && text.trim()) void go();
          }}
        >
          <Input
            label={tr("ad_in_label", undefined, "Code from PS5Upload there")}
            hint={tr("me_code_body", undefined, "In PS5Upload at home: Play › Another device › Get a code.")}
            value={text}
            onChange={(e) => {
              setText(typedAnyCode(e.target.value));
              say(null);
            }}
            placeholder={CODE_SHAPE}
            type="text"
            name="play-code"
            autoComplete="one-time-code"
            autoCapitalize="characters"
            autoCorrect="off"
            spellCheck={false}
            data-1p-ignore=""
            data-lpignore="true"
            dir="ltr"
            className="font-mono"
            error={error}
            data-testid="here-code"
          />
          <div className="flex flex-wrap gap-2">
            <Button
              type="submit"
              variant="primary"
              disabled={busy || (!normalizeSelfCode(text) && readAnyCode(text).kind === "none")}
              leftIcon={busy ? <Spinner size={14} /> : <Play size={14} />}
              data-testid="here-go"
            >
              {busy ? tr("me_checking", undefined, "Checking the code…") : tr("play_title", undefined, "Play")}
            </Button>
            {dev && (
              <Button variant="ghost" type="button" onClick={() => setOther(false)} data-testid="here-back">
                {tr("me_back", undefined, "Back")}
              </Button>
            )}
          </div>
        </form>
      )}
      {dialog}
    </section>
  );
}

/** Play being started at the other end: its step, what the PS5 asks, why it failed. */
export function SelfStartCard({ start, checking, host, old, onAgain, onTake, onPasscode, onCancel }: {
  start: SelfStart | null;
  checking: boolean;
  host: string;
  /** The PS5Upload there is from before 13.1.36: it waits for someone to press Start. */
  old: boolean;
  onAgain: () => void;
  onTake: () => void;
  onPasscode: (d: string | null) => void;
  onCancel: () => void;
}) {
  const tr = useTr();
  const [digits, setDigits] = useState("");
  const asked = start?.stage === "passcode";
  useEffect(() => {
    if (!checking) setDigits("");
  }, [checking, start]);
  const failed = start?.stage === "failed";
  const line = start
    ? startText(tr, start)
    : old
      ? tr("join_owner_waiting", { host }, `Waiting for ${host} to start Play`)
      : tr("me_connecting_named", { host }, `Connecting to ${host}…`);
  return (
    <div className="flex min-h-[18rem] flex-col items-center justify-center gap-4 rounded-[var(--radius-card)] bg-neutral-900 px-6 py-10 text-center text-white" data-testid="here-stage" data-join-ui="">
      {!asked && !failed && <Spinner size={28} />}
      <p className="max-w-md text-base font-medium" role="status" aria-live="polite" data-testid="here-line">
        {line}
      </p>
      {old && !start && (
        <p className="max-w-md text-sm text-white/70">{tr("me_waiting_old", undefined, "Start Play in PS5Upload there, or update it: then Play starts from here by itself.")}</p>
      )}
      {asked && (
        <form
          className="flex w-full max-w-xs flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            onPasscode(digits);
          }}
        >
          <p className="text-sm text-white/70">
            {start.retry
              ? tr("me_pass_wrong", undefined, "That passcode wasn't right. Try again.")
              : tr("me_pass_body", { console: start.console }, `${start.console} asks for the 4 digits you sign in with. They go straight to your PS5 and aren't kept.`)}
          </p>
          <input
            type="text"
            name="ps5-digits"
            inputMode="numeric"
            autoComplete="off"
            style={{ WebkitTextSecurity: "disc" } as React.CSSProperties}
            maxLength={4}
            value={digits}
            onChange={(e) => setDigits(e.target.value.replace(/\D/g, "").slice(0, 4))}
            aria-label={tr("me_pass_title", undefined, "Enter your PS5 passcode")}
            autoFocus
            dir="ltr"
            className="block w-full rounded-lg border border-white/20 bg-black px-3 py-2 text-center text-2xl tracking-[0.5em] outline-none focus:border-white/60"
            data-testid="here-passcode"
          />
          <Button type="submit" variant="primary" disabled={digits.length !== 4 || checking} data-testid="here-passcode-go">
            {checking && <Spinner size={14} />}
            {tr("me_continue", undefined, "Continue")}
          </Button>
        </form>
      )}
      <div className="flex flex-wrap justify-center gap-2">
        {failed && (
          <Button variant="primary" onClick={start.why === "device_playing" ? onTake : onAgain} data-testid="here-again">
            {start.why === "device_playing" ? tr("play_mode_mine", undefined, "Play here") : tr("join_retry", undefined, "Try again")}
          </Button>
        )}
        <Button variant="secondary" onClick={onCancel} data-testid="here-cancel">
          {tr("join_cancel", undefined, "Cancel")}
        </Button>
      </div>
    </div>
  );
}

/** The game (or its start) of "Play on this device", in place of the tab's two cards. */
export function SelfStage({ self }: { self: SelfPlay }) {
  const onScreenAlways = useRemotePlayStore((s) => s.prefs.touchControls === "on");
  const tr = useTr();
  const snap = useSelfSnap(self)!;
  const stage = useSyncExternalStore(self.session.subscribe, () => self.session.snapshot.stage);
  const sessionHost = useSyncExternalStore(self.session.subscribe, () => self.session.snapshot.host);
  const host = sessionHost || targetHost(self.target) || "PS5";
  useEffect(() => {
    useJoinPresence.setState({ onScreen: true });
    return () => useJoinPresence.setState({ onScreen: false });
  }, []);
  const out = (p: Problem | null) => {
    lastProblem = p;
    if (p?.k === "forgotten") forgetSelfDevice();
    useJoinStore.getState().clear();
  };
  const { joinedOnce, notVerified } = snap;
  useEffect(() => {
    if (notVerified) return out({ k: "not_verified" });
    if (joinedOnce) return;
    const p = beforeJoinProblem(tr, stage, host, self.target.kind);
    if (p) out(p);
    // Once per stage.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stage, joinedOnce, notVerified]);
  useEffect(() => {
    if (joinedOnce || stage.kind !== "connecting") return;
    const t = setTimeout(() => out({ k: "cant_reach", host }), GIVE_UP_MS);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stage.kind, joinedOnce]);
  if (!joinedOnce)
    return (
      <SelfStartCard
        start={snap.start}
        checking={snap.checking}
        host={host}
        old={stage.kind === "reconnecting" && !snap.start}
        onAgain={() => self.again()}
        onTake={() => self.take()}
        onPasscode={(d) => self.passcode(d)}
        onCancel={() => useJoinStore.getState().leave()}
      />
    );
  return (
    <JoinView
      session={self.session}
      inApp
      onScreenAlways={onScreenAlways}
      onLeave={() => out(null)}
      onAgain={() => {
        const dev = loadSelfDevice();
        out(null);
        if (dev) useJoinStore.getState().joinSelf({ kind: "device", dev });
      }}
      onFullscreen={appFullscreen}
      ownPs5={snap.console}
      roomExtras={snap.remember === "ask" && stage.kind === "joined" ? <RememberBar onAnswer={(yes) => self.remember(yes)} /> : null}
    />
  );
}

/** "Remember this computer?" over the bottom of the picture, out of the game's way. */
function RememberBar({ onAnswer }: { onAnswer: (yes: boolean) => void }) {
  const tr = useTr();
  return (
    <div
      className="absolute inset-x-2 bottom-2 z-30 mx-auto flex max-w-xl flex-wrap items-center justify-center gap-x-4 gap-y-2 rounded-2xl bg-neutral-900/95 px-4 py-3 text-sm text-white"
      role="dialog"
      aria-label={rememberTitle(tr)}
      onPointerDown={(e) => e.stopPropagation()}
      data-testid="here-remember"
    >
      <div className="min-w-0 flex-1 basis-[14rem]">
        <p className="font-semibold">{rememberTitle(tr)}</p>
        <p className="hidden text-xs text-white/70 sm:block">{tr("me_remember_body", undefined, "Next time it goes straight to your PS5, no code needed. You can forget it any time in PS5Upload at home.")}</p>
      </div>
      <div className="flex gap-2">
        <button type="button" className="min-h-10 rounded-full bg-white px-4 text-sm font-semibold text-black" onClick={() => onAnswer(true)} data-testid="here-remember-yes">
          {tr("me_remember_yes", undefined, "Remember")}
        </button>
        <button type="button" className="min-h-10 rounded-full bg-white/15 px-4 text-sm font-medium" onClick={() => onAnswer(false)} data-testid="here-remember-no">
          {tr("me_remember_no", undefined, "Not now")}
        </button>
      </div>
    </div>
  );
}
