/**
 * What each task of the Ask bar does on a PS5 (lib/ask/understand.ts finds the task; shared with
 * PS4Upload, which has its own file like this). Nothing here runs by itself: a question is answered,
 * everything else waits for the card's button.
 */
import type { NavigateFunction } from "react-router";

import { fetchHwTemps, fetchVolumes, powerReboot, powerShutdown, powerStandby, powerWake, processList } from "../../api/ps5";
import { consoleAddr, hostOf } from "../../lib/addr";
import type { AskKind } from "../../lib/ask/understand";
import { formatBytes } from "../../lib/format";
import { wakeCredentialsFor } from "../../lib/useConsoleWake";
import { wakeAndSignInAsking } from "../../lib/wakeSignIn";
import { sendHelperTo } from "../../state/helperSendRuntime";
import { helperSendFor, useHelperSendStore } from "../../state/helperSend";
import type { Translator } from "../../state/lang";
import { useRosterStore } from "../../state/roster";
import { useUploadQueueStore } from "../../state/uploadQueue";
import { useWakeSignInStore } from "../../lib/wakeSignIn";

export interface AskAbout {
  tr: Translator;
  navigate: NavigateFunction;
  /** The PS5 it is about: its roster id and address. */
  id: string;
  host: string;
  name: string;
  game: { id: string; name: string } | null;
}

export interface AskTask {
  /** The task as a sentence: "Wake Living Room". */
  title: string;
  /** What will happen, or what it needs. */
  body?: string;
  /** The button. */
  go: string;
  danger?: boolean;
  /** Asked once more in the card before it runs. */
  sure?: boolean;
  /** Opens a page where the rest happens: the bar closes. */
  leaves?: boolean;
  /** Runs it; what to say when it is done, null for a page that says it. */
  run: () => Promise<string | null>;
}

/** The rows of this PS5's queue in `status`. */
const rows = (host: string, ...status: string[]) =>
  useUploadQueueStore.getState().items.filter((i) => hostOf(i.addr) === hostOf(host) && status.includes(i.status));

/** The task's card; null when it can't be offered (a game's task without the game). */
export function taskFor(kind: AskKind, a: AskAbout): AskTask | null {
  const { tr, host, name, game } = a;
  const page = (title: string, body: string, to: string): AskTask => ({
    title,
    body,
    go: tr("ask_go_page", undefined, "Open its page"),
    leaves: true,
    run: async () => {
      void a.navigate(to);
      return null;
    },
  });
  const gamePage = (title: (g: string) => string, body: string): AskTask | null =>
    game && page(title(game.name), body, `/games/${encodeURIComponent(game.id)}`);
  switch (kind) {
    case "wake": {
      const creds = wakeCredentialsFor(useRosterStore.getState().profiles, host);
      const title = tr("ask_wake", { name }, "Wake {name}");
      if (!creds.canWake)
        return {
          title,
          body: tr("ask_wake_setup", undefined, "Waking isn't set up for this PS5 yet. Its page shows how."),
          go: tr("ask_go_page", undefined, "Open its page"),
          leaves: true,
          run: async () => {
            void a.navigate(`/connection?console=${encodeURIComponent(a.id)}`);
            return null;
          },
        };
      return {
        title,
        body: tr("ask_wake_body", undefined, "It leaves rest mode."),
        go: tr("power_action_wake", undefined, "Wake"),
        run: async () => {
          if (creds.canSignIn) {
            await wakeAndSignInAsking(host, creds);
            const failed = useWakeSignInStore.getState().error[host];
            if (failed) throw new Error(failed);
            return tr("ask_done", undefined, "Done.");
          }
          await powerWake(host, creds.credential);
          return tr("ask_wake_sent", undefined, "The wake signal is sent. The PS5 needs about 20 seconds.");
        },
      };
    }
    case "rest":
      return {
        title: tr("ask_rest", { name }, "Put {name} in rest mode"),
        body: tr("ask_rest_body", undefined, "What is uploading or installing stops, and goes on later."),
        go: tr("power_action_standby", undefined, "Rest mode"),
        run: async () => {
          await powerStandby(host);
          return tr("ask_rest_sent", undefined, "The PS5 is going into rest mode.");
        },
      };
    case "restart":
    case "shutdown": {
      const restart = kind === "restart";
      return {
        title: restart ? tr("ask_restart", { name }, "Restart {name}") : tr("ask_shutdown", { name }, "Shut down {name}"),
        body: restart
          ? tr("ask_restart_body", undefined, "This ends the jailbreak: run it again on the PS5, then send the helper.")
          : tr("ask_shutdown_body", undefined, "This ends the jailbreak. You turn the PS5 on again with its power button."),
        go: restart ? tr("power_action_reboot", undefined, "Reboot") : tr("power_action_shutdown", undefined, "Shut down"),
        danger: true,
        sure: true,
        run: async () => {
          await (restart ? powerReboot : powerShutdown)(host);
          return restart
            ? tr("ask_restart_sent", undefined, "The PS5 is restarting.")
            : tr("ask_shutdown_sent", undefined, "The PS5 is shutting down.");
        },
      };
    }
    case "install":
      return gamePage(
        (g) => tr("ask_install", { game: g, name }, "Install {game} on {name}"),
        tr("ask_install_body", undefined, "Opens the game's page, which checks the package and asks before it starts."),
      );
    case "uninstall":
      return gamePage(
        (g) => tr("ask_uninstall", { game: g, name }, "Uninstall {game} from {name}"),
        tr("ask_uninstall_body", undefined, "Opens the game's page: Uninstall is there, and asks first."),
      );
    case "play":
      return (
        game && {
          ...page(
            tr("ask_play", { game: game.name }, "Play {game}"),
            tr("ask_play_body", undefined, "Streams it here. A game that is open is closed only after you say yes."),
            `/play?launch=${encodeURIComponent(game.id)}&name=${encodeURIComponent(game.name)}`,
          ),
          go: tr("play_title", undefined, "Play"),
        }
      );
    case "close":
      return {
        title: tr("ask_close", { name }, "Close the game on {name}"),
        body: tr("ask_close_body", undefined, "Opens the page of the game that is running. What you haven't saved is lost when it closes."),
        go: tr("ask_go_page", undefined, "Open its page"),
        leaves: true,
        run: async () => {
          const open = await openGame(host);
          if (!open) return tr("ask_nothing_open", undefined, "No game is open.");
          void a.navigate(`/games/${encodeURIComponent(open)}`);
          return null;
        },
      };
    case "backup":
      return page(
        tr("ask_backup", { name }, "Back up the saves of {name}"),
        tr("ask_backup_body", undefined, "Opens Save Data, where you choose what to back up."),
        "/saves",
      );
    case "pause":
    case "resume": {
      const pause = kind === "pause";
      return {
        title: pause ? tr("ask_pause", { name }, "Pause the uploads to {name}") : tr("ask_resume", { name }, "Go on with the uploads to {name}"),
        go: pause ? tr("ask_go_pause", undefined, "Pause") : tr("ask_go_resume", undefined, "Resume"),
        run: async () => {
          const q = useUploadQueueStore.getState();
          // An install can't be paused; the rows after it wait anyway.
          const items = pause ? rows(host, "running").filter((i) => i.sourceKind !== "install") : rows(host, "paused");
          if (!items.length) return tr("ask_nothing_to_do", undefined, "There is nothing to do.");
          for (const i of items) (pause ? q.pauseItem : q.resumeItem)(i.id);
          return tr("ask_done", undefined, "Done.");
        },
      };
    }
    case "helper":
      return {
        title: tr("ask_helper", { name }, "Send the helper to {name}"),
        go: tr("ask_go_send", undefined, "Send"),
        run: async () => {
          const r = await sendHelperTo(host, tr);
          if (r === "ok") return tr("ask_helper_sent", undefined, "The helper is running.");
          throw new Error(helperSendFor(useHelperSendStore.getState(), host)?.msg || tr("ask_helper_busy", undefined, "A helper is already being sent."));
        },
      };
    default:
      return null;
  }
}

