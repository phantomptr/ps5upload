import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import { UsbNetCard, type UsbNetCardProps } from "./UsbNetSettings";
import { useUsbStreamInstallStore } from "../../state/usbStreamInstall";
import {
  isIpv4,
  linkLong,
  linkShort,
  usbNetOp,
  usbNetStatus,
  UsbNetUnsupportedError,
  type UsbNetStatus,
} from "../../api/usbNet";

function answer(status: number, body: unknown) {
  return vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(body), { status }));
}

afterEach(() => vi.unstubAllGlobals());

const status = (over: Partial<UsbNetStatus> = {}): UsbNetStatus => ({
  ok: true,
  experimental: true,
  enabled: true,
  state: "ready",
  error: "",
  adapter: { usb_id: "0bda:8156", chip: "RTL8156B", max_mbps: 2500 },
  link_mbps: 2500,
  ip: "192.168.1.77",
  mask: "255.255.255.0",
  gateway: "192.168.1.1",
  source: "dhcp",
  static_ip: "",
  port: 9120,
  minion: true,
  rx_bytes: 3 * 1024 ** 3,
  tx_bytes: 1024 ** 2,
  rx_frames: 10,
  tx_frames: 10,
  errors: 2,
  link_changes: 1,
  uptime_s: 60,
  restarts: 0,
  seen: [],
  ...over,
});

const noop = () => {};
const render = (over: Partial<UsbNetCardProps> = {}) =>
  renderToStaticMarkup(
    <UsbNetCard
      st={status()}
      tooOld={false}
      busy={false}
      err=""
      onToggle={noop}
      onAddress={noop}
      onLarge={noop}
      streamInstall={useUsbStreamInstallStore.getState().enabled}
      onStreamInstall={useUsbStreamInstallStore.getState().setEnabled}
      {...over}
    />,
  );

describe("api/usbNet", () => {
  it("reads one console's adapter through the engine", async () => {
    const f = answer(200, status({ route: { reachable: true, preferred: true, checked_ms_ago: 1200 } }));
    vi.stubGlobal("fetch", f);
    const st = await usbNetStatus("192.168.1.20");
    expect(st.state).toBe("ready");
    expect(st.route?.preferred).toBe(true);
    expect(String(f.mock.calls[0][0])).toMatch(/\/api\/ps5\/usbnet\?addr=192\.168\.1\.20$/);
  });

  it("posts the op with the console's address", async () => {
    const f = answer(200, status());
    vi.stubGlobal("fetch", f);
    await usbNetOp("192.168.1.20", "address", { ip: "10.0.0.5", mask: "255.0.0.0", gateway: "" });
    expect(String(f.mock.calls[0][0])).toMatch(/\/api\/ps5\/usbnet$/);
    const init = f.mock.calls[0][1] ?? {};
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({
      addr: "192.168.1.20",
      op: "address",
      ip: "10.0.0.5",
      mask: "255.0.0.0",
      gateway: "",
    });
    await usbNetOp("192.168.1.20", "enable");
    expect(JSON.parse(String(f.mock.calls[1][1]?.body))).toEqual({ addr: "192.168.1.20", op: "enable" });
    await usbNetOp("192.168.1.20", "large_on");
    expect(JSON.parse(String(f.mock.calls[2][1]?.body))).toEqual({ addr: "192.168.1.20", op: "large_on" });
    await usbNetOp("192.168.1.20", "large_off");
    expect(JSON.parse(String(f.mock.calls[3][1]?.body))).toEqual({ addr: "192.168.1.20", op: "large_off" });
    await usbNetOp("192.168.1.20", "rx_kib_96");
    expect(JSON.parse(String(f.mock.calls[4][1]?.body))).toEqual({ addr: "192.168.1.20", op: "rx_kib_96" });
    await usbNetOp("192.168.1.20", "rx_classic");
    expect(JSON.parse(String(f.mock.calls[5][1]?.body))).toEqual({ addr: "192.168.1.20", op: "rx_classic" });
  });

  it("calls a helper without the method too old", async () => {
    vi.stubGlobal("fetch", answer(501, { error: "unsupported", reason: "unsupported" }));
    await expect(usbNetStatus("192.168.1.20")).rejects.toBeInstanceOf(UsbNetUnsupportedError);
    vi.stubGlobal("fetch", answer(404, {}));
    await expect(usbNetOp("192.168.1.20", "enable")).rejects.toBeInstanceOf(UsbNetUnsupportedError);
    vi.stubGlobal("fetch", answer(200, { ok: false, reason: "unsupported" }));
    await expect(usbNetStatus("192.168.1.20")).rejects.toBeInstanceOf(UsbNetUnsupportedError);
    vi.stubGlobal("fetch", answer(502, { error: "console not answering" }));
    await expect(usbNetStatus("192.168.1.20")).rejects.toThrow("console not answering");
  });

  it("words link speeds and checks addresses", () => {
    expect([2500, 5000, 10000, 1000, 100].map(linkShort)).toEqual(["2.5G", "5G", "10G", "1G", "100M"]);
    expect(linkShort(0)).toBeNull();
    expect(linkShort(undefined)).toBeNull();
    expect(linkLong(2500)).toBe("2.5 Gbit/s");
    expect(linkLong(100)).toBe("100 Mbit/s");
    expect(linkLong(0)).toBeNull();
    expect(isIpv4("192.168.1.50")).toBe(true);
    expect(isIpv4("192.168.1")).toBe(false);
    expect(isIpv4("192.168.1.256")).toBe(false);
    expect(isIpv4("")).toBe(false);
  });
});

