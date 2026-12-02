// The Rooms list's tab (Public or Private), remembered on this device. Storage that throws or
// holds something else (a private window, cleared site data) gives Public.
import { safeGetItem, safeSetItem } from "../safeStorage";
import type { RoomsTabId } from "./rooms";

const TAB_KEY = "ps5upload.rooms.tab";

export function savedRoomsTab(): RoomsTabId {
  return safeGetItem(TAB_KEY) === "private" ? "private" : "public";
}

export function saveRoomsTab(t: RoomsTabId): void {
  safeSetItem(TAB_KEY, t);
}
