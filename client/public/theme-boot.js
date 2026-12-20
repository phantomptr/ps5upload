/*
 * Theme before the first paint: plain ES5, loaded as a classic script in <head>, before the
 * stylesheet. Without it the page painted the dark default until the bundle ran and applied a
 * light theme, a dark flash on every start (#1292). state/theme.ts owns the real logic; this only
 * copies its saved choice ("ps5upload.theme") onto <html> early. Dark is the attribute-less default.
 */
(function (d) {
  "use strict";
  try {
    var t = window.localStorage.getItem("ps5upload.theme");
    if (t === "rose") t = "peach";
    if (t === "light" || t === "peach" || t === "oled") d.documentElement.setAttribute("data-theme", t);
  } catch (e) {
    // No storage (private mode, blocked): the dark default.
  }
})(document);
