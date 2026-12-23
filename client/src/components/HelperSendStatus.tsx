import { useEffect, useState } from "react";

import { Button } from "./Button";
import { helperSendFor, useHelperSendStore, type HelperSendState } from "../state/helperSend";
import { sendHelperTo, sendHoldText } from "../state/helperSendRuntime";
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
