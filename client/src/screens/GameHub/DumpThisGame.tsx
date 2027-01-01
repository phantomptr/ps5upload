import { useEffect, useMemo, useState } from "react";
import { FolderOpen, HardDriveDownload, Square, X } from "lucide-react";
import { useNavigate } from "react-router";

import { dumpSize, listDumps, type DumpRecord } from "../../api/appDump";
import { collection } from "../../api/collection";
import { listVolumes, type InstalledTitle, type Volume } from "../../api/ps5";
import {
  Badge,
  Button,
  Callout,
  ProgressBar,
  Select,
  Toggle,
} from "../../components";
import { transferAddr } from "../../lib/addr";
import { formatBytes, formatDuration } from "../../lib/format";
import { parsePS5Firmware } from "../../lib/ps5Firmware";
import { pickPath } from "../../lib/pickPath";
import { savingHereText } from "../../lib/savingHere";
import {
  dumpedAgain, dumpErrorKey, dumpKeptIn,
  useAppDumpStore,
  type DumpJob,
} from "../../state/appDump";
import { useConnectionStore } from "../../state/connection";
import { openInFileSystem } from "../../state/fsNavigation";
import { useTr } from "../../state/lang";

/** Dumps go in this folder on the chosen drive, one `<ID>-app` folder each. */
export const DUMP_FOLDER = "ps5upload-dumps";

/** The Drive choice that sends the dump to the computer instead (#1263). */
export const TO_COMPUTER = "@computer";

/** A PS5 game can be dumped to the computer; a PS4 one is read out of its package on the PS5. */
export function canDumpToComputer(titleId: string): boolean {
  return !titleId.toUpperCase().startsWith("CUSA");
}

/** The folder a dump to the computer goes in at first: the first Collection folder on it. */
export function firstLocalRoot(roots: string[]): string {
  return roots.find((r) => r && !r.includes("://")) ?? "";
}

/** 14.x versions with the helper's GPU companion; it closes the title, so computer-direct dumps
 *  (which fetch it afterwards) stay plain there. */
const GPU_DECRYPT_MINOR = [0, 10, 20, 22, 23, 40];

/** Drives a dump can go to: USB and extended storage first, the internal drive last. */
export function dumpDrives(vols: Volume[]): Volume[] {
  const rank = (p: string) =>
    p.startsWith("/mnt/usb")
      ? 0
      : p.startsWith("/mnt/ext")
        ? 1
        : p === "/data"
          ? 2
          : 3;
  return vols
    .filter(
      (v) =>
        (v.path.startsWith("/mnt/usb") ||
          v.path.startsWith("/mnt/ext") ||
          v.path === "/data") &&
        v.total_bytes > 0,
    )
    .sort((a, b) => rank(a.path) - rank(b.path));
}

/** A game can be dumped when it is a game (not a system app). */
export function isDumpable(t: Pick<InstalledTitle, "system">): boolean {
  return !t.system;
}

/** Whether decryption stays a plain copy on this firmware and destination. */
export function decryptUnsupported(fw: string | null, toComputer = false): boolean {
  if (!fw) return false;
  const [maj, min] = fw.split(".").map(Number);
  if (!Number.isFinite(maj)) return false;
  if (maj < 14) return false;
  return maj > 14 || toComputer || !GPU_DECRYPT_MINOR.includes(min || 0);
}

/** Up to 13.60 (and when the firmware isn't known) the helper decrypts while the game runs, which can
 *  freeze the console; from 14.00 it never does it that way. */
export function cpuDecrypts(fw: string | null): boolean {
  return !((Number.parseInt(fw ?? "", 10) || 0) >= 14);
}

/** This console's dumps of this title, oldest first. */
export function useTitleDumpJobs(host: string, titleId: string): DumpJob[] {
  const all = useAppDumpStore((s) => s.jobs);
  return useMemo(
    () => all.filter((j) => j.host === host && j.req.titleId === titleId),
    [all, host, titleId],
  );
}

