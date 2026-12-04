import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { t } from "../strings";
import { TaskRow } from "./TaskRow";
import { INSTALL_LOCK_JOB, installLockJob, type Job } from "./useJobs";

describe("another device's install and job owners on Home (#1073)", () => {
  it("turns /api/jobs's install_lock into a read-only running row", () => {
    const j = installLockJob({ by_name: "Desktop", label: "Installing Astro Bot" })!;
    expect(j.job).toBe(INSTALL_LOCK_JOB);
    expect(j.state).toBe("running");
    expect(j.lock).toBe(true);
    expect(j.device).toBe("Desktop");
    expect(j.name).toBe("Installing Astro Bot");
    expect(installLockJob(null)).toBeNull();
    expect(installLockJob("x")).toBeNull();
    const h = renderToStaticMarkup(<TaskRow job={j} onCancel={vi.fn()} />);
    expect(h).toContain(t("cw_lib_badge_installing"));
    expect(h).toContain("Desktop");
    expect(h).not.toContain('data-action="cancel"');
  });

  it("names the paired device a job came from, else says the PC", () => {
    const job: Job = { job: "a".repeat(32), kind: "upload", state: "running", files_done: 0, files_total: 1, bytes_done: 1, bytes_total: 2, mine: false };
    expect(renderToStaticMarkup(<TaskRow job={{ ...job, device: "Living room PC" }} onCancel={vi.fn()} />)).toContain("Living room PC");
    const plain = renderToStaticMarkup(<TaskRow job={job} onCancel={vi.fn()} />);
    expect(plain).toContain(t("cw_task_from_pc"));
    expect(plain).toContain('data-action="cancel"');
  });

  it("words the helper's English stand-ins for an unnamed device in the page's language", () => {
    const job: Job = { job: "b".repeat(32), kind: "upload", state: "running", files_done: 0, files_total: 1, bytes_done: 1, bytes_total: 2, mine: false };
    // mesh.c shown_name says "A device"; leases.c and the install lock say "Another device"
    for (const raw of ["A device", "Another device"]) {
      const h = renderToStaticMarkup(<TaskRow job={{ ...job, device: raw }} onCancel={vi.fn()} />);
      expect(h).toContain(t("cw_lease_another_device"));
    }
    const lock = installLockJob({ by_name: "Another device", label: "Installing Astro Bot" })!;
    expect(renderToStaticMarkup(<TaskRow job={lock} onCancel={vi.fn()} />)).toContain(t("cw_lease_another_device"));
  });
});
