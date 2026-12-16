import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, MonitorSmartphone } from "lucide-react";
import { useLocation, useNavigate } from "react-router";

import { minionRelay, minionSet, type MinionTileState } from "../../api/consoleFiles";
import { Button, EmptyState, Spinner } from "../../components";
import { READY_MESSAGE } from "../../console/embed";
import { useConnectionStore } from "../../state/connection";
import { useFsNavStore } from "../../state/fsNavigation";
import { useLangStore, useTr } from "../../state/lang";
import { ps5PagesOffered, usePs5Pages } from "../../state/ps5Pages";
import { consoleOnTailnet, useTailnet } from "../../state/useTailnet";

export type Ps5Section = "games" | "files";

/** How long the page may take to say it is up. A frame that was refused (a helper from before this)
 *  fires `load` like any other, so only its message counts. */
const READY_MS = 12_000;

/** The page's address for the app: what to open, in the app's language (console/embed.ts). */
export function ps5PageSrc(page: string, section: Ps5Section, lang: string): string {
  return `${page}#app&open=${section}&lang=${encodeURIComponent(lang)}`;
}

/** Whether a visit to Games or Files shows the PS5's page: the plain tab only. One that asks for
 *  something of the app's own (a view, a folder another screen opens) gets the app's screen. */
export function wantsPs5Page(v: { on: boolean; up: boolean; home: boolean; search: string; asked: boolean }): boolean {
  return v.on && v.up && v.home && !v.search && !v.asked;
}

/** Games or Files: the PS5's own page when the person chose it and it can be reached, else the
 *  app's screen (`children`). */
export function Ps5PageOr({ section, children }: { section: Ps5Section; children: ReactNode }) {
  const on = usePs5Pages((s) => s.on) && ps5PagesOffered();
  const { key } = useLocation();
  return on ? (
    <Choose key={key} section={section}>
      {children}
    </Choose>
  ) : (
    <>{children}</>
  );
}

function Choose({ section, children }: { section: Ps5Section; children: ReactNode }) {
  const host = useConnectionStore((s) => s.host)?.trim() ?? "";
  const up = useConnectionStore((s) => s.payloadStatus) === "up";
  const { search } = useLocation();
  const { status } = useTailnet(!!host);
  // Read once per visit: the app's File System takes the request as it opens, which must not turn
  // that same visit into the PS5's page.
  const [asked] = useState(() => section === "files" && useFsNavStore.getState().requestedPath !== null);
  const [own, setOwn] = useState(false);
  // Once shown it stays through a missed status check: the page says itself when the helper is gone.
  const [shown, setShown] = useState(false);
  const home = !!host && (consoleOnTailnet(status, host)?.via ?? "lan") === "lan";
  const want = wantsPs5Page({ on: !own, up: up || shown, home, search, asked });
  useEffect(() => {
    if (want) setShown(true);
  }, [want]);
  return want ? <Ps5Page key={host} host={host} section={section} onOwn={() => setOwn(true)} /> : <>{children}</>;
}

