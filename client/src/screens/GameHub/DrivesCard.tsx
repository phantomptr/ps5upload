import { CircleDot, HardDrive, PackageOpen, ShieldCheck, Trash2 } from "lucide-react";
import { useNavigate } from "react-router";

import type { GameView } from "../../api/games";
import { Button, Card } from "../../components";
import { useConfirm } from "../../components/ConfirmDialog";
import { bestConvertible } from "../../lib/collectionConvert";
import { formatCollectionBytes } from "../../lib/collectionView";
import { duplicateSets, identicalCopies } from "../../lib/extraCopies";
import { isRemotePath } from "../../lib/remotePath";
import { useCollectionStore } from "../../state/collection";
import { useTr } from "../../state/lang";
import { trashCopies } from "../Collection/trashCopies";
import { CopyRow } from "./CopyRow";
import { KeepCopyPicker } from "./KeepCopyPicker";
import { useSmpState } from "./SmpNeeded";
import { firmwareShortfall } from "../../lib/collectionInsights";
import { parsePS5Firmware } from "../../lib/ps5Firmware";
import { useConnectionStore } from "../../state/connection";
import { refreshCopyChecks, startCopyChecks } from "../../state/copyChecks";
import { useEffect, useState } from "react";
import { hostOf } from "../../lib/addr";
import { titleFromConsoleEntry } from "../../lib/pkgInstallState";

