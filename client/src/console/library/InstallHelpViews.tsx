import { MonitorUp, Square, X } from "lucide-react";
import { useState } from "react";
import { formatBytes } from "../../lib/format";
import { t } from "../strings";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { RateLine } from "../ui/rate";
import {
  askErrorText,
  askInstall,
  helpActive,
  helpLine,
  offersFor,
  refreshInstallHelp,
  stopInstallHelp,
  useInstallHelp,
  type HelpAsk,
  type HelpOffer,
  type HelpRequest,
} from "./installHelp";

/** "Install through <computer>" in the install dialog: one button per computer that offers it, the
 *  dialog's first choice (tests render it). */
export function InstallHelpButtons({
  offers,
  disabled,
  danger,
  focusFirst,
  onPick,
}: {
  offers: readonly HelpOffer[];
  disabled: boolean;
  /** The install replaces the installed game. */
  danger: boolean;
  /** The first one is where the dialog's focus starts. */
  focusFirst: boolean;
  onPick: (o: HelpOffer) => void;
}) {
  return (
    <>
      {offers.map((o, i) => (
        <button
          key={o.engine}
          type="button"
          className={`cw-focusable cw-button${danger ? " is-danger" : i === 0 ? " is-primary" : ""}`}
          data-action="lib-install-through"
          data-dialog-lead={i === 0 ? "" : undefined}
          data-nav-default={focusFirst && i === 0 ? "" : undefined}
          aria-busy={disabled || undefined}
          onClick={() => {
            if (!disabled) onPick(o);
          }}
        >
          <MonitorUp aria-hidden />
          <span>{t("cw_ihelp_button", { name: o.name })}</span>
        </button>
      ))}
    </>
  );
}

/** What going through a computer means, and why the last ask did not work, above the buttons. */
export function InstallHelpNote({ offers, error }: { offers: readonly HelpOffer[]; error: string | null }) {
  if (!offers.length && !error) return null;
  return (
    <div className="cw-ihelp" data-install-help="">
      {offers.map((o) => (
        <p key={o.engine} className="cw-dim">
          {t("cw_ihelp_hint", { name: o.name })}
        </p>
      ))}
      {error ? (
        <p className="cw-field-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** The computers that can install `paths` now, and asking one of them. `onAsked`: it has the request. */
export function useInstallHelpChoice(
  paths: readonly string[],
  onAsked: () => void,
): { offers: HelpOffer[]; busy: boolean; error: string | null; pick: (o: HelpOffer, ask: Omit<HelpAsk, "engine">) => void } {
  const { help } = useInstallHelp(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return {
    offers: offersFor(help, paths),
    busy,
    error,
    pick: (o, ask) => {
      if (busy) return;
      setBusy(true);
      setError(null);
      askInstall({ ...ask, engine: o.engine })
        .then(onAsked, (e: unknown) => {
          setError(askErrorText(e));
          // it may have just gone: its button goes, and the PS5's own install is the choice again
          void refreshInstallHelp();
        })
        .finally(() => setBusy(false));
    },
  };
}

/** The installs through a computer, each with how far it is and Stop while it runs (tests render it). */
export function InstallHelpLines({
  requests,
  onStop,
  onDismiss,
}: {
  requests: readonly HelpRequest[];
  onStop: (id: number) => void;
  onDismiss: (id: number) => void;
}) {
  return (
    <>
      {requests.map((r) => {
        const line = helpLine(r);
        const running = helpActive(r);
        const known = r.state === "running" && r.bytesTotal > 0;
        return (
          <div
            key={r.id}
            className={`cw-msg ${line.tone === "error" ? "is-error" : "is-info"}`}
            role={line.tone === "error" ? "alert" : undefined}
            data-install-help-state={r.state}
          >
            <span role={line.tone === "error" ? undefined : "status"}>{line.text}</span>
            {running && r.stopping ? null : (
              <button
                type="button"
                className={`cw-focusable cw-button cw-msg-action${running ? " is-danger" : ""}`}
                data-action={running ? "lib-ihelp-stop" : "lib-ihelp-dismiss"}
                onClick={() => (running ? onStop(r.id) : onDismiss(r.id))}
              >
                {running ? <Square aria-hidden /> : <X aria-hidden />}
                <span>{t(running ? "cw_lib_stop" : "cw_lib_dismiss")}</span>
              </button>
            )}
            {known ? (
              <div className="cw-ihelp-progress">
                <div className="cw-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.floor(r.percent)}>
                  <div className="cw-bar-fill" style={{ width: `${r.percent}%` }} />
                </div>
                <span>{t("cw_home_progress_bytes", { done: formatBytes(r.bytesDone), total: formatBytes(r.bytesTotal) })}</span>
                <RateLine id={`ihelp:${r.id}:${r.part}`} done={r.bytesDone} total={r.bytesTotal} elapsedS={r.elapsedS} prefix=" · " />
              </div>
            ) : null}
          </div>
        );
      })}
    </>
  );
}

/** Stop is asked first: what the console has read so far is lost. */
export function InstallHelpStatus() {
  const { shown, dismiss } = useInstallHelp();
  const [asking, setAsking] = useState<number | null>(null);
  const req = shown.find((r) => r.id === asking && helpActive(r) && !r.stopping);
  return (
    <>
      <InstallHelpLines requests={shown} onStop={setAsking} onDismiss={dismiss} />
      {req ? <InstallHelpStopDialog request={req} onClose={() => setAsking(null)} /> : null}
    </>
  );
}

export function InstallHelpStopDialog({ request, onClose }: { request: HelpRequest; onClose: () => void }) {
  return (
    <ConfirmDialog
      title={t("cw_queue_console_stop_title")}
      body={t("cw_ihelp_stop_body", { name: request.name })}
      confirmLabel={t("cw_lib_stop")}
      danger
      onConfirm={() => {
        onClose();
        void stopInstallHelp(request.id);
      }}
      onCancel={onClose}
    />
  );
}
