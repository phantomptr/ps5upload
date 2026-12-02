import { isValidElement, type ReactElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../state/lang", async (orig) => ({
  ...(await orig<typeof import("../../state/lang")>()),
  useTr: () => (key: string, _vars?: unknown, fallback?: string) =>
    fallback ?? key,
}));

const { LinuxGraphicsView } = await import("./LinuxGraphicsSettings");
const { Toggle } = await import("../../components/Toggle");
import type { GraphicsStatus } from "../../lib/linuxGraphics";

const tr = ((key: string, _vars?: unknown, fallback?: string) =>
  fallback ?? key) as Parameters<typeof LinuxGraphicsView>[0]["tr"];

const status = (
  over: Partial<GraphicsStatus> = {},
  launch: Partial<GraphicsStatus["launch"]> = {},
): GraphicsStatus => ({
  linux: true,
  saved: false,
  softwareVideoSaved: false,
  ...over,
  launch: {
    compositingOff: false,
    dmabufOff: true,
    safeMode: false,
    currentStack: false,
    setByApp: true,
    softwareVideo: false,
    videoRecovered: false,
    ...launch,
  },
});

function elements(node: ReactNode): ReactElement<Record<string, unknown>>[] {
  const out: ReactElement<Record<string, unknown>>[] = [];
  const walk = (n: ReactNode) => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!isValidElement(n)) return;
    const el = n as ReactElement<Record<string, unknown>>;
    out.push(el);
    walk(el.props.children as ReactNode);
  };
  walk(node);
  return out;
}

function view(
  s: GraphicsStatus,
  onHardwareVideo = vi.fn(),
  onGpuRenderer = vi.fn(),
) {
  const tree = LinuxGraphicsView({
    status: s,
    busy: false,
    error: null,
    tr,
    onSafeMode: vi.fn(),
    onHardwareVideo,
    onGpuRenderer,
  });
  const els = elements(tree);
  const hw = els.find(
    (e) => e.type === Toggle && e.props.label === "Hardware video decoding",
  )!;
  const gpu = els.find(
    (e) => e.type === Toggle && e.props.label === "Faster video (experimental)",
  )!;
  const text = JSON.stringify(
    els.map((e) => e.props.children).filter((c) => typeof c === "string"),
  );
  return { hw, gpu, text };
}

describe("Settings › Window › Graphics › Faster video (#996)", () => {
  it("is off by default, and turning it on saves it for the next launch", () => {
    const onGpuRenderer = vi.fn();
    const { gpu, text } = view(status(), vi.fn(), onGpuRenderer);
    expect(gpu).toBeDefined();
    expect(gpu.props.checked).toBe(false);
    expect(gpu.props.disabled).toBe(false);
    expect(String(gpu.props.hint)).toMatch(/Applies after restart/);
    expect(String(gpu.props.hint)).toMatch(/crashes twice in a row/);
    expect(text).not.toContain("Restart PS5Upload to apply.");
    (gpu.props.onChange as (on: boolean) => void)(true);
    expect(onGpuRenderer).toHaveBeenCalledWith(true);
  });

  it("asks for a restart until the launch uses it", () => {
    const saved = view(status({ gpuRendererSaved: true }));
    expect(saved.gpu.props.checked).toBe(true);
    expect(saved.text).toContain("Restart PS5Upload to apply.");
    const applied = view(
      status({ gpuRendererSaved: true }, { gpuRenderer: true, dmabufOff: false }),
    );
    expect(applied.text).not.toContain("Restart PS5Upload to apply.");
    expect(applied.text).toContain("Now: full GPU rendering.");
    // Turned off again while this launch still uses it: restart too.
    expect(view(status({}, { gpuRenderer: true })).text).toContain(
      "Restart PS5Upload to apply.",
    );
  });

  it("is off and locked while Safe graphics mode is on", () => {
    const { gpu } = view(
      status(
        { saved: true, gpuRendererSaved: true },
        { safeMode: true, softwareVideo: true },
      ),
    );
    expect(gpu.props.checked).toBe(false);
    expect(gpu.props.disabled).toBe(true);
  });
});

describe("Settings › Window › Graphics › Hardware video decoding (#610)", () => {
  it("is on by default, and turning it off saves software decoding", () => {
    const onHardwareVideo = vi.fn();
    const { hw } = view(status(), onHardwareVideo);
    expect(hw.props.checked).toBe(true);
    expect(hw.props.disabled).toBe(false);
    expect(String(hw.props.hint)).toMatch(/Applies after restart/);
    (hw.props.onChange as (on: boolean) => void)(false);
    expect(onHardwareVideo).toHaveBeenCalledWith(false);
  });

  it("shows off when software decoding is saved (by the user or after a crash)", () => {
    expect(
      view(status({ softwareVideoSaved: true }, { softwareVideo: true })).hw
        .props.checked,
    ).toBe(false);
  });

  it("is off and locked while Safe graphics mode is on", () => {
    const { hw } = view(
      status({ saved: true }, { safeMode: true, softwareVideo: true }),
    );
    expect(hw.props.checked).toBe(false);
    expect(hw.props.disabled).toBe(true);
  });

  it("asks for a restart until the launch matches the saved choice", () => {
    expect(view(status({ softwareVideoSaved: true })).text).toContain(
      "Restart PS5Upload to apply.",
    );
    expect(
      view(status({ softwareVideoSaved: true }, { softwareVideo: true })).text,
    ).not.toContain("Restart PS5Upload to apply.");
    expect(view(status()).text).not.toContain("Restart PS5Upload to apply.");
  });
});
