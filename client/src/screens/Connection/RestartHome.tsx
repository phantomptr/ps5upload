import { useState } from "react";
import { LayoutDashboard } from "lucide-react";

import { Button } from "../../components";
import { useConfirm, type ConfirmOptions } from "../../components/ConfirmDialog";
import { HomeRestartError, restartHomeScreen, type HomeRestartResult } from "../../api/homeRestart";
import { useTr, type Translator } from "../../state/lang";
import { log } from "../../state/logs";

/**
 * "Restart home screen" (13.0.7): for a PS5 whose home screen is frozen or drawn wrong while the
 * helper still answers. Asks first, in plain words, every time; nothing is sent before the person
 * says yes. The helper does the work and refuses when it is not safe (api/homeRestart.ts).
 *
 * New, and not yet checked on every PS5 system version: the text under the button and the
 * question both say so.
 */

export type RestartHomeOutcome =
  | { kind: "cancelled" }
  | { kind: "done"; message: string }
  | { kind: "warn"; message: string };

export interface RestartHomeDeps {
  confirm: (opts: ConfirmOptions) => Promise<boolean>;
  restart: (host: string) => Promise<HomeRestartResult>;
}

/** What the helper's answer means, for the person. */
export function restartHomeResultText(r: HomeRestartResult, tr: Translator): RestartHomeOutcome {
  if (r.outcome === "still_there") {
    return {
      kind: "warn",
      message: tr(
        "home_restart_still_there",
        undefined,
        "The home screen did not close, and nothing more was done. If it stays frozen, restart the PS5.",
      ),
    };
  }
  if (r.outcome === "unknown") {
    return {
      kind: "warn",
      message: tr(
        "home_restart_unknown",
        undefined,
        "The home screen was asked to close, but the PS5 could not be checked afterwards, so nothing more was done. If it is still frozen, restart the PS5.",
      ),
    };
  }
  if (!r.new_pid) {
    return {
      kind: "warn",
      message: tr(
        "home_restart_closed_waiting",
        undefined,
        "The home screen was closed, but the PS5 has not started it again yet. Give it a moment; if the screen stays black, restart the PS5.",
      ),
    };
  }
  return {
    kind: "done",
    message:
      r.outcome === "forced"
        ? tr(
            "home_restart_done_forced",
            undefined,
            "The home screen did not close when asked, so it was closed and started again.",
          )
        : tr("home_restart_done", undefined, "The home screen was restarted."),
  };
}

/** Why it was not done, for the person. Never the raw error for a reason this app knows. */
export function restartHomeRefusalText(e: unknown, tr: Translator): string {
  const reason = e instanceof HomeRestartError ? e.reason : "failed";
  switch (reason) {
    case "unsupported":
      return tr(
        "home_restart_old_helper",
        undefined,
        "The helper on the PS5 is an older version that can't do this. Update the helper, then try again.",
      );
    case "restart_too_soon":
      return tr(
        "home_restart_too_soon",
        { seconds: Math.max(1, (e as HomeRestartError).waitS || 30) },
        "The home screen was restarted a moment ago. Try again in {seconds} s.",
      );
    case "restart_running":
      return tr("home_restart_running", undefined, "A restart of the home screen is already running.");
    case "install_running":
      return tr(
        "home_restart_install_running",
        undefined,
        "A package is being installed on this PS5. Wait for it to finish, then try again.",
      );
    case "launch_running":
      return tr(
        "home_restart_launch_running",
        undefined,
        "A game is being started, added or removed on this PS5. Wait for it to finish, then try again.",
      );
    case "console_busy":
    case "shell_call_running":
      return tr("home_restart_busy", undefined, "The PS5 is busy with another request. Try again in a moment.");
    case "home_screen_not_found":
      return tr(
        "home_restart_not_found",
        undefined,
        "The home screen isn't running right now; the PS5 may be starting it. If the screen stays black, restart the PS5.",
      );
    case "home_screen_ambiguous":
    case "home_screen_changed":
    case "process_table_unreadable":
      return tr(
        "home_restart_unsure",
        undefined,
        "Couldn't tell for sure which process is the home screen, so nothing was done.",
      );
    case "signal_failed":
      return tr(
        "home_restart_not_allowed",
        undefined,
        "The PS5 did not allow it, so nothing was changed. This system version may not support it.",
      );
    case "friends_playing":
      return tr("home_restart_friends", undefined, "Not restarted: friends are playing on this PS5.");
    default: {
      const error = e instanceof Error ? e.message : String(e);
      return tr("home_restart_failed", { error }, "Couldn't restart the home screen: {error}");
    }
  }
}

