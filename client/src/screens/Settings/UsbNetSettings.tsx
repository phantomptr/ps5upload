import { useCallback, useEffect, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";

import { Badge, Button, Input, Select, Toggle } from "../../components";
import { formatBytes } from "../../lib/format";
import { formatNumber } from "../../lib/formatDate";
import { humanizeCaught } from "../../lib/humanizeError";
import { consoleKnownDown, useConsoleKnownDown } from "../../lib/consoleKnownDown";
import { useTr, type Translator } from "../../state/lang";
import { useUsbStreamInstallStore } from "../../state/usbStreamInstall";
import {
  isIpv4,
  linkLong,
  missedMany,
  usbNetOp,
  usbNetStatus,
  UsbNetUnsupportedError,
  type UsbNetAddress,
  type UsbNetOp,
  type UsbNetState,
  type UsbNetStatus,
} from "../../api/usbNet";
import { Section } from "./SettingsLayout";

/** Re-read while it is on: the adapter, its cable and its address come and go on their own. */
export const USBNET_POLL_MS = 3000;

/** The state in plain words (catalog key and English, written out so the i18n scripts see them). */
const STATE: Record<UsbNetState, { key: string; text: string }> = {
  off: { key: "usbnet_state_off", text: "Off" },
  none: { key: "usbnet_state_none", text: "No adapter plugged in" },
  paused: { key: "usbnet_state_paused", text: "Paused while the PS5 rests" },
  starting: { key: "usbnet_state_starting", text: "Starting…" },
  no_link: { key: "usbnet_state_no_link", text: "No cable connected" },
  no_address: { key: "usbnet_state_no_address", text: "Waiting for an address" },
  ready: { key: "usbnet_state_ready", text: "Connected" },
  failed: { key: "usbnet_state_failed", text: "Couldn't start the adapter — unplug it and plug it back in" },
  unsupported: { key: "usbnet_state_unsupported", text: "This adapter's chip revision isn't supported yet" },
};

export function usbNetStateWords(tr: Translator, st: Pick<UsbNetStatus, "enabled" | "state">): string {
  const s = st.enabled ? (STATE[st.state] ?? STATE.starting) : STATE.off;
  return tr(s.key, undefined, s.text);
}

function sourceWords(tr: Translator, source: UsbNetStatus["source"]): string {
  if (source === "dhcp") return tr("usbnet_src_dhcp", undefined, "DHCP");
  if (source === "link-local") return tr("usbnet_src_link_local", undefined, "automatic, no DHCP server");
  if (source === "static") return tr("usbnet_src_static", undefined, "static");
  return "";
}

function stateTone(st: UsbNetStatus): string {
  if (!st.enabled) return "text-[var(--color-muted)]";
  if (st.state === "ready") return "text-[var(--color-good)]";
  if (st.state === "failed" || st.state === "unsupported") return "text-[var(--color-bad)]";
  return "text-[var(--color-text)]";
}

export interface UsbNetCardProps {
  /** null until the first answer. */
  st: UsbNetStatus | null;
  /** The helper predates USB adapters. */
  tooOld: boolean;
  busy: boolean;
  err: string;
  onToggle: (on: boolean) => void;
  onAddress: (opts: UsbNetAddress) => void;
  /** Large packets (experimental) on or off. */
  onLarge: (on: boolean) => void;
  /** Receive tuning (experimental, #986): one choice. Absent: the choices are not shown. */
  onTune?: (op: UsbNetOp) => void;
  /** Stream & Install through the adapter (app-wide, on by default). */
  streamInstall: boolean;
  onStreamInstall: (on: boolean) => void;
}

/** Settings › This PS5 › USB Ethernet adapter: what the helper reports, the switch, and a static
 *  address for a network without a DHCP server. */
export function UsbNetCard({
  st,
  tooOld,
  busy,
  err,
  onToggle,
  onAddress,
  onLarge,
  onTune,
  streamInstall,
  onStreamInstall,
}: UsbNetCardProps) {
  const tr = useTr();
  const [staticOpen, setStaticOpen] = useState(false);
  const [ip, setIp] = useState("");
  const [mask, setMask] = useState("255.255.255.0");
  const [gateway, setGateway] = useState("");
  const [bad, setBad] = useState(false);

  const openStatic = () => {
    if (!staticOpen && st) {
      setIp(st.static_ip || "");
      if (st.source === "static") {
        if (st.mask) setMask(st.mask);
        setGateway(st.gateway || "");
      }
    }
    setBad(false);
    setStaticOpen(!staticOpen);
  };

  const save = () => {
    const ok = isIpv4(ip) && isIpv4(mask) && (gateway.trim() === "" || isIpv4(gateway));
    setBad(!ok);
    if (ok) onAddress({ ip: ip.trim(), mask: mask.trim(), gateway: gateway.trim() });
  };

  const chips = (
    <p className="text-xs text-[var(--color-muted)]">
      {tr("usbnet_supported", undefined, "Supported: Realtek RTL8156B (2.5G), RTL8157 (5G), RTL8159 (10G)")}
    </p>
  );
  const note = (
    <p className="text-xs text-[var(--color-muted)]">
      {tr(
        "usbnet_note",
        undefined,
        "The console's own network keeps working and is used whenever the adapter isn't. The PS5 itself never uses the adapter: what it fetches on its own, for example from a NAS, comes over its own network.",
      )}{" "}
      <span data-testid="usbnet-risk">
        {tr(
          "usbnet_risk",
          undefined,
          "Experimental: it hasn't been tried with every adapter or PS5 and may not work. Use it at your own risk. If something goes wrong, turn it off here and unplug the adapter.",
        )}
      </span>
    </p>
  );

  let body: React.ReactNode;
  if (tooOld) {
    body = (
      <p className="text-sm text-[var(--color-muted)]" data-testid="usbnet-too-old">
        {tr("usbnet_too_old", undefined, "Update the PS5 helper to use a USB adapter.")}
      </p>
    );
  } else if (!st) {
    body = null;
  } else {
    const speed = linkLong(st.link_mbps);
    const adapterLine = st.adapter ? [st.adapter.chip || st.adapter.usb_id, speed].filter(Boolean).join(" · ") : "";
    const how = sourceWords(tr, st.source);
    const live = st.enabled && !!st.adapter && st.state !== "none" && st.state !== "off";
    const showSeen = st.enabled && (st.state === "none" || st.state === "unsupported") && (st.seen ?? []).length > 0;
    const route = st.enabled && st.state === "ready" ? st.route : undefined;
    body = (
      <>
        <Toggle
          checked={st.enabled}
          disabled={busy}
          onChange={onToggle}
          label={tr("usbnet_switch", undefined, "Use a USB Ethernet adapter")}
        />
        <div className="grid gap-1 text-sm">
          <div className={`font-medium ${stateTone(st)}`} data-testid="usbnet-state">
            {usbNetStateWords(tr, st)}
          </div>
          {live && adapterLine && (
            <div className="font-mono text-xs" data-testid="usbnet-adapter">
              {adapterLine}
            </div>
          )}
          {live && st.ip && (
            <div className="text-xs" data-testid="usbnet-ip">
              {how
                ? tr("usbnet_address", { ip: st.ip, how }, `Address: ${st.ip} (${how})`)
                : tr("usbnet_address_plain", { ip: st.ip }, `Address: ${st.ip}`)}
            </div>
          )}
          {live && (st.rx_bytes > 0 || st.tx_bytes > 0 || st.errors > 0) && (
            <div className="text-xs text-[var(--color-muted)]" data-testid="usbnet-traffic">
              {tr(
                "usbnet_traffic",
                { rx: formatBytes(st.rx_bytes), tx: formatBytes(st.tx_bytes), n: st.errors },
                `Received ${formatBytes(st.rx_bytes)} · Sent ${formatBytes(st.tx_bytes)} · Errors ${st.errors}`,
              )}
            </div>
          )}
          {live && !!st.mtu && (
            <div className="text-xs text-[var(--color-muted)]" data-testid="usbnet-packets">
              {st.large_active
                ? tr("usbnet_packets_large", { mtu: st.mtu }, `Packet size (MTU): ${st.mtu} · large packets on`)
                : tr("usbnet_packets", { mtu: st.mtu }, `Packet size (MTU): ${st.mtu}`)}
            </div>
          )}
          {live && st.large_packets && !!st.mtu && (
            <div className="text-xs text-[var(--color-muted)]" data-testid="usbnet-large-counts">
              {tr(
                "usbnet_large_counts",
                { big: st.rx_too_large ?? 0, chip: st.rx_csum_chip ?? 0, soft: st.rx_csum_soft ?? 0 },
                `Too large and dropped: ${st.rx_too_large ?? 0} · Checked by the adapter: ${st.rx_csum_chip ?? 0} · Checked by the PS5: ${st.rx_csum_soft ?? 0}`,
              )}
            </div>
          )}
          {st.enabled && st.large_packets === false && missedMany(st.last_run) && (
            <div className="text-xs text-[var(--color-warn)]" data-testid="usbnet-missed">
              {tr(
                "usbnet_missed",
                { missed: formatNumber(st.last_run.missed), all: formatNumber(st.last_run.rx) },
                `When it was last in use, the adapter missed ${formatNumber(st.last_run.missed)} of ${formatNumber(st.last_run.rx)} packets, which slows transfers down: turn on “Large packets” below first.`,
              )}
            </div>
          )}
          {live && st.large_packets && st.large_error && (
            <div className="break-words text-xs text-[var(--color-warn)]" data-testid="usbnet-large-fallback">
              {tr(
                "usbnet_large_fallback",
                { err: st.large_error },
                `Large packets couldn't be turned on, so the adapter is using normal packets. Details: ${st.large_error}`,
              )}
            </div>
          )}
          {route && (
            <div
              className={`text-xs ${route.preferred ? "text-[var(--color-good)]" : "text-[var(--color-muted)]"}`}
              data-testid="usbnet-route"
            >
              {route.preferred
                ? tr("usbnet_route_used", undefined, "Transfers from this computer use the adapter")
                : route.checked_ms_ago === null
                  ? tr("usbnet_route_checking", undefined, "Checking whether this computer can reach the adapter…")
                  : tr(
                      "usbnet_route_unreachable",
                      undefined,
                      "This computer can't reach the adapter's address; transfers use the console network",
                    )}
            </div>
          )}
          {st.enabled && (st.state === "failed" || st.state === "unsupported") && st.error && (
            <div className="break-words text-xs text-[var(--color-muted)]">
              {tr("usbnet_error_detail", { err: st.error }, `Details: ${st.error}`)}
            </div>
          )}
          {showSeen && (
            <div className="break-words text-xs text-[var(--color-muted)]" data-testid="usbnet-seen">
              {tr("usbnet_seen", { ids: st.seen.join(", ") }, `Other USB devices: ${st.seen.join(", ")}`)}
            </div>
          )}
        </div>
        {st.enabled && (
          <div>
            <button
              type="button"
              className="flex items-center gap-1 text-xs text-[var(--color-muted)] hover:text-[var(--color-text)]"
              aria-expanded={staticOpen}
              onClick={openStatic}
              data-testid="usbnet-static-toggle"
            >
              {staticOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} className="rtl:rotate-180" />}
              {tr("usbnet_static_toggle", undefined, "Static address")}
            </button>
            {staticOpen && (
              <div className="mt-2 grid gap-2" data-testid="usbnet-static">
                <p className="text-xs text-[var(--color-muted)]">
                  {tr("usbnet_static_hint", undefined, "For a network without a DHCP server.")}
                </p>
                <div className="grid gap-2 sm:grid-cols-3">
                  <Input
                    label={tr("usbnet_static_ip", undefined, "IP address")}
                    value={ip}
                    onChange={(e) => setIp(e.target.value)}
                    placeholder="192.168.1.50"
                    inputMode="decimal"
                    spellCheck={false}
                  />
                  <Input
                    label={tr("usbnet_static_mask", undefined, "Subnet mask")}
                    value={mask}
                    onChange={(e) => setMask(e.target.value)}
                    placeholder="255.255.255.0"
                    inputMode="decimal"
                    spellCheck={false}
                  />
                  <Input
                    label={tr("usbnet_static_gateway", undefined, "Gateway")}
                    value={gateway}
                    onChange={(e) => setGateway(e.target.value)}
                    placeholder="192.168.1.1"
                    inputMode="decimal"
                    spellCheck={false}
                  />
                </div>
                {bad && (
                  <p className="text-xs text-[var(--color-bad)]" role="alert">
                    {tr("usbnet_static_bad", undefined, "Enter addresses like 192.168.1.50.")}
                  </p>
                )}
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" disabled={busy} onClick={save}>
                    {tr("usbnet_static_save", undefined, "Save")}
                  </Button>
                  {st.static_ip ? (
                    <Button size="sm" variant="secondary" disabled={busy} onClick={() => onAddress({ ip: "" })}>
                      {tr("usbnet_static_dhcp", undefined, "Use DHCP")}
                    </Button>
                  ) : null}
                </div>
              </div>
            )}
          </div>
        )}
        {st.enabled && st.large_packets !== undefined && (
          <div className="grid gap-1" data-testid="usbnet-large">
            <Toggle
              checked={st.large_packets}
              disabled={busy}
              onChange={onLarge}
              label={tr("usbnet_large_switch", undefined, "Large packets (experimental)")}
            />
            <p className="text-xs text-[var(--color-muted)]">
              {tr(
                "usbnet_large_help",
                undefined,
                "Faster transfers on 2.5G, 5G and 10G adapters. To get the speed, turn on “Jumbo Packet” or “Jumbo frames” (9000) for your computer's network adapter and on the switch between them. A computer without it still works at the normal packet size, but if a switch in between drops large packets, transfers through the adapter stall. Experimental: we haven't tested this on a console yet. Turn it off if transfers stall.",
              )}{" "}
              {tr(
                "usbnet_large_restart",
                undefined,
                "Changing this restarts the adapter's connection. A transfer running through it is interrupted and continues over the console's own network.",
              )}
            </p>
          </div>
        )}
        {st.enabled && st.tuning && onTune && (
          <div className="grid gap-2" data-testid="usbnet-tuning">
            <div className="grid gap-2 sm:grid-cols-2">
              {st.large_packets && (
                <Select
                  label={tr("usbnet_mtu_label", undefined, "Large packet size")}
                  value={st.tuning.mtu16k ? "16k" : "9000"}
                  disabled={busy}
                  onChange={(e) => onTune(e.target.value === "16k" ? "mtu_16k" : "mtu_9000")}
                  block
                  className="text-xs"
                  data-testid="usbnet-mtu"
                >
                  <option value="9000">9000</option>
                  <option value="16k">{tr("usbnet_mtu_16k", undefined, "16K (direct cable only)")}</option>
                </Select>
              )}
              <Select
                label={tr("usbnet_rx_kib_label", undefined, "USB transfer size")}
                value={String(st.tuning.rx_kib)}
                disabled={busy || st.tuning.classic}
                onChange={(e) => onTune(`rx_kib_${e.target.value}` as UsbNetOp)}
                block
                className="text-xs"
                data-testid="usbnet-rx-kib"
              >
                <option value="0">{tr("usbnet_rx_kib_default", undefined, "Automatic")}</option>
                <option value="48">{tr("usbnet_rx_kib_48", undefined, "48 KiB (previous default)")}</option>
                {[64, 96, 128].map((n) => (
                  <option key={n} value={String(n)}>
                    {tr("usbnet_rx_kib_n", { n }, `${n} KiB`)}
                  </option>
                ))}
              </Select>
            </div>
            {st.large_packets && (
              <p className="text-xs text-[var(--color-muted)]" data-testid="usbnet-mtu-help">
                {tr(
                  "usbnet_mtu_16k_help",
                  undefined,
                  "16K packets only work over a direct cable from the adapter to your computer, or through a switch that passes 16K frames (most don't, even 10G ones). The computer also needs Jumbo Packet set to 16K. If 16K packets don't get through, the adapter goes back to 9000 by itself for that session and says why below.",
                )}
              </p>
            )}
            <Toggle
              checked={st.tuning.classic}
              disabled={busy}
              onChange={(on) => onTune(on ? "rx_classic" : "rx_pipelined")}
              label={tr("usbnet_classic_switch", undefined, "Previous receive method")}
            />
            <p className="text-xs text-[var(--color-muted)]">
              {tr(
                "usbnet_tuning_help",
                undefined,
                "Speed settings for uploads through the adapter. Automatic uses 128 KiB USB transfers on 5G and 10G adapters, which tested faster. If the adapter becomes unstable, pick 48 KiB or turn on “Previous receive method”. Each change restarts the adapter's connection.",
              )}
            </p>
            {st.tuning.deep !== undefined && (
              <div className="grid gap-1" data-testid="usbnet-max">
                <Toggle
                  checked={!!st.tuning.deep}
                  disabled={busy || st.tuning.classic}
                  onChange={(on) => onTune(on ? "rx_deep" : "rx_normal")}
                  label={tr("usbnet_max_switch", undefined, "Maximum speed (experimental)")}
                />
                <p className="text-xs text-[var(--color-muted)]">
                  {tr(
                    "usbnet_max_help",
                    undefined,
                    "For 10G adapters: more memory on the console for receiving (4 MB instead of 1.5 MB) and twice as many USB transfers kept ready, so fewer packets are lost at full speed. If the console can't give it, the adapter uses the usual settings and says why below.",
                  )}
                </p>
              </div>
            )}
            {live && !!st.rx_mode && (
              <div className="text-xs text-[var(--color-muted)]" data-testid="usbnet-receive">
                {st.rx_mode === "classic"
                  ? tr(
                      "usbnet_receive_classic",
                      { kib: st.rx_kib ?? 0 },
                      `Receiving with the previous method, ${st.rx_kib ?? 0} KiB USB transfers`,
                    )
                  : tr(
                      "usbnet_receive_pipelined",
                      { kib: st.rx_kib ?? 0 },
                      `Receiving on two threads, ${st.rx_kib ?? 0} KiB USB transfers`,
                    )}
                {st.rx_deep && (
                  <span data-testid="usbnet-receive-deep">
                    {" · "}
                    {tr(
                      "usbnet_receive_deep",
                      { n: st.rx_depth ?? 0 },
                      `Maximum speed in use: ${st.rx_depth ?? 0} USB transfers ready`,
                    )}
                  </span>
                )}
              </div>
            )}
            {live && (st.rx_why || st.mtu_why) && (
              <div className="break-words text-xs text-[var(--color-warn)]" data-testid="usbnet-tuning-fallback">
                {tr(
                  "usbnet_tuning_fallback",
                  { err: [st.rx_why, st.mtu_why].filter(Boolean).join("; ") },
                  `A choice above isn't in use: ${[st.rx_why, st.mtu_why].filter(Boolean).join("; ")}`,
                )}
              </div>
            )}
          </div>
        )}
        {live && st.large_active && st.perf?.small_frames === 1 && (
          <div className="break-words text-xs text-[var(--color-warn)]" data-testid="usbnet-small-frames">
            {tr(
              "usbnet_small_frames",
              { n: Math.round(st.perf.frame_avg ?? 0) },
              `Your computer is sending small packets (about ${Math.round(st.perf.frame_avg ?? 0)} bytes) through the adapter, so large packets don't help. On the computer, open the network adapter's settings and set Jumbo Packet to 9014 bytes (or 16K). If it already is, turn off Large Send Offload v2 (IPv4) and try again. The FAQ has the steps.`,
            )}
          </div>
        )}
        {st.enabled && (
          <div className="grid gap-1" data-testid="usbnet-stream-install">
            <Toggle
              checked={streamInstall}
              onChange={onStreamInstall}
              label={tr("usbnet_stream_install_switch", undefined, "Use the USB adapter for Stream & Install")}
            />
            <p className="text-xs text-[var(--color-muted)]">
              {tr(
                "usbnet_stream_install_help",
                undefined,
                "While the adapter is in use, Stream & Install sends the package through it, and PS5Upload on the console hands it to the PS5's installer. If the adapter drops during an install, the rest comes over the console's own network. Turn this off to always stream over the console's own network.",
              )}
            </p>
          </div>
        )}
      </>
    );
  }

  return (
    <Section
      title={tr("usbnet_title", undefined, "USB Ethernet adapter")}
      badge={
        <Badge tone="warn" className="normal-case tracking-normal">
          {tr("usbnet_experimental", undefined, "Experimental")}
        </Badge>
      }
      full
      testId="settings-usbnet"
    >
      <div className="grid gap-3">
        {body}
        {err && (
          <p className="text-xs text-[var(--color-bad)]" role="alert">
            {err}
          </p>
        )}
        {chips}
        {note}
      </div>
    </Section>
  );
}

