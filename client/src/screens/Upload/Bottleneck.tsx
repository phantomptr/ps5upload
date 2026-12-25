import { ArrowLeftRight, Cable, Laptop, Loader2, Network } from "lucide-react";

import { useTr } from "../../state/lang";
import { formatBytes } from "../../lib/format";
import { formatEtaSeconds } from "../../lib/uploadEta";
import { useRateEta } from "../../lib/useRateEta";
import type { BottleneckCause, JobLive } from "../../lib/jobLive";
import { formatNumber } from "../../lib/formatDate";
import { linkShort } from "../../lib/linkSpeed";

/** Catalog key and English fallback for each cause (written out so the i18n scripts see them). */
const CAUSE: Record<BottleneckCause, { key: string; text: string }> = {
  network: { key: "bottleneck_network", text: "network" },
  source: { key: "bottleneck_source_v2", text: "reading the source" },
  disk: { key: "bottleneck_disk", text: "console disk" },
  workers: { key: "bottleneck_workers", text: "console workers" },
  memory: { key: "bottleneck_memory", text: "console memory" },
};

/** "Limited by: network", one line. Renders nothing without a cause. */
export function BottleneckLine({ cause }: { cause: BottleneckCause | null }) {
  const tr = useTr();
  if (!cause) return null;
  const name = tr(CAUSE[cause].key, undefined, CAUSE[cause].text);
  return (
    <div className="text-xs text-[var(--color-muted)]" data-testid="bottleneck-line">
      {tr("upload_bottleneck_label", { cause: name }, `Limited by: ${name}`)}
    </div>
  );
}

/** The skipping phase of a 7z/RAR resume: the decoder is reading past data the console
 *  already holds. Without this line the wait looks like a stall. */
export function SkippingLine({ live }: { live: JobLive }) {
  const tr = useTr();
  if (live.listingDoneBytes !== undefined) {
    const done = formatBytes(live.listingDoneBytes);
    const total = formatBytes(live.listingTotalBytes ?? 0);
    return (
      <div
        className="flex items-center gap-1.5 text-xs text-[var(--color-muted)]"
        data-testid="listing-line"
      >
        <Loader2 size={12} className="animate-spin" aria-hidden />
        <span>
          {tr(
            "upload_phase_listing",
            { done, total },
            `A compressed tar has no list of its files, so it is read once to make one before anything is sent: ${done} of ${total}.`,
          )}
        </span>
      </div>
    );
  }
  if (live.measuringBytes !== undefined) {
    const done = formatBytes(live.measuringBytes);
    return (
      <div
        className="flex items-center gap-1.5 text-xs text-[var(--color-warn)]"
        data-testid="measuring-line"
      >
        <Loader2 size={12} className="animate-spin" aria-hidden />
        <span>
          {tr(
            "upload_phase_measuring",
            { done },
            `This RAR doesn't say how big its files are, so it is being read first: ${done} so far. A large one takes a while.`,
          )}
        </span>
      </div>
    );
  }
  if (!live.skipping) return null;
  const done = formatBytes(live.skipDoneBytes);
  const total = formatBytes(live.skipTotalBytes);
  return (
    <div
      className="flex items-center gap-1.5 text-xs text-[var(--color-warn)]"
      data-testid="skipping-line"
    >
      <Loader2 size={12} className="animate-spin" aria-hidden />
      <span>
        {tr(
          "upload_phase_skipping",
          { done, total },
          `Skipping data the console already has: ${done} of ${total}`,
        )}
      </span>
    </div>
  );
}

/** Files are still settling on the console after the job finished. When the engine sends the
 *  counts, says how many are left and, once the settle has a measurable pace, how long. */
