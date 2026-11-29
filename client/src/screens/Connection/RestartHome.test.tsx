import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import {
  RestartHomeView,
  restartHomeFlow,
  restartHomeRefusalText,
  restartHomeResultText,
  type RestartHomeDeps,
} from "./RestartHome";
import { HomeRestartError, restartHomeScreen, type HomeRestartResult } from "../../api/homeRestart";
import type { Translator } from "../../state/lang";
import type { ConfirmOptions } from "../../components/ConfirmDialog";
import en from "../../i18n/locales/en";

/** English as the app shows it: the catalogue's text when it has the key, else the fallback. */
const tr = ((k: string, a?: unknown, b?: string) => {
  const s = (en as Record<string, string>)[k] ?? (typeof a === "string" ? a : (b ?? k));
  const vars = (typeof a === "object" && a) || {};
  return s.replace(/\{(\w+)\}/g, (_, n: string) => String((vars as Record<string, unknown>)[n] ?? ""));
}) as Translator;

const LABEL = "Restart home screen";

const result = (over: Partial<HomeRestartResult> = {}): HomeRestartResult => ({
  ok: true,
  outcome: "quit",
  old_pid: 77,
  forced: false,
  kill_sent: false,
  gone_after_ms: 200,
  new_pid: 300,
  new_after_ms: 1000,
  ...over,
});

function deps(over: Partial<RestartHomeDeps> = {}) {
  return {
    confirm: vi.fn(async (_o: ConfirmOptions) => true),
    restart: vi.fn(async (_h: string) => result()),
    ...over,
  };
}

describe("Restart home screen", () => {
  it("asks first, in plain words, and says it is new", async () => {
    const confirm = vi.fn(async (_o: ConfirmOptions) => true);
    const d = deps({ confirm });
    await restartHomeFlow("192.0.2.99", d, tr);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(d.restart).toHaveBeenCalledTimes(1);
    const opts = confirm.mock.calls[0][0];
    expect(opts.title).toBe("Restart the home screen?");
    expect(opts.message).toContain("This restarts the PS5's home screen.");
    expect(opts.message).toContain("A game that is running may be interrupted.");
    expect(opts.message).toContain("Use it when the home screen is frozen.");
    expect(opts.message).toContain("not yet checked on every PS5 system version");
    expect(opts.confirmLabel).toBe("Restart home screen");
    // Enter must not confirm by habit (ConfirmDialog opens a destructive question on Cancel).
    expect(opts.destructive).toBe(true);
  });

  it("sends nothing when the person cancels", async () => {
    const d = deps({ confirm: vi.fn(async () => false) });
    expect(await restartHomeFlow("192.0.2.99", d, tr)).toEqual({ kind: "cancelled" });
    expect(d.restart).not.toHaveBeenCalled();
  });

  it("sends nothing, and does not ask, without a console", async () => {
    const d = deps();
    expect(await restartHomeFlow("   ", d, tr)).toEqual({ kind: "cancelled" });
    expect(d.confirm).not.toHaveBeenCalled();
    expect(d.restart).not.toHaveBeenCalled();
  });

  it("restarts once, on the console named, only after a yes", async () => {
    const order: string[] = [];
    const d = deps({
      confirm: vi.fn(async () => {
        order.push("confirm");
        return true;
      }),
      restart: vi.fn(async () => {
        order.push("restart");
        return result();
      }),
    });
    const out = await restartHomeFlow(" 192.0.2.99 ", d, tr);
    expect(order).toEqual(["confirm", "restart"]);
    expect(d.restart).toHaveBeenCalledTimes(1);
    expect(d.restart).toHaveBeenCalledWith("192.0.2.99");
    expect(out).toEqual({ kind: "done", message: "The home screen was restarted." });
  });

  it("says what happened for every answer of the helper", () => {
    expect(restartHomeResultText(result({ outcome: "forced", forced: true, kill_sent: true }), tr)).toEqual({
      kind: "done",
      message: "The home screen did not close when asked, so it was closed and started again.",
    });
    const waiting = restartHomeResultText(result({ new_pid: 0 }), tr);
    expect(waiting.kind).toBe("warn");
    expect(waiting.kind === "warn" && waiting.message).toContain("has not started it again yet");
    const still = restartHomeResultText(result({ outcome: "still_there", kill_sent: true, new_pid: 0 }), tr);
    expect(still.kind).toBe("warn");
    expect(still.kind === "warn" && still.message).toContain("did not close");
    const unknown = restartHomeResultText(result({ outcome: "unknown", new_pid: 0 }), tr);
    expect(unknown.kind).toBe("warn");
    expect(unknown.kind === "warn" && unknown.message).toContain("could not be checked");
  });

  it("tells the person to update an older helper, with no error dump", async () => {
    const raw = "The helper on the PS5 is an older version that cannot restart the home screen.";
    const d = deps({
      restart: vi.fn(async () => Promise.reject(new HomeRestartError(raw, "unsupported", 501))),
    });
    const out = await restartHomeFlow("h", d, tr);
    expect(out).toEqual({
      kind: "warn",
      message: "The helper on the PS5 is an older version that can't do this. Update the helper, then try again.",
    });
    expect(out.kind === "warn" && out.message).not.toMatch(/payload rejected|unknown method|501|HTTP/);
  });

  it("has words for every refusal, and never shows the token", () => {
    const say = (reason: string, waitS = 0) =>
      restartHomeRefusalText(new HomeRestartError(`${reason}: raw`, reason, 409, waitS), tr);
    expect(say("restart_too_soon", 13)).toBe("The home screen was restarted a moment ago. Try again in 13 s.");
    expect(say("restart_too_soon")).toContain("Try again in 30 s.");
    expect(say("restart_running")).toContain("already running");
    expect(say("install_running")).toContain("package is being installed");
    expect(say("launch_running")).toContain("started, added or removed");
    expect(say("console_busy")).toBe(say("shell_call_running"));
    expect(say("home_screen_not_found")).toContain("isn't running right now");
    expect(say("home_screen_ambiguous")).toBe(say("home_screen_changed"));
    expect(say("process_table_unreadable")).toContain("nothing was done");
    expect(say("signal_failed")).toContain("did not allow it");
    expect(say("friends_playing")).toContain("friends are playing");
    for (const reason of [
      "unsupported",
      "restart_too_soon",
      "restart_running",
      "install_running",
      "launch_running",
      "console_busy",
      "shell_call_running",
      "home_screen_not_found",
      "home_screen_ambiguous",
      "home_screen_changed",
      "process_table_unreadable",
      "signal_failed",
      "friends_playing",
    ]) {
      expect(say(reason)).not.toContain(reason);
      expect(say(reason)).not.toContain("raw");
    }
    // Anything else keeps its own words, behind ours.
    expect(restartHomeRefusalText(new Error("engine down"), tr)).toBe(
      "Couldn't restart the home screen: engine down",
    );
  });

  it("renders the button, the note that it is new, and the result", () => {
    const note = tr("home_restart_note");
    const html = renderToStaticMarkup(
      <RestartHomeView
        label={LABEL}
        note={note}
        working={false}
        result={{ kind: "warn", message: "The PS5 is busy with another request. Try again in a moment." }}
        onClick={() => {}}
      />,
    );
    expect(html).toContain("Restart home screen");
    expect(html).toContain("not yet checked on every PS5 system version");
    expect(html).toContain('role="alert"');
    const fine = renderToStaticMarkup(
      <RestartHomeView
        label={LABEL}
        note={note}
        working={false}
        result={{ kind: "done", message: "The home screen was restarted." }}
        onClick={() => {}}
      />,
    );
    expect(fine).toContain('role="status"');
    expect(fine).not.toContain('role="alert"');
    const quiet = renderToStaticMarkup(
      <RestartHomeView label={LABEL} note={note} working={false} disabled result={null} onClick={() => {}} />,
    );
    expect(quiet).not.toContain("restart-home-result");
    expect(quiet).toContain("disabled");
  });
});

