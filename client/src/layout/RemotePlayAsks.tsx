import { useEffect, useMemo, useRef } from "react";

import { askText, PadAsks, usePadLink } from "../screens/Play/PhonePads";
import { askLine, JoinAsks, seatAskLine } from "../screens/Play/PlayTogether";
import { seatAsks, useJoinHost } from "../screens/Play/playTogetherState";
import { useTr } from "../state/lang";
import { pushNotification } from "../state/notifications";

/**
 * Friends and phones asking in while the Play screen isn't what's on show: they would otherwise be
 * refused after 90 s with the host none the wiser. A notification each, and the Allow box over the
 * app (`floating`; in picture in picture the small player has its own, pip.tsx).
 */
export default function RemotePlayAsks({ host, floating }: { host: string; floating: boolean }) {
  const tr = useTr();
  const [pad] = usePadLink(true, host);
  const [join] = useJoinHost(true, host);
  const told = useRef(new Set<string>());
  const seat = useMemo(() => seatAsks(join), [join]);
  useEffect(() => {
    const say = (id: string, title: string) => {
      if (told.current.has(id)) return;
      told.current.add(id);
      pushNotification("info", title, { link: "/play" });
    };
    // To play, to watch, or for a seat: said as the Allow box says it.
    for (const a of join.asks) say(`j${a.id}`, askLine(tr, a));
    // A viewer asking for a seat: told once per ask (an ask that ended, answered or not, may come
    // again later and is told again).
    const asking = new Set(seat.map((v) => `s${v.id}`));
    for (const id of told.current) if (id.startsWith("s") && !asking.has(id)) told.current.delete(id);
    for (const v of seat) say(`s${v.id}`, seatAskLine(tr, v));
    for (const p of pad.pending) {
      // An internet phone that would play is said as what it is: control of the PS5 as the host.
      say(`p${p.id}`, askText(tr, p));
    }
  }, [join.asks, seat, pad.pending, tr]);
  if (!floating) return null;
  return (
    <div className="pointer-events-none fixed inset-x-0 top-0 z-50 h-0" data-testid="rp-asks-host">
      <PadAsks pending={pad.pending} />
      <JoinAsks addr={host} asks={join.asks} seatNext={join.seatNext} nextProfile={join.nextProfile?.name ?? null} seatAsks={seat} />
    </div>
  );
}
