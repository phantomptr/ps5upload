// The website's Rooms page (https://ps5upload.phantomptr.com/rooms/, built by vite.rooms.config.ts
// into site/rooms/index.html): the public Play Rooms from the hub's cached list, with the same
// sorts and filters as the apps. Joining hands over to /join/ with the room in the fragment: the
// same join flow as an invite (name → password if any → waiting → playing). Nothing here is
// served by us besides the static file; the hub answers this origin's CORS. The engine's built-in
// hub serves the same page at /rooms/ with its own rooms (#1166).
import "../lib/polyfills";
import { createRoot } from "react-dom/client";
import "../index.css";
import { RoomsPage } from "./RoomsPage";
import { installArrowNav } from "../lib/tvNav";
import { langReady } from "../join/joinLang";
import { readHubConfig, roomsPageHub } from "../join/hubConfig";
import { DEFAULT_HUB, SITE } from "../join/ps5Handoff";

installArrowNav();
// The hub whose rooms are listed (#1166): the public one on the website; a self-hosted page's own,
// named by `hub.json` beside it (the engine's built-in hub serves it with the page).
const hub = location.origin === SITE ? Promise.resolve(null) : readHubConfig(location.host);
// Drawn once the page's language is in (the page carries English; another language is a small
// file beside it, lang/<code>.json, fetched from the top of the page while the rest downloaded).
const root = createRoot(document.getElementById("root")!);
void Promise.all([langReady, hub]).then(([, h]) => root.render(<RoomsPage hub={roomsPageHub(location.origin, SITE, h, DEFAULT_HUB)} />));
