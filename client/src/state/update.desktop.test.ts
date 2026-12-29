import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

import type { UpdateCheck, UpdateDownload } from "../api/ps5";
import { installStorage } from "../test-utils/storage";

vi.mock("../api/ps5", () => ({
  UPDATE_DOWNLOAD_PROGRESS_EVENT: "update-download-progress",
  updateCheck: vi.fn(),
  updateDownload: vi.fn(),
  updateDownloadCancel: vi.fn(async () => true),
  updateInstall: vi.fn(),
  updateInstallOnQuit: vi.fn(async () => true),
  updateLastInstall: vi.fn(async () => null),
  updateWaitForInstall: vi.fn(async () => "keep-running"),
  updateForgetFailure: vi.fn(async () => {}),
  updateOldDownloads: vi.fn(async () => ({ count: 0, bytes: 0 })),
  updateRemoveOldDownloads: vi.fn(async () => 0),
}));

vi.mock("./notifications", () => ({ pushNotification: vi.fn() }));

const result = (latest: string): UpdateCheck => ({
  available: true,
  current_version: "10.1.0",
  latest_version: latest,
  notes: "",
  pub_date: "",
  download_url: `https://github.com/x/PS5Upload-${latest}-linux-x64.deb`,
  download_filename: `PS5Upload-${latest}-linux-x64.deb`,
  sha256: "a".repeat(64),
});

const download = (extra: Partial<UpdateDownload> = {}): UpdateDownload => ({
  path: "/home/me/Downloads/PS5Upload-10.2.0-linux-x64.deb",
  bytes: 1,
  can_install: true,
  install_command: "sudo apt install '/home/me/Downloads/PS5Upload-10.2.0-linux-x64.deb'",
  ...extra,
});

