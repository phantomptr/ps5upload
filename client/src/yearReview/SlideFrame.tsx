// A place of its own for the slide on show: a shadow root with yearSlides.css and nothing else, so
// the app's styles don't reach it and it looks as it does in the saved file.

import { useCallback, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import css from "./yearSlides.css?inline";

function style(root: ShadowRoot): void {
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    root.adoptedStyleSheets = [sheet];
  } catch {
    // A webview from before 2023.
    const el = document.createElement("style");
    el.textContent = css;
    root.appendChild(el);
  }
}

export function SlideFrame({ children }: { children: ReactNode }) {
  const [root, setRoot] = useState<ShadowRoot | null>(null);
  const attach = useCallback((el: HTMLDivElement | null) => {
    if (!el) return;
    if (!el.shadowRoot) style(el.attachShadow({ mode: "open" }));
    setRoot(el.shadowRoot);
  }, []);
  return (
    <div ref={attach} className="absolute inset-0">
      {root && createPortal(children, root)}
    </div>
  );
}
