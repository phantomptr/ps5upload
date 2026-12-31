// The places games come from, as people name them ("my NAS", "Google Drive"), and what each one
// presets in the form. One row here is one entry in Add, with its icon in every list; the protocol
// behind it is only named where it helps.

import type { CloudProtocol, Connection, Protocol } from "../api/remote";
import type { Translator } from "../state/lang";

export type PlaceGroup = "network" | "cloud" | "webdav";

export type PlaceId =
  | "nas"
  | "ftp"
  | "sftp"
  | "nfs"
  | CloudProtocol
  | "nextcloud"
  | "openlist"
  | "webdav";

export interface Place {
  id: PlaceId;
  group: PlaceGroup;
  /** Without encryption; `secure` is the same place with it, where that is a protocol of its own. */
  protocol: Protocol;
  secure?: Protocol;
  /** A new one starts encrypted. */
  startsSecure?: boolean;
  /** The port a new one starts with. */
  port: number;
  startPath?: string;
}

export const PLACES: readonly Place[] = [
  { id: "nas", group: "network", protocol: "smb", port: 445 },
  { id: "ftp", group: "network", protocol: "ftp", secure: "ftps", port: 21 },
  { id: "sftp", group: "network", protocol: "sftp", port: 22 },
  { id: "nfs", group: "network", protocol: "nfs", port: 2049 },
  { id: "gdrive", group: "cloud", protocol: "gdrive", port: 443 },
  { id: "onedrive", group: "cloud", protocol: "onedrive", port: 443 },
  { id: "dropbox", group: "cloud", protocol: "dropbox", port: 443 },
  { id: "baidu", group: "cloud", protocol: "baidu", port: 443 },
  // OpenList and AList listen on 5244 and serve WebDAV under /dav.
  { id: "openlist", group: "webdav", protocol: "webdav", secure: "webdavs", port: 5244, startPath: "/dav" },
  {
    id: "nextcloud",
    group: "webdav",
    protocol: "webdav",
    secure: "webdavs",
    startsSecure: true,
    port: 443,
    startPath: "/remote.php/dav/files/",
  },
  { id: "webdav", group: "webdav", protocol: "webdav", secure: "webdavs", port: 80 },
];

const CLOUD: readonly string[] = ["gdrive", "onedrive", "dropbox", "baidu"];

export function isCloud(p: Protocol): p is CloudProtocol {
  return CLOUD.includes(p);
}

/** The protocol a new connection to `p` starts with. */
export function startProtocol(p: Place): Protocol {
  return p.startsSecure && p.secure ? p.secure : p.protocol;
}

/** Files can be put there: cloud drives are only read from. */
export function takesFiles(c: Pick<Connection, "protocol">): boolean {
  return !isCloud(c.protocol);
}

export function placeById(id: PlaceId): Place {
  return PLACES.find((p) => p.id === id) ?? PLACES[0];
}

/** The place a saved connection is: its protocol says so, for WebDAV its start folder and port. */
export function placeOf(c: Pick<Connection, "protocol" | "start_path" | "port">): Place {
  if (c.protocol === "webdav" || c.protocol === "webdavs") {
    if (/^\/?remote\.php\/dav(\/|$)/.test(c.start_path)) return placeById("nextcloud");
    if (c.port === 5244 && /^\/?dav(\/|$)/.test(c.start_path)) return placeById("openlist");
    return placeById("webdav");
  }
  return PLACES.find((p) => p.protocol === c.protocol || p.secure === c.protocol) ?? PLACES[0];
}

/** What the place is called. Product names are the same in every language. */
export function placeName(id: PlaceId, tr: Translator): string {
  switch (id) {
    case "nas":
      return tr("place_nas", undefined, "NAS or shared folder");
    case "ftp":
      return tr("place_ftp", undefined, "FTP server");
    case "sftp":
      return tr("place_sftp", undefined, "SSH server (SFTP)");
    case "nfs":
      return tr("place_nfs", undefined, "NFS server");
    case "webdav":
      return tr("place_webdav", undefined, "Other WebDAV server");
    case "gdrive":
      return "Google Drive";
    case "onedrive":
      return "OneDrive";
    case "dropbox":
      return "Dropbox";
    case "baidu":
      return tr("place_baidu", undefined, "Baidu Netdisk");
    case "nextcloud":
      return "Nextcloud";
    case "openlist":
      return "OpenList / AList";
  }
}

/** One short line under the name in Add, where the name alone doesn't say it. */
export function placeHint(id: PlaceId, tr: Translator): string | null {
  if (id === "nas") return tr("place_nas_hint", undefined, "Also a folder shared by a Windows PC or Mac");
  if (id === "openlist")
    return tr("place_openlist_hint", undefined, "Quark, Aliyun, 115, 123 and many other cloud drives");
  return null;
}
