// Counts this page view on our own Play Rooms hub (engine/crates/ps5upload-hub/src/site.rs,
// POST /v): the page's path and the referring site's host name, nothing else. No cookie, no
// storage, no id, no third party. The hub only adds 1 to a counter of (page, source) and keeps
// nothing about the visitor. Skipped when the browser asks not to be tracked (Do Not Track or
// Global Privacy Control).
(function () {
  try {
    var n = navigator;
    if (n.globalPrivacyControl === true || n.doNotTrack === "1" || window.doNotTrack === "1") return;
    if (location.hostname !== "ps5upload.phantomptr.com" || !n.sendBeacon) return;
    var ref = "";
    try {
      ref = document.referrer ? new URL(document.referrer).hostname : "";
    } catch (e) {}
    var body = JSON.stringify({ p: location.pathname, r: ref });
    // text/plain is a simple request: no preflight, and the hub answers 204. (The same hub also
    // answers as ps5hub.phantomptr.com.)
    n.sendBeacon("https://hub.phantomptr.com/v", new Blob([body], { type: "text/plain" }));
  } catch (e) {}
})();
