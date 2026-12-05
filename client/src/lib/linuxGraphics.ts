// The Linux app's WebKitGTK graphics switches (src-tauri/src/linux_gpu.rs). The shell decides at
// launch whether WebKit's GPU compositing and DMA-BUF renderer stay on, and tells the page through
// an init script; Safe graphics mode (Settings) turns both off from the next launch.

import { invoke } from "./invokeLogged";
import { isLinuxDesktop } from "./platform";
import { isTauriEnv } from "./tauriEnv";

/** What this launch uses (linux_gpu.rs LaunchGraphics). */
export interface LaunchGraphics {
  compositingOff: boolean;
  dmabufOff: boolean;
  /** Safe graphics mode was on at launch (the setting, --safe-graphics or the variable). */
  safeMode: boolean;
  /** The stack was judged to need no rescue. */
  currentStack: boolean;
  /** The app set a variable itself (otherwise they came from the user's environment). */
  setByApp: boolean;
  /** Video is decoded without the graphics card this launch (GStreamer's hardware decoders
   *  ranked out; the setting, Safe graphics mode, PS5UPLOAD_SOFTWARE_VIDEO or a crash). */
  softwareVideo?: boolean;
  /** ...switched on because Play crashed while starting the picture last time. */
  videoRecovered?: boolean;
  /** ...for this launch only: the graphics card had given pictures on this computer before. */
  videoRecoveredOnce?: boolean;
  /** Software decoding is saved on because of an earlier crash, not by the user. */
  softwareVideoAfterCrash?: boolean;
  /** Faster video was used this launch (WebKitGTK's own renderer defaults; whether DMA-BUF is
   *  really on is `dmabufOff`, since the user's environment can still turn it off). */
  gpuRenderer?: boolean;
  /** Faster video was turned off by the app after two crashes in a row (said once). */
  gpuRendererReverted?: boolean;
}

export interface GraphicsStatus {
  linux: boolean;
  /** Safe graphics mode is saved on: applies from the next launch. */
  saved: boolean;
  /** Software video decoding is saved on: applies from the next launch. */
  softwareVideoSaved?: boolean;
  /** Faster video (the graphics card's renderer) is saved on: applies from the next launch. */
  gpuRendererSaved?: boolean;
  launch: LaunchGraphics;
}

/** The Linux desktop app, where these switches exist. */
export function linuxGraphicsPossible(): boolean {
  return isTauriEnv() && isLinuxDesktop();
}

/** WebKit's compositing is off this launch: a WebGL canvas is then read back from the GPU every
 *  frame, so Remote Play draws with the 2D canvas. */
export function linuxCompositingOff(): boolean {
  if (typeof window === "undefined") return false;
  const flag = (
    window as unknown as {
      __PS5UPLOAD_LINUX_GRAPHICS__?: { compositingOff?: unknown };
    }
  ).__PS5UPLOAD_LINUX_GRAPHICS__;
  return flag?.compositingOff === true;
}

export function linuxGraphicsGet(): Promise<GraphicsStatus> {
  return invoke<GraphicsStatus>("linux_graphics_get");
}

export function linuxGraphicsSafeModeSet(on: boolean): Promise<GraphicsStatus> {
  return invoke<GraphicsStatus>("linux_graphics_safe_mode_set", { on });
}

/** Save software video decoding on or off (Linux; applies from the next launch). */
export function linuxVideoSoftwareSet(on: boolean): Promise<GraphicsStatus> {
  return invoke<GraphicsStatus>("linux_video_software_set", { on });
}

/** Save Faster video on or off (Linux; applies from the next launch, #996). */
export function linuxGpuRendererSet(on: boolean): Promise<GraphicsStatus> {
  return invoke<GraphicsStatus>("linux_gpu_renderer_set", { on });
}

/** One GStreamer video decoder and its rank (linux_va.rs ProbeDecoder). */
export interface GstDecoder {
  name: string;
  rank: number;
  /** A graphics card decoder. */
  hw: boolean;
}

/** Which video decoders GStreamer has in the Linux app, and whether the graphics card's one wins
 *  (linux_va.rs GstProbe). WebKit accepts `prefer-hardware` whatever it then decodes with, so this
 *  is what says which one Remote Play really gets (#996). */
export interface GstProbe {
  h264: GstDecoder[];
  h265: GstDecoder[];
  hardware_h264: boolean;
  hardware_h265: boolean;
  /** The libva files the VA plugin loaded ("<app>/…": the AppImage's own). */
  libva: string[];
  va_plugin: boolean;
  /** The system libva the AppImage preloaded at launch, if any. */
  libva_preloaded: string | null;
  appimage: boolean;
  error: string | null;
  /** The graphics cards' render nodes, kernel drivers and the VA driver libva loads for each
   *  (WebKitGTK hides the card's name from WebGL). */
  render_nodes?: { node: string; driver: string | null; va_driver: string | null }[];
  /** LIBVA_DRIVER_NAME as the app runs with it, null when unset. */
  libva_driver_name?: string | null;
  /** The app ranked the graphics card's decoders out itself (hardware video decoding off), so a
   *  rank of 0 is its own doing, not the system's. */
  ranked_out_by_app?: boolean;
}

let probe: Promise<GstProbe | null> | null = null;

/** The probe, asked once per launch (null outside the Linux app or when it failed; a failure is
 *  asked again next time, since a first GStreamer start can be slow). */
export function linuxVideoProbe(): Promise<GstProbe | null> {
  if (!linuxGraphicsPossible()) return Promise.resolve(null);
  probe ??= invoke<GstProbe>("linux_video_probe").catch(() => {
    probe = null;
    return null;
  });
  return probe;
}

/** Whether GStreamer decodes `codec` (a WebCodecs string: "avc1.…", "hvc1.…", "hev1.…") on the
 *  graphics card, from `p`; null when unknown (no probe, a failed one, another codec). */
export function gstHardwareFor(p: GstProbe | null, codec: string | null | undefined): boolean | null {
  if (!p || p.error || !codec) return null;
  if (/^avc[13]\./.test(codec)) return p.hardware_h264;
  if (/^(hvc1|hev1)\./.test(codec)) return p.hardware_h265;
  return null;
}

/** The GStreamer decoder that wins for `codec` in `p`, or null: the highest rank above NONE, a
 *  tie going to the first name, as GStreamer orders them. */
export function gstDecoderFor(p: GstProbe | null, codec: string | null | undefined): string | null {
  if (!p || p.error || !codec) return null;
  const list = /^avc[13]\./.test(codec) ? p.h264 : /^(hvc1|hev1)\./.test(codec) ? p.h265 : [];
  const best = list.filter((d) => d.rank > 0).sort((a, b) => b.rank - a.rank || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))[0];
  return best?.name ?? null;
}

/** For tests. */
export function resetLinuxVideoProbe(): void {
  probe = null;
}