/** That a dump which was cut off or stopped goes on from what is in `folder`. */
function DumpKept({ folder }: { folder: string }) {
  const tr = useTr();
  return (
    <p className="break-words text-xs" data-testid="dump-kept">
      {tr("dump_kept", { folder }, "What arrived is kept: start the same dump into the same folder again, and it goes on from there. If you don't need it any more, delete {folder}.")}
    </p>
  );
}

/** One dump: its state, progress while it runs, what it made once done, why it stopped. */
export function DumpJobRow({ job }: { job: DumpJob }) {
  const tr = useTr();
  const navigate = useNavigate();
  const cancel = useAppDumpStore((s) => s.cancel);
  const dismiss = useAppDumpStore((s) => s.dismiss);
  const frac = job.total > 0 ? job.done / job.total : null;
  const err = job.error ? dumpErrorKey(job.error) : null;
  const again = useAppDumpStore((s) => dumpedAgain(s.jobs, job));
  const kept = again ? null : (dumpKeptIn(job.error) ?? job.keptOn);
  const live = job.state === "running" || job.state === "waiting";
  return (
    <div
      className="space-y-2 rounded-[var(--radius-card)] border border-[var(--color-border)] p-3"
      data-testid="dump-job"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-sm font-medium">
          {job.name}
        </span>
        {job.req.decrypt && (
          <Badge tone="warn">
            {tr("dump_badge_decrypt", undefined, "Decrypt")}
          </Badge>
        )}
        {job.state === "running" && (
          <Badge tone="accent">
            {tr("dump_running", undefined, "Dumping")}
          </Badge>
        )}
        {job.state === "waiting" && (
          <Badge>{tr("dump_waiting", undefined, "Waiting")}</Badge>
        )}
        {job.state === "done" && (
          <Badge tone="good">{tr("dump_done", undefined, "Done")}</Badge>
        )}
        {job.state === "failed" && (
          <Badge tone="bad">{tr("dump_failed", undefined, "Failed")}</Badge>
        )}
        {job.state === "cancelled" && (
          <Badge>{tr("dump_cancelled", undefined, "Stopped")}</Badge>
        )}
        {live && (
          <Button
            size="sm"
            variant="ghost"
            leftIcon={<Square size={12} />}
            disabled={job.stopping}
            onClick={() => cancel(job.id)}
          >
            {tr("dump_stop", undefined, "Stop")}
          </Button>
        )}
        {job.state === "done" && job.result?.path && !job.req.toComputer && (
          <Button
            size="sm"
            variant="ghost"
            leftIcon={<FolderOpen size={12} />}
            onClick={() => openInFileSystem(navigate, job.result!.path)}
          >
            {tr("dump_open", undefined, "Open in Files")}
          </Button>
        )}
        {!live && (
          <Button
            size="sm"
            variant="ghost"
            aria-label={tr("dump_dismiss", undefined, "Dismiss")}
            title={tr("dump_dismiss", undefined, "Dismiss")}
            onClick={() => dismiss(job.id)}
          >
            <X size={12} aria-hidden />
          </Button>
        )}
      </div>
      {job.state === "running" && (
        <>
          <ProgressBar value={frac} />
          <p className="text-xs text-[var(--color-muted)]">
            {job.copying
              ? tr(
                  "dump_progress",
                  {
                    done: formatBytes(job.done),
                    total: formatBytes(job.total),
                  },
                  `${formatBytes(job.done)} of ${formatBytes(job.total)}`,
                )
              : tr(
                  "dump_starting_game",
                  undefined,
                  "Starting the game so its files can be read…",
                )}
          </p>
          {job.saving && (
            <p className="text-xs text-[var(--color-warn)]" role="status" data-testid="dump-saving">
              {savingHereText(job.saving)}
            </p>
          )}
          {!!job.silentMs && (
            <p className="text-xs text-[var(--color-bad)]" role="status" data-testid="dump-silent">
              {tr(
                "dump_silent",
                { time: formatDuration(job.silentMs / 1000) },
                `Nothing has come from the PS5 for ${formatDuration(job.silentMs / 1000)}. It may be switched off.`,
              )}
            </p>
          )}
        </>
      )}
      {job.state === "done" && job.result && (
        <p className="break-words text-xs text-[var(--color-muted)]">
          {tr(
            "dump_done_line",
            {
              n: job.result.files,
              size: formatBytes(job.result.bytes),
              path: job.result.path,
            },
            `${job.result.files} files, ${formatBytes(job.result.bytes)}, in ${job.result.path}`,
          )}
          {job.req.decrypt &&
            (job.result.decrypt_skipped
              ? " · " +
                tr(
                  "dump_decrypt_skipped",
                  undefined,
                  "Decryption was skipped: this firmware is not supported.",
                )
              : " · " +
                tr(
                  "dump_decrypt_counts",
                  { ok: job.result.decrypted, bad: job.result.decrypt_failed },
                  `${job.result.decrypted} decrypted, ${job.result.decrypt_failed} failed`,
                ))}
        </p>
      )}
      {job.state === "done" && !!job.result?.missing && (
        <p className="break-words text-xs text-[var(--color-warn)]" data-testid="dump-missing">
          {tr(
            "dump_missing_line",
            { n: job.result.missing },
            `Files left out: ${job.result.missing}. Their data isn't on this PS5: parts for the other PS5 model or another language, or a download that hasn't finished. dump-missing.txt names them.`,
          )}
        </p>
      )}
      {err && (
        <p className="break-words text-xs text-[var(--color-bad)]">
          {tr(err.key, undefined, err.fallback)}
          <span className="ms-1 font-mono text-[var(--color-muted)]">
            {job.error}
          </span>
        </p>
      )}
      {!live && kept && <DumpKept folder={kept} />}
    </div>
  );
}

