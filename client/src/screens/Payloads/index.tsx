import { AppWindow, Boxes, ChevronRight, Gamepad2, Rocket } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Navigate, useLocation, useNavigationType, useSearchParams } from "react-router";

import TabbedShell, { type TabbedShellTab } from "../../layout/TabbedShell";
import { useTr } from "../../state/lang";
import CatalogPanel from "./CatalogPanel";
import HomebrewPanel from "./HomebrewPanel";
import SendPanel from "./SendPanel";
import BrowserSendPanel from "./BrowserSendPanel";
import OnPs5Panel from "./hub/OnPs5Panel";
import { ProcessesPanel } from "../Processes/ProcessesPanel";
import PortsPanel from "../Processes/PortsPanel";
import { ConnectionGate } from "../../components";
import { useConnectionStore } from "../../state/connection";
import { isTauriEnv } from "../../lib/tauriEnv";
import {
  defaultPayloadTab,
  legacyPayloadsTarget,
  payloadTabs,
  type PayloadTabId,
} from "./payloadTabs";

/**
 * Payloads: three URL-routed tabs, one job each.
 *
 *   - **catalog** ("Library"): every payload once: download it, update it, send it, keep it in
 *     Payload Manager.
 *   - **ps5** ("On the PS5"): what Payload Manager keeps and what runs, each with its own panel
 *     (ShadowMount+, nanoDNS, Payload Manager, Hush). Every process and the ports in use fold up
 *     at its end.
 *   - **send** ("Send payload"): a file of your own, playlists and recent sends.
 *
 * Retired tabs (`?tab=manager|shadowmount|nanodns|running|processes|ports`) and /processes open
 * the part that replaced them (payloadTabs.ts).
 */

type TabId = PayloadTabId;

export default function PayloadsScreen() {
  const tr = useTr();
  const [params] = useSearchParams();
  const host = useConnectionStore((s) => s.host);
  const payloadStatus = useConnectionStore((s) => s.payloadStatus);
  // "Connected" for picking the default tab: a console is set and not known to be down.
  // (Waiting for "up" would flip a bare /payloads from Catalog to On your PS5 mid-look.)
  const connected = !!host?.trim() && payloadStatus !== "down";
  const native = isTauriEnv();
  const legacy = legacyPayloadsTarget(params.get("tab"));
  if (legacy) return <Navigate to={legacy} replace />;

  const available = payloadTabs();
  const allTabs: ReadonlyArray<TabbedShellTab<TabId>> = [
    {
      id: "catalog",
      icon: Boxes,
      key: "payloads_tab_library",
      fallback: "Library",
      description: tr(
        "payloads_description_library",
        undefined,
        "Download payloads, keep them up to date, and send them to your PS5. They are made by other people.",
      ),
    },
    {
      id: "homebrew",
      icon: AppWindow,
      key: "payloads_tab_homebrew",
      fallback: "Homebrew",
      description: tr(
        "payloads_description_homebrew",
        undefined,
        "Apps and games made by the community, from ProsperoStore's public list.",
      ),
    },
    {
      id: "ps5",
      icon: Gamepad2,
      key: "payloads_tab_on_ps5",
      fallback: "On the PS5",
      description: tr(
        "payloads_description_on_ps5",
        undefined,
        "What's saved in Payload Manager and what's running now.",
      ),
    },
    {
      id: "send",
      icon: Rocket,
      key: "payloads_tab_send",
      fallback: "Send payload",
      description: !native ? tr("browserPayload.hint", "Send an ELF payload from this device through the server to the selected PS5. Start the ELF loader first. Sending bytes does not confirm that the payload started.") : tr(
        "payloads_description_send_v2",
        undefined,
        "Send any PS5 payload file — .elf, .bin, .js, .lua, or .jar (kstuff, custom homebrew loaders, browser-stage exploits, plugin scripts, BD-JB JARs) — to your PS5. Same flow as the Connection screen, just pointed at a file you choose. The port follows the file type (.elf/.bin 9021, .jar 9025, .lua 9026, .js 50000); change it only if your loader listens elsewhere.",
      ),
    },
  ];
  const tabs = allTabs.filter((t) => available.includes(t.id));

  const renderPanel = (id: TabId) => {
    if (id === "send") return native ? <SendPanel /> : <BrowserSendPanel />;
    if (id === "homebrew") return <HomebrewPanel />;
    if (id === "ps5") {
      return (
        <div className="flex flex-col gap-6">
          <OnPs5Panel />
          <ProcessesSection asked={params.get("open") === "processes"} />
        </div>
      );
    }
    return <CatalogPanel />;
  };

  return (
    <TabbedShell
      idPrefix="payloads"
      titleIcon={Boxes}
      titleKey="payloads_title"
      titleFallback="Payloads"
      tabs={tabs}
      defaultTab={defaultPayloadTab(connected)}
      renderPanel={renderPanel}
    />
  );
}

/** The user moving the page themselves. */
const USER_MOVES = ["wheel", "touchstart", "keydown", "pointerdown"] as const;

/** Every process on the PS5 and the ports in use, folded: most visits don't need them. Read only
 *  while open. `asked`: a link asked for it. */
function ProcessesSection({ asked }: { asked: boolean }) {
  const tr = useTr();
  const [open, setOpen] = useState(asked);
  const ref = useRef<HTMLElement>(null);
  // Each press of such a link counts, the same address or not; coming Back to it does not.
  const { key } = useLocation();
  const back = useNavigationType() === "POP" && key !== "default";
  useEffect(() => {
    if (!asked || back) return;
    setOpen(true);
    // What is above it is still loading and grows: it is brought back into view until it settles.
    const scroll = () => ref.current?.scrollIntoView({ block: "start" });
    scroll();
    const above = ref.current?.parentElement;
    if (!above) return;
    const seen = new ResizeObserver(scroll);
    for (const el of above.children) if (el !== ref.current) seen.observe(el);
    const stop = () => {
      seen.disconnect();
      window.clearTimeout(timer);
      for (const ev of USER_MOVES) window.removeEventListener(ev, stop);
    };
    const timer = window.setTimeout(stop, 3000);
    for (const ev of USER_MOVES) window.addEventListener(ev, stop, { passive: true });
    return stop;
  }, [asked, back, key]);
  return (
    <section ref={ref} id="processes" className="flex flex-col gap-3" data-testid="payloads-processes">
      <button
        type="button"
        className="flex items-center gap-2 self-start text-sm font-semibold"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <ChevronRight size={14} aria-hidden className={open ? "rotate-90" : "rtl:rotate-180"} />
        {tr("payloads_all_processes", undefined, "All processes and ports")}
      </button>
      {open && (
        <>
          <p className="text-xs text-[var(--color-muted)]">
            {tr(
              "payloads_description_running_v2",
              undefined,
              "Every process on the PS5, for stopping one by hand, and the ports in use. Take care with system processes: stopping the wrong one can freeze the console.",
            )}
          </p>
          <ProcessesPanel />
          <h3 id="payloads-ports-heading" className="text-base font-semibold">
            {tr("payloads_ports_heading", undefined, "Ports in use")}
          </h3>
          <ConnectionGate require="payload">
            <PortsPanel />
          </ConnectionGate>
        </>
      )}
    </section>
  );
}
