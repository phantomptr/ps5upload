import { MonitorUp, Square, X } from "lucide-react";
import { useState } from "react";
import { t } from "../strings";
import {
  askErrorText,
  askInstall,
  helpActive,
  helpLine,
  offersFor,
  stopInstallHelp,
  useInstallHelp,
  type HelpAsk,
  type HelpOffer,
  type HelpRequest,
} from "./installHelp";

/** Install's second choice in its dialog: one button per computer that offers it (tests render it). */
export function InstallHelpChoices({
  offers,
  disabled,
  error,
  onPick,
}: {
  offers: readonly HelpOffer[];
  disabled: boolean;
  error: string | null;
  onPick: (o: HelpOffer) => void;
}) {
  if (!offers.length && !error) return null;
  return (
    <div className="cw-ihelp" data-install-help="">
      {offers.map((o) => (
        <div key={o.engine} className="cw-ihelp-offer">
          <button
            type="button"
            className="cw-focusable cw-button"
            data-action="lib-install-through"
            aria-busy={disabled || undefined}
            onClick={() => {
              if (!disabled) onPick(o);
            }}
          >
            <MonitorUp aria-hidden />
            <span>{t("cw_ihelp_button", { name: o.name })}</span>
          </button>
          <p className="cw-dim">{t("cw_ihelp_hint", { name: o.name })}</p>
        </div>
      ))}
      {error ? (
        <p className="cw-field-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** The same, with the offers read for `ask`'s packages. `onAsked`: a computer has the request. */
export function InstallHelpChoice({
  ask,
  disabled,
  onAsked,
}: {
  ask: Omit<HelpAsk, "engine">;
  disabled: boolean;
  onAsked: () => void;
}) {
  const { help } = useInstallHelp(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <InstallHelpChoices
      offers={offersFor(help, ask.paths)}
      disabled={disabled || busy}
      error={error}
      onPick={(o) => {
        setBusy(true);
        setError(null);
        askInstall({ ...ask, engine: o.engine })
          .then(onAsked, (e: unknown) => setError(askErrorText(e)))
          .finally(() => setBusy(false));
      }}
    />
  );
}

/** The installs through a computer, each with Stop while it runs (tests render it). */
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
        return (
          <div
            key={r.id}
            className={`cw-msg ${line.tone === "error" ? "is-error" : "is-info"}`}
            role={line.tone === "error" ? "alert" : "status"}
            data-install-help-state={r.state}
          >
            {line.text}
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
          </div>
        );
      })}
    </>
  );
}

export function InstallHelpStatus() {
  const { shown, dismiss } = useInstallHelp();
  return <InstallHelpLines requests={shown} onStop={(id) => void stopInstallHelp(id)} onDismiss={dismiss} />;
}
