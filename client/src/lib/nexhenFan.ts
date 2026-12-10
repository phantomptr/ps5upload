/**
 * nexHEN, a homebrew enabler, can hold a fan target of its own (its toolbox's Fan Target, kept in
 * /data/nexHEN/config.ini as `fan.target` under `[general]`, 0 = the console's own) and puts it
 * back every few seconds. With ours set too, the two keep overwriting each other, so the fan card
 * says so when nexHEN runs with a target.
 */
import { fsReadPreview } from "../api/ps5";

export const NEXHEN_CONFIG = "/data/nexHEN/config.ini";
/** Written by nexHEN's daemon once it is up; /system_tmp is cleared at every boot. */
export const NEXHEN_READY = "/system_tmp/nexHEN/daemon_ready";

/** nexHEN's fan target in °C from its config.ini text: the `fan.target` key of `[general]`,
 *  `null` when it is missing, not a number or 0 (0 leaves the fan to the console). */
export function nexhenFanTarget(ini: string): number | null {
  let section = "";
  for (const raw of ini.split(/\r?\n/)) {
    const line = raw.replace(/[;#].*$/, "").trim();
    if (!line) continue;
    const head = /^\[(.+)\]$/.exec(line);
    if (head) {
      section = head[1].trim().toLowerCase();
      continue;
    }
    if (section !== "general") continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    if (line.slice(0, eq).trim().toLowerCase() !== "fan.target") continue;
    const v = Number(line.slice(eq + 1).trim());
    return Number.isFinite(v) && v > 0 ? Math.round(v) : null;
  }
  return null;
}

function decodeB64Utf8(b64: string): string {
  const bin = atob(b64);
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

/** nexHEN's fan target on the console behind `addr` (the helper's address) when nexHEN has
 *  started since the console booted and holds one; `null` otherwise or when it cannot be read.
 *  Two small reads through the helper. */
export async function readNexhenFanTarget(addr: string): Promise<number | null> {
  try {
    await fsReadPreview(addr, NEXHEN_READY, 16);
  } catch {
    return null; // not running since the last boot (or no helper to ask)
  }
  try {
    const r = await fsReadPreview(addr, NEXHEN_CONFIG, 64 * 1024);
    return nexhenFanTarget(decodeB64Utf8(r.base64));
  } catch {
    return null;
  }
}
