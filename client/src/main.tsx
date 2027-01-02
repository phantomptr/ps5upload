/**
 * Entry point. In the self-hosted web UI the settings every browser shares are read from the
 * engine first (lib/sharedPrefs), so each store reads them as its own when the app loads; then
 * the app starts (appMain). The desktop and mobile apps start at once.
 */
// First: stand-ins for what an older WebKit lacks (lib/polyfills), before any other module runs.
import { hasFlexGap } from "./lib/polyfills";
import { importWithReload, plainDeps } from "./lib/importWithReload";
import { installNativePad } from "./lib/nativePad";
import { isTauriEnv } from "./lib/tauriEnv";
import { preloadSharedPrefs } from "./lib/sharedPrefs";

// An engine whose flex layouts ignore `gap` (iOS before 14.5): margins instead.
if (!hasFlexGap()) void import("./lib/flexGap").then((m) => m.installFlexGap());
// The Android app forwards controllers from the first moment the page exists.
installNativePad();
// The Linux app reads controllers itself, for a WebKitGTK whose Gamepad API sees none.
if (isTauriEnv()) void import("./lib/nativePadDesktop").then((m) => m.startNativePads());

const ready = isTauriEnv() ? Promise.resolve() : preloadSharedPrefs();
// A network that changes at this moment (Wi-Fi to mobile data) takes the file away: once more, by itself.
void ready.then(() => importWithReload(() => import("./appMain"), plainDeps));
