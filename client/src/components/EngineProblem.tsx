import { useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { RefreshCw, RotateCcw, ServerCrash } from "lucide-react";

import {
  engineDiagnose,
  engineProblem,
  engineRestart,
  type EngineDiagnosis,
  type EngineProblemKind,
} from "../lib/engineDiagnosis";
import { isMobile } from "../lib/platform";
import { isTauriEnv } from "../lib/tauriEnv";
import { useConnectionStore } from "../state/connection";
import { setLiveEngineUrl } from "../state/engine";
import { log } from "../state/logs";
import { shellErrorText } from "../lib/shellError";
import { useTr } from "../state/lang";
import { Button } from "./Button";
import { useConfirm } from "./ConfirmDialog";
import { clearToRestartEngine } from "../lib/engineRestartGuard";

/** How often the panel measures again while it shows: an engine that answers again is said so
 *  within seconds, before anyone reaches for Restart. */
export const ENGINE_PROBLEM_RECHECK_MS = 4000;

/** The engine answers while this panel is up: the window was slow to reach it, or cannot.
 *  The panel then says so and offers no restart, which would only end the engine's work (#1002).
 *  Not on a phone (its panel has its own words and its Try again ends nothing). */
export function engineAnswersAgain(d: EngineDiagnosis | null, desktop: boolean, phone: boolean): boolean {
  return desktop && !phone && d?.answering === true;
}

type Tr = ReturnType<typeof useTr>;

function explain(
  tr: Tr,
  kind: EngineProblemKind,
  d: EngineDiagnosis | null,
): { why: string; fix: string } {
  const url = d?.url ?? "";
  switch (kind) {
    case "missing_binary":
      return {
        why: tr(
          "engine_problem.missing.why",
          undefined,
          "The engine program is missing from the app's folder. Security software sometimes quarantines it.",
        ),
        fix: tr(
          "engine_problem.missing.fix",
          undefined,
          "Restore ps5upload-engine from your antivirus quarantine (or allow it), or reinstall the app.",
        ),
      };
    case "stopped":
      return {
        why: tr(
          "engine_problem.stopped.why",
          undefined,
          "The engine is not running: it stopped, or never started.",
        ),
        fix: tr(
          "engine_problem.stopped.fix",
          undefined,
          "Press Restart engine. If it stops again, the Logs screen shows why.",
        ),
      };
    case "proxy":
      return {
        why: tr(
          "engine_problem.proxy.why",
          undefined,
          "Requests to the engine went to a proxy set on this computer instead of to the engine.",
        ),
        fix: tr(
          "engine_problem.proxy.fix",
          undefined,
          "Turn off the proxy or VPN tool for local addresses (127.0.0.1), or start the app without the http_proxy / ALL_PROXY setting.",
        ),
      };
    case "port_blocked":
      return {
        why: tr(
          "engine_problem.port.why",
          { url },
          "Something holds the engine's address ({url}) but does not answer: another program on that port, or security software blocking connections to it.",
        ),
        fix: tr(
          "engine_problem.port.fix",
          undefined,
          "Press Restart engine. If that fails, allow ps5upload-engine in your firewall or antivirus, then restart the app.",
        ),
      };
    case "not_answering":
      return {
        why: tr(
          "engine_problem.slow.why",
          undefined,
          "The engine is running but does not answer.",
        ),
        fix: tr(
          "engine_problem.slow.fix",
          undefined,
          "Press Restart engine. Firewall or antivirus software that filters local connections can cause this too: allow ps5upload-engine.",
        ),
      };
    case "remote_down":
      return {
        why: tr(
          "engine_problem.remote.why",
          { url },
          "The engine this app is set to use ({url}) does not answer.",
        ),
        fix: tr(
          "engine_problem.remote.fix",
          undefined,
          "Check that the engine (Docker container or other computer) is running and reachable at that address, or change it in Settings.",
        ),
      };
    case "ok":
      return { why: "", fix: "" };
  }
}

/** The last reason the engine inside a phone app gave for not answering, logged once: the app's
 *  log (and so the bug report) then says why, not only the socket error (#950). */
let loggedStartupError: string | null = null;

function noteDiagnosis(d: EngineDiagnosis): void {
  const why = d.startup_error ?? null;
  if (why && why !== loggedStartupError) {
    loggedStartupError = why;
    log.error("engine", `the engine inside the app is not answering: ${why}`);
  }
}

/** Why the app cannot reach its engine, measured by the desktop shell, with the fix and a
 *  Restart button. In the web UI the engine is the server the page came from, so the panel
 *  only says the connection was lost. */
export function EngineProblem({ compact = false }: { compact?: boolean }) {
  const tr = useTr();
  const navigate = useNavigate();
  const setStatus = useConnectionStore((s) => s.setStatus);
  const engineError = useConnectionStore((s) => s.engineError);
  const desktop = isTauriEnv();
  const { confirm, dialog } = useConfirm();
  const [diag, setDiag] = useState<EngineDiagnosis | null>(null);
  const [restarting, setRestarting] = useState(false);
  const [restartError, setRestartError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    if (!desktop) return;
    let cancelled = false;
    const measure = () =>
      void engineDiagnose()
        .then((d) => {
          noteDiagnosis(d);
          if (!cancelled) setDiag(d);
        })
        .catch(() => {});
    measure();
    const t = window.setInterval(measure, ENGINE_PROBLEM_RECHECK_MS);
    return () => {
      cancelled = true;
      window.clearInterval(t);
    };
  }, [desktop]);

  async function checkAgain() {
    setChecking(true);
    try {
      const d = await engineDiagnose();
      noteDiagnosis(d);
      setDiag(d);
    } catch {
      /* the shell could not say: the panel keeps what it showed */
    } finally {
      setChecking(false);
    }
  }

  async function restart() {
    setRestarting(true);
    setRestartError(null);
    try {
      // On a phone "Try again" ends nothing (the engine inside the app listens again). On a
      // computer a restart ends what the engine is running: ask it first, and the person.
      if (!(desktop && isMobile())) {
        const { go, work } = await clearToRestartEngine(confirm, tr);
        if (work.answering) void checkAgain();
        if (!go) return;
      }
      const url = await engineRestart("restart_button");
      setLiveEngineUrl(url);
      setStatus({ engineStatus: "up", engineError: null });
    } catch (e) {
      const raw = e instanceof Error ? e.message : String(e);
      const d = await engineDiagnose().catch(() => null);
      if (d) {
        noteDiagnosis(d);
        setDiag(d);
      }
      // On a phone the reason is already the panel's text: not twice.
      if (d?.startup_error !== raw) setRestartError(shellErrorText(raw, tr));
    } finally {
      setRestarting(false);
    }
  }

  const kind: EngineProblemKind = diag ? engineProblem(diag) : "not_answering";
  const text = desktop
    ? explain(tr, kind, diag)
    : {
        why: tr(
          "engine_problem.web.why",
          undefined,
          "This page lost its connection to the ps5upload server it came from.",
        ),
        fix: tr(
          "engine_problem.web.fix",
          undefined,
          "Check that the server (Docker container) is running, then reload this page.",
        ),
      };
  // On a phone the engine runs inside the app: the computer advice does not apply. Try again
  // starts it again (or makes it listen again), and the panel says why it is not answering.
  const phone = desktop && isMobile();
  const shown = phone
    ? {
        why: diag?.startup_error
          ? shellErrorText(diag.startup_error, tr)
          : tr("engine_problem.phone.why", undefined, "The engine runs inside this app, and it stopped answering."),
        fix: tr(
          "engine_problem.phone.fix_v2",
          undefined,
          "Press Try again. If it still doesn't answer, close the app fully and open it again.",
        ),
      }
    : text;
  const answers = engineAnswersAgain(diag, desktop, phone);
  const canRestart = desktop && !answers && (phone || (diag?.local ?? true));
  const stopReason =
    engineError && engineError !== diag?.probe_error && engineError !== diag?.startup_error
      ? shellErrorText(engineError, tr)
      : null;

  if (answers)
    return (
      <div className={compact ? "" : "mx-auto max-w-xl text-center"} data-testid="engine-problem">
        {/* A question asked just before the engine answered again stays up to be answered. */}
        {dialog}
        <p className="text-sm font-semibold" data-testid="engine-answers-again">
          {tr("engine_problem.answering.title", undefined, "The engine is answering")}
        </p>
        <p className="mt-1 text-xs text-[var(--color-muted)]">
          {tr(
            "engine_problem.answering.why",
            undefined,
            "It is running and answered just now. The window was slow to reach it, which can happen while many requests wait at once.",
          )}
        </p>
        <p className="mt-1 text-xs text-[var(--color-text)]">
          {tr(
            "engine_problem.answering.fix",
            undefined,
            "Nothing needs restarting: this message goes away by itself. Restarting the engine would end the work it is running.",
          )}
        </p>
        <div className={`mt-2 flex flex-wrap gap-2 ${compact ? "" : "justify-center"}`}>
          <Button
            size="sm"
            variant="secondary"
            leftIcon={<RefreshCw size={13} />}
            loading={checking}
            onClick={() => void checkAgain()}
          >
            {tr("engine_problem.check_again", undefined, "Check again")}
          </Button>
          <Button size="sm" variant="secondary" onClick={() => navigate("/tasks?tab=logs")}>
            {tr("gate_view_logs", "View logs")}
          </Button>
        </div>
      </div>
    );

  return (
    <div
      className={compact ? "" : "mx-auto max-w-xl text-center"}
      data-testid="engine-problem"
    >
      {dialog}
      {!compact && (
        <ServerCrash
          size={28}
          className="mx-auto mb-2 text-[var(--color-bad)]"
        />
      )}
      <p className="text-sm font-semibold">
        {phone
          ? tr("engine_problem.phone.title", undefined, "The app cannot reach its engine")
          : tr(
              "engine_problem.title",
              undefined,
              "The app cannot reach its engine on this computer",
            )}
      </p>
      <p className="mt-1 text-xs text-[var(--color-muted)]">{shown.why}</p>
      <p className="mt-1 text-xs text-[var(--color-text)]">{shown.fix}</p>
      {/* Why it stopped, when the app saw it go ("engine exited (code …)"): the probe alone
          only says nothing answers. */}
      {stopReason && (
        <p className="mt-1 break-all font-mono text-[0.6875rem] text-[var(--color-muted)]" data-testid="engine-stop-reason">
          {stopReason}
        </p>
      )}
      {diag?.probe_error && (
        <p className="mt-1 break-all font-mono text-[0.6875rem] text-[var(--color-muted)]">
          {diag.probe_error}
        </p>
      )}
      {restartError && (
        <p
          className="mt-1 break-all text-xs text-[var(--color-bad)]"
          role="alert"
        >
          {restartError}
        </p>
      )}
      <div
        className={`mt-2 flex flex-wrap gap-2 ${compact ? "" : "justify-center"}`}
      >
        {canRestart && (
          <Button
            size="sm"
            variant="primary"
            leftIcon={<RotateCcw size={13} />}
            loading={restarting}
            onClick={() => void restart()}
          >
            {phone
              ? tr("engine_problem.phone.retry", undefined, "Try again")
              : tr("engine_problem.restart", undefined, "Restart engine")}
          </Button>
        )}
        <Button size="sm" variant="secondary" onClick={() => navigate("/tasks?tab=logs")}>
          {tr("gate_view_logs", "View logs")}
        </Button>
      </div>
    </div>
  );
}
