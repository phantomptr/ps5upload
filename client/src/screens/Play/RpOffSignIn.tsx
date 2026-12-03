import { useEffect, useState } from "react";
import { useNavigate } from "react-router";

import { profileInfo, profileNpState } from "../../api/ps5";
import { Button } from "../../components";
import { hostOf, mgmtAddr } from "../../lib/addr";
import { useConnectionStore } from "../../state/connection";
import { useTr } from "../../state/lang";
import { npBackupTarget } from "../Accounts/npSignIn";
import { npSignedIn } from "../Accounts/signInMark";

/** Whether the user signed in on this console shows as signed in to PlayStation Network: true,
 *  false, or null when it can't be read (no helper on it, an older helper). Read once per `key`,
 *  only for the console the app is connected to with its helper up. */
export function useConsoleSignedIn(host: string | null, key: unknown): boolean | null {
  const here = useConnectionStore(
    (s) => !!host && hostOf(s.host) === hostOf(host) && s.engineStatus === "up" && s.payloadStatus === "up",
  );
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  useEffect(() => {
    setSignedIn(null);
    if (!host || !here || !key) return;
    let live = true;
    void (async () => {
      const addr = mgmtAddr(host);
      const t = npBackupTarget(await profileInfo(addr).catch(() => null));
      const np = t ? await profileNpState(t.slot, t.uid, addr).catch(() => null) : null;
      if (live) setSignedIn(np ? npSignedIn(np) : null);
    })();
    return () => {
      live = false;
    };
  }, [host, here, key]);
  return signedIn;
}

/** The title for a start refused because Remote Play is off (80108b12), when the account is not
 *  signed in: the PS5's switch is greyed out until it is, so that comes first. */
export function rpOffNotSignedInText(tr: ReturnType<typeof useTr>): string {
  return tr(
    "rp_err_rp_off_signin",
    undefined,
    "Remote Play is off, and the PS5 keeps its Enable Remote Play option greyed out until the account shows as signed in to PlayStation Network. Do the sign-in step in Play › Set up first, restart the PS5, then turn Remote Play on.",
  );
}

/** One press to the sign-in step of Play › Set up. */
export function OpenSignInStep() {
  const tr = useTr();
  const navigate = useNavigate();
  return (
    <Button size="sm" variant="primary" onClick={() => navigate("/play/setup?step=signin")} data-testid="rp-err-open-signin">
      {tr("play_setup_open_signin", undefined, "Open the sign-in step")}
    </Button>
  );
}
