// The PS5s in Home Assistant through the person's MQTT broker (engine home_assistant.rs).

import { engineFetch } from "../lib/engineFetch";
import { getEngineUrl } from "../state/engine";

export interface HomeAssistantView {
  enabled: boolean;
  host: string;
  port: number;
  user: string;
  /** The password itself never comes back. */
  has_password: boolean;
  /** Home Assistant may wake a PS5 and put it in rest mode. */
  control: boolean;
  connected: boolean;
  /** Why it is not connected; empty when it is, or when it is off. */
  error: string;
  /** The PS5s Home Assistant knows of. */
  consoles: string[];
}

/** What the entities are called in Home Assistant. */
export type HomeAssistantWords = Record<"state" | "game" | "cpu" | "soc" | "wake" | "rest", string>;

export type HomeAssistantPatch = Partial<
  Pick<HomeAssistantView, "enabled" | "host" | "port" | "user" | "control"> & { password: string; words: HomeAssistantWords }
>;

async function call(init?: RequestInit): Promise<HomeAssistantView> {
  const res = await engineFetch(`${getEngineUrl()}/api/home-assistant`, init);
  const body = (await res.json().catch(() => null)) as (HomeAssistantView & { error?: string }) | null;
  if (!res.ok || !body) throw new Error(body?.error || `HTTP ${res.status}`);
  return whole(body);
}

/** Every field there, whatever the engine left out: Settings is one screen, and a missing one here
 *  took all of it down. */
function whole(b: Partial<HomeAssistantView>): HomeAssistantView {
  return {
    enabled: b.enabled === true,
    host: b.host ?? "",
    port: b.port ?? 1883,
    user: b.user ?? "",
    has_password: b.has_password === true,
    control: b.control === true,
    connected: b.connected === true,
    error: b.error ?? "",
    consoles: Array.isArray(b.consoles) ? b.consoles : [],
  };
}

export const homeAssistant = () => call();

export const setHomeAssistant = (patch: HomeAssistantPatch) =>
  call({ method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(patch) });