/** Every copy of the game on this computer's drives and saved servers. */
export function DrivesCard({
  view,
  connectedHost,
  onSend,
  onChanged,
}: {
  view: GameView | null;
  /** The connected console when its helper answers; "" otherwise. */
  connectedHost: string;
  /** Opens the connected console's send panel with that copy picked. */
  onSend: (path: string) => void;
  /** After copies moved to the Trash. */
  onChanged: () => void;
}) {
  const tr = useTr();
  const navigate = useNavigate();
  const { confirm, dialog } = useConfirm();
  const settings = useCollectionStore((s) => s.settings);
  const canTrash =
    settings?.trash_available !== false || !!settings?.allow_permanent_delete;
  const copies = view?.copies ?? [];
  // What the connected console has of this game, for each package copy's Installed / Older line.
  const onConsole = connectedHost
    ? titleFromConsoleEntry(
        view?.consoles.find((c) => c.host === hostOf(connectedHost)),
        copies.filter((l) => l.pkg?.kind === "dlc").map((l) => ({ content_id: l.pkg?.content_id })),
      )
    : null;
  // A package row's button depends on whether Kraken Mount runs there: read it once.
  useSmpState(connectedHost && copies.some((l) => l.type === "pkg") ? connectedHost : "");
  const trash = (paths: string[]) =>
    void trashCopies(paths, confirm, tr).then(onChanged);
  // Duplicate cleanup (#1096): each release with more than one copy on this computer. Only copies
  // known to be the same bytes are cleaned up in one press; otherwise the user picks the one to keep.
  const sets = duplicateSets({
    locations: copies.filter((l) => !isRemotePath(l.absolute_path)),
  });
  const identical = sets.length > 0 && sets.every((s) => identicalCopies(s));
  const extra = sets.flatMap((s) => s.slice(1));
  const extraBytes = extra.reduce((n, l) => n + l.size_bytes, 0);
  const [picking, setPicking] = useState(false);
  // The copy Convert opens with: a folder before an image, archive or base package.
  const convertible = bestConvertible(copies);
  // Against the connected console's firmware: a game that asks for newer one may not start.
  const kernel = useConnectionStore((s) => s.ps5Kernel);
  const consoleFw = connectedHost ? parsePS5Firmware(kernel) : null;
  const need = view
    ? firmwareShortfall(
        { platform: view.platform, locations: copies },
        consoleFw,
      )
    : null;
  // Checks started elsewhere (the Collection's menu or selection) show here too.
  useEffect(() => {
    void refreshCopyChecks();
  }, []);
  return (
    <Card>
      {dialog}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-3 text-[1.0625rem] font-semibold tracking-[-0.01em]">
          <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-[var(--color-accent-soft)] text-[var(--color-accent-bright)]">
            <HardDrive size={15} aria-hidden />
          </span>
          {tr(
            "game_computer_title",
            { n: copies.length },
            "On this computer ({n})",
          )}
        </h2>
        <span className="flex flex-wrap items-center gap-2">
          {copies.length > 1 && (
            <Button
              size="sm"
              variant="secondary"
              leftIcon={<ShieldCheck size={13} />}
              onClick={() =>
                void startCopyChecks(copies.map((l) => l.absolute_path))
              }
              title={tr(
                "collection.check_hint",
                undefined,
                "Read every copy back to find one that is damaged or cut short. Runs on this computer, one copy at a time.",
              )}
            >
              {tr("copycheck.all", undefined, "Check all copies")}
            </Button>
          )}
          {convertible && (
            <Button
              size="sm"
              variant="secondary"
              leftIcon={<PackageOpen size={13} />}
              data-testid="game-convert"
              onClick={() =>
                navigate("/workshop", {
                  state: { source: convertible.absolute_path },
                })
              }
              title={tr(
                "collection.convert_hint_v2",
                undefined,
                "Open it in Workshop: make an installable package, or a different game image.",
              )}
            >
              {tr("collection.convert", undefined, "Convert…")}
            </Button>
          )}
        </span>
      </div>
      {need && consoleFw && (
        <p className="mb-3 text-sm text-[var(--color-warn)]">
          {tr(
            "collection.fw_hint",
            { need, have: consoleFw },
            "It asks for firmware {need}; this PS5 is on {have}. It may not start unless it is backported.",
          )}
        </p>
      )}
      {copies.length === 0 ? (
        <p className="text-sm text-[var(--color-muted)]">
          {tr(
            "game_drives_none",
            undefined,
            "No copy on this computer's drives. Add the folder it is in to the Collection to see it here.",
          )}
        </p>
      ) : (
        <>
          {canTrash && sets.length > 0 && (
            <div className="mb-3">
              {identical ? (
                <Button
                  size="sm"
                  variant="danger"
                  leftIcon={<Trash2 size={13} />}
                  onClick={() => trash(extra.map((l) => l.absolute_path))}
                  title={tr(
                    "collection.keep_one_hint",
                    undefined,
                    "These copies are exactly the same. Keeps one and moves the others to the Trash. Updates and DLC stay.",
                  )}
                >
                  {tr(
                    "collection.keep_one",
                    { size: formatCollectionBytes(extraBytes) },
                    "Keep one copy, free {size}",
                  )}
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="secondary"
                  leftIcon={<CircleDot size={13} />}
                  data-testid="game-choose-keep"
                  onClick={() => setPicking(true)}
                  title={tr(
                    "collection.choose_keep_hint",
                    undefined,
                    "Pick the copy to keep. The others go to the Trash. Updates and DLC stay.",
                  )}
                >
                  {tr(
                    "collection.choose_keep",
                    undefined,
                    "Choose the copy to keep…",
                  )}
                </Button>
              )}
              {picking && (
                <KeepCopyPicker
                  title={view?.title ?? ""}
                  sets={sets}
                  onClose={() => setPicking(false)}
                  onTrash={trash}
                />
              )}
            </div>
          )}
          <ul className="flex flex-col gap-1.5" data-testid="game-copies">
            {copies.map((l) => (
              <CopyRow
                key={`${l.root}|${l.path}`}
                loc={l}
                host={connectedHost}
                onConsole={onConsole}
                game={{
                  title: view?.title ?? "",
                  titleId: view?.title_id ?? "",
                }}
                onTrash={canTrash ? trash : undefined}
                onSend={() => onSend(l.absolute_path)}
              />
            ))}
          </ul>
        </>
      )}
    </Card>
  );
}
