import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../lib/osNotify", () => ({
  sendOsNotification: vi.fn(),
  appIsForeground: () => true,
  ensureOsNotificationPermission: vi.fn(async () => false),
}));

import { EMPTY_HOST_RUNTIME, useConnectionStore, type HostRuntime } from "./connection";
import {
  applySilence,
  dismissSilenceNotice,
  pollSilences,
  readSilence,
  resetHelperSilence,
  silenceHeld,
  silenceNoticeFor,
  useHelperSilenceStore,
  type SilenceView,
} from "./helperSilence";
import { useNotificationsStore } from "./notifications";
import { useRosterStore } from "./roster";
import { useToastStore } from "./toasts";

const HOST = "192.168.1.20";

/** The engine's answer (GET /api/ps5/helper-silence). */
const answer = (patch: Record<string, unknown> = {}) => ({
  silence: {
    at_unix_ms: 1_700_000_000_000,
    helper_from: "13.0.6",
    helper_to: "13.0.7",
    firmware: "13.60",
    model: "CFI-7016",
    bytes_sent: 1234,
    send_complete: true,
    seconds_after_send: 7,
    other_payloads: ["elfldr"],
    sent_by: "automatic",
    via: "loader",
    hold_until_unix_ms: 1_700_000_000_000 + 1_800_000,
  },
  answered_since: false,
  held: true,
  ...patch,
});

const notice = () => silenceNoticeFor(useHelperSilenceStore.getState(), HOST);

beforeEach(() => {
  resetHelperSilence();
  useToastStore.getState().dismissAll();
  useNotificationsStore.setState({ entries: [] });
  useRosterStore.setState({ profiles: [], active_id: null });
});

describe("the PS5 went silent right after a helper send (#1006, #1016)", () => {
  it("reads the engine's record, and nothing from an empty or older answer", () => {
    const v = readSilence(answer());
    expect(v?.silence.helper_from).toBe("13.0.6");
    expect(v?.silence.seconds_after_send).toBe(7);
    expect(v?.held).toBe(true);
    expect(readSilence({ silence: null })).toBeNull();
    expect(readSilence(null)).toBeNull();
    expect(readSilence({ error: "not found" })).toBeNull();
  });

  it("tells the person once: a bell entry linking the Connection screen, and a toast", () => {
    const v = readSilence(answer()) as SilenceView;
    applySilence(HOST, v);
    applySilence(HOST, v);
    const inbox = useNotificationsStore.getState().entries;
    expect(inbox).toHaveLength(1);
    expect(inbox[0].title).toBe("The PS5 stopped answering right after the helper was sent");
    expect(inbox[0].body).toBe(
      "Restart the PS5, run the jailbreak, then send the helper again. If it happens again, send a bug report.",
    );
    expect(inbox[0].link).toBe("/connection");
    expect(useToastStore.getState().toasts).toHaveLength(1);
    expect(notice()).not.toBeNull();
    expect(silenceHeld(HOST)).toBe(true);
    expect(silenceHeld("192.168.1.21")).toBe(false);
  });

  it("the notice goes when the console answers again or is dismissed; the hold follows the engine", () => {
    applySilence(HOST, readSilence(answer()));
    dismissSilenceNotice(HOST);
    expect(notice()).toBeNull();
    expect(silenceHeld(HOST)).toBe(true);
    // A new silence is a new notice.
    applySilence(HOST, readSilence(answer({ silence: { ...answer().silence, at_unix_ms: 1_800_000_000_000 } })));
    expect(notice()).not.toBeNull();
    applySilence(HOST, readSilence(answer({ answered_since: true })));
    expect(notice()).toBeNull();
    applySilence(HOST, readSilence(answer({ answered_since: true, held: false })));
    expect(silenceHeld(HOST)).toBe(false);
    // A person's send that went through: the engine has nothing to say any more.
    applySilence(HOST, null);
    expect(useHelperSilenceStore.getState().byHost[HOST]).toBeUndefined();
  });

  it("reads every console the status poller knows, and keeps what it knew when the engine can't say", async () => {
    useConnectionStore.setState({
      runtimeByHost: {
        [HOST]: { ...EMPTY_HOST_RUNTIME } as HostRuntime,
        "192.168.1.21": { ...EMPTY_HOST_RUNTIME } as HostRuntime,
      },
    });
    const asked: string[] = [];
    await pollSilences(async (h) => {
      asked.push(h);
      return h === HOST ? readSilence(answer()) : null;
    });
    expect(asked.sort()).toEqual([HOST, "192.168.1.21"]);
    expect(silenceHeld(HOST)).toBe(true);
    // An engine from before the route (undefined): nothing changes.
    await pollSilences(async () => undefined);
    expect(silenceHeld(HOST)).toBe(true);
  });
});
