import { AlertTriangle, Bug, X } from "lucide-react";
import { Link } from "react-router";

import { dismissSilenceNotice, silenceNoticeFor, useHelperSilenceStore, type SilenceView } from "../../../state/helperSilence";
import { useTr } from "../../../state/lang";

/** What to do after the PS5 stopped answering right after a helper send (#1006, #1016). */
export function HelperSilenceNoticeView({ view, onDismiss }: { view: SilenceView | null; onDismiss: () => void }) {
  const tr = useTr();
  if (!view) return null;
  return (
    <div
      role="alert"
      data-testid="helper-silence-notice"
      className="rounded-[var(--radius-card)] border border-[color-mix(in_srgb,var(--color-warn)_35%,transparent)] bg-[var(--color-warn-soft)] p-3 text-[var(--color-text)]"
    >
      <div className="flex items-start gap-2.5">
        <AlertTriangle size={16} aria-hidden className="mt-0.5 shrink-0 text-[var(--color-warn)]" />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium">
            {tr("helper_silence_title", undefined, "The PS5 stopped answering right after the helper was sent")}
          </p>
          <p className="mt-0.5 text-xs leading-relaxed text-[var(--color-muted)]">
            {tr(
              "helper_silence_body",
              undefined,
              "Restart the PS5, run the jailbreak, then send the helper again. If it happens again, send a bug report.",
            )}
          </p>
          {view.held ? (
            <p className="mt-1 text-xs leading-relaxed text-[var(--color-muted)]" data-testid="helper-silence-held">
              {tr(
                "helper_silence_held",
                undefined,
                "Until you send the helper yourself, this app doesn't send it to this PS5 by itself (for up to 30 minutes).",
              )}
            </p>
          ) : null}
          <Link
            to="/bug-report"
            className="mt-2 inline-flex items-center gap-1.5 text-xs font-medium text-[var(--color-accent)] hover:underline"
            data-testid="helper-silence-report"
          >
            <Bug size={13} aria-hidden />
            {tr("helper_silence_report", undefined, "Send a bug report")}
          </Link>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          className="-me-1 -mt-1 shrink-0 rounded-full p-1.5 text-[var(--color-muted)] hover:bg-[var(--color-surface-3)] hover:text-[var(--color-text)] max-md:p-2.5"
          aria-label={tr("dismiss", undefined, "Dismiss")}
          title={tr("dismiss", undefined, "Dismiss")}
          data-testid="helper-silence-dismiss"
        >
          <X size={14} />
        </button>
      </div>
    </div>
  );
}

/** The notice for `host`, while there is one. */
export function HelperSilenceNotice({ host }: { host: string }) {
  const view = useHelperSilenceStore((s) => silenceNoticeFor(s, host));
  return <HelperSilenceNoticeView view={view} onDismiss={() => dismissSilenceNotice(host)} />;
}
