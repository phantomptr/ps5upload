// The website's Rooms page (https://ps5upload.phantomptr.com/rooms/, built by vite.rooms.config.ts
// into site/rooms/index.html): the public Play Rooms from the hub's cached list, with the same
// sorts and filters as the apps. Joining hands over to /join/ with the room in the fragment: the
// same join flow as an invite (name → password if any → waiting → playing). Nothing here is
// served by us besides the static file; the hub answers this origin's CORS.
import "../lib/polyfills";
import { createRoot } from "react-dom/client";
import "../index.css";
import { RoomsPage } from "./RoomsPage";
import { installArrowNav } from "../lib/tvNav";
import { langReady } from "../join/joinLang";

installArrowNav();
// Drawn once the page's language is in (the page carries English; another language is a small
// file beside it, lang/<code>.json, fetched from the top of the page while the rest downloaded).
const root = createRoot(document.getElementById("root")!);
void langReady.then(() => root.render(<RoomsPage />));
