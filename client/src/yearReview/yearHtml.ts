// The saved year: one HTML file with everything in it. No script at all, and a policy that lets it
// load nothing: the pictures are data: addresses, and it opens from a disk in any browser.

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** `slides`: their markup as React wrote it, which has every name escaped already. */
export function yearHtml(o: { title: string; lang: string; dir: "ltr" | "rtl"; css: string; slides: string }): string {
  return `<!doctype html>
<html lang="${escapeHtml(o.lang)}" dir="${o.dir}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(o.title)}</title>
<style>${o.css.replace(/<\//g, "<\\/")}</style>
</head>
<body class="yr-page">
<main>${o.slides}</main>
</body>
</html>
`;
}
