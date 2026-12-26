export type PayloadTabId = "catalog" | "homebrew" | "ps5" | "send";

/** One job each: get and update payloads, see what is on the console, send a file of your own. */
const ALL_TABS: readonly PayloadTabId[] = ["catalog", "ps5", "send"];

/** The homebrew list stays hidden until installing from it ran on a real PS5 and the catalogue's
 *  maker has answered. Then: true, and it stands beside the library. */
const HOMEBREW_READY: boolean = false;

/** Every build has every tab: the catalogue runs on the engine in a browser (`/api/payloads`), and
 *  browser Send forwards selected ELF bytes through it. */
export function payloadTabs(): readonly PayloadTabId[] {
  return HOMEBREW_READY ? ["catalog", "homebrew", "ps5", "send"] : ALL_TABS;
}

/** The tab a bare /payloads opens on: what is on the console once one is connected,
 *  the catalogue before that. */
export function defaultPayloadTab(connected: boolean): PayloadTabId {
  return connected ? "ps5" : "catalog";
}

/** The card id each retired per-integration tab now opens on "On the PS5". */
const LEGACY_CARD: Record<string, string> = {
  manager: "payload-manager",
  shadowmount: "shadowmountplus",
  nanodns: "nanodns",
};

/** Where an old Payloads tab (`?tab=manager|shadowmount|nanodns|processes|ports`)
 *  lives now, or null for a current tab. Integrations became cards on "On the PS5";
 *  Processes and Ports became a section at its end. */
export function legacyPayloadsTarget(tab: string | null): string | null {
  if (!tab) return null;
  if (tab === "processes" || tab === "ports" || tab === "running") return RUNNING_LINK;
  const card = LEGACY_CARD[tab];
  return card ? payloadCardLink(card) : null;
}

/** The section at the end of "On the PS5": every process, then the ports in use. */
export const RUNNING_LINK = "/payloads?tab=ps5&open=processes";

/** The link that opens "On the PS5" with one card's Manage panel expanded. */
export function payloadCardLink(cardId: string): string {
  return `/payloads?tab=ps5&open=${encodeURIComponent(cardId)}`;
}
