import { Cloud, FolderTree, HardDrive, Network, SquareTerminal, type LucideIcon } from "lucide-react";

import type { PlaceId } from "../lib/places";

const ICON: Record<PlaceId, LucideIcon> = {
  nas: HardDrive,
  ftp: Network,
  sftp: SquareTerminal,
  nfs: Network,
  gdrive: Cloud,
  onedrive: Cloud,
  dropbox: Cloud,
  baidu: Cloud,
  nextcloud: Cloud,
  openlist: FolderTree,
  webdav: Network,
};

/** The kind of place, the same picture in Add, the list, Home and every Browse menu. */
export function PlaceIcon({ id, size = 16, className }: { id: PlaceId; size?: number; className?: string }) {
  const Icon = ICON[id];
  return <Icon size={size} className={`shrink-0 ${className ?? ""}`} aria-hidden />;
}
