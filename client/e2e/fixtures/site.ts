import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const SITE_DIR = fileURLToPath(new URL("../../../site/", import.meta.url));

/** The website as GitHub Pages serves it (a folder's index.html; a folder without its slash is
 *  sent to it), on this computer. `hub`: what the pages' hub.json names. */
export async function serveSite(hub: () => string): Promise<{ server: Server; origin: string }> {
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    if (/^\/(join|play|rooms)\/hub\.json$/.test(u.pathname)) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ hub: hub() }));
      return;
    }
    let p = normalize(join(SITE_DIR, decodeURIComponent(u.pathname)));
    if (!p.startsWith(SITE_DIR)) {
      res.writeHead(403);
      res.end();
      return;
    }
    if (existsSync(p) && statSync(p).isDirectory()) {
      if (!u.pathname.endsWith("/")) {
        res.writeHead(301, { location: `${u.pathname}/${u.search}` });
        res.end();
        return;
      }
      p = join(p, "index.html");
    }
    if (!existsSync(p)) {
      res.writeHead(404);
      res.end();
      return;
    }
    const type =
      { ".html": "text/html; charset=utf-8", ".json": "application/json", ".png": "image/png", ".webmanifest": "application/manifest+json" }[extname(p)] ??
      "application/octet-stream";
    res.writeHead(200, { "content-type": type });
    res.end(readFileSync(p));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}
