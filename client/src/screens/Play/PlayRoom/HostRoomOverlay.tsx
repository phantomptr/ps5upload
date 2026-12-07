import { RoomOverlay } from "../../../join/RoomOverlay";
import { useRoomLink } from "../../../join/roomLink";
import { hostRoom } from "../../../lib/room/hostRoom";
import { hostVoice } from "../../../lib/room/hostVoice";
import { HostInsecureVoiceNote } from "./HostVoice";
import { useRoomNotice } from "./RoomNotice";

/**
 * The host's own room over their full-screen game: who is talking, the mic button, the newest
 * chat lines, Enter for the chat bar, the chat drawer. Only while their Play Room has chat or
 * voice (the engine said so on the stream's socket).
 */
export function HostRoomOverlay({ touch }: { touch: boolean }) {
  const snap = useRoomLink(hostRoom);
  if (!snap.comms) return null;
  return <HostRoomOverlayOn touch={touch} />;
}

function HostRoomOverlayOn({ touch }: { touch: boolean }) {
  const notice = useRoomNotice();
  return (
    // Below the full-screen bar, so the strip never covers its buttons.
    <div className="pointer-events-none absolute inset-x-0 bottom-0 top-12 z-[25]" data-testid="rp-host-room">
      <RoomOverlay
        link={hostRoom}
        voice={hostVoice()}
        host
        ownRttMs={null}
        ownTier={null}
        touch={touch}
        ensureNotice={(what) => notice.ask(what)}
        onRules={notice.show}
        insecureNote={<HostInsecureVoiceNote />}
      />
      <div className="pointer-events-auto">{notice.dialog}</div>
    </div>
  );
}