describe("restartHomeScreen (the engine call)", () => {
  afterEach(() => vi.unstubAllGlobals());

  const answer = (status: number, body: unknown) =>
    vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(body), { status }));

  it("posts the console to the engine's route and returns the helper's answer", async () => {
    const f = answer(200, result({ outcome: "forced", forced: true }));
    vi.stubGlobal("fetch", f);
    const r = await restartHomeScreen("192.0.2.99");
    expect(r.outcome).toBe("forced");
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0];
    expect(url).toMatch(/\/api\/ps5\/home\/restart$/);
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body)).addr).toContain("192.0.2.99");
  });

  it("turns a refusal into its reason and wait", async () => {
    vi.stubGlobal("fetch", answer(409, { error: "restart_too_soon: …", reason: "restart_too_soon", wait_s: 13 }));
    const e = await restartHomeScreen("h").catch((x: unknown) => x);
    expect(e).toBeInstanceOf(HomeRestartError);
    expect((e as HomeRestartError).reason).toBe("restart_too_soon");
    expect((e as HomeRestartError).waitS).toBe(13);
    expect((e as HomeRestartError).status).toBe(409);
  });

  it("knows an older helper (501) and the friends guard's 409", async () => {
    vi.stubGlobal("fetch", answer(501, { error: "older", reason: "unsupported" }));
    expect(((await restartHomeScreen("h").catch((x: unknown) => x)) as HomeRestartError).reason).toBe("unsupported");
    vi.stubGlobal("fetch", answer(409, { error: "friends_playing", friends: ["Mia"] }));
    expect(((await restartHomeScreen("h").catch((x: unknown) => x)) as HomeRestartError).reason).toBe(
      "friends_playing",
    );
  });

  it("does not take an answer that says nothing for a restart", async () => {
    vi.stubGlobal("fetch", answer(200, { ok: true }));
    const e = await restartHomeScreen("h").catch((x: unknown) => x);
    expect(e).toBeInstanceOf(HomeRestartError);
    expect((e as HomeRestartError).reason).toBe("failed");
  });
});
