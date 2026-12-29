// The setup checklist inside a console's card: reach it, run the helper, ready. Shown only while
// that console is not ready; the elfldr warning and the payloads tip live here, not on the page.

import { useEffect, useRef, useState } from "react";
import { CheckCircle2, ChevronDown, ChevronRight, Circle, Moon, Send, XCircle } from "lucide-react";

import { Button } from "../../../components";
import { useTr } from "../../../state/lang";
import { powerLossText } from "../../../lib/consoleNext";
import { checkConsole, closedPortText, payloadManagerReadyText, systemBlocks, type ConsoleCheck } from "../../../lib/consoleCheck";
import { useConnectionStore } from "../../../state/connection";
import { LookForConsole } from "../../../components/LookForConsole";
import { HelperSendStatus, useHelperSend } from "../../../components/HelperSendStatus";
import { sendHelperTo } from "../../../state/helperSendRuntime";
import { clearHelperStopped } from "../../../state/helperStopped";
import { usePairingStore } from "../../../state/pairing";
import { bringUpStatusFor, useBringUpStore } from "../../../state/bringUp";
import { profileForHost } from "../../../state/consoleSettings";
import { usePayloadPlaylistsStore } from "../../../state/payloadPlaylists";
import { useRosterStore } from "../../../state/roster";
import { isTauriEnv } from "../../../lib/tauriEnv";
import { lookForConsole } from "../../../state/movedConsole";
import { wayTo } from "../../../api/netWay";
import { whyUnreachable, type WhyUnreachable } from "../../../lib/whyUnreachable";
import { hostOf } from "../../../lib/addr";
import { useHelperReplaceGuard } from "../useHelperReplaceGuard";
import PathCheck from "../PathCheck";
import { useBringUpPlaylistId } from "../../Settings/ConsoleBringUp";
import { BringUpPanel } from "../BringUpPanel";
import type { CardStatus, SetupStep } from "./model";
import {
  BundledPayloadBanner,
  ElfldrFirstCallout,
  FirstRunNudge,
  SendPayloadPointer,
  sendButtonLabel,
} from "./setupBits";

type Mark = "done" | "now" | "todo" | "fail" | "rest";

function StepMark({ mark }: { mark: Mark }) {
  if (mark === "done") return <CheckCircle2 size={18} className="text-[var(--color-good)]" aria-hidden />;
  if (mark === "fail") return <XCircle size={18} className="text-[var(--color-bad)]" aria-hidden />;
  if (mark === "rest") return <Moon size={18} className="text-[var(--color-accent-bright)]" aria-hidden />;
  return (
    <Circle
      size={18}
      className={mark === "now" ? "text-[var(--color-accent)]" : "text-[var(--color-muted)]"}
      aria-hidden
    />
  );
}

function Step({
  n,
  mark,
  title,
  children,
  testId,
}: {
  n: number;
  mark: Mark;
  title: string;
  children?: React.ReactNode;
  testId: string;
}) {
  return (
    <li className="flex gap-3" data-testid={testId} data-mark={mark}>
      <div className="flex flex-col items-center">
        <StepMark mark={mark} />
        <span className="mt-1 w-px flex-1 bg-[var(--color-border)]" aria-hidden />
      </div>
      <div className="min-w-0 flex-1 pb-4">
        <div className={`text-sm font-medium ${mark === "todo" ? "text-[var(--color-muted)]" : ""}`}>
          <span className="sr-only">{n}. </span>
          {title}
        </div>
        {children ? <div className="mt-2 flex flex-col gap-2">{children}</div> : null}
      </div>
    </li>
  );
}

