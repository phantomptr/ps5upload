// What the PS5 says about a picked package, read when it is picked and asked about when Install is
// pressed: the game is there already, the update is not newer, the game it needs is missing, it is
// too big for the drives. The install itself checks the same things again, but only at its own
// turn, which can be hours of sending later, with nobody there to answer.
//
// Never a refusal: a check that can't be read, or hasn't come back in time, asks nothing and
// leaves the install's own guard to it.

import { useEffect, useMemo, useState } from "react";

import { pkgInstallPreflight, type Volume } from "../api/ps5";
import { hostOf, transferAddr } from "../lib/addr";
import { formatBytes } from "../lib/format";
import {
  driveList,
  installDrives,
  installNeedBytes,
  installSpaceWarningText,
  shortInstallDrives,
  spaceNeedsAsking,
} from "../lib/installSpace";
import { installedFromPreflight } from "../lib/packageChecks";
import { trStatic, staticTranslator as tx } from "../lib/trStatic";
import type { InstallConsent } from "./consoleQueueBridge";
import { askInstall, type InstallAsk } from "./installAsk";
import { pkgTypeForCategory, reinstallAsk, titleIdFromContentId } from "./pkgLibrary";
import { installOrderPriority, type QueueItem } from "./uploadQueue";

export interface PkgToCheck {
  path: string;
  /** Its name, for the question. */
  label: string;
  contentId: string;
  /** PARAM.SFO category; without one nothing is checked (it would be taken for a game). */
  category: string | null;
  platform: string | null;
  appVer: string | null;
  bytes: number;
}

export type PkgFacts = NonNullable<ReturnType<typeof installedFromPreflight>>;

const kindOf = (category: string | null) =>
  category === "gp" ? "update" : category === "ac" ? "dlc" : category ? "game" : null;

/** A reading this fresh is used again: the press comes moments after the pick. */
const FRESH_MS = 30_000;
const cache = new Map<string, { at: number; facts: Promise<PkgFacts | null> }>();
/** Two at a time: a list of fifty packages must not put a hundred reads on the console at once. */
const lanes = [Promise.resolve(), Promise.resolve()] as Promise<unknown>[];
let lane = 0;
function inTurn<T>(run: () => Promise<T>): Promise<T> {
  const i = lane++ % lanes.length;
  const next = lanes[i].then(run);
  lanes[i] = next.catch(() => {});
  return next;
}
const keyFor = (host: string, p: PkgToCheck) =>
  [hostOf(host), p.contentId, p.category, p.appVer, p.bytes].join("|");

/** What `host` has of this package's title; null when that is not known. */
export function readPkgFacts(host: string, p: PkgToCheck): Promise<PkgFacts | null> {
  if (!p.contentId || !p.category) return Promise.resolve(null);
  const key = keyFor(host, p);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < FRESH_MS) return hit.facts;
  const facts = inTurn(() =>
    pkgInstallPreflight(transferAddr(host), p.contentId, {
      packageType: pkgTypeForCategory(p.category, p.platform),
      size: p.bytes,
    }),
  ).then(
    (pre) => installedFromPreflight(p.appVer ?? "", pre, p.platform ?? undefined),
    () => null,
  );
  cache.set(key, { at: Date.now(), facts });
  return facts;
}

/** For tests. */
export function resetPkgFacts(): void {
  cache.clear();
}

/** Title IDs whose game is on its way to `host`: in this list, or waiting or running in the queue.
 *  Its update and DLC are not "missing their game". Pure. */
export function gamesComing(pkgs: readonly PkgToCheck[], queue: readonly QueueItem[], host: string): Set<string> {
  const ids = [
    ...pkgs.filter((p) => kindOf(p.category) === "game").map((p) => p.contentId),
    ...queue
      .filter(
        (q) =>
          hostOf(q.addr) === hostOf(host) &&
          (q.status === "pending" || q.status === "running") &&
          !!q.category &&
          installOrderPriority(q) === 0,
      )
      .map((q) => q.contentId ?? ""),
  ];
  return new Set(ids.map(titleIdFromContentId).filter((t): t is string => !!t));
}

type Reason = "game" | "update" | "no-game";

/** What has to be asked about one package, given what the PS5 has. Pure. */
export function reasonToAsk(p: PkgToCheck, f: PkgFacts | null, coming: ReadonlySet<string>): Reason | null {
  if (!f) return null;
  const kind = kindOf(p.category);
  if (kind === "game") return f.relation === "not-installed" || f.relation === "base-missing" ? null : "game";
  if (kind !== "update" || coming.has(titleIdFromContentId(p.contentId) ?? "")) return null;
  // A PS5 update can carry the whole game, so its missing game is only said, not asked.
  if (f.relation === "base-missing") return f.verdict === "bad" ? "no-game" : null;
  return f.relation === "same" || f.relation === "older" ? "update" : null;
}

export interface PkgQuestion extends InstallAsk {
  /** What a yes means, per package path. */
  consents: Map<string, InstallConsent>;
}