/**
 * How to dump one installed game: the drive, its DLC, and whether to decrypt its executables
 * (with why that is riskier: the helper briefly points a pager the whole kernel uses at its own
 * while it reads each one, and a game reading files right then could freeze the console). A
 * plain copy is the default. Starting puts it in the console's dump queue (state/appDump), whose
 * progress shows in the task list too. Says when this drive already holds a dump of it, and whether
 * starting it again goes on where that one stopped.
 */
export function DumpOptions({
  host,
  titleId,
  name,
  onStarted,
}: {
  host: string;
  titleId: string;
  name: string;
  onStarted?: () => void;
}) {
  const tr = useTr();
  const navigate = useNavigate();
  const add = useAppDumpStore((s) => s.add);
  const kernel = useConnectionStore((s) => s.ps5Kernel);
  const fw = parsePS5Firmware(kernel);
  const [vols, setVols] = useState<Volume[] | null>(null);
  const [drive, setDrive] = useState("");
  const [decrypt, setDecrypt] = useState(false);
  const [fself, setFself] = useState(false);
  const [dlc, setDlc] = useState(true);
  const [existing, setExisting] = useState<DumpRecord | null>(null);
  const [localDir, setLocalDir] = useState("");

  const drives = useMemo(() => dumpDrives(vols ?? []), [vols]);
  const toComputer = drive === TO_COMPUTER;
  const root = drive && !toComputer ? `${drive}/${DUMP_FOLDER}` : "";
  const freeOn = drives.find((d) => d.path === drive);
  const [needs, setNeeds] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    setNeeds(null);
    dumpSize(transferAddr(host), titleId, dlc)
      .then((n) => live && setNeeds(n))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [host, titleId, dlc]);
  const computerOk = canDumpToComputer(titleId);

  // A dump to the computer starts in the first Collection folder there.
  useEffect(() => {
    if (!toComputer || localDir) return;
    let live = true;
    collection
      .settings()
      .then((s) => live && setLocalDir((d) => d || firstLocalRoot(s.roots)))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [toComputer, localDir]);
  const chooseLocal = async () => {
    const p = await pickPath({
      mode: "folder",
      title: tr("dump_computer_choose_title", undefined, "Where should the dump go?"),
    });
    if (p) setLocalDir(p);
  };

  useEffect(() => {
    let live = true;
    listVolumes(transferAddr(host))
      .then((v) => live && setVols(v))
      .catch(() => live && setVols([]));
    return () => {
      live = false;
    };
  }, [host]);
  useEffect(() => {
    if (!drive && drives[0]) setDrive(drives[0].path);
  }, [drive, drives]);
  // A dump of this game already on that drive: the helper refuses to overwrite it, unless it was cut
  // off and can go on.
  useEffect(() => {
    if (!root) return;
    let live = true;
    setExisting(null);
    void listDumps(transferAddr(host), root, titleId).then((d) => {
      if (!live) return;
      const id = titleId.toUpperCase();
      setExisting(
        d.find((r) =>
          (r.folder.split("/").pop() ?? "").toUpperCase().startsWith(id),
        ) ?? null,
      );
    });
    return () => {
      live = false;
    };
  }, [host, root, titleId]);

  const start = () => {
    if (toComputer ? !localDir : !root) return;
    const canDecrypt = decrypt && !decryptUnsupported(fw, toComputer);
    add(host, name || titleId, {
      titleId,
      dest: root,
      decrypt: canDecrypt,
      fself: canDecrypt && fself,
      dlc,
      ...(toComputer ? { toComputer: localDir } : {}),
    });
    onStarted?.();
  };

  return (
    <div className="space-y-3" data-testid="dump-form">
      <Select
        label={tr("dump_drive", undefined, "Drive")}
        value={drive}
        onChange={(e) => setDrive(e.target.value)}
        disabled={drives.length === 0 && !computerOk}
        hint={
          freeOn
            ? tr(
                "dump_drive_free",
                { free: formatBytes(freeOn.free_bytes) },
                `${formatBytes(freeOn.free_bytes)} free`,
              )
            : undefined
        }
        options={[
          ...(drives.length
            ? drives.map((d) => ({ value: d.path, label: d.path }))
            : [
                {
                  value: "",
                  label:
                    vols === null
                      ? "…"
                      : tr("dump_no_drive", undefined, "No drive found"),
                },
              ]),
          ...(computerOk
            ? [
                {
                  value: TO_COMPUTER,
                  label: tr("dump_to_computer", undefined, "This computer"),
                },
              ]
            : []),
        ]}
      />
      {/* One that goes on needs less than the whole: the helper counts what is missing. */}
      {needs !== null && !existing?.goesOn && (
        <p
          data-testid="dump-needs"
          className={`text-xs ${freeOn && freeOn.free_bytes < needs ? "text-[var(--color-warn)]" : "text-[var(--color-muted)]"}`}
        >
          {tr(
            "dump_needs",
            { size: formatBytes(needs) },
            "At least {size}. Games are stored compressed on the PS5, so the dump can be more than twice as big. The exact size is known once the dump has started.",
          )}
        </p>
      )}
      {toComputer ? (
        <div className="space-y-2" data-testid="dump-computer">
          <div className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 flex-1 break-all font-mono text-xs">
              {localDir ||
                tr("dump_computer_no_folder", undefined, "No folder chosen")}
            </span>
            <Button
              size="sm"
              variant="secondary"
              leftIcon={<FolderOpen size={12} />}
              onClick={() => void chooseLocal()}
              data-testid="dump-computer-choose"
            >
              {tr("dump_computer_choose", undefined, "Choose…")}
            </Button>
          </div>
          <p className="break-words text-xs text-[var(--color-muted)]">
            {tr(
              "dump_computer_how",
              undefined,
              "The game's files come straight to this folder; only a few small files are made on the PS5. Its files exist only while it runs, so it is started if it is not running; leave it running until the dump finishes.",
            )}
          </p>
        </div>
      ) : (
        <p className="break-words text-xs text-[var(--color-muted)]">
          {tr(
            "dump_how",
            { folder: root || `…/${DUMP_FOLDER}` },
            `The game's files are copied to ${root || `…/${DUMP_FOLDER}`}. Its files exist only while it runs, so it is started if it is not running; leave it running until the dump finishes.`,
          )}
        </p>
      )}
      {existing && !toComputer && (
        <Callout
          tone="info"
          title={tr(
            "dump_exists_here",
            undefined,
            "This drive already has a dump of this game",
          )}
        >
          {existing.goesOn ? (
            <DumpKept folder={existing.folder} />
          ) : (
            <span className="break-words font-mono text-xs">
              {existing.folder}
            </span>
          )}
          {existing.incomplete && (
            <span className="ms-2">
              <Badge tone="warn">
                {tr("dump_incomplete", undefined, "Incomplete")}
              </Badge>
            </span>
          )}
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="secondary"
              leftIcon={<FolderOpen size={12} />}
              onClick={() => openInFileSystem(navigate, existing.folder)}
            >
              {tr("dump_open", undefined, "Open in Files")}
            </Button>
            {!existing.goesOn && (
              <span className="text-xs text-[var(--color-muted)]">
                {tr(
                  "dump_exists_hint",
                  undefined,
                  "Delete or rename it there to dump again.",
                )}
              </span>
            )}
          </div>
        </Callout>
      )}
      <div className="space-y-2">
        <Toggle
          checked={dlc}
          onChange={setDlc}
          label={tr("dump_dlc", undefined, "Include installed DLC")}
        />
        <Toggle
          checked={decrypt}
          onChange={setDecrypt}
          label={tr(
            "dump_decrypt",
            undefined,
            "Decrypt the game's executables",
          )}
          hint={tr(
            "dump_decrypt_hint",
            undefined,
            "Needed to run the dump as a folder game or to backport it. Off: a plain copy.",
          )}
        />
        {decrypt && (
          <Callout
            tone={cpuDecrypts(fw) ? "warn" : "info"}
            title={
              cpuDecrypts(fw)
                ? tr("dump_decrypt_risk", undefined, "Decrypting can freeze the console")
                : tr("dump_decrypt", undefined, "Decrypt the game's executables")
            }
          >
            {tr(
              "dump_decrypt_risk_body",
              undefined,
              "Up to 13.60, the helper uses the CPU pager and you should stay on the game's start screen. On 14.00, 14.10, 14.20, 14.22, 14.23 and 14.40 it uses the GPU and closes the game first. Other firmware and dumps sent straight to the computer remain plain copies.",
            )}
            {decryptUnsupported(fw, toComputer) && (
              <p className="mt-1 font-medium">
                {decryptUnsupported(fw)
                  ? tr(
                      "dump_decrypt_fw_over",
                      { fw: fw ?? "" },
                      "This PS5 is on {fw}: its dump will be a plain copy.",
                    )
                  : tr(
                      "dump_decrypt_not_to_computer",
                      { fw: fw ?? "" },
                      "On {fw}, a dump sent straight to the computer stays encrypted. To decrypt it, choose a drive on the PS5.",
                    )}
              </p>
            )}
          </Callout>
        )}
        {decrypt && (
          <Toggle
            checked={fself}
            onChange={setFself}
            label={tr(
              "dump_fself",
              undefined,
              "Also make fake-signed copies (for backporting)",
            )}
          />
        )}
      </div>
      <Button
        variant="primary"
        size="sm"
        leftIcon={<HardDriveDownload size={14} />}
        disabled={toComputer ? !localDir : !root || (!!existing && !existing.goesOn)}
        onClick={start}
        data-testid="dump-start"
      >
        {tr("dump_start", undefined, "Dump")}
      </Button>
    </div>
  );
}

/**
 * Dumping, on an installed game's page: its dumps on this console (queued, running, finished),
 * and the options when `open`. Nothing when there is neither.
 */
export function DumpThisGame({
  host,
  title,
  open,
  onStarted,
}: {
  host: string;
  title: InstalledTitle;
  open: boolean;
  onStarted: () => void;
}) {
  const tr = useTr();
  const jobs = useTitleDumpJobs(host, title.titleId);
  if (!open && jobs.length === 0) return null;
  return (
    <section
      className="mt-4 space-y-3 border-t border-[var(--color-border)] pt-4"
      data-testid="game-dump"
      aria-label={tr("dump_this_game", undefined, "Dump this game")}
    >
      {jobs.map((j) => (
        <DumpJobRow key={j.id} job={j} />
      ))}
      {open && (
        <DumpOptions
          host={host}
          titleId={title.titleId}
          name={title.titleName || title.titleId}
          onStarted={onStarted}
        />
      )}
    </section>
  );
}
