import { Activity, useContext, useEffect, useState, type ReactNode } from "react";
import { UNSAFE_LocationContext, useLocation, useOutlet, type Location } from "react-router";
import { useConnectionFrozen } from "../state/connection";
import { SectionErrorBoundary } from "../components/ErrorBoundary";

/** How many screens stay alive behind the one on show. Enough for going back and forth in a
 *  workflow; bounded so a long session does not keep every screen it ever opened. */
const KEPT_SCREENS = 6;

/** The current screen, and the last few visited ones kept alive but hidden.
 *
 * A route change used to unmount the screen: anything typed, selected, opened or scrolled was
 * gone on return, and a screen-local operation lost its progress. Each visited screen now
 * stays mounted inside a hidden <Activity>, which keeps its state and DOM but tears its
 * effects down, so a hidden screen runs no timers and polls nothing: it costs the console no
 * traffic. Coming back re-runs its effects (lists refresh) with the state as it was left.
 *
 * Each screen has its own scroll container, so scroll position is per screen too. Only the
 * one on show carries `data-scroll-root` (see lib/useScrollLock).
 *
 * This covers switching screens. Switching console is covered one level up: App.tsx keeps a
 * whole tree of screens per console, and this component is inside each of them. */
export function KeptScreens({ className }: { className: string }) {
  const outlet = useOutlet();
  // The router's address, never the browser's: that one is ahead of the page while a change of
  // screen is still being drawn, and the old page was then built a second time under the new address.
  const location = useLocation();
  const { pathname } = location;
  const locationContext = useContext(UNSAFE_LocationContext);
  const behindAnotherConsole = useConnectionFrozen();
  // path -> the route element as first rendered for it. The element's props do not change
  // for a given route, so the first one keeps rendering the same component instance.
  // Each also keeps where it was left (its query too): a hidden screen still reads the router, so
  // it would otherwise see the next screen's URL, and a tabbed screen would fall back to its
  // first tab while hidden and come back rebuilt, scrolled to the top.
  const [kept, setKept] = useState<Array<{ path: string; node: ReactNode; location: Location }>>([]);
  useEffect(() => {
    setKept((prev) => {
      const found = prev.find((k) => k.path === pathname);
      const here = found ? { ...found, location } : { path: pathname, node: outlet, location };
      // Most recent last; the oldest beyond the limit is let go.
      return [...prev.filter((k) => k.path !== pathname), here].slice(-KEPT_SCREENS);
    });
    // The outlet element is new on every render; only a change of screen or of its URL matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname, location]);
  // The screen being opened is not in `kept` until the effect above has run.
  const screens = kept.some((k) => k.path === pathname)
    ? kept
    : [...kept, { path: pathname, node: outlet, location }];
  return (
    <>
      {[...screens]
        .sort((a, b) => a.path.localeCompare(b.path))
        .map(({ path, node, location: leftAt }) => {
          const active = path === pathname;
          return (
            <Activity key={path} mode={active ? "visible" : "hidden"}>
              <div
                // Not in a console's tree that is itself hidden behind another console.
                {...(active && !behindAnotherConsole ? { "data-scroll-root": "" } : {})}
                data-screen={path}
                // Hidden screens are out of reach as well as out of sight: nothing in them
                // can take focus, be clicked, or be read out.
                inert={!active}
                aria-hidden={!active}
                className={className}
              >
                {/* The screen on show renders the live route element; a hidden one keeps
                    the element it was last shown with. Same component either way. */}
                {/* Always the same wrapper (a different element type would remount the screen);
                    a hidden screen reads the URL it was left at. */}
                <UNSAFE_LocationContext.Provider
                  value={
                    active
                      ? locationContext
                      : { ...locationContext, location: leftAt }
                  }
                >
                  {/* A screen that fails to render shows why in its own place; the
                      navigation and the other screens go on (the root boundary would take
                      the whole window). */}
                  <SectionErrorBoundary logName={`screen ${path}`} resetKey={leftAt.key}>
                    {active ? outlet : node}
                  </SectionErrorBoundary>
                </UNSAFE_LocationContext.Provider>
              </div>
            </Activity>
          );
        })}
    </>
  );
}
