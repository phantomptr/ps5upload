// Link classification + download-only (R4, #368) and RAR package routes (R6, #370).
//
// Kept out of `ps5.ts`: these four calls are the whole surface the two features add, and
// a separate module keeps the (very large) ps5 api mock in the older store tests untouched.

import { invoke } from "../lib/invokeLogged";
import type { PackageBrief } from "./archiveEntries";

export type LinkKind = "pkg" | "file" | "refused";

/** What the engine found at the end of a link's redirects. Decided from the response (the
 *  package magic, the status, the content headers), never from the URL's spelling. */
export interface LinkClass {
  kind: LinkKind;
  /** Only for `refused`: `html`, `login`, `not_found`, `status`, `empty`, `not_a_file`. */
  reason?: string;
  /** Only for `refused`: a sentence for the user. */
  message?: string;
  /** Name from Content-Disposition, else the final URL. Never empty unless refused. */
  filename: string;
  total_size: number | null;
  /** The server honours byte ranges, which streaming to the console needs. */
  ranges: boolean;
  content_type: string;
  /** An LZ4 stream (`Game.exfat.lz4`): what it unpacks to on the way to the console. */
  lz4?: LinkLz4 | null;
  /** A game image ShadowMount+ mounts as it is. */
  image?: LinkImageKind | null;
}

export type LinkImageKind = "exfat" | "ufs" | "pfs";

export interface LinkLz4 {
  /** null when the link cannot be unpacked on the way (`unsupported` says why). */
  unpacked_size: number | null;
  /** The name on the console: the link's name without `.lz4`. */
  unpacked_name: string;
  image: LinkImageKind | null;
  unsupported: string | null;
}

/** A download link found on a web page (engine `link_extract::PageLink`). */
export interface PageLink {
  url: string;
  /** What the page called it: the button's or link's text. */
  label: string;
  file_name: string | null;
  host: string;
  /** On another site than the page: worth a look before choosing it. */
  other_site: boolean;
}

/** The download links on the web page a link opened, most likely first. Only the page is read:
 *  nothing is downloaded until the user picks a link. */
export async function findPageLinks(url: string): Promise<{ page_url: string; links: PageLink[] }> {
  return invoke("link_page_links", { url });
}

export async function linkProbe(
  url: string,
  insecureTls = false,
): Promise<LinkClass> {
  return invoke<LinkClass>("link_probe", {
    url,
    insecureTls,
  });
}

/** Save a URL to the console. The default relays the file through the engine. With `direct`,
 *  the PS5 fetches the URL itself and saves the original bytes under `fileName`. */
export async function startLinkDownload(opts: {
  url: string;
  destDir: string;
  addr: string;
  fileName?: string | null;
  insecureTls?: boolean;
  direct?: boolean;
  /** An `.lz4` link is unpacked on the way unless this is false. */
  unpack?: boolean;
}): Promise<string> {
  const res = await invoke<{ job_id: string }>("link_download", {
    req: {
      url: opts.url,
      dest_dir: opts.destDir,
      addr: opts.addr,
      file_name: opts.fileName ?? null,
      insecure_tls: opts.insecureTls ?? false,
      unpack: opts.unpack ?? true,
      ...(opts.direct ? { direct: true } : {}),
    },
  });
  return res.job_id;
}

export interface RarPackage {
  /** Path inside the archive ('/'-separated). */
  path: string;
  size: number;
  /** What its header says: read for a package inside a ZIP only (#969). */
  info?: PackageBrief;
}

/** The `.pkg` entries of a RAR (any folder depth), from the headers alone. Throws with
 *  `rar_password_required` / `rar_password_wrong` in the message when it needs a password. */
export async function rarPackages(
  archivePath: string,
  password?: string | null,
): Promise<RarPackage[]> {
  const res = await invoke<{ packages: RarPackage[] }>("rar_packages", {
    req: { archive_path: archivePath, password: password ?? null },
  });
  return res.packages ?? [];
}

export interface ConsolePkgInfo {
  total_size: number;
  filename: string;
  content_id: string;
  title: string;
  title_id: string;
  /** PARAM.SFO category: `gd` base, `gp` patch, `ac` DLC. */
  category: string;
  app_ver: string;
  platform: string;
  package_type: string;
}

/** Identify a package already on the console by reading its header over the helper. */
export async function pkgConsoleProbe(
  host: string,
  path: string,
): Promise<ConsolePkgInfo> {
  return invoke<ConsolePkgInfo>("pkg_console_probe", { host, path });
}