/** The card for one console: reads the engine's view of the helper, and re-reads while it is on. */
export function UsbNetSettings({ host }: { host: string }) {
  const tr = useTr();
  const [st, setSt] = useState<UsbNetStatus | null>(null);
  const [tooOld, setTooOld] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  // App-wide, not per console: the engine reads the same shared key for every Stream & Install.
  const streamInstall = useUsbStreamInstallStore((s) => s.enabled);
  const setStreamInstall = useUsbStreamInstallStore((s) => s.setEnabled);

  // A console the status poll already found unreachable is not asked (lib/consoleKnownDown):
  // the read starts again when it answers.
  const down = useConsoleKnownDown(host);
  const refresh = useCallback(async () => {
    if (consoleKnownDown(host)) return;
    try {
      setSt(await usbNetStatus(host));
      setTooOld(false);
    } catch (e) {
      if (e instanceof UsbNetUnsupportedError) setTooOld(true);
      // Any other failed read (the PS5 away) keeps what the card shows.
    }
  }, [host]);

  useEffect(() => {
    void refresh();
  }, [refresh, down]);
  useEffect(() => {
    if (!st?.enabled || down) return;
    const t = window.setInterval(() => {
      if (!document.hidden) void refresh();
    }, USBNET_POLL_MS);
    return () => window.clearInterval(t);
  }, [refresh, st?.enabled, down]);

  const run = async (op: UsbNetOp, opts: UsbNetAddress = {}) => {
    setBusy(true);
    setErr("");
    try {
      setSt(await usbNetOp(host, op, opts));
    } catch (e) {
      if (e instanceof UsbNetUnsupportedError) setTooOld(true);
      else setErr(tr("usbnet_failed", { err: humanizeCaught(e) }, `Could not change the USB adapter on this PS5: ${humanizeCaught(e)}`));
    } finally {
      setBusy(false);
    }
  };

  return (
    <UsbNetCard
      st={st}
      tooOld={tooOld}
      busy={busy}
      err={err}
      onToggle={(on) => void run(on ? "enable" : "disable")}
      onAddress={(opts) => void run("address", opts)}
      onLarge={(on) => void run(on ? "large_on" : "large_off")}
      onTune={(op) => void run(op)}
      streamInstall={streamInstall}
      onStreamInstall={setStreamInstall}
    />
  );
}