/** The ways round step 2 that most visits do not need, folded to one line. */
export function OtherWays({ active, bringsUp, host }: { active: boolean; bringsUp: boolean; host: string }) {
  const tr = useTr();
  const [open, setOpen] = useState(false);
  // The one-tap path sends from this machine, so not in the browser, and acts on the selected
  // console. A run started here stays in view.
  const quick = isTauriEnv() && active && !bringsUp;
  const running = useBringUpStore((s) => bringUpStatusFor(s, host).kind !== "idle") && quick;
  const shown = open || running;
  return (
    <div>
      <button
        type="button"
        className="flex items-center gap-1.5 py-1.5 text-start text-xs text-[var(--color-muted)] hover:text-[var(--color-text)]"
        aria-expanded={shown}
        onClick={() => setOpen(!shown)}
        data-testid="consoles-other-ways"
      >
        {shown ? <ChevronDown size={13} /> : <ChevronRight size={13} className="rtl:rotate-180" />}
        {isTauriEnv()
          ? tr("cs_setup_other_ways", undefined, "Other ways: the setup wizard, Quick bring-up, another payload")
          : tr("cs_setup_other_ways_web", undefined, "Other ways: another payload")}
      </button>
      {shown ? (
        <div className="mt-2 flex flex-col gap-2">
          {isTauriEnv() ? <FirstRunNudge /> : null}
          {quick ? <BringUpPanel /> : null}
          <SendPayloadPointer />
        </div>
      ) : null}
    </div>
  );
}

/** The check's answer in words, and whether it says "load elfldr first". */
function checkText(
  tr: ReturnType<typeof useTr>,
  target: string,
  c: ConsoleCheck,
): { ok: boolean; rest: boolean; text: string; elfldr: boolean } {
  switch (c.kind) {
    case "loader":
      return {
        ok: true,
        rest: false,
        elfldr: false,
        text: c.helperRunning
          ? tr("connection_payload_running", { host: target }, `Helper is running on ${target}`)
          : tr("connection_port_open", { port: 9021, host: target }, `Port 9021 is open on ${target}`),
      };
    case "helper":
      return { ok: true, rest: false, elfldr: false, text: tr("connection_payload_running", { host: target }, `Helper is running on ${target}`) };
    case "payload-manager":
      return { ok: true, rest: false, elfldr: false, text: payloadManagerReadyText(tr) };
    case "rest":
      return {
        ok: false,
        rest: true,
        elfldr: false,
        text: tr("connection_rest_mode", undefined, "Your PS5 is in rest mode. Wake it, then check again."),
      };
    case "no-loader":
      return { ok: false, rest: false, elfldr: true, text: closedPortText(tr, target, c) };
    case "power-loss":
    case "unreachable":
      return { ok: false, rest: false, elfldr: false, text: closedPortText(tr, target, c) };
  }
}

/** Why nothing answered, in words. `closed` is the check's own text, which already names what a
 *  system that blocks the app wants done, and what a PS5 without a loader needs. */
export function whyText(tr: ReturnType<typeof useTr>, target: string, why: WhyUnreachable, closed: string): string {
  switch (why.cause) {
    case "blocked":
      return closed;
    case "moved":
      return tr("look_for_console_found", undefined, "Found it at a new address: switch to it at the top.");
    case "asleep":
      return tr("connection_rest_mode", undefined, "Your PS5 is in rest mode. Wake it, then check again.");
    case "no_loader":
      return tr("look_for_console_on", undefined, "It is on, at its address. Its helper isn't running, or isn't reached yet.");
    case "vpn":
      return tr(
        "why_vpn",
        { name: why.name },
        "A VPN is in the way ({name}): it carries the connection away from your home network. Turn it off, or allow the local network in it, then check again.",
      );
    case "other_network":
      return tr(
        "why_other_network",
        { ps5: hostOf(target), own: why.own },
        "The PS5's address ({ps5}) is on another network than PS5Upload ({own}). Connect both to the same router, or enter the address the PS5 has now.",
      );
    case "not_found":
      return tr(
        "look_for_console_none",
        undefined,
        "Not found on this network. Check that the PS5 is on, and on the same network as this device.",
      );
  }
}

/** What step 2 asks for, by what the status check already knows of the PS5's loader. */
export function loaderHint(tr: ReturnType<typeof useTr>, s: Pick<CardStatus, "loader">): string {
  switch (s.loader) {
    case "up":
      return tr("cs_setup_loader_up", undefined, "The PS5's loader is open. Press Send helper: it starts in a few seconds.");
    case "down":
      return tr(
        "cs_setup_loader_down_v2",
        undefined,
        "This device can't reach a loader on the PS5. Start the standard elfldr there, for example in Payload Manager, and this changes by itself.",
      );
    case "helper_starting":
      return tr("console_next_helper_starting", undefined, "It was sent moments ago. This changes by itself, usually within a minute.");
    case "console_starting":
      return tr(
        "console_next_starting",
        undefined,
        "It may still be loading its own payloads. If the helper is one of them it comes up by itself. If not, send it in a couple of minutes.",
      );
    case "power_loss_screen":
      return powerLossText(tr);
    default:
      return tr(
        "connection_step2_hint_short",
        undefined,
        "A small program the PS5 runs to accept uploads. It starts in a few seconds.",
      );
  }
}

