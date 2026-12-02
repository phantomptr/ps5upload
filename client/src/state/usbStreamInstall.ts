import { create } from "zustand";
import { safeGetItem, safeSetItem } from "../lib/safeStorage";
import { registerSettingReload } from "../lib/liveSettings";

/**
 * "Use the USB adapter for Stream & Install" — on by default.
 *
 * While a PS5's USB Ethernet adapter is in use, Stream & Install sends the package through it and
 * PS5Upload on the console hands it to the PS5's installer; if the adapter drops mid-install the
 * rest comes over the console's own network. Turning this off always streams over the console's
 * own network. The engine reads the same key from the shared settings document (settings_api.rs),
 * so anything other than "off" means on.
 */

const STORAGE_KEY = "ps5upload.usb_stream_install";

function loadPersisted(): boolean {
  if (typeof window === "undefined") return true;
  return safeGetItem(STORAGE_KEY) !== "off";
}

interface UsbStreamInstallState {
  enabled: boolean;
  setEnabled: (on: boolean) => void;
}

export const useUsbStreamInstallStore = create<UsbStreamInstallState>((set) => ({
  enabled: loadPersisted(),
  setEnabled: (on) => {
    if (typeof window !== "undefined") {
      safeSetItem(STORAGE_KEY, on ? "on" : "off");
    }
    set({ enabled: on });
  },
}));

// A change synced from another device shows at once (lib/liveSettings).
registerSettingReload(["ps5upload.usb_stream_install"], () =>
  useUsbStreamInstallStore.setState({ enabled: loadPersisted() }),
);
