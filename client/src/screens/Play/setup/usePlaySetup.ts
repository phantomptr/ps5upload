// The live facts behind Play's setup checklist (playSetup.ts): the connection, the console's
// Remote Play readiness, the signed-in user's PSN state, this app's pairing keys and the user's
// own ticks. Re-read every few seconds while a screen shows it, so steps tick by themselves.

import { useCallback, useEffect, useRef, useState } from "react";

import {
  profileInfo,
  profileNpState,
  remoteplayReadiness,
  type NpState,
  type ProfileInfo,
  type RemotePlayReadiness,
} from "../../../api/ps5";
import { mgmtAddr, transferAddr } from "../../../lib/addr";
import { blockerCtx, detectBlockers } from "../../../lib/rpBlockers";
import { useDocumentVisible } from "../../../lib/visibility";
import { useConnectionStore } from "../../../state/connection";
import { log } from "../../../state/logs";
import { pairingStale, usePlaySetupMarks } from "../../../state/playSetup";
import { useRosterStore } from "../../../state/roster";
import { npBackupTarget } from "../../Accounts/npSignIn";
import { clearSignInMark, signInFacts, signInMark, signInPhase } from "../../Accounts/signInMark";
import { SETUP_ORDER, blockersDue, nextStep, playReady, setupProgress, setupStates } from "./playSetup";

/** How often the console is asked again while setting up. */
const POLL_MS = 5000;

export function usePlaySetup(opts: { poll?: boolean } = {}) {
  const poll = opts.poll ?? true;
  const host = useConnectionStore((s) => s.host)?.trim() ?? "";
  const connected = useConnectionStore((s) => s.engineStatus === "up" && s.payloadStatus === "up");
  const profile = useRosterStore((s) => s.profiles.find((p) => p.host === host) ?? null);
  // A pairing the PS5 said it no longer knows (#1009) counts as not paired: the pair step opens.
  const stale = usePlaySetupMarks((s) => pairingStale(s.stale, host, profile?.wake_regist_key));
  const paired = !!(profile?.wake_regist_key && profile?.wake_rp_key) && !stale;
  const restOk = usePlaySetupMarks((s) => !!s.rest[host]);
  const played = usePlaySetupMarks((s) => !!s.played[host]);
  const setRest = usePlaySetupMarks((s) => s.setRest);
  const visible = useDocumentVisible();

  const [readiness, setReadiness] = useState<RemotePlayReadiness | null>(null);
  const [info, setInfo] = useState<ProfileInfo | null>(null);
  const [np, setNp] = useState<NpState | null>(null);
  const [blockers, setBlockers] = useState<string[] | null>(null);
  // The last read's failure. The last good readiness stays: one failed read must not undo the
  // steps done (and close a form with a PIN half typed).
  const [readError, setReadError] = useState<string | null>(null);

  const blockersAt = useRef<{ host: string; at: number }>({ host: "", at: 0 });
  const read = useCallback(async (force: boolean) => {
    if (!host || !connected) return;
    const now = Date.now();
    const last = blockersAt.current.host === host ? blockersAt.current.at : 0;
    const lookForBlockers = blockersDue(now, last, force);
    if (lookForBlockers) blockersAt.current = { host, at: now };
    const [r, i, b] = await Promise.all([
      remoteplayReadiness(transferAddr(host)).catch((e: unknown) => {
        setReadError(e instanceof Error ? e.message : String(e));
        return null;
      }),
      profileInfo(mgmtAddr(host)).catch(() => null),
      lookForBlockers ? detectBlockers(blockerCtx(host)).catch(() => null) : Promise.resolve(undefined),
    ]);
    if (r && r.registry_err === 0) {
      setReadiness(r);
      setReadError(null);
    } else if (r) {
      setReadError(`registry error ${r.registry_err}`);
    }
    setInfo(i);
    // undefined: not looked at this time, the last answer stands.
    if (b !== undefined) setBlockers(b ? b.map((x) => x.id) : null);
    const t = npBackupTarget(i);
    setNp(t ? await profileNpState(t.slot, t.uid, mgmtAddr(host)).catch(() => null) : null);
  }, [host, connected]);
  const refresh = useCallback(() => read(true), [read]);
  const pollRead = useCallback(() => read(false), [read]);

  // A different console starts from nothing. Only a different one: this effect also runs again
  // each time the screen is shown again, and dropping the last read then put every step back to
  // "waiting" and closed the step that was open.
  const readFor = useRef(host);
  useEffect(() => {
    if (readFor.current === host) return;
    readFor.current = host;
    setReadiness(null);
    setInfo(null);
    setNp(null);
    setBlockers(null);
    setReadError(null);
  }, [host]);

  useEffect(() => {
    if (!poll || !visible || !connected || !host) return;
    void pollRead();
    const t = window.setInterval(() => void pollRead(), POLL_MS);
    return () => window.clearInterval(t);
  }, [poll, visible, connected, host, pollRead]);

  // The offline sign-in this app last ran here, and what became of it (signInMark.ts). Read from
  // this device's storage on each render: the sign-in section writes it, then asks for a refresh.
  const mark = host ? signInMark(host) : null;
  const signIn = connected ? signInPhase(mark, readiness, info) : ({ kind: "none" } as const);
  const target = npBackupTarget(info);
  const signInWaitsRestart =
    signIn.kind === "restart" && (!target || target.uid >>> 0 === signIn.mark.uid >>> 0);
  const states = setupStates({ connected, readiness, np, paired, restOk, played, blockers, signInWaitsRestart });

  // The console is back from its restart with that user signed in: the run is over.
  const signInOver = signIn.kind === "back" && states.signin === "ok";
  useEffect(() => {
    if (signInOver) clearSignInMark(host);
  }, [signInOver, host]);

  // What the steps read, in the app's log when it changes: a bug report then says which step
  // was open and why, not only what the console answered (#971, #990).
  const stepsLine = SETUP_ORDER.map((k) => `${k}=${states[k]}`).join(" ");
  const signInLine =
    signIn.kind === "none"
      ? "none"
      : `${signIn.kind} uid=0x${(signIn.mark.uid >>> 0).toString(16)} slot=${signIn.mark.slot} boot=${signIn.mark.bootSec ?? "?"}`;
  const logged = useRef("");
  useEffect(() => {
    if (!poll || !host || !connected || !readiness) return;
    const line = `${stepsLine} | last sign-in run: ${signInLine} | ${signInFacts(np, readiness)}`;
    if (logged.current === line) return;
    logged.current = line;
    log.info("play-setup", line);
  }, [poll, host, connected, readiness, np, stepsLine, signInLine]);

  return {
    host,
    connected,
    readiness,
    readError,
    info,
    np,
    signIn,
    /** The offline sign-in this app last ran here, read whether the helper answers or not: after
     *  the restart it does not until the jailbreak and the helper go again. */
    signInMark: mark,
    states,
    next: nextStep(states),
    progress: setupProgress(states),
    ready: playReady(states),
    profileId: profile?.id ?? null,
    /** The PS5 no longer recognises the saved pairing (#1009). */
    stalePairing: stale,
    blockers,
    refresh,
    setRestDone: (on: boolean) => setRest(host, on),
    /** The readiness after the app changed a setting (it answers with the re-read value). */
    setReadiness,
  };
}