export function SetupChecklist({
  host,
  status,
  active = false,
}: {
  host: string;
  status: CardStatus;
  /** The selected console: Quick bring-up acts on that one. */
  active?: boolean;
}) {
  const tr = useTr();
  const target = host.trim();
  const { guard, dialog } = useHelperReplaceGuard();
  const send = useHelperSend(target);
  const openPairing = usePairingStore((s) => s.openFor);
  const [checking, setChecking] = useState(false);
  const [check, setCheck] = useState<ReturnType<typeof checkText> | null>(null);
  /** Bumped by each Check: the check by path (home, then Tailscale) runs once for it. */
  const [pathNonce, setPathNonce] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  const started = useRef<number | null>(null);
  const busy = send?.state === "busy";
  // This console's own bring-up playlist, when one is set and has steps.
  const consoleId = useRosterStore((s) => profileForHost(target, s.profiles)?.id ?? null);
  const bringUpId = useBringUpPlaylistId(consoleId);
  const hasPlaylist = usePayloadPlaylistsStore((s) => (s.playlists.find((p) => p.id === bringUpId)?.steps.length ?? 0) > 0);
  const bringsUp = isTauriEnv() && active && hasPlaylist;

  useEffect(() => {
    if (!busy) {
      started.current = null;
      setElapsed(0);
      return;
    }
    started.current ??= send?.startedAtMs ?? Date.now();
    const id = window.setInterval(() => setElapsed(Date.now() - (started.current ?? Date.now())), 250);
    return () => window.clearInterval(id);
  }, [busy, send?.startedAtMs]);

  const runCheck = async () => {
    if (!target) return;
    clearHelperStopped(target);
    setChecking(true);
    const c = await checkConsole(target);
    if (c.kind === "rest") useConnectionStore.getState().setHostStatus(target, { power: "rest" });
    const text = checkText(tr, target, c);
    if (c.kind === "unreachable") {
      // Nothing answered: find out why, instead of listing what it could be.
      const [look, way] = await Promise.all([lookForConsole(target, true).catch(() => null), wayTo(target)]);
      const why = whyUnreachable({ blocked: systemBlocks(c.error), look: look === "busy" ? null : look, way });
      const said = whyText(tr, target, why, text.text);
      // Not found is what a wrong name looks like too: the check's own reason stays with it (#272).
      // Where the network couldn't be searched, "not found on it" would claim too much.
      if (why.cause !== "not_found") text.text = said;
      else if (look === "not-found") text.text = c.error ? `${said} (${c.error})` : said;
      text.rest = why.cause === "asleep";
      text.elfldr = why.cause === "no_loader";
    }
    setCheck(text);
    setPathNonce((n) => n + 1);
    setChecking(false);
  };

  const runSend = async () => {
    if (!target || busy) return;
    if (!(await guard(target))) return;
    const conn = useConnectionStore.getState();
    const active = hostOf(conn.host) === hostOf(target);
    const replacing = active ? conn.payloadVersion : null;
    if (active) conn.setStatus({ payloadVersion: null, ps5Kernel: null });
    await sendHelperTo(target, tr, replacing);
  };

  const step: SetupStep = status.step;
  const reached = step !== "address" || !!check?.ok;
  const mark1: Mark = reached ? "done" : check?.rest ? "rest" : check && !check.ok ? "fail" : "now";
  const mark2: Mark =
    status.helper === "pairing" || step === "ready"
      ? "done"
      : send?.state === "fail" && !send.hold
        ? "fail"
        : reached
          ? "now"
          : "todo";
  const mark3: Mark = step === "ready" ? "done" : status.helper === "pairing" ? "now" : "todo";

  return (
    <section
      className="rounded-[var(--radius-card)] border border-[color-mix(in_srgb,var(--color-accent)_30%,transparent)] bg-[var(--color-surface)] p-3 sm:p-4"
      aria-label={tr("cs_setup_title", undefined, "Finish setting up")}
      data-testid="consoles-checklist"
    >
      {dialog}
      <h3 className="mb-3 text-xs font-semibold uppercase tracking-wide text-[var(--color-muted)]">
        {tr("cs_setup_title", undefined, "Finish setting up")}
      </h3>
      <ol className="flex flex-col">
        <Step n={1} mark={mark1} title={tr("cs_setup_reach", undefined, "Reach the PS5")} testId="consoles-step-reach">
          {!reached ? (
            <>
              <p className="text-xs text-[var(--color-muted)]">
                {tr(
                  "cs_setup_reach_hint",
                  undefined,
                  "Turn the PS5 on, on the same network as this device, and run your jailbreak's loader. Its address is in the PS5's network settings or your router's device list.",
                )}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" variant="secondary" loading={checking} onClick={() => void runCheck()} data-testid="consoles-check">
                  {tr("connection_check", undefined, "Check")}
                </Button>
                {status.power === "offline" ? <LookForConsole host={target} size="sm" /> : null}
              </div>
            </>
          ) : null}
          {check ? (
            <p
              role={check.ok ? "status" : "alert"}
              className={`whitespace-pre-line break-words text-xs ${
                check.ok ? "text-[var(--color-good)]" : check.rest ? "" : "text-[var(--color-bad)]"
              }`}
            >
              {check.text}
            </p>
          ) : null}
          {/* Step 2 shows the same note while it waits: once is enough. */}
          {check?.elfldr && !(mark2 === "now" || mark2 === "fail") ? <ElfldrFirstCallout /> : null}
          {check && !check.ok && pathNonce > 0 ? <PathCheck host={target} nonce={pathNonce} /> : null}
        </Step>
        <Step n={2} mark={mark2} title={tr("cs_setup_helper", undefined, "Send the PS5Upload helper")} testId="consoles-step-helper">
          {mark2 === "now" || mark2 === "fail" ? (
            <>
              <p className="text-xs text-[var(--color-muted)]">
                {loaderHint(tr, status)}
              </p>
              {/* The step people miss, said when it is the one missing: no loader, or a helper that
                  did not stay. */}
              {status.loader === "down" || (send?.state === "fail" && !send.hold) ? <ElfldrFirstCallout /> : null}
              {isTauriEnv() ? <BundledPayloadBanner /> : null}
              {/* One main button: this PS5's bring-up playlist when it has one, which sends the
                  helper too; otherwise Send helper. Everything else is under Other ways. */}
              {bringsUp ? <BringUpPanel primary /> : null}
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  variant={bringsUp ? "secondary" : "primary"}
                  leftIcon={<Send size={13} />}
                  loading={busy}
                  disabled={busy || !!send?.hold}
                  onClick={() => void runSend()}
                  data-testid="consoles-send-helper"
                >
                  {sendButtonLabel(busy, send?.phase ?? null, elapsed, false, tr)}
                </Button>
              </div>
              {/* The busy steps are the button's own words here. */}
              {send?.state === "fail" ? <HelperSendStatus host={target} send={send} /> : null}
              <OtherWays active={active} bringsUp={bringsUp} host={target} />
            </>
          ) : null}
        </Step>
        <Step n={3} mark={mark3} title={tr("cs_setup_ready", undefined, "Ready for uploads")} testId="consoles-step-ready">
          {status.helper === "pairing" ? (
            <>
              <p className="text-xs text-[var(--color-muted)]">
                {tr(
                  "cs_setup_pair_hint",
                  undefined,
                  "The helper runs, but this PS5 has not let this device in yet. Pair with the code on the TV, or approve this device on a device that already uses this PS5.",
                )}
              </p>
              <div>
                <Button size="sm" variant="primary" onClick={() => void openPairing(target)} data-testid="consoles-pair">
                  {tr("session_pair_button", undefined, "Pair…")}
                </Button>
              </div>
            </>
          ) : null}
        </Step>
      </ol>
    </section>
  );
}
