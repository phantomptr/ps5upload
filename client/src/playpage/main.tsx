// The website's Play page (https://ps5upload.phantomptr.com/play/, built by vite.play.config.ts
// into site/play/index.html): where a person starts. Their own PS5 (/me, /join/?go=me), a friend's
// room by its code, the open rooms, the car's view. It carries no player: each choice opens the
// page that has one. The engine's built-in hub serves the same page with its own rooms.
import "../lib/polyfills";
import { createRoot } from "react-dom/client";
import "../index.css";
import { PlayHome } from "./PlayHome";
import { installArrowNav } from "../lib/tvNav";
import { langReady } from "../join/joinLang";
import { readHubConfig, roomsPageHub } from "../join/hubConfig";
import { DEFAULT_HUB_HOST } from "../lib/officialHub";

installArrowNav();
const SITE = "https://ps5upload.phantomptr.com";
const hub = location.origin === SITE ? Promise.resolve(null) : readHubConfig(location.host);
const root = createRoot(document.getElementById("root")!);
void Promise.all([langReady, hub]).then(([, h]) => root.render(<PlayHome hub={roomsPageHub(location.origin, SITE, h, DEFAULT_HUB_HOST)} />));
