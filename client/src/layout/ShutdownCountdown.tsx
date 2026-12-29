import { useEffect, useRef } from "react";

import { Button, Modal } from "../components";
import { useTr } from "../state/lang";
import { useShutdownAfter } from "../state/shutdownAfter";
import { pushNotification } from "../state/notifications";

/** The last minute before this computer turns itself off, over every screen (#1368). */
export function ShutdownCountdown() {
  const tr = useTr();
  const left = useShutdownAfter((s) => s.left);
  const error = useShutdownAfter((s) => s.error);
  const arm = useShutdownAfter((s) => s.arm);
  const now = useShutdownAfter((s) => s.now);
  const told = useRef<string | null>(null);
  useEffect(() => {
    if (error && told.current !== error)
      pushNotification("error", tr("shutdown_after_failed", { error }, "This computer couldn't be shut down: {error}"));
    told.current = error;
  }, [error, tr]);
  if (left === null) return null;
  const cancel = () => arm(false);
  return (
    <Modal open onClose={cancel} title={tr("shutdown_after_title", undefined, "Everything is done")} size="sm" role="alertdialog" onTop bodyClassName="">
      <div className="flex flex-col gap-4 p-5" data-testid="shutdown-countdown">
        <p className="text-sm" role="timer">
          {tr("shutdown_after_body", { s: left }, "This computer shuts down in {s} seconds. Save what you have open, or cancel.")}
        </p>
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="secondary" onClick={now}>
            {tr("shutdown_after_now", undefined, "Shut down now")}
          </Button>
          <Button variant="primary" onClick={cancel}>
            {tr("cancel", undefined, "Cancel")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
