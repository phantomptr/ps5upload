import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../state/lang", () => ({
  useTr:
    () =>
    (key: string, vars?: Record<string, string | number>, fallback?: string) => {
      let s = fallback ?? key;
      for (const [k, v] of Object.entries(vars ?? {})) s = s.replace(`{${k}}`, String(v));
      return s;
    },
}));

// A server render reads a store's initial state, so the job the screen shows comes from here.
const jobs: Record<string, unknown> = {};
vi.mock("../../state/watchedJobs", async (orig) => ({
  ...(await orig<typeof import("../../state/watchedJobs")>()),
  useWatchedJobStore: (pick: (s: { byKey: Record<string, unknown> }) => unknown) =>
    pick({ byKey: jobs }),
}));

import type { WatchedJob } from "../../state/watchedJobs";
import { ConsoleDownload } from "./ConsoleDownload";

const putJob = (url: string, job: Partial<WatchedJob>) => {
  jobs[`condl:192.168.0.5:/data/dl:${url}`] = {
    jobId: "j",
    sent: 0,
    total: 0,
    dest: null,
    error: null,
    stopRequested: false,
    startedAtMs: 0,
    ...job,
  };
};

const render = (url: string) =>
  renderToStaticMarkup(
    <ConsoleDownload
      host="192.168.0.5"
      dir="/data/dl"
      initialUrl={url}
      onSaved={() => {}}
      onClose={() => {}}
    />,
  );

/** Whether the start button is disabled. */
const startDisabled = (html: string) =>
  / disabled=""/.test(/<button[^>]*data-testid="condl-start"[^>]*>/.exec(html)?.[0] ?? "");

describe("ConsoleDownload", () => {
  it("an http link can start at once, named from the link, with no warning", () => {
    const html = render("http://files.test/a/game.pkg");
    expect(html).toContain('value="game.pkg"');
    expect(html).toContain("It is saved in /data/dl.");
    expect(html).not.toContain('data-testid="condl-https"');
    expect(html).toContain('data-testid="condl-resume-note"');
    expect(startDisabled(html)).toBe(false);
  });

  it("an https link is checked on the PS5 and can start at once; the check can be turned off", () => {
    const html = render("https://files.test/a.bin");
    expect(html).toContain('data-testid="condl-https"');
    expect(html).toContain("checks the server");
    expect(html).toContain("only for a server you trust");
    expect(startDisabled(html)).toBe(false);
  });

  it("a link the console cannot use says so and cannot start", () => {
    const html = render("ftp://files.test/a.bin");
    expect(html).toContain('data-testid="condl-invalid"');
    expect(startDisabled(html)).toBe(true);
  });

  it("shows a running download's progress and a cancel", () => {
    const url = "http://files.test/b.bin";
    putJob(url, { phase: "running", sent: 512 * 1024, total: 1024 * 1024 });
    const html = render(url);
    expect(html).toContain('data-testid="condl-progress"');
    expect(html).toContain("(50%)");
    expect(html).toContain('data-testid="condl-cancel"');
    expect(html).not.toContain('data-testid="condl-start"');
  });

  it("shows the console's error", () => {
    const url = "http://files.test/c.bin";
    putJob(url, { phase: "failed", error: "files.test answered HTTP 404 (not found)" });
    expect(render(url)).toContain("answered HTTP 404 (not found)");
  });

  it("says where a finished download landed", () => {
    const url = "http://files.test/d.bin";
    putJob(url, { phase: "done", sent: 9, total: 9, dest: "/data/dl/d.bin" });
    const html = render(url);
    expect(html).toContain("Saved on the PS5 at /data/dl/d.bin");
    expect(html).not.toContain('data-testid="condl-start"');
  });
});