export function SettlingLine({ live }: { live: JobLive }) {
  const tr = useTr();
  const total = live.settleTotal ?? 0;
  const left = live.settleLeft ?? 0;
  const { rate, etaSeconds } = useRateEta("settle", Math.max(0, total - left), total, "count");
  if (!live.settling) return null;
  const counted = total > 0;
  return (
    <div
      className="flex flex-wrap items-center gap-x-1.5 text-xs text-[var(--color-warn)]"
      data-testid="settling-line"
    >
      <Loader2 size={12} className="animate-spin" aria-hidden />
      <span>{tr("upload_phase_settling", undefined, "Finishing on the console…")}</span>
      {counted && (
        <span className="font-mono" data-testid="settling-count">
          {tr(
            "upload_phase_settling_count",
            { left: formatNumber(left), total: formatNumber(total) },
            `${formatNumber(left)} of ${formatNumber(total)} files left`,
          )}
          {rate > 0 && ` · ${rate < 10 ? rate.toFixed(1) : Math.round(rate)} ${tr("upload_phase_settling_rate", undefined, "files/s")}`}
          {etaSeconds !== null &&
            ` · ${tr("upload_phase_settling_eta", { time: formatEtaSeconds(etaSeconds) }, `about ${formatEtaSeconds(etaSeconds)} left`)}`}
        </span>
      )}
    </div>
  );
}

/** Every byte is on the console and it is reading the last large files back from its drive to
 *  check them (#783). A helper that says how much it has left (#873) gets "X of Y" and, once the
 *  pace is known, the time left: on a large game this takes minutes. */
export function VerifyingLine({ live }: { live: JobLive }) {
  const tr = useTr();
  const total = live.verifyTotal ?? 0;
  const checked = Math.max(0, total - (live.verifyLeft ?? 0));
  const { etaSeconds } = useRateEta("verify", checked, total, "count");
  if (!live.verifying || live.settling) return null;
  if (total <= 0) {
    return (
      <div
        className="flex flex-wrap items-center gap-x-1.5 text-xs text-[var(--color-muted)]"
        data-testid="verifying-line"
      >
        <Loader2 size={12} className="animate-spin" aria-hidden />
        <span>{tr("upload_phase_verifying", undefined, "Verifying on the PS5…")}</span>
      </div>
    );
  }
  const done = formatBytes(checked);
  const all = formatBytes(total);
  return (
    <div
      className="flex flex-wrap items-center gap-x-1.5 text-xs text-[var(--color-muted)]"
      data-testid="verifying-line"
    >
      <Loader2 size={12} className="animate-spin" aria-hidden />
      <span data-testid="verifying-count">
        {tr(
          "upload_phase_verifying_count",
          { done, total: all },
          `Checking on the PS5: ${done} of ${all}`,
        )}
        {etaSeconds !== null &&
          ` · ${tr("upload_phase_settling_eta", { time: formatEtaSeconds(etaSeconds) }, `about ${formatEtaSeconds(etaSeconds)} left`)}`}
      </span>
    </div>
  );
}

/** The console has every byte and has confirmed nothing new for a minute or more (#873): it is
 *  busy without saying so (checking a large file takes a while), or stuck. The row otherwise
 *  only says "Finalizing", whichever it is. */
export function QuietLine({ live }: { live: JobLive }) {
  const tr = useTr();
  if (!live.quietMs) return null;
  const time = formatEtaSeconds(Math.floor(live.quietMs / 1000));
  return (
    <div className="text-xs text-[var(--color-warn)]" data-testid="console-quiet-line">
      {tr("upload_console_quiet", { time }, `The PS5 has reported no progress for ${time}.`)}
    </div>
  );
}

/** A finished upload whose files the console has not confirmed saved (the engine's commit_ack warning):
 *  a warning in the result, never a clean success. */
export function UnsettledLine({ live }: { live: JobLive | undefined }) {
  const tr = useTr();
  if (!live?.unsettled) return null;
  return (
    <div
      className="mt-1 rounded-[var(--radius-card)] border border-[color-mix(in_srgb,var(--color-warn)_40%,transparent)] bg-[var(--color-surface)] p-2 text-xs text-[var(--color-warn)]"
      data-testid="unsettled-warning"
      role="alert"
    >
      ⚠{" "}
      {tr(
        "upload_warn_unsettled",
        undefined,
        "Every byte reached the console, but it has not confirmed saving all files yet. They finish on their own; if the console loses power first, send the folder again.",
      )}
    </div>
  );
}

/** Data that was damaged between this computer and the PS5, and sent again: how much, and what to
 *  check. While the upload runs and in its result. */
