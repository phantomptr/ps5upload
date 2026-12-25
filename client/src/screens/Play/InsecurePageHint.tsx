// The web UI opened over plain http from another device (`http://<name>:<port>`): browsers keep
// the Gamepad API and WebCodecs for secure pages, so a controller does nothing at all and the
// stream takes the simpler video path. Nothing on the page said so: the controller just did not
// work. This says what is missing and the three ways to a secure page.

import { Callout } from "../../components";
import { isTauriEnv } from "../../lib/tauriEnv";
import { useTr } from "../../state/lang";
import { SecureVersionLink, useEngineHttps } from "../Settings/SecureConnection";

interface WinLike {
  isSecureContext?: boolean;
  location?: { origin?: string };
  navigator?: { getGamepads?: () => ArrayLike<Gamepad | null> };
}

/** The page is not secure and shows no controller: what the hint is for. The desktop and phone
 *  apps are secure pages of their own. */
export function insecurePageNeedsHint(win: WinLike | undefined = typeof window === "undefined" ? undefined : window, app = isTauriEnv()): boolean {
  if (!win || app || win.isSecureContext !== false) return false;
  let pads: ArrayLike<Gamepad | null> = [];
  try {
    pads = win.navigator?.getGamepads?.() ?? [];
  } catch {
    // Some browsers throw on an insecure page instead of hiding it.
  }
  return !Array.from(pads).some(Boolean);
}

/** The hint, or nothing on a secure page (or with a controller that works). */
export function InsecurePageHint() {
  const tr = useTr();
  // The engine's own HTTPS address (Docker web UI), when it has one: the one-click fix.
  const https = useEngineHttps();
  if (!insecurePageNeedsHint()) return null;
  const origin = typeof window === "undefined" ? "" : window.location.origin;
  return (
    <div data-testid="rp-insecure-page">
      <Callout tone="warn" title={tr("rp_insecure_title", undefined, "The controller and the best video need a secure page")}>
        <p>
          {tr(
            "rp_insecure_body",
            { origin },
            `This page came over plain http (${origin}), so the browser hides controllers from it and plays the stream the simpler way. Keyboard and mouse still work.`,
          )}
        </p>
        {https ? (
          <p className="mt-1">
            <SecureVersionLink https={https} />
          </p>
        ) : null}
        <ul className="mt-1 list-disc space-y-0.5 ps-5">
          <li>{tr("rp_insecure_fix_https", undefined, "Open it as https, for example with tailscale serve on the engine's computer.")}</li>
          <li>{tr("rp_insecure_fix_localhost", undefined, "Or open it as http://localhost on the engine's computer.")}</li>
          <li className="[overflow-wrap:anywhere]">
            {tr(
              "rp_insecure_fix_flag",
              { origin },
              `Or, in Chrome or Edge, add ${origin} under chrome://flags/#unsafely-treat-insecure-origin-as-secure and restart the browser.`,
            )}
          </li>
        </ul>
      </Callout>
    </div>
  );
}