function Ps5Page({ host, section, onOwn }: { host: string; section: Ps5Section; onOwn: () => void }) {
  const tr = useTr();
  const navigate = useNavigate();
  const lang = useLangStore((s) => s.lang);
  const [state, setState] = useState<MinionTileState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [ready, setReady] = useState(false);
  const [late, setLate] = useState(false);

  useEffect(() => {
    let live = true;
    minionSet(host).then(
      (s) => live && setState(s),
      (e: unknown) => live && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      live = false;
    };
  }, [host, attempt]);

  // A screen left is kept, hidden (layout/AppShell), but what it draws on the body is not hidden
  // with it. Its effects are undone then, so this is.
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = root.current;
    if (el) el.style.display = "";
    return () => {
      if (el) el.style.display = "none";
    };
  }, []);

  const closed = !!state?.supported && (state.enabled === false || state.lan !== true);
  const port = state?.supported ? state.port : undefined;
  const reachable = !!state?.supported && !closed;
  const [page, setPage] = useState<string | null>(null);
  useEffect(() => {
    if (!reachable) return;
    let live = true;
    minionRelay(host, port).then(
      (url) => live && setPage(url),
      (e: unknown) => live && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      live = false;
    };
  }, [reachable, host, port, attempt]);
  const src = reachable && page ? ps5PageSrc(page, section, lang) : null;

  useEffect(() => {
    if (!src) return;
    const from = new URL(src).origin;
    const onMessage = (e: MessageEvent) => {
      if (e.origin === from && e.data === READY_MESSAGE) setReady(true);
    };
    window.addEventListener("message", onMessage);
    const timer = setTimeout(() => setLate(true), READY_MS);
    return () => {
      window.removeEventListener("message", onMessage);
      clearTimeout(timer);
    };
  }, [src, attempt]);

  const open = async () => {
    setBusy(true);
    setError(null);
    try {
      setState(
        await minionSet(host, {
          lan: true,
          ...(state?.supported && state.enabled === false ? { enabled: true } : {}),
        }),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const retry = () => {
    setError(null);
    setState(null);
    setPage(null);
    setReady(false);
    setLate(false);
    setAttempt((n) => n + 1);
  };

  const failed = !!error || state?.supported === false || (late && !ready);
  // On the body: over the app's own header and tabs, whose layers sit above the screen's.
  return createPortal(
    <div
      ref={root}
      // The solid colour: the theme's other surfaces let the app's header show through.
      className="fixed inset-0 z-50 flex flex-col bg-[var(--atmosphere-base)]"
      style={{
        paddingTop: "var(--safe-top)",
        paddingBottom: "var(--safe-bottom)",
        paddingLeft: "var(--safe-left)",
        paddingRight: "var(--safe-right)",
      }}
      data-testid="ps5-page"
    >
      <div className="flex min-h-11 shrink-0 items-center justify-between gap-2 border-b border-[var(--color-border)] px-2">
        <Button variant="ghost" size="sm" leftIcon={<ArrowLeft size={16} className="rtl:rotate-180" />} onClick={() => navigate("/home")}>
          PS5Upload
        </Button>
        <Button variant="ghost" size="sm" onClick={onOwn}>
          {tr("ps5page_use_app", undefined, "Use the app's screen")}
        </Button>
      </div>
      <div className="relative min-h-0 flex-1">
        {failed ? (
          <EmptyState
            icon={MonitorSmartphone}
            title={tr("ps5page_failed_title", undefined, "The PS5's page didn't open")}
            message={
              error ??
              tr(
                "ps5page_failed_body",
                undefined,
                "Check that this phone is on the same network as the PS5, and that the PS5's helper is up to date.",
              )
            }
            action={
              <Button variant="primary" onClick={retry}>
                {tr("retry", undefined, "Retry")}
              </Button>
            }
          />
        ) : closed ? (
          <EmptyState
            icon={MonitorSmartphone}
            title={tr("ps5page_closed_title", undefined, "The PS5's page isn't open to this phone yet")}
            message={tr(
              "minion_lan_hint",
              undefined,
              "Off: only the PS5's own browser opens it. On: a phone, tablet or computer on the same network can open it too, so anyone on that network can. Turn it on at home only.",
            )}
            action={
              <Button variant="primary" loading={busy} onClick={() => void open()}>
                {tr("ps5page_open", undefined, "Turn it on")}
              </Button>
            }
          />
        ) : (
          <>
            {src && (
              <iframe
                key={attempt}
                src={src}
                title={tr("ps5page_frame", undefined, "The PS5's own page")}
                className="h-full w-full border-0"
                allow="fullscreen"
              />
            )}
            {!ready && (
              <div className="absolute inset-0 flex items-center justify-center gap-2 bg-[var(--atmosphere-base)] text-sm text-[var(--color-muted)]">
                <Spinner size={14} />
                {tr("ps5page_loading", undefined, "Opening the PS5's page…")}
              </div>
            )}
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}