describe("Settings › This PS5 › USB Ethernet adapter", () => {
  it("shows a connected adapter: chip, speed, address, data, and that this computer uses it", () => {
    const html = render({ st: status({ route: { reachable: true, preferred: true, checked_ms_ago: 500 } }) });
    expect(html).toContain("USB Ethernet adapter");
    expect(html).toContain("Experimental");
    expect(html).toContain("Connected");
    expect(html).toContain("RTL8156B · 2.5 Gbit/s");
    expect(html).toContain("Address: 192.168.1.77 (DHCP)");
    expect(html).toContain("Received 3.00 GiB");
    expect(html).toContain("Errors 2");
    expect(html).toContain("Transfers from this computer use the adapter");
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain("Supported: Realtek RTL8156B (2.5G), RTL8157 (5G), RTL8159 (10G)");
    expect(html).toContain("The console&#x27;s own network keeps working");
    expect(html).toContain("Static address");
  });

  it("says when this computer cannot reach the adapter", () => {
    const html = render({ st: status({ route: { reachable: false, preferred: false, checked_ms_ago: 800 } }) });
    expect(html).toContain("can&#x27;t reach the adapter&#x27;s address; transfers use the console network");
    const checking = render({ st: status({ route: { reachable: false, preferred: false, checked_ms_ago: null } }) });
    expect(checking).toContain("Checking whether this computer can reach the adapter");
  });

  it("puts each state in plain words", () => {
    const cases: Array<[Partial<UsbNetStatus>, string]> = [
      [{ enabled: false, state: "off" }, "Off"],
      [{ state: "none", adapter: null }, "No adapter plugged in"],
      [{ state: "paused" }, "Paused while the PS5 rests"],
      [{ state: "starting" }, "Starting…"],
      [{ state: "no_link", link_mbps: 0 }, "No cable connected"],
      [{ state: "no_address", ip: "" }, "Waiting for an address"],
      [{ state: "failed", error: "bring-up timed out" }, "Couldn&#x27;t start the adapter — unplug it and plug it back in"],
      [{ state: "unsupported" }, "This adapter&#x27;s chip revision isn&#x27;t supported yet"],
    ];
    for (const [over, words] of cases) {
      const html = render({ st: status(over) });
      expect(html).toContain('data-testid="usbnet-state"');
      expect(html).toContain(words);
    }
    expect(render({ st: status({ state: "failed", error: "bring-up timed out" }) })).toContain("Details: bring-up timed out");
  });

  it("leaves out the adapter's figures while off or with nothing plugged in", () => {
    const off = render({ st: status({ enabled: false, state: "off" }) });
    expect(off).toContain('aria-checked="false"');
    expect(off).not.toContain("usbnet-adapter");
    expect(off).not.toContain("usbnet-ip");
    expect(off).not.toContain("Static address");
    const none = render({ st: status({ state: "none", adapter: null, seen: ["046d:c52b"] }) });
    expect(none).not.toContain("usbnet-adapter");
    expect(none).toContain("Other USB devices: 046d:c52b");
  });

  it("names a static address and a link-local one", () => {
    expect(render({ st: status({ source: "static", static_ip: "192.168.1.77" }) })).toContain("Address: 192.168.1.77 (static)");
    expect(render({ st: status({ source: "link-local", ip: "169.254.3.4" }) })).toContain(
      "Address: 169.254.3.4 (automatic, no DHCP server)",
    );
  });

  const packets = (over: Partial<UsbNetStatus> = {}): UsbNetStatus =>
    status({
      large_packets: false,
      large_active: false,
      mtu: 1500,
      large_error: "",
      rx_too_large: 0,
      rx_csum_chip: 0,
      rx_csum_soft: 10,
      ...over,
    });

  it("offers large packets, off, and says what they need, the risk, and that the adapter restarts", () => {
    const html = render({ st: packets() });
    expect(html).toContain('data-testid="usbnet-large"');
    expect(html).toContain("Large packets (experimental)");
    expect(html).toContain("2.5G, 5G and 10G adapters");
    expect(html).toContain("“Jumbo Packet” or “Jumbo frames” (9000)");
    expect(html).toContain("computer&#x27;s network adapter and on the switch between them");
    expect(html).toContain("if a switch in between drops large packets, transfers through the adapter stall");
    expect(html).toContain("we haven&#x27;t tested this on a console yet");
    expect(html).toContain("Turn it off if transfers stall.");
    expect(html).toContain("Changing this restarts the adapter&#x27;s connection.");
    // The adapter's switch and Stream & Install's (on by default) are on, this one is off.
    expect(html.match(/aria-checked="true"/g)).toHaveLength(2);
    expect(html.match(/aria-checked="false"/g)).toHaveLength(1);
    expect(html).toContain("Packet size (MTU): 1500");
    expect(html).not.toContain("large packets on");
    expect(html).not.toContain("usbnet-large-counts");
    expect(html).not.toContain("usbnet-large-fallback");
  });

  it("shows large packets in use: the packet size and what was dropped or checked where", () => {
    const html = render({
      st: packets({ large_packets: true, large_active: true, mtu: 9000, rx_too_large: 3, rx_csum_chip: 900, rx_csum_soft: 12 }),
    });
    expect(html.match(/aria-checked="true"/g)).toHaveLength(3);
    expect(html).toContain("Packet size (MTU): 9000 · large packets on");
    expect(html).toContain("Too large and dropped: 3 · Checked by the adapter: 900 · Checked by the PS5: 12");
    expect(html).not.toContain("usbnet-large-fallback");
  });

  it("says so when large packets are on but the adapter could not use them", () => {
    const html = render({
      st: packets({ large_packets: true, mtu: 1500, large_error: "the adapter did not take the large packet sizes" }),
    });
    expect(html).toContain("Packet size (MTU): 1500");
    expect(html).not.toContain("large packets on");
    expect(html).toContain(
      "Large packets couldn&#x27;t be turned on, so the adapter is using normal packets. Details: the adapter did not take the large packet sizes",
    );
  });

  it("has no large packets switch on a helper without the setting, or while the adapter is off", () => {
    expect(render()).not.toContain("usbnet-large");
    expect(render()).not.toContain("Packet size");
    expect(render({ st: packets({ enabled: false, state: "off" }) })).not.toContain("usbnet-large");
    // Nothing running: no packet size to show, the switch stays.
    const none = render({ st: packets({ state: "none", adapter: null, mtu: 0 }) });
    expect(none).toContain('data-testid="usbnet-large"');
    expect(none).not.toContain("Packet size");
  });

  const tuned = (over: Partial<UsbNetStatus> = {}): UsbNetStatus =>
    packets({
      large_packets: true,
      large_active: true,
      mtu: 9000,
      tuning: { mtu16k: false, classic: false, rx_kib: 0 },
      rx_mode: "pipelined",
      rx_kib: 48,
      rx_why: "",
      mtu_why: "",
      perf: null,
      ...over,
    });

  it("offers the speed tuning (#986): packet size with large packets, the USB transfer size, the previous method", () => {
    const html = render({ st: tuned(), onTune: noop });
    expect(html).toContain('data-testid="usbnet-tuning"');
    expect(html).toContain("Large packet size");
    expect(html).toContain("16K (direct cable only)");
    expect(html).toContain("16K packets only work over a direct cable");
    expect(html).toContain("goes back to 9000 by itself");
    expect(html).toContain("USB transfer size");
    expect(html).toContain("Automatic");
    expect(html).toContain("48 KiB (previous default)");
    expect(html).toContain("128 KiB");
    expect(html).toContain("Previous receive method");
    expect(html).toContain("Each change restarts the adapter&#x27;s connection.");
    expect(html).toContain("Receiving on two threads, 48 KiB USB transfers");
    expect(html).not.toContain("usbnet-tuning-fallback");
    // Without large packets the packet size choice is not offered.
    const small = render({ st: tuned({ large_packets: false, large_active: false, mtu: 1500 }), onTune: noop });
    expect(small).not.toContain("Large packet size");
    expect(small).not.toContain("usbnet-mtu-help");
    expect(small).toContain("USB transfer size");
    // The previous method: said, and the transfer size cannot be chosen with it.
    const classic = render({ st: tuned({ tuning: { mtu16k: false, classic: true, rx_kib: 0 }, rx_mode: "classic" }), onTune: noop });
    expect(classic).toContain("Receiving with the previous method, 48 KiB USB transfers");
    expect(classic).toMatch(/data-testid="usbnet-rx-kib"[^>]*disabled|disabled[^>]*data-testid="usbnet-rx-kib"/);
  });

  it("offers Maximum speed (#986) only from a helper that has it, and says when it runs", () => {
    expect(render({ st: tuned(), onTune: noop })).not.toContain("usbnet-max");
    const off = render({ st: tuned({ tuning: { mtu16k: false, classic: false, rx_kib: 0, deep: false } }), onTune: noop });
    expect(off).toContain('data-testid="usbnet-max"');
    expect(off).toContain("Maximum speed (experimental)");
    expect(off).toContain("4 MB instead of 1.5 MB");
    expect(off).not.toContain("usbnet-receive-deep");
    const on = render({
      st: tuned({ tuning: { mtu16k: false, classic: false, rx_kib: 0, deep: true }, rx_kib: 128, rx_deep: true, rx_depth: 16 }),
      onTune: noop,
    });
    expect(on).toContain("Receiving on two threads, 128 KiB USB transfers");
    expect(on).toContain("Maximum speed in use: 16 USB transfers ready");
  });

  it("says when a tuning choice is not in use, and hides the tuning on an older helper", () => {
    const html = render({
      st: tuned({
        tuning: { mtu16k: true, classic: false, rx_kib: 128 },
        rx_why: "the console's USB layer did not take the larger receive transfers",
        mtu_why: "the adapter did not take 16K packets: 9000 instead",
      }),
      onTune: noop,
    });
    expect(html).toContain("A choice above isn&#x27;t in use:");
    expect(html).toContain("did not take the larger receive transfers; the adapter did not take 16K packets: 9000 instead");
    expect(render({ st: packets({ large_packets: true }), onTune: noop })).not.toContain("usbnet-tuning");
  });

  it("names large packets first when the adapter's chip missed many packets in its last run", () => {
    const missed = (o: Partial<UsbNetStatus>) =>
      render({ st: packets({ large_packets: false, last_run: { rx: 2_014_533, missed: 13_146 }, ...o }), onTune: noop });
    const html = missed({});
    expect(html).toContain('data-testid="usbnet-missed"');
    expect(html).toContain("missed 13,146 of 2,014,533 packets");
    expect(html).toContain("“Large packets”");
    // Few of them, too short a run to say, already turned on, a helper without the setting.
    for (const o of [
      { last_run: { rx: 2_014_533, missed: 900 } },
      { last_run: { rx: 5_000, missed: 90 } },
      { last_run: null },
      { last_run: undefined },
      { large_packets: true },
      { large_packets: undefined },
    ])
      expect(missed(o)).not.toContain("usbnet-missed");
  });

  it("warns when the computer sends small packets over a large-packet adapter, with the steps", () => {
    const html = render({ st: tuned({ perf: { rx_mb_s: 110, frame_avg: 1514.2, small_frames: 1 } }), onTune: noop });
    expect(html).toContain('data-testid="usbnet-small-frames"');
    expect(html).toContain("Your computer is sending small packets (about 1514 bytes) through the adapter");
    expect(html).toContain("set Jumbo Packet to 9014 bytes (or 16K)");
    expect(html).toContain("turn off Large Send Offload v2 (IPv4)");
    // Large frames, or large packets off: nothing said.
    expect(render({ st: tuned({ perf: { frame_avg: 8900, small_frames: 0 } }), onTune: noop })).not.toContain("usbnet-small-frames");
    expect(
      render({ st: tuned({ large_active: false, perf: { frame_avg: 1514, small_frames: 1 } }), onTune: noop }),
    ).not.toContain("usbnet-small-frames");
  });

  it("offers Stream & Install through the adapter, on by default, and turning it off stores off", () => {
    // Nothing stored: on.
    expect(useUsbStreamInstallStore.getState().enabled).toBe(true);
    const store = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
        removeItem: (k: string) => void store.delete(k),
      },
    });
    useUsbStreamInstallStore.setState({ enabled: true });
    const block = (html: string) => html.slice(html.indexOf('data-testid="usbnet-stream-install"'));
    const on = render();
    expect(on).toContain('data-testid="usbnet-stream-install"');
    expect(on).toContain("Use the USB adapter for Stream &amp; Install");
    expect(on).toContain("PS5Upload on the console hands it to the PS5&#x27;s installer");
    expect(on).toContain("Turn this off to always stream over the console&#x27;s own network.");
    expect(block(on)).toContain('aria-checked="true"');

    useUsbStreamInstallStore.getState().setEnabled(false);
    expect(store.get("ps5upload.usb_stream_install")).toBe("off");
    expect(block(render())).toContain('aria-checked="false"');

    useUsbStreamInstallStore.getState().setEnabled(true);
    expect(store.get("ps5upload.usb_stream_install")).toBe("on");
    // Only while the adapter is on.
    expect(render({ st: status({ enabled: false, state: "off" }) })).not.toContain("usbnet-stream-install");
  });

  it("asks for a newer helper when the helper has no USB adapter support", () => {
    const html = render({ st: null, tooOld: true });
    expect(html).toContain("Update the PS5 helper to use a USB adapter.");
    expect(html).not.toContain('role="switch"');
  });
});
