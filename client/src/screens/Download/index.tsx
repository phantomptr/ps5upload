import { useEffect, useState } from "react";
import { Download, FolderOpen, Link2 } from "lucide-react";

import { findPageLinks, startLinkDownload, type PageLink } from "../../api/links";
import { jobCancel, jobStatus } from "../../api/ps5";
import {
  Button,
  Card,
  ConnectionGate,
  ConsoleChip,
  Input,
  Modal,
  PageHeader,
  ProgressBar,
} from "../../components";
import { consoleAddr, hostOf, transferAddr } from "../../lib/addr";
import { suggestedFileName as suggestedName } from "../../lib/linkFileName";
import { formatBytes } from "../../lib/format";
import { useConnectionStore } from "../../state/connection";
import { useTr } from "../../state/lang";
import { stopWatchedJob, useWatchedJobStore, watchJob, watchedJob } from "../../state/watchedJobs";
import { ConsoleFolderBrowser } from "../FileSystem/ConsoleFolderBrowser";

const watchDeps = {
  jobStatus,
  jobCancel,
  sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
};

function parseLink(value: string): URL | null {
  if (!/^https?:\/\//.test(value) || value.includes("#")) return null;
  try {
    const url = new URL(value);
    return url.username || url.password ? null : url;
  } catch {
    return null;
  }
}

/** The PS5 helper's refusal of a link that opened a web page instead of a file. */
const WEB_PAGE_REFUSAL = "The link opened a web page, not a file.";

type PageLinksState =
  | { forUrl: string; state: "loading" }
  | { forUrl: string; state: "ready"; links: PageLink[] }
  | { forUrl: string; state: "error"; error: string };

function DownloadForm({ host }: { host: string }) {
  const tr = useTr();
  const [link, setLink] = useState("");
  const [name, setName] = useState<string | null>(null);
  const [dir, setDir] = useState("/data");
  const [showLinkError, setShowLinkError] = useState(false);
  const [browseDir, setBrowseDir] = useState<string | null>(null);
  const [browseError, setBrowseError] = useState<string | null>(null);
  const [pageLinks, setPageLinks] = useState<PageLinksState | null>(null);
  // A picked link with no file name in it: the user names the file, then presses Download.
  const [askName, setAskName] = useState(false);

  const url = parseLink(link.trim());
  const fileName = (name ?? suggestedName(url)).trim();
  const destDir = dir.trim().replace(/\/+$/, "");
  const jobKey = `direct-linkdl:${hostOf(host)}:${url?.href ?? ""}`;
  const job = useWatchedJobStore((s) => watchedJob(s, jobKey));
  const running = job?.phase === "running";
  const downloading = tr("linkdl.running", undefined, "Downloading to the PS5…");
  // The PS5 tried the link first and found a web page: only then is the page read for links.
  const openedPage = job?.phase === "failed" && !!job.error?.includes(WEB_PAGE_REFUSAL);
  const pageUrl = openedPage ? url?.href : undefined;
  const shownLinks = pageLinks && pageLinks.forUrl === pageUrl ? pageLinks : null;

  useEffect(() => {
    if (!pageUrl) return;
    let current = true;
    setPageLinks({ forUrl: pageUrl, state: "loading" });
    findPageLinks(pageUrl)
      .then((found) => {
        if (current) setPageLinks({ forUrl: pageUrl, state: "ready", links: found.links });
      })
      .catch((e: unknown) => {
        if (current) setPageLinks({ forUrl: pageUrl, state: "error", error: e instanceof Error ? e.message : String(e) });
      });
    return () => {
      current = false;
    };
  }, [pageUrl]);

  /** Starts a direct download of the typed link, or of a link the user picked on its page. */
  function startDownload(picked?: PageLink) {
    const target = picked ? parseLink(picked.url) : url;
    if (!target) {
      setShowLinkError(true);
      return;
    }
    const targetName = picked ? (picked.file_name ?? suggestedName(target)).trim() : fileName;
    if (picked) {
      setLink(target.href);
      setName(picked.file_name);
    }
    if (!targetName) {
      setAskName(true);
      requestAnimationFrame(() => document.getElementById("download-file-name")?.focus());
      return;
    }
    if (!destDir.startsWith("/") || running) return;
    setAskName(false);
    const addr = consoleAddr(host);
    void watchJob(
      {
        key: `direct-linkdl:${hostOf(host)}:${target.href}`,
        kind: "download", origin: "download", label: targetName, host, detail: destDir,
      },
      () => startLinkDownload({
        url: target.href, destDir, addr, fileName: targetName,
        direct: true, unpack: false,
      }),
      watchDeps,
    );
  }

  return (
    <Card>
      <form className="grid gap-4" noValidate onSubmit={(event) => {
        event.preventDefault();
        startDownload();
      }}>
        <Input
          label={tr("fs_link_field", undefined, "Link")}
          type="url"
          inputMode="url"
          placeholder="https://"
          spellCheck={false}
          leftIcon={<Link2 size={16} />}
          value={link}
          onChange={(event) => {
            setLink(event.currentTarget.value);
            setAskName(false);
          }}
          disabled={running}
          error={showLinkError && !url
            ? tr("linkdl.direct_invalid", undefined, "Enter a valid HTTP or HTTPS download link.")
            : undefined}
        />
        <div className="grid gap-3 sm:grid-cols-2">
          <Input
            id="download-file-name"
            label={tr("linkdl.name", undefined, "File name")}
            value={name ?? suggestedName(url)}
            onChange={(event) => setName(event.currentTarget.value)}
            spellCheck={false}
            disabled={running}
            error={askName && !fileName
              ? tr("linkdl.page_links_name", undefined, "This link has no file name. Enter one, then press Download to the PS5.")
              : undefined}
          />
          <div className="flex items-end gap-2">
            <div className="min-w-0 flex-1">
              <Input
                label={tr("linkdl.folder", undefined, "Folder on the PS5")}
                value={dir}
                onChange={(event) => setDir(event.currentTarget.value)}
                spellCheck={false}
                disabled={running}
              />
            </div>
            <Button
              size="md"
              disabled={running}
              leftIcon={<FolderOpen size={15} />}
              onClick={() => {
                setBrowseError(null);
                setBrowseDir(destDir.startsWith("/") ? destDir : "/data");
              }}
            >
              {tr("conn_browse", undefined, "Browse")}
            </Button>
          </div>
        </div>

        {job?.phase === "running" && (
          <div className="grid gap-2">
            <ProgressBar label={downloading} value={job.total > 0 ? job.sent / job.total : undefined} />
            <p role="status" className="text-sm text-[var(--color-muted)]">
              {job.total > 0
                ? tr("linkdl.progress", { sent: formatBytes(job.sent), total: formatBytes(job.total) },
                    "Downloading to the PS5: {sent} of {total}")
                : job.sent > 0
                  ? tr("linkdl.direct_progress", { sent: formatBytes(job.sent) }, "Downloaded {sent}")
                  : downloading}
            </p>
          </div>
        )}
        {job?.phase === "done" && job.dest && (
          <p role="status" className="break-words text-sm text-[var(--color-good)]">
            {tr("linkdl.done", { path: job.dest }, "Saved on the PS5 at {path}")}
          </p>
        )}
        {job?.phase === "failed" && !openedPage && (
          <p role="alert" className="break-words text-sm text-[var(--color-bad)]">{job.error}</p>
        )}
        {openedPage && (
          <section aria-labelledby="page-links-title" className="grid gap-2 rounded-md border border-[var(--color-border)] p-3">
            <h3 id="page-links-title" className="text-sm font-semibold">
              {tr("linkdl.page_links_title", undefined, "Links found on this page")}
            </h3>
            {(!shownLinks || shownLinks.state === "loading") && (
              <p role="status" className="text-sm text-[var(--color-muted)]">
                {tr("linkdl.page_links_loading", undefined, "Looking for download links on the page…")}
              </p>
            )}
            {shownLinks?.state === "error" && (
              <p role="alert" className="break-words text-sm text-[var(--color-bad)]">
                {tr("linkdl.page_links_failed", { error: shownLinks.error }, "Could not look for download links: {error}")}
              </p>
            )}
            {shownLinks?.state === "ready" && shownLinks.links.length === 0 && (
              <p role="alert" className="break-words text-sm text-[var(--color-bad)]">
                {tr("linkdl.page_links_none", undefined,
                  "This page has no download link the app can use. It may need a click, a wait or a captcha. Open it in your browser and paste the final link.")}
              </p>
            )}
            {shownLinks?.state === "ready" && shownLinks.links.length > 0 && (
              <>
                <p className="text-sm text-[var(--color-muted)]">
                  {tr("linkdl.page_links_help", undefined,
                    "This link opened a web page. Choose the file to download: nothing is downloaded until you pick one.")}
                </p>
                <ul className="grid gap-2">
                  {shownLinks.links.map((found) => (
                    <li key={found.url} className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0">
                        <p className="break-words text-sm font-medium">{found.file_name ?? found.label}</p>
                        <p className="break-all text-xs text-[var(--color-muted)]">
                          {found.url.startsWith("http://") ? `http://${found.host}` : found.host}
                          {found.other_site && (
                            <span className="ms-2 rounded bg-[var(--color-surface-2)] px-1 text-[var(--color-warn)]">
                              {tr("linkdl.page_links_other_site", undefined, "Other site")}
                            </span>
                          )}
                        </p>
                        {found.file_name && found.label && found.label !== found.file_name && (
                          <p className="break-words text-xs text-[var(--color-muted)]">{found.label}</p>
                        )}
                      </div>
                      <Button
                        variant="secondary"
                        size="md"
                        aria-label={`${tr("linkdl.page_links_pick", undefined, "Download this")}: ${found.file_name ?? found.label}`}
                        onClick={() => startDownload(found)}
                      >
                        {tr("linkdl.page_links_pick", undefined, "Download this")}
                      </Button>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </section>
        )}

        <div className="flex justify-end border-t border-[var(--color-border)] pt-4">
          {running ? (
            <Button variant="secondary" size="md" disabled={job.stopRequested} onClick={() => stopWatchedJob(jobKey, watchDeps)}>
              {tr("linkdl.cancel", undefined, "Cancel")}
            </Button>
          ) : (
            <Button
              type="submit"
              variant="primary"
              size="md"
              leftIcon={<Download size={16} />}
              disabled={!link.trim() || (!!url && !fileName) || !destDir.startsWith("/")}
            >
              {tr("linkdl.start", undefined, "Download to the PS5")}
            </Button>
          )}
        </div>
      </form>

      {browseDir !== null && (
        <Modal
          open
          onClose={() => setBrowseDir(null)}
          title={tr("linkdl.folder", undefined, "Folder on the PS5")}
          footer={
            <Button variant="primary" disabled={browseDir === "/" || !!browseError} onClick={() => {
              setDir(browseDir);
              setBrowseDir(null);
            }}>
              {tr("picker_choose_folder", undefined, "Choose a folder")}
            </Button>
          }
        >
          <ConsoleFolderBrowser
            open
            host={host}
            addr={transferAddr(host)}
            dest={browseDir}
            onDest={setBrowseDir}
            onListError={setBrowseError}
          />
          {browseError && <p role="alert" className="mt-2 text-xs text-[var(--color-bad)]">{browseError}</p>}
        </Modal>
      )}
    </Card>
  );
}

export default function DownloadScreen() {
  const tr = useTr();
  const host = useConnectionStore((s) => s.host);
  return (
    <div className="app-page">
      <PageHeader
        icon={Download}
        title={tr("download", undefined, "Download")}
        description={tr("linkdl.direct_help", undefined, "The PS5 fetches the link from its own network and saves the file in this folder.")}
        right={<ConsoleChip addr={host} />}
      />
      <ConnectionGate require="payload">
        {host && <DownloadForm key={host} host={host} />}
      </ConnectionGate>
    </div>
  );
}