/** The whole action, its parts passed in so it can be tested without a console. */
export async function restartHomeFlow(
  host: string,
  deps: RestartHomeDeps,
  tr: Translator,
): Promise<RestartHomeOutcome> {
  const target = host.trim();
  if (!target) return { kind: "cancelled" };
  const ok = await deps.confirm({
    title: tr("home_restart_confirm_title", undefined, "Restart the home screen?"),
    message: `${tr(
      "home_restart_confirm_body",
      undefined,
      "This restarts the PS5's home screen. A game that is running may be interrupted. Use it when the home screen is frozen.",
    )}\n\n${tr(
      "home_restart_confirm_new",
      undefined,
      "New: not yet checked on every PS5 system version. If the screen stays black afterwards, restart the PS5.",
    )}`,
    confirmLabel: tr("home_restart_button", undefined, "Restart home screen"),
    destructive: true,
  });
  if (!ok) return { kind: "cancelled" };
  try {
    return restartHomeResultText(await deps.restart(target), tr);
  } catch (e) {
    return { kind: "warn", message: restartHomeRefusalText(e, tr) };
  }
}

/** The button, the note that it is new, and what the last press ended with. */
export function RestartHomeView({
  label,
  note,
  working,
  disabled,
  title,
  result,
  onClick,
}: {
  label: string;
  note: string;
  working: boolean;
  disabled?: boolean;
  title?: string;
  result: RestartHomeOutcome | null;
  onClick: () => void;
}) {
  return (
    <div className="mt-3 border-t border-[var(--color-border)] pt-3" data-testid="restart-home">
      <Button
        variant="secondary"
        size="sm"
        leftIcon={<LayoutDashboard size={12} />}
        onClick={onClick}
        disabled={working || disabled}
        loading={working}
        title={title}
      >
        {label}
      </Button>
      <p className="mt-1.5 text-xs text-[var(--color-muted)]" data-testid="restart-home-note">
        {note}
      </p>
      {result && result.kind !== "cancelled" ? (
        <p
          role={result.kind === "warn" ? "alert" : "status"}
          data-testid="restart-home-result"
          className={`mt-1.5 text-xs ${
            result.kind === "warn" ? "text-[var(--color-warn)]" : "text-[var(--color-good)]"
          }`}
        >
          {result.message}
        </p>
      ) : null}
    </div>
  );
}

export function RestartHomeButton({
  host,
  disabled,
  title,
}: {
  host: string;
  /** The helper cannot be asked now (the PS5 is in rest mode). */
  disabled?: boolean;
  title?: string;
}) {
  const tr = useTr();
  const { confirm, dialog } = useConfirm();
  const [working, setWorking] = useState(false);
  const [result, setResult] = useState<RestartHomeOutcome | null>(null);

  async function onClick() {
    setResult(null);
    // "Restarting…" once the person said yes, not while the question is open.
    const confirmThenWork = async (o: ConfirmOptions) => {
      const ok = await confirm(o);
      if (ok) setWorking(true);
      return ok;
    };
    try {
      const out = await restartHomeFlow(host, { confirm: confirmThenWork, restart: restartHomeScreen }, tr);
      if (out.kind !== "cancelled") {
        log.info("connection", `home screen restart on ${host}: ${out.kind}: ${out.message}`);
      }
      setResult(out);
    } finally {
      setWorking(false);
    }
  }

  return (
    <>
      {dialog}
      <RestartHomeView
        label={
          working
            ? tr("home_restart_working", undefined, "Restarting the home screen…")
            : tr("home_restart_button", undefined, "Restart home screen")
        }
        note={tr(
          "home_restart_note",
          undefined,
          "Home screen frozen or drawn wrong? This restarts it. New: not yet checked on every PS5 system version.",
        )}
        working={working}
        disabled={disabled}
        title={title}
        result={result}
        onClick={() => void onClick()}
      />
    </>
  );
}
