/**
 * The Android home screen widget (step 17 of scripts/release/android-postinit-patch.sh): hands it
 * the saved consoles and its few words in the app's language, whenever either changes. The widget
 * asks the PS5s how they are by itself, since the app and its engine are frozen in the background.
 *
 * Only a console's name and address go across; its keys never do. Everywhere but the Android app
 * there is no bridge, and this does nothing.
 */
import { hostOf } from "./addr";
import { trStatic } from "./trStatic";
import { subscribeLocaleLoaded } from "../i18n";
import { useLangStore } from "../state/lang";
import { useRosterStore, type PS5Profile } from "../state/roster";

export interface AndroidWidgetBridge {
  set(json: string): void;
}

/** As many consoles as the widget has rows for. */
export const WIDGET_CONSOLES = 3;

export function androidWidgetBridge(): AndroidWidgetBridge | null {
  if (typeof window === "undefined") return null;
  const b = (window as unknown as { PS5UploadWidget?: AndroidWidgetBridge }).PS5UploadWidget;
  return b && typeof b.set === "function" ? b : null;
}

/** What the widget is told, as JSON. */
export function widgetConfig(profiles: readonly Pick<PS5Profile, "name" | "host">[]): string {
  const seen = new Set<string>();
  const consoles: { name: string; host: string }[] = [];
  for (const p of profiles) {
    const host = hostOf(p.host.trim());
    if (!host || seen.has(host) || consoles.length >= WIDGET_CONSOLES) continue;
    seen.add(host);
    consoles.push({ name: p.name.trim() || host, host });
  }
  return JSON.stringify({
    consoles,
    words: {
      on: trStatic("tv_state_on", "On"),
      rest: trStatic("power_action_standby", "Rest mode"),
      off: trStatic("status_ps5_not_answering", "Not answering"),
      none: trStatic("widget_none", "Open PS5Upload to add your PS5"),
    },
  });
}

/** Keeps the widget told; returns what stops it. */
export function installAndroidWidget(): () => void {
  const bridge = androidWidgetBridge();
  if (!bridge) return () => {};
  let last = "";
  const push = () => {
    const next = widgetConfig(useRosterStore.getState().profiles);
    if (next === last) return;
    try {
      bridge.set(next);
      last = next;
    } catch {
      // An activity going away: the next change tries again.
    }
  };
  push();
  // A language's words arrive after its chunk loads, not when it is picked.
  const stops = [useRosterStore.subscribe(push), useLangStore.subscribe(push), subscribeLocaleLoaded(push)];
  return () => stops.forEach((stop) => stop());
}
