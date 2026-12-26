// A package named like what it was made from (#1368): the file name, without its ending, that the
// engine puts `.pkg` behind. Undefined when nothing usable is left: the engine then names the
// package after the game's content ID, as it always did.

const ENDING = /\.(?:part\d+\.rar|tar\.(?:gz|xz|zst|bz2)|exfat|ffpkg|ufs2|ffpfsc?|pkg|zip|7z|rar|tar|tgz|txz|tzst|zst)$/i;
/** Names Windows keeps for devices. */
const DEVICE = /^(?:con|prn|aux|nul|com\d|lpt\d)$/i;

export function packageNameOf(source: string): string | undefined {
  let last = source.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "";
  // A path on a server is percent-encoded; a local name may hold a plain "%".
  if (/^[a-z][a-z0-9+.-]+:\/\//i.test(source)) {
    try {
      last = decodeURIComponent(last);
    } catch {
      /* not an encoding */
    }
  }
  let name = "";
  // eslint-disable-next-line no-control-regex -- control characters are what is taken out
  for (const c of last.replace(ENDING, "").replace(/[\u0000-\u001f<>:"/\\|?*]+/g, " ").replace(/\s+/g, " ")) {
    // The file systems count bytes; `.pkg.partial` still has to fit behind it.
    if (new TextEncoder().encode(name + c).length > 200) break;
    name += c;
  }
  name = name.trim().replace(/[. ]+$/, "");
  return !name || /^\.+$/.test(name) || DEVICE.test(name) ? undefined : name;
}