export function DamagedLine({ live }: { live: JobLive | undefined }) {
  const tr = useTr();
  if (!live?.damagedBlocks && !live?.filesRestarted) return null;
  const size = formatBytes((live.damagedBlocks ?? 0) * 1024 * 1024);
  return (
    <div className="mt-1 text-xs text-[var(--color-warn)]" data-testid="damaged-line" role="status">
      {live.filesRestarted
        ? tr(
            "upload_damaged_file",
            undefined,
            "A file arrived different from the one on this computer and was sent again from the start. Check the network cable or Wi-Fi, and this computer's memory.",
          )
        : tr(
            "upload_damaged_blocks",
            { size },
            "Damaged on the way and sent again: {size}. If this keeps growing, check the network cable or Wi-Fi, and this computer's memory.",
          )}
    </div>
  );
}

/** How many changed files are named; the rest are only counted. */
const CHANGED_NAMES = 3;

/** A finished upload some of whose files were written to while they were being sent. */
export function ChangedFilesLine({ live }: { live: JobLive | undefined }) {
  const tr = useTr();
  const count = live?.changedCount ?? 0;
  if (count === 0) return null;
  const names = (live?.changedFiles ?? []).slice(0, CHANGED_NAMES);
  const files = names.join(", ") + (count > names.length ? ` +${count - names.length}` : "");
  return (
    <div className="mt-1 text-xs break-words text-[var(--color-warn)]" data-testid="changed-files" role="alert">
      {tr(
        "transfer_changed_files",
        { count, files },
        "Changed while it was being sent ({count}): {files}. What is on the PS5 may be a mix of old and new. Send it again once nothing is writing to it.",
      )}
    </div>
  );
}

/** Everything a running job's live notes can say, in one block. Renders nothing when the
 *  engine sent no live fields. */
export function JobLiveNotes({ live }: { live: JobLive | undefined }) {
  if (!live) return null;
  return (
    <div className="mb-2 flex flex-col gap-0.5">
      <SkippingLine live={live} />
      <LinkLine live={live} />
      <BottleneckLine cause={live.bottleneck} />
      <SettlingLine live={live} />
      <VerifyingLine live={live} />
      <QuietLine live={live} />
      <DamagedLine live={live} />
    </div>
  );
}

/** A console-to-console copy's route (#433): straight between the consoles, or through
 *  this computer and why. Nothing until the engine knows the route. */
export function RouteLine({ live }: { live: JobLive | undefined }) {
  const tr = useTr();
  if (!live?.route) return null;
  if (live.route === "direct") {
    return (
      <div className="mt-1 flex items-center gap-1.5 text-xs text-[var(--color-muted)]" data-testid="queue-route">
        <ArrowLeftRight size={12} className="shrink-0 text-[var(--color-accent)]" />
        <span>{tr("queue_route_direct", undefined, "Straight between the consoles")}</span>
      </div>
    );
  }
  return (
    <div className="mt-1 flex min-w-0 items-start gap-1.5 text-xs text-[var(--color-muted)]" data-testid="queue-route">
      <Laptop size={12} className="mt-0.5 shrink-0" />
      <span className="min-w-0">
        {tr("queue_route_relay", undefined, "Through this computer")}
        {live.routeReason && (
          <span className="break-words"> · {live.routeReason}</span>
        )}
      </span>
    </div>
  );
}

/** Which network a transfer to a console with a USB Ethernet adapter takes: the adapter (with its
 *  link speed when known) or the console's own network. Nothing for a console without an adapter. */
export function LinkLine({ live }: { live: JobLive | undefined }) {
  const tr = useTr();
  if (!live?.link) return null;
  if (live.link === "console") {
    return (
      <div className="flex items-center gap-1.5 text-xs text-[var(--color-muted)]" data-testid="queue-link">
        <Network size={12} className="shrink-0" aria-hidden />
        <span>{tr("queue_link_console", undefined, "Via console network")}</span>
      </div>
    );
  }
  const speed = linkShort(live.linkMbps);
  return (
    <div className="flex items-center gap-1.5 text-xs text-[var(--color-muted)]" data-testid="queue-link">
      <Cable size={12} className="shrink-0 text-[var(--color-accent)]" aria-hidden />
      <span>
        {speed
          ? tr("queue_link_usb_speed", { speed }, `Via USB ${speed} adapter`)
          : tr("queue_link_usb", undefined, "Via USB adapter")}
      </span>
    </div>
  );
}