/** The one question before these packages are sent, or null when nothing needs asking. Pure. */
export function packageQuestion(
  pkgs: readonly PkgToCheck[],
  facts: ReadonlyMap<string, PkgFacts | null>,
  coming: ReadonlySet<string>,
  volumes: readonly Volume[] | null,
): PkgQuestion | null {
  const drives = installDrives(volumes ?? []);
  const total = pkgs.reduce((n, p) => n + p.bytes, 0);
  const tooBig = drives.length > 0 && spaceNeedsAsking(drives, total);
  const reasons = pkgs.map((p) => ({ p, why: reasonToAsk(p, facts.get(p.path) ?? null, coming) }));
  const asked = reasons.filter((r) => r.why);
  if (asked.length === 0 && !tooBig) return null;

  const consents = new Map<string, InstallConsent>();
  for (const { p, why } of reasons) {
    const c: InstallConsent = {
      ...(why === "game" || why === "update" ? { replaces: why } : {}),
      ...(tooBig ? { space: true as const } : {}),
    };
    if (c.replaces || c.space) consents.set(p.path, c);
  }

  // One package with one thing to say about it: the install's own question, just earlier.
  const only = pkgs.length === 1 ? pkgs[0] : null;
  const why = asked[0]?.why;
  if (only && !tooBig && (why === "game" || why === "update")) {
    return { ...reinstallAsk(only.label, why), consents };
  }
  if (only && tooBig && !why) {
    return {
      title: tx("pkg.space_ask_title", { label: only.label }, "Not enough space for {label}?"),
      message: installSpaceWarningText(only.label, drives, only.bytes) ?? "",
      confirmLabel: trStatic("pkglib.baseMissing.installAnyway", "Install anyway"),
      consents,
    };
  }
  const lines = asked.map(({ p, why }) =>
    why === "game"
      ? tx("pkg_ask_line_game", { label: p.label }, "{label} is installed already. The installed copy is removed first; if the install fails, no copy is left.")
      : why === "update"
        ? tx("pkg_ask_line_update", { label: p.label }, "{label}: the game has this update or a newer one. Applying it again can undo it.")
        : tx("pkg_ask_line_no_game", { label: p.label }, "{label}: the game this update is for isn't on the PS5, so it won't install."),
  );
  if (tooBig) {
    lines.push(
      tx(
        "pkg_ask_line_space",
        { need: formatBytes(installNeedBytes(total)), drives: driveList(shortInstallDrives(drives, total)) },
        "This needs about {need} free, and no drive the PS5 installs games to has that much: {drives}. This is an estimate, so it may still fit.",
      ),
    );
  }
  return {
    title: trStatic("pkg_ask_title", "Before you install"),
    message: lines.join("\n\n"),
    confirmLabel: trStatic("pkglib.baseMissing.installAnyway", "Install anyway"),
    destructive: asked.some((a) => a.why !== "no-game"),
    consents,
  };
}

/** The line to show beside a listed package, or null: nothing is there to say about a new game, nor
 *  about an update whose game comes with it. Pure. */
export function factToShow(p: PkgToCheck, f: PkgFacts | undefined, coming: ReadonlySet<string>): PkgFacts | null {
  if (!f || f.relation === "not-installed") return null;
  if (kindOf(p.category) !== "game" && coming.has(titleIdFromContentId(p.contentId) ?? "")) return null;
  return f;
}

/** How long a press waits for checks that have not come back yet. */
const PRESS_WAIT_MS = 6_000;

/** Asks, once, whatever these packages need asking before they are queued. The consents to put on
 *  their rows (empty when nothing had to be asked), or null when the person said no. */
export async function askAboutPackages(
  host: string,
  pkgs: readonly PkgToCheck[],
  queue: readonly QueueItem[],
  volumes: readonly Volume[] | null,
  waitMs = PRESS_WAIT_MS,
): Promise<Map<string, InstallConsent> | null> {
  const facts = new Map<string, PkgFacts | null>();
  await Promise.race([
    Promise.all(pkgs.map((p) => readPkgFacts(host, p).then((f) => facts.set(p.path, f)))),
    new Promise((r) => setTimeout(r, waitMs)),
  ]);
  const q = packageQuestion(pkgs, facts, gamesComing(pkgs, queue, host), volumes);
  if (!q) return new Map();
  const { consents, ...ask } = q;
  return (await askInstall(ask)) ? consents : null;
}

/** What the PS5 has of each listed package, by path, as the answers come in. Nothing while the
 *  helper is not up. */
export function usePkgFacts(host: string | null, up: boolean, pkgs: readonly PkgToCheck[]): ReadonlyMap<string, PkgFacts> {
  const [facts, setFacts] = useState<ReadonlyMap<string, PkgFacts>>(new Map());
  const key = useMemo(
    () => (host && up ? pkgs.map((p) => `${p.path}|${keyFor(host, p)}`).join("\n") : ""),
    [host, up, pkgs],
  );
  useEffect(() => {
    setFacts(new Map());
    if (!key || !host) return;
    let live = true;
    for (const p of pkgs) {
      void readPkgFacts(host, p).then((f) => {
        if (live && f) setFacts((m) => new Map(m).set(p.path, f));
      });
    }
    return () => {
      live = false;
    };
    // `key` says everything about `pkgs` that is read here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return facts;
}
