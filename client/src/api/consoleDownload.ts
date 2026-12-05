// "Download to PS5": the console's helper downloads a link itself, straight into a console
// folder (engine `POST /api/ps5/fs/download-url`, a job followed like any other). Called over
// the engine's HTTP API directly, like lib/linkDownload.ts, so the desktop app and the browser
// build both reach it.
//
// HTTPS is checked on the PS5 (Mozilla's root certificates); `insecureTls` turns the check off
// for a server the user trusts. The helper tries again when a connection drops and continues a
// stopped download when it is started again with the same link and name.

import { getEngineUrl } from "../state/engine";
import { fetchStart } from "../lib/startRequestTimeout";

export type LinkScheme = "http" | "https";

/** The scheme of a link the console can download, or null when it cannot: only http:// and
 *  https://, with a host, no #fragment, no user name, no spaces. */
export function consoleLinkScheme(raw: string): LinkScheme | null {
  const url = raw.trim();
  if (!url || /[\s#\\]/.test(url)) return null;
  const m = /^(https?):\/\/([^/?]+)/i.exec(url);
  if (!m) return null;
  const authority = m[2];
  if (authority.includes("@") || authority.startsWith("[")) return null;
  const host = authority.replace(/:\d{1,5}$/, "");
  if (!/^[A-Za-z0-9._-]+$/.test(host)) return null;
  return m[1].toLowerCase() as LinkScheme;
}

/** The file name a link suggests: its last path part, percent-decoded. "" when it has none. */
export function nameFromLink(raw: string): string {
  const path = raw.trim().split(/[?#]/)[0].replace(/^[a-z]+:\/\/[^/]*/i, "");
  const last = path.split("/").pop() ?? "";
  let name = last;
  try {
    name = decodeURIComponent(last);
  } catch {
    /* a stray % stays as it is */
  }
  return name.replace(/[/\\:*?"<>|\p{Cc}]/gu, "").replace(/^\.+/, "").trim();
}

export interface ConsoleDownloadArgs {
  addr: string;
  url: string;
  destDir: string;
  fileName?: string | null;
  overwrite?: boolean;
  /** Do not check the HTTPS certificate (a server the user trusts). */
  insecureTls?: boolean;
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** Starts the download on the console. Resolves with the engine job id. */
export async function startConsoleDownload(
  args: ConsoleDownloadArgs,
  fetchImpl: Fetch = (i, init) => fetch(i, init),
): Promise<string> {
  const res = await fetchStart(
    "the download",
    `${getEngineUrl()}/api/ps5/fs/download-url`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        addr: args.addr,
        url: args.url.trim(),
        dest_dir: args.destDir,
        file_name: args.fileName?.trim() || null,
        overwrite: args.overwrite ?? false,
        insecure_tls: args.insecureTls ?? false,
      }),
    },
    fetchImpl,
  );
  const text = await res.text().catch(() => "");
  let body: Record<string, unknown> = {};
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    /* not JSON: the status explains it below */
  }
  if (res.ok && typeof body.job_id === "string" && body.job_id) return body.job_id;
  const err = typeof body.error === "string" ? body.error : "";
  throw new Error(err || text.trim() || `engine HTTP ${res.status}`);
}