describe("desktop updates", () => {
  beforeEach(() => {
    installStorage();
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("passes the manifest's checksum to the download", async () => {
    const api = await import("../api/ps5");
    vi.mocked(api.updateDownload).mockResolvedValue(download());
    const { useUpdateStore } = await import("./update");
    useUpdateStore.setState({ phase: { kind: "available", result: result("10.2.0") } });
    await useUpdateStore.getState().download();
    expect(api.updateDownload).toHaveBeenCalledWith(
      "https://github.com/x/PS5Upload-10.2.0-linux-x64.deb",
      "PS5Upload-10.2.0-linux-x64.deb",
      "a".repeat(64),
    );
  });

  it("a cancelled download is back on offer, not a failure", async () => {
    // F8: a download started by mistake could not be stopped.
    const api = await import("../api/ps5");
    vi.mocked(api.updateDownload).mockRejectedValue('{"code":"update_cancelled"}');
    const { useUpdateStore } = await import("./update");
    useUpdateStore.setState({ phase: { kind: "available", result: result("10.2.0") } });
    await useUpdateStore.getState().download();
    expect(useUpdateStore.getState().phase.kind).toBe("available");
    expect(useUpdateStore.getState().downloadProgress).toBeNull();
    await useUpdateStore.getState().cancelDownload();
    expect(api.updateDownloadCancel).toHaveBeenCalled();
  });

  it("a failed download says what happened in words, never the shell's code", async () => {
    const api = await import("../api/ps5");
    vi.mocked(api.updateDownload).mockRejectedValue('{"code":"update_http","status":503}');
    const { useUpdateStore } = await import("./update");
    useUpdateStore.setState({ phase: { kind: "available", result: result("10.2.0") } });
    await useUpdateStore.getState().download();
    const phase = useUpdateStore.getState().phase;
    expect(phase.kind).toBe("download-failed");
    if (phase.kind === "download-failed") {
      expect(phase.message).toContain("503");
      expect(phase.message).not.toContain("update_http");
      expect(phase.message).not.toContain("{");
    }
  });

  it("a skipped version is no longer offered, and is remembered", async () => {
    const { useUpdateStore, updateOffered } = await import("./update");
    useUpdateStore.setState({ phase: { kind: "available", result: result("10.2.0") } });
    expect(updateOffered(useUpdateStore.getState())).toBe(true);
    useUpdateStore.getState().skipVersion();
    expect(updateOffered(useUpdateStore.getState())).toBe(false);
    expect(localStorage.getItem("ps5upload.update.skipped-version")).toBe("10.2.0");
    // A newer release is offered again.
    useUpdateStore.setState({ phase: { kind: "available", result: result("10.3.0") } });
    expect(updateOffered(useUpdateStore.getState())).toBe(true);
    useUpdateStore.getState().unskipVersion();
    expect(localStorage.getItem("ps5upload.update.skipped-version")).toBeNull();
  });

  it("install on quit is on by default and arms only an idle, passwordless, unskipped download", async () => {
    const { useUpdateStore, installOnQuitTarget } = await import("./update");
    const s = useUpdateStore.getState();
    expect(s.installOnQuitEnabled).toBe(true);
    const downloaded = {
      ...s,
      phase: { kind: "downloaded" as const, result: result("10.2.0"), download: download() },
    };
    expect(installOnQuitTarget(downloaded, true)).toBe(download().path);
    // A transfer is running.
    expect(installOnQuitTarget(downloaded, false)).toBeNull();
    // A .deb / .rpm asks for a password: never on quit.
    expect(
      installOnQuitTarget(
        { ...downloaded, phase: { ...downloaded.phase, download: download({ needs_password: true }) } },
        true,
      ),
    ).toBeNull();
    expect(installOnQuitTarget({ ...downloaded, skippedVersion: "10.2.0" }, true)).toBeNull();
    expect(installOnQuitTarget({ ...downloaded, installOnQuitEnabled: false }, true)).toBeNull();
    expect(installOnQuitTarget({ ...downloaded, installing: true }, true)).toBeNull();
  });

  it("a closed password prompt falls back to the command to copy", async () => {
    const api = await import("../api/ps5");
    vi.mocked(api.updateInstall).mockRejectedValue("pkexec-cancelled");
    const { useUpdateStore } = await import("./update");
    useUpdateStore.setState({
      phase: { kind: "downloaded", result: result("10.2.0"), download: download({ needs_password: true }) },
    });
    await useUpdateStore.getState().install();
    const s = useUpdateStore.getState();
    expect(s.installing).toBe(false);
    expect(s.installFallback).toBe("pkexec-cancelled");
    expect(s.phase.kind).toBe("downloaded");
    if (s.phase.kind === "downloaded") {
      expect(s.phase.download.can_install).toBe(false);
      expect(s.phase.download.install_command).toContain("sudo apt install");
    }
  });

  it("two quick Install and restart clicks run the installer once", async () => {
    const api = await import("../api/ps5");
    vi.mocked(api.updateInstall).mockReturnValueOnce(new Promise<void>(() => {}));
    const { useUpdateStore } = await import("./update");
    useUpdateStore.setState({ phase: { kind: "downloaded", result: result("10.2.0"), download: download() } });
    const first = useUpdateStore.getState().install();
    // Clicked again while the first is still on its checks (before `installing` is set).
    await useUpdateStore.getState().install();
    void first;
    await vi.waitFor(() => expect(api.updateInstall).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(api.updateInstall).toHaveBeenCalledTimes(1);
  });

  it("a failed install keeps the download, is not tried again by itself, and Try again retries it", async () => {
    const api = await import("../api/ps5");
    vi.mocked(api.updateInstall).mockRejectedValueOnce("could not move C:\\Apps\\PS5Upload.exe aside");
    const { useUpdateStore, installOnQuitTarget, failedInstall } = await import("./update");
    const zip = download({
      path: "C:\\u\\updates\\PS5Upload-10.2.0-win-x64.zip",
      install_command: undefined,
    });
    useUpdateStore.setState({ phase: { kind: "downloaded", result: result("10.2.0"), download: zip } });
    await useUpdateStore.getState().install();
    expect(api.updateInstall).toHaveBeenCalledWith(zip.path, "10.2.0");
    let s = useUpdateStore.getState();
    // The app stayed open on the old version: the download is still there to retry.
    expect(s.installing).toBe(false);
    expect(s.phase.kind).toBe("downloaded");
    expect(failedInstall(s, "10.2.0")?.message).toContain("aside");
    // Not on quit either, until the person tries again.
    expect(installOnQuitTarget(s, true)).toBeNull();
    // A newer release is a new attempt.
    expect(failedInstall(s, "10.3.0")).toBeNull();

    vi.mocked(api.updateInstall).mockResolvedValueOnce(undefined);
    await useUpdateStore.getState().retryInstall();
    expect(api.updateForgetFailure).toHaveBeenCalled();
    expect(api.updateInstall).toHaveBeenCalledTimes(2);
    s = useUpdateStore.getState();
    expect(s.lastInstall).toBeNull();
  });

  it("opened while the last quit's install still works: waits, says nothing, then the app restarts", async () => {
    const api = await import("../api/ps5");
    const notes = await import("./notifications");
    const pending = { version: "10.2.0", installed: false, message: "", new: false, pending: true };
    vi.mocked(api.updateLastInstall).mockResolvedValue(pending);
    let finish: (v: "relaunch") => void = () => {};
    vi.mocked(api.updateWaitForInstall).mockReturnValue(new Promise((r) => (finish = r)));
    const { useUpdateStore, failedInstall } = await import("./update");
    const loading = useUpdateStore.getState().loadInstallStatus();
    await new Promise((r) => setTimeout(r, 0));
    // While it waits: the card, and no failure anywhere.
    expect(useUpdateStore.getState().finishingUpdate).toBe(true);
    expect(useUpdateStore.getState().lastInstall).toBeNull();
    expect(failedInstall(useUpdateStore.getState(), "10.2.0")).toBeNull();
    finish("relaunch");
    await loading;
    // The app is quitting into the new version: the card stays, nothing was reported.
    expect(useUpdateStore.getState().finishingUpdate).toBe(true);
    expect(useUpdateStore.getState().lastInstall).toBeNull();
    expect(notes.pushNotification).not.toHaveBeenCalled();
    expect(api.updateLastInstall).toHaveBeenCalledTimes(1);
  });

  it("an install that ended while the app waited is judged then: a real failure is said once", async () => {
    const api = await import("../api/ps5");
    const notes = await import("./notifications");
    vi.mocked(api.updateLastInstall)
      .mockResolvedValueOnce({ version: "10.2.0", installed: false, message: "", new: false, pending: true })
      .mockResolvedValueOnce({ version: "10.2.0", installed: false, message: "could not open the .dmg", new: true });
    vi.mocked(api.updateWaitForInstall).mockResolvedValue("report");
    const { useUpdateStore, failedInstall } = await import("./update");
    await useUpdateStore.getState().loadInstallStatus();
    const s = useUpdateStore.getState();
    expect(s.finishingUpdate).toBe(false);
    expect(s.lastInstall?.message).toBe("could not open the .dmg");
    expect(failedInstall(s, "10.2.0")).not.toBeNull();
    expect(notes.pushNotification).toHaveBeenCalledTimes(1);
  });

  it("an install still working after the wait is not called a failure", async () => {
    const api = await import("../api/ps5");
    const notes = await import("./notifications");
    vi.mocked(api.updateLastInstall).mockResolvedValue({
      version: "10.2.0",
      installed: false,
      message: "",
      new: false,
      pending: true,
    });
    for (const end of ["keep-running", new Error("no such command")] as const) {
      vi.resetModules();
      const apiNow = await import("../api/ps5");
      vi.mocked(apiNow.updateLastInstall).mockResolvedValue({
        version: "10.2.0",
        installed: false,
        message: "",
        new: false,
        pending: true,
      });
      if (typeof end === "string") vi.mocked(apiNow.updateWaitForInstall).mockResolvedValue(end);
      else vi.mocked(apiNow.updateWaitForInstall).mockRejectedValue(end);
      const { useUpdateStore } = await import("./update");
      await useUpdateStore.getState().loadInstallStatus();
      expect(useUpdateStore.getState().finishingUpdate).toBe(false);
      expect(useUpdateStore.getState().lastInstall).toBeNull();
    }
    expect(notes.pushNotification).not.toHaveBeenCalled();
    void api;
  });

  it("a failed install found at launch is said once and stops the automatic install", async () => {
    const api = await import("../api/ps5");
    const notes = await import("./notifications");
    vi.mocked(api.updateLastInstall).mockResolvedValue({
      version: "10.2.0",
      installed: false,
      message: "could not open the .dmg",
      new: true,
    });
    vi.mocked(api.updateOldDownloads).mockResolvedValue({ count: 3, bytes: 300 });
    localStorage.setItem("ps5upload.update.autoinstall", "1");
    const { useUpdateStore } = await import("./update");
    await useUpdateStore.getState().loadInstallStatus();
    expect(useUpdateStore.getState().oldDownloads).toBe(3);
    expect(notes.pushNotification).toHaveBeenCalledWith(
      "warning",
      expect.any(String),
      expect.objectContaining({ link: "/settings#updates" }),
    );
    // The launch check finds 10.2.0 again: no download, no install, no quit.
    vi.mocked(api.updateCheck).mockResolvedValue(result("10.2.0"));
    await useUpdateStore.getState().checkNow();
    await new Promise((r) => setTimeout(r, 0));
    expect(api.updateDownload).not.toHaveBeenCalled();
    expect(api.updateInstall).not.toHaveBeenCalled();
    expect(useUpdateStore.getState().phase.kind).toBe("available");
  });

  it("a failed automatic check is tried again after a short wait, not a day later", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-11-10T10:00:00Z"));
      const api = await import("../api/ps5");
      vi.mocked(api.updateCheck).mockRejectedValueOnce(new Error("offline"));
      vi.mocked(api.updateCheck).mockResolvedValue({ ...result("10.1.0"), available: false });
      const { useUpdateStore, CHECK_RETRY_MS } = await import("./update");
      await useUpdateStore.getState().ensureChecked();
      expect(useUpdateStore.getState().phase.kind).toBe("error");
      // Straight after: not hammered.
      await useUpdateStore.getState().ensureChecked();
      expect(api.updateCheck).toHaveBeenCalledTimes(1);
      vi.setSystemTime(Date.now() + CHECK_RETRY_MS + 1000);
      await useUpdateStore.getState().ensureChecked();
      expect(api.updateCheck).toHaveBeenCalledTimes(2);
      expect(useUpdateStore.getState().phase.kind).toBe("up-to-date");
      // A real answer still stands for the day.
      vi.setSystemTime(Date.now() + CHECK_RETRY_MS + 1000);
      await useUpdateStore.getState().ensureChecked();
      expect(api.updateCheck).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a channel change during a download stops it and never shows that build as downloaded", async () => {
    const api = await import("../api/ps5");
    let finish: (d: UpdateDownload) => void = () => {};
    vi.mocked(api.updateDownload).mockReturnValue(new Promise<UpdateDownload>((r) => (finish = r)));
    vi.mocked(api.updateCheck).mockResolvedValue({ ...result("10.1.0"), available: false });
    const { useUpdateStore } = await import("./update");
    useUpdateStore.setState({ phase: { kind: "available", result: result("10.2.0") } });
    const downloading = useUpdateStore.getState().download();
    await new Promise((r) => setTimeout(r, 0));
    expect(useUpdateStore.getState().phase.kind).toBe("downloading");

    useUpdateStore.getState().setChannel("prerelease");
    expect(api.updateDownloadCancel).toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 0));
    expect(api.updateCheck).toHaveBeenCalledWith("prerelease");
    expect(useUpdateStore.getState().phase.kind).toBe("up-to-date");

    // The old channel's download comes back anyway (the cancel lost the race).
    finish(download());
    await downloading;
    expect(useUpdateStore.getState().phase.kind).toBe("up-to-date");
  });

  it("a check answered after the channel changed is dropped", async () => {
    const api = await import("../api/ps5");
    let answer: (r: UpdateCheck) => void = () => {};
    vi.mocked(api.updateCheck).mockReturnValueOnce(new Promise<UpdateCheck>((r) => (answer = r)));
    vi.mocked(api.updateCheck).mockResolvedValue({ ...result("10.1.0"), available: false });
    const { useUpdateStore } = await import("./update");
    const stable = useUpdateStore.getState().checkNow();
    useUpdateStore.getState().setChannel("prerelease");
    await new Promise((r) => setTimeout(r, 0));
    answer(result("10.2.0"));
    await stable;
    expect(useUpdateStore.getState().phase.kind).toBe("up-to-date");
  });

  it("checking again with the update already downloaded keeps the download", async () => {
    const api = await import("../api/ps5");
    vi.mocked(api.updateCheck).mockResolvedValueOnce(result("10.2.0"));
    const { useUpdateStore } = await import("./update");
    const have = { kind: "downloaded" as const, result: result("10.2.0"), download: download() };
    useUpdateStore.setState({ phase: have });
    await useUpdateStore.getState().checkNow();
    expect(useUpdateStore.getState().phase).toEqual(have);
    expect(api.updateDownload).not.toHaveBeenCalled();
    // A newer release than the one in hand is offered as usual.
    vi.mocked(api.updateCheck).mockResolvedValueOnce(result("10.3.0"));
    useUpdateStore.setState({ autoCheckEnabled: false });
    await useUpdateStore.getState().checkNow();
    const phase = useUpdateStore.getState().phase;
    expect(phase.kind).toBe("available");
    if (phase.kind === "available") expect(phase.result.latest_version).toBe("10.3.0");
  });

  it("a check that fails or says up to date leaves a downloaded update in place, also while it runs", async () => {
    const api = await import("../api/ps5");
    const { useUpdateStore } = await import("./update");
    const have = { kind: "downloaded" as const, result: result("10.2.0"), download: download() };
    useUpdateStore.setState({ phase: have });
    let answer: (e: Error) => void = () => {};
    vi.mocked(api.updateCheck).mockImplementationOnce(
      () => new Promise((_, reject) => (answer = reject)),
    );
    const check = useUpdateStore.getState().checkNow();
    // Still "downloaded" during the check, so quitting now still installs it.
    expect(useUpdateStore.getState().phase).toBe(have);
    answer(new Error("offline"));
    await check;
    expect(useUpdateStore.getState().phase).toBe(have);
    vi.mocked(api.updateCheck).mockResolvedValueOnce({ ...result("10.1.0"), available: false });
    await useUpdateStore.getState().checkNow();
    expect(useUpdateStore.getState().phase).toBe(have);
  });

  it("removing old downloads asks the app and counts again", async () => {
    const api = await import("../api/ps5");
    vi.mocked(api.updateRemoveOldDownloads).mockResolvedValue(2);
    vi.mocked(api.updateOldDownloads).mockResolvedValue({ count: 0, bytes: 0 });
    const { useUpdateStore } = await import("./update");
    useUpdateStore.setState({ oldDownloads: 2 });
    await useUpdateStore.getState().removeOldDownloads();
    expect(api.updateRemoveOldDownloads).toHaveBeenCalled();
    expect(useUpdateStore.getState().oldDownloads).toBe(0);
  });
});
