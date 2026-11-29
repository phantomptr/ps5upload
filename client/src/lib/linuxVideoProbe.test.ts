import { afterEach, describe, expect, it, vi } from "vitest";

// #996: WebKitGTK accepts prefer-hardware and then decodes in software when GStreamer has no
// graphics card decoder. The Linux app asks GStreamer which decoder wins.
let linux = true;
const invoke = vi.fn();
vi.mock("./invokeLogged", () => ({ invoke: (...a: unknown[]) => invoke(...a) }));
vi.mock("./tauriEnv", () => ({ isTauriEnv: () => linux }));
vi.mock("./platform", () => ({ isLinuxDesktop: () => linux }));

const { gstDecoderFor, gstHardwareFor, linuxVideoProbe, resetLinuxVideoProbe } = await import("./linuxGraphics");
type Probe = NonNullable<Awaited<ReturnType<typeof linuxVideoProbe>>>;

/** What #996's 13.0.7 report pointed to: no VA decoders registered, software wins. */
const software: Probe = {
  h264: [
    { name: "avdec_h264", rank: 256, hw: false },
    { name: "openh264dec", rank: 64, hw: false },
  ],
  h265: [{ name: "avdec_h265", rank: 256, hw: false }],
  hardware_h264: false,
  hardware_h265: false,
  libva: ["<app>/usr/lib/libva.so.2"],
  va_plugin: true,
  libva_preloaded: null,
  appimage: true,
  error: null,
};
const card: Probe = {
  ...software,
  h265: [
    { name: "vah265dec", rank: 257, hw: true },
    { name: "avdec_h265", rank: 256, hw: false },
  ],
  hardware_h265: true,
  libva: ["/usr/lib/libva.so.2.2200.0"],
  libva_preloaded: "libva.so.2.2200.0",
};

describe("the Linux video decoder probe", () => {
  afterEach(() => {
    linux = true;
    invoke.mockReset();
    resetLinuxVideoProbe();
  });

  it("maps WebCodecs codec strings to GStreamer's answer", () => {
    expect(gstHardwareFor(software, "avc1.4d4032")).toBe(false);
    expect(gstHardwareFor(software, "hev1.1.6.L153.B0")).toBe(false);
    expect(gstHardwareFor(card, "hvc1.1.6.L120.90")).toBe(true);
    expect(gstHardwareFor(card, "avc3.640028")).toBe(false);
    // Unknown: no probe, a failed one, another codec.
    expect(gstHardwareFor(null, "avc1.640028")).toBe(null);
    expect(gstHardwareFor({ ...card, error: "x" }, "hvc1.1.6.L120.90")).toBe(null);
    expect(gstHardwareFor(card, "vp09.00.10.08")).toBe(null);
    expect(gstHardwareFor(card, undefined)).toBe(null);
  });

  it("names the decoder GStreamer picks", () => {
    expect(gstDecoderFor(software, "hev1.1.6.L153.B0")).toBe("avdec_h265");
    expect(gstDecoderFor(card, "hev1.1.6.L153.B0")).toBe("vah265dec");
    expect(gstDecoderFor(software, "avc1.640028")).toBe("avdec_h264");
    // Ranked out (software decoding chosen): never picked.
    const out: Probe = {
      ...card,
      h265: [
        { name: "vah265dec", rank: 0, hw: true },
        { name: "avdec_h265", rank: 256, hw: false },
      ],
    };
    expect(gstDecoderFor(out, "hvc1.1.6.L120.90")).toBe("avdec_h265");
    // A tie goes to the first name, as in GStreamer.
    const tie: Probe = {
      ...card,
      h265: [
        { name: "vah265dec", rank: 256, hw: true },
        { name: "avdec_h265", rank: 256, hw: false },
      ],
    };
    expect(gstDecoderFor(tie, "hvc1.1.6.L120.90")).toBe("avdec_h265");
    expect(gstDecoderFor({ ...software, h265: [] }, "hvc1.1.6.L120.90")).toBe(null);
    expect(gstDecoderFor(null, "hvc1.1.6.L120.90")).toBe(null);
  });

  it("asks the shell once per launch, and again after a failure", async () => {
    invoke.mockRejectedValueOnce(new Error("the probe took too long"));
    expect(await linuxVideoProbe()).toBe(null);
    invoke.mockResolvedValue(card);
    expect(await linuxVideoProbe()).toEqual(card);
    expect(await linuxVideoProbe()).toEqual(card);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenCalledWith("linux_video_probe");
  });

  it("never asks outside the Linux app", async () => {
    linux = false;
    expect(await linuxVideoProbe()).toBe(null);
    expect(invoke).not.toHaveBeenCalled();
  });
});
