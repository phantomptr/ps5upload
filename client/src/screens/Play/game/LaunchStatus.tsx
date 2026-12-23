import { X } from "lucide-react";

import { Spinner } from "../../../components";
import { SendHelperButton } from "../../../components/SendHelperButton";
import { useConnectionStore } from "../../../state/connection";
import { useTr } from "../../../state/lang";
import { useStreamLaunch } from "./streamLaunch";

/** A "play on the stream" in progress, over the top of the picture: each step as it happens,
 *  a way to call it off, and why it stopped: worded here, so it is in the language on screen. */
export function LaunchStatus({ nameOf = (h: string) => h }: { nameOf?: (host: string) => string }) {
  const tr = useTr();
  const p = useStreamLaunch((s) => s.pending);
  const clear = useStreamLaunch((s) => s.clear);
  // The console answers and its helper does not: it is not running there. Offered at once, while
  // the wait goes on (after a wake it may be sent by itself).
  const helperDown = useConnectionStore((s) => (p ? s.runtimeByHost[p.host]?.payloadStatus === "down" : false));
  if (!p) return null;
  const name = p.titleName || p.titleId;
  const text =
    p.stage === "stream"
      ? tr("rp_launch_stage_stream", { name }, `Starting the stream for ${name}…`)
      : p.stage === "helper" && p.helperLate
        ? tr("rp_launch_helper_late", { name }, `The PS5's helper isn't running. Send it, and ${name} starts.`)
      : p.stage === "helper"
        ? tr("rp_launch_stage_helper", { name }, `Waiting for the PS5's helper to start ${name}…`)
        : p.stage === "launch"
          ? tr("rp_launch_stage_launch", { name }, `Starting ${name}…`)
          : p.error === "not_connected"
            ? tr(
                "rp_launch_not_connected",
                { name: nameOf(p.host) },
                `Connect to ${nameOf(p.host)} first (the console list at the top), then press Play again.`,
              )
            : p.error === "no_helper"
              ? tr(
                  "rp_launch_no_helper",
                  undefined,
                  "The PS5 is on, but PS5Upload's helper is not running on it, so the game can't be started from here. Send the helper (Connection), then press Play again.",
                )
              : "";
  const failed = p.stage === "failed";
  const late = p.stage === "helper" && !!p.helperLate;
  const offerSend = late || (p.stage === "helper" && helperDown);
  return (
    <div
      className="pointer-events-auto absolute left-1/2 top-16 z-30 flex w-max max-w-[min(32rem,calc(100%-2rem))] -translate-x-1/2 items-center gap-2 rounded-2xl bg-black/85 px-4 py-2 text-sm text-white shadow-lg ring-1 ring-white/10"
      role={failed ? "alert" : "status"}
      data-testid="rp-launch-status"
      data-stage={p.stage}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      // Enter on a button here presses it, not the game's.
      onKeyDown={(e) => e.stopPropagation()}
    >
      {!failed && !late && <Spinner size={14} />}
      <span className={`min-w-0 flex-1 ${failed || late ? "text-amber-300" : ""}`}>{text}</span>
      {offerSend && (
        <span className="shrink-0" data-testid="rp-launch-send-helper">
          <SendHelperButton size="sm" />
        </span>
      )}
      <button
        type="button"
        onClick={clear}
        aria-label={
          failed ? tr("rp_launch_dismiss", undefined, "Dismiss") : tr("rp_launch_cancel", undefined, "Cancel")
        }
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full hover:bg-white/15"
        data-testid="rp-launch-cancel"
      >
        <X size={14} />
      </button>
    </div>
  );
}
