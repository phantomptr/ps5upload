import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import en from "../locales/en.json";
import { usbNetAdapterLine, usbNetLine, UsbNetSectionView, type ConsoleUsbNet } from "./UsbNet";

const ready: ConsoleUsbNet = {
  enabled: true,
  state: "ready",
  adapter: { usb_id: "0bda:8157", chip: "RTL8157", max_mbps: 5000 },
  link_mbps: 5000,
  ip: "192.168.1.77",
  source: "dhcp",
};

const noop = () => {};

describe("console page › USB Ethernet adapter", () => {
  it("says where it stands in words", () => {
    expect(usbNetLine(ready)).toBe("Connected");
    expect(usbNetLine({ enabled: false, state: "off" })).toBe("Off");
    expect(usbNetLine({ enabled: true, state: "none" })).toBe("No adapter plugged in");
    expect(usbNetLine({ enabled: true, state: "paused" })).toBe("Paused while the PS5 rests");
    expect(usbNetLine({ enabled: true, state: "no_link" })).toBe("No cable connected");
    expect(usbNetLine({ enabled: true, state: "no_address" })).toBe("Waiting for an address");
    expect(usbNetLine({ enabled: true, state: "failed" })).toContain("unplug it and plug it back in");
    expect(usbNetLine({ enabled: true, state: "unsupported" })).toContain("isn't supported yet");
    // A state this page does not know yet reads as starting.
    expect(usbNetLine({ enabled: true, state: "something-new" })).toBe("Starting…");
  });

  it("names the chip and speed only while an adapter is in use", () => {
    expect(usbNetAdapterLine(ready)).toBe("RTL8157 · 5 Gbit/s");
    expect(usbNetAdapterLine({ ...ready, link_mbps: 0 })).toBe("RTL8157");
    expect(usbNetAdapterLine({ ...ready, enabled: false, state: "off" })).toBeNull();
    expect(usbNetAdapterLine({ enabled: true, state: "none", adapter: null })).toBeNull();
  });

  it("renders the switch, state, chip, address and the note", () => {
    const html = renderToStaticMarkup(<UsbNetSectionView st={ready} busy={false} err={null} onToggle={noop} onLarge={noop} />);
    expect(html).toContain('data-setting="usbnet"');
    expect(html).toContain(en.cw_usbnet_title);
    expect(html).toContain(en.cw_usbnet_experimental);
    expect(html).toContain('role="switch"');
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain("Connected");
    expect(html).toContain("RTL8157 · 5 Gbit/s");
    expect(html).toContain("Address: 192.168.1.77");
    expect(html).toContain("own network keeps working.");
  });

  it("offers large packets, off, with what they need and the risk", () => {
    const st: ConsoleUsbNet = { ...ready, large_packets: false, large_active: false, mtu: 1500, large_error: "" };
    const html = renderToStaticMarkup(<UsbNetSectionView st={st} busy={false} err={null} onToggle={noop} onLarge={noop} />);
    expect(html).toContain('data-action="usbnet-large"');
    expect(html).toContain(en.cw_usbnet_large_switch);
    expect(html).toContain("Jumbo Packet");
    expect(html).toContain("Turn it off if transfers stall.");
    expect(html).toContain("restarts the adapter");
    expect(html.match(/aria-checked="true"/g)).toHaveLength(1);
    expect(html.match(/aria-checked="false"/g)).toHaveLength(1);
    expect(html).toContain("Packet size (MTU): 1500");
    expect(html).not.toContain("data-usbnet-large-fallback");
    const on = renderToStaticMarkup(
      <UsbNetSectionView st={{ ...st, large_packets: true, large_active: true, mtu: 9000 }} busy={false} err={null} onToggle={noop} onLarge={noop} />,
    );
    expect(on.match(/aria-checked="true"/g)).toHaveLength(2);
    expect(on).toContain("Packet size (MTU): 9000");
  });

  it("says so when large packets are on but not in use, and hides the switch where it does not apply", () => {
    const st: ConsoleUsbNet = { ...ready, large_packets: true, large_active: false, mtu: 1500, large_error: "refused" };
    const html = renderToStaticMarkup(<UsbNetSectionView st={st} busy={false} err={null} onToggle={noop} onLarge={noop} />);
    expect(html).toContain("data-usbnet-large-fallback");
    expect(html).toContain("using normal packets");
    // A helper without the setting, and an adapter turned off.
    const old = renderToStaticMarkup(<UsbNetSectionView st={ready} busy={false} err={null} onToggle={noop} onLarge={noop} />);
    expect(old).not.toContain("usbnet-large");
    expect(old).not.toContain("Packet size");
    const off = renderToStaticMarkup(
      <UsbNetSectionView st={{ enabled: false, state: "off", large_packets: false }} busy={false} err={null} onToggle={noop} onLarge={noop} />,
    );
    expect(off).not.toContain("usbnet-large");
  });

  it("shows a failure as an alert and a change error", () => {
    const html = renderToStaticMarkup(
      <UsbNetSectionView st={{ ...ready, state: "failed" }} busy={false} err="Couldn't change" onToggle={noop} onLarge={noop} />,
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain("Couldn&#x27;t change");
    const off = renderToStaticMarkup(
      <UsbNetSectionView st={{ enabled: false, state: "off" }} busy={false} err={null} onToggle={noop} onLarge={noop} />,
    );
    expect(off).toContain('aria-checked="false"');
    expect(off).not.toContain("data-usbnet-adapter");
  });
});