/** The title ID of the game open on `host`, if any. */
async function openGame(host: string): Promise<string | null> {
  const { processes } = await processList(consoleAddr(host));
  return processes.find((p) => p.kind === "app" && p.title_id)?.title_id ?? null;
}

/** The answer to a question about a PS5, in one line. */
export async function answerTo(
  kind: AskKind,
  a: AskAbout,
  gameName: (titleId: string) => string,
): Promise<{ title: string; text: string }> {
  const { tr, host, name } = a;
  switch (kind) {
    case "space": {
      const drives = (await fetchVolumes(consoleAddr(host))).filter((v) => v.total_bytes > 0);
      const text = drives
        .map((v) =>
          tr(
            "ask_space_drive",
            { drive: v.path, free: formatBytes(v.free_bytes), total: formatBytes(v.total_bytes) },
            "{drive}: {free} free of {total}",
          ),
        )
        .join("\n");
      return { title: tr("ask_space", { name }, "Space on {name}"), text: text || tr("ask_space_none", undefined, "The PS5 listed no drives.") };
    }
    case "temps": {
      const t = await fetchHwTemps(consoleAddr(host));
      const parts = [
        t.cpu_temp > 0 && `CPU ${t.cpu_temp} °C`,
        t.soc_temp > 0 && `SoC ${t.soc_temp} °C`,
        t.m2_temp > 0 && `M.2 ${t.m2_temp} °C`,
      ].filter(Boolean);
      return {
        title: tr("ask_temps", { name }, "Temperatures of {name}"),
        text: parts.join(" · ") || tr("ask_temps_none", undefined, "The PS5 reported no temperatures."),
      };
    }
    case "running": {
      const open = await openGame(host);
      return { title: tr("ask_running", { name }, "On {name} now"), text: open ? gameName(open) : tr("ask_nothing_open", undefined, "No game is open.") };
    }
    default: {
      const n = { running: rows(host, "running").length, waiting: rows(host, "pending", "paused").length, failed: rows(host, "failed").length };
      return {
        title: tr("ask_progress", { name }, "Uploads and installs on {name}"),
        text:
          n.running + n.waiting + n.failed === 0
            ? tr("ask_progress_none", undefined, "Nothing is running or waiting.")
            : tr("ask_progress_counts", n, "Running: {running} · waiting: {waiting} · failed: {failed}"),
      };
    }
  }
}
