import { useEffect, useState } from "react";

import { Button } from "./Button";
import { helperSendFor, useHelperSendStore, type HelperSendState } from "../state/helperSend";
import { sendHelperTo, sendHoldText } from "../state/helperSendRuntime";
import { updateHelperForRestart } from "../state/helperStoredCopiesRuntime";
import { getAppVersion } from "../lib/appVersion";
import { useTr, type Translator } from "../state/lang";

/** What a console's helper send says right now. A send held back for a moment counts down, and is
 *  forgotten when its wait is over: the button works again, and nothing is sent by itself. */
export function useHelperSend(host: string): HelperSendState | null {
  const tr = useTr();
  const send = useHelperSendStore((s) => helperSendFor(s, host));
  const hold = send?.hold;
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!hold) return;
    const id = window.setInterval(() => {
      const store = useHelperSendStore.getState();
      if (Date.now() >= hold.until && helperSendFor(store, host)?.hold === hold) store.put(host, null);
      else setTick((n) => n + 1);
    }, 1000);
    return () => window.clearInterval(id);
  }, [hold, host]);
  return helperSendView(send, tr);
}

/** The send as shown at `now`: a held one with the seconds left, or nothing once its wait is over. */
export function helperSendView(send: HelperSendState | null, tr: Translator, now = Date.now()): HelperSendState | null {
  if (!send?.hold) return send;
  return now >= send.hold.until ? null : { ...send, msg: sendHoldText(tr, send.hold, now) };
}

/** The send's step, its failure or its wait, with "Send anyway" where a person may insist. One
 *  body for every place with a button that sends the helper, so none of them stays silent. */
export function HelperSendStatus({
  host,
  send,
  size = "sm",
  className = "",
}: {
  host: string;
  send: HelperSendState | null;
  size?: "sm" | "md";
  className?: string;
}) {
  const tr = useTr();
  if (!send?.msg) return null;
  const failed = send.state === "fail" && !send.hold;
  return (
    <div className={className} data-testid="helper-send-status" data-state={send.hold ? "wait" : send.state}>
      <p
        // The countdown is not read out every second.
        role={failed ? "alert" : undefined}
        className={`whitespace-pre-line break-words text-xs leading-relaxed ${
          failed ? "text-[var(--color-bad)]" : "text-[var(--color-muted)]"
        }`}
      >
        {send.msg}
      </p>
      {send.state === "fail" && send.kept ? <HelperForRestart host={host} size={size} /> : null}
      {send.state === "fail" && send.forceable ? (
        <Button
          variant="secondary"
          size={size}
          className="mt-2"
          onClick={() => void sendHelperTo(host, tr, undefined, { force: true })}
          data-testid="send-helper-anyway"
        >
          {tr("helper_send_anyway", undefined, "Send anyway")}
        </Button>
      ) : null}
    </div>
  );
}

/** "Update for the next restart": the loader takes nothing from this device, so the copy the PS5's
 *  autoloader starts is replaced instead, as people did by hand (#1335, #1353). */
function HelperForRestart({ host, size }: { host: string; size: "sm" | "md" }) {
  const tr = useTr();
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ text: string; bad: boolean } | null>(null);
  const run = async () => {
    setBusy(true);
    setSaid(null);
    const version = (await getAppVersion().catch(() => null)) ?? "";
    const results = await updateHelperForRestart(host).catch(() => []);
    const failed = results.filter((r) => r.status === "failed");
    if (failed.length) {
      setSaid({
        bad: true,
        text: tr(
          "helper_restart_failed",
          { error: [...new Set(failed.map((r) => `${r.copy.path}: ${r.error ?? "?"}`))].join("; ") },
          "Couldn't replace the helper file on the PS5. The old one stays as it is. ({error})",
        ),
      });
    } else if (results.length) {
      setSaid({
        bad: false,
        text: tr(
          "helper_restart_done",
          { version },
          "Done. Restart the PS5 when it suits you and run your jailbreak as usual: it then starts helper v{version}. The old file is kept beside it.",
        ),
      });
    } else {
      setSaid({
        bad: true,
        text: tr(
          "helper_restart_none",
          { version },
          "No helper file was found in an autoloader on this PS5. Put ps5upload-{version}.elf from the release page into your autoloader yourself, then restart the PS5.",
        ),
      });
    }
    setBusy(false);
  };
  return (
    <div className="mt-2" data-testid="helper-for-restart">
      <Button
        variant="secondary"
        size={size}
        className="max-w-full"
        loading={busy}
        disabled={busy}
        onClick={() => void run()}
        title={tr(
          "helper_restart_hint",
          undefined,
          "Replaces the helper file your PS5's autoloader starts. Nothing that runs now is touched.",
        )}
        data-testid="helper-for-restart-button"
      >
        {tr("helper_restart_action", undefined, "Update for the next restart")}
      </Button>
      {said ? (
        <p
          role={said.bad ? "alert" : "status"}
          className={`mt-2 break-words text-xs leading-relaxed ${
            said.bad ? "text-[var(--color-bad)]" : "text-[var(--color-muted)]"
          }`}
        >
          {said.text}
        </p>
      ) : null}
    </div>
  );
}
