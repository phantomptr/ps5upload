// "Update from" in Settings: where the app looks for updates first (src-tauri update_sources.rs).
//
// The app decides what there is to choose from (`updateMirrors`), and takes a name it doesn't have
// as Automatic. So what is stored here can reorder its places, never add one.
import { safeGetItem, safeRemoveItem, safeSetItem } from "./safeStorage";

const KEY = "ps5upload.update.source";

/** GitHub first, then the others. */
export const AUTOMATIC = "auto";

/** The names people know the places by. The id is shown for one that is missing here. */
const NAMES: Record<string, string> = { github: "GitHub", sourceforge: "SourceForge" };

export function updateSourceName(id: string): string {
  return NAMES[id] ?? id;
}

export function updateSource(): string {
  return safeGetItem(KEY) || AUTOMATIC;
}

export function setUpdateSource(id: string): void {
  if (id === AUTOMATIC) safeRemoveItem(KEY);
  else safeSetItem(KEY, id);
}
