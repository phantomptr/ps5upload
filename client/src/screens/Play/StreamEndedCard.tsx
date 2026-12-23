import { useState } from "react";

import { Button, Callout } from "../../components";
import { useTr } from "../../state/lang";
import { visibilityText } from "./PlayRoom/roomControls";
import { joinApi, openRoomWithInvite, type JoinHostState, type StreamEnd } from "./playTogetherState";

type Tr = ReturnType<typeof useTr>;

/** What happened, in one line: a player picked the host's profile (the PS5 stops Remote Play
 *  then), or the stream just ended with the room open. */
export function streamEndTitle(tr: Tr, end: Pick<StreamEnd, "reason">): string {
  return end.reason === "host_pick"
    ? tr(
        "rp_end_host_pick",
        undefined,
        "Your stream ended: a player picked your profile on the PS5, and the PS5 stops Remote Play when that happens.",
      )
    : tr("rp_end_room_open", undefined, "Your stream ended while your room was open.");
}

/** "Restart with the same settings": the stream first (same console, user and video format), then
 *  the room again with its invite (the engine kept its settings and reuses its code), so players
 *  come back. Never done by itself. */
export async function restartRoom(
  addr: string,
  o: {
    /** This page joins the stream the engine started again. */
    attach: () => Promise<void>;
    /** This page's own Start, with the last start's settings. */
    start: () => Promise<void>;
    alive?: () => boolean;
  },
): Promise<{ state: JoinHostState | null; error: string | null }> {
  const alive = o.alive ?? (() => true);
  // The engine starts it exactly as the last session there (size, fps, bitrate, codec, the same
  // PS5 user); with nothing to start from (or an engine from before it) this page's Start does.
  const { error } = await joinApi.restart(addr);
  if (error === "too_many") return { state: null, error };
  if (!error || error === "running") await o.attach();
  else await o.start();
  if (!alive()) return { state: null, error: null };
  return { state: await openRoomWithInvite(addr, alive), error: null };
}

/** Close room from the card (POST /api/join/close; the engine forgets the ended stream too). */
export async function closeEndedRoom(addr: string): Promise<JoinHostState | null> {
  const r = await joinApi.close(addr);
  return r.state ?? null;
}

/**
 * The host's stream ended while their room was open (engine `stream_end`): what happened, Restart
 * with the same settings, or Close room. Shown on the Play screen in place of "Press Start to
 * play again".
 */
export function StreamEndedCard({
  end,
  isPublic = false,
  onRestart,
  onCloseRoom,
}: {
  end: StreamEnd;
  /** The room was Public: Restart opens it to everyone again, so it is said here. */
  isPublic?: boolean;
  /** Resolves to the engine's refusal (`too_many`), else null. */
  onRestart: () => Promise<string | null>;
  onCloseRoom: () => Promise<void>;
}) {
  const tr = useTr();
  const [busy, setBusy] = useState(false);
  const [tooMany, setTooMany] = useState(false);
  const run = (f: () => Promise<string | null | void>) => {
    if (busy) return;
    setBusy(true);
    void f()
      .then((e) => setTooMany(e === "too_many"))
      .finally(() => setBusy(false));
  };
  return (
    <div data-testid="rp-stream-ended" data-reason={end.reason}>
      <Callout tone="warn" title={streamEndTitle(tr, end)}>
        {isPublic && (
          <p className="mt-1 text-sm" data-testid="rp-stream-ended-public">
            {`${visibilityText(tr, "public").label}: ${visibilityText(tr, "public").hint}`}
          </p>
        )}
        <div className="mt-2 flex flex-wrap gap-2">
          <Button size="sm" variant="primary" disabled={busy} onClick={() => run(onRestart)} data-testid="rp-stream-ended-restart">
            {tr("rp_end_restart", undefined, "Restart with the same settings")}
          </Button>
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => run(onCloseRoom)} data-testid="rp-stream-ended-close">
            {tr("room_close", undefined, "Close room")}
          </Button>
        </div>
        {tooMany && (
          <p className="mt-2 text-sm" role="alert" data-testid="rp-stream-ended-too-many">
            {tr("rp_end_too_many", undefined, "It was restarted too many times in a row. Wait a minute, then press Start.")}
          </p>
        )}
      </Callout>
    </div>
  );
}
