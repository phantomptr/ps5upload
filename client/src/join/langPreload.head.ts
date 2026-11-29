// The few lines at the top of a page built with its languages apart (vite.pagePlugins.ts
// `pageStrings` builds this file alone into the page's <head>): start fetching the page's
// language while the rest of the page downloads.
import { preloadPageLang } from "./langPreload";

declare const __PAGE_LANGS__: string[];

preloadPageLang(__PAGE_LANGS__);
