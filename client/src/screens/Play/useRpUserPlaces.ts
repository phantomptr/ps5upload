// Where each of a console's paired users stands on it (#1009), for Play's "Play as": read once
// from the helper when the page shows the console, never while a stream runs.

import { useEffect, useMemo, useState } from "react";

import { profileInfo, remoteplayReadiness, type ProfileInfo, type RemotePlayReadiness } from "../../api/ps5";
import { mgmtAddr, transferAddr } from "../../lib/addr";
import { rpUserPlaces, type RpUserPlace } from "../../lib/rpUsers";
import type { RpUser } from "../../state/roster";

const NONE = new Map<string, RpUserPlace>();

/** Each paired user's place (lib/rpUsers.ts rpUserPlaces), by regist key. Empty until read, for a
 *  console whose pairings kept no account, and while `enabled` is false. A helper that can't be
 *  reached leaves every place unknown. */
export function useRpUserPlaces(
  host: string | null | undefined,
  users: readonly RpUser[],
  enabled: boolean,
): Map<string, RpUserPlace> {
  const [read, setRead] = useState<{ host: string; r: RemotePlayReadiness | null; i: ProfileInfo | null } | null>(null);
  const anyAccount = users.some((u) => !!u.account_id?.trim());
  const h = (host ?? "").trim();
  useEffect(() => {
    if (!enabled || !h || !anyAccount) return;
    let live = true;
    void (async () => {
      const [r, i] = await Promise.all([
        remoteplayReadiness(transferAddr(h)).catch(() => null),
        profileInfo(mgmtAddr(h)).catch(() => null),
      ]);
      if (live) setRead({ host: h, r: r && r.registry_err === 0 ? r : null, i });
    })();
    return () => {
      live = false;
    };
  }, [enabled, h, anyAccount]);
  return useMemo(
    () => (read && read.host === h ? rpUserPlaces(users, read.r, read.i) : NONE),
    [read, h, users],
  );
}
