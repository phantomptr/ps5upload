import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../../api/engineQueue", () => ({ moveEngineQueue: vi.fn(async () => 0) }));
vi.mock("../../api/automations", () => ({ moveAutomations: vi.fn(async () => 0) }));
vi.mock("react-router", async (orig) => ({ ...(await orig<typeof import("react-router")>()), useNavigate: () => () => {} }));

import { useConnectionStore } from "../../state/connection";
import { useRosterStore } from "../../state/roster";
import { useUploadQueueStore, type QueueItem } from "../../state/uploadQueue";
import { drive } from "../../test-utils/drive";
import { installWindowStub } from "../../test-utils/storage";
import { ConsoleCard, ConsoleCardView } from "./consoles/ConsoleCard";
import { AddressChoiceDialog, useConsoleAddressCommit } from "./useConsoleAddressCommit";

const OLD = "192.168.1.20";
const NEW = "192.168.1.99";
const addrs = () => useUploadQueueStore.getState().items.map((i) => i.addr);

beforeEach(() => {
  installWindowStub();
  useRosterStore.setState({ profiles: [{ id: "a", name: "Pro", host: OLD, last_seen_at: 1 }], active_id: "a" });
  useConnectionStore.getState().setHost(OLD);
  useUploadQueueStore.setState({
    isLeader: true,
    loaded: true,
    runningHosts: {},
    items: [{ id: "w", sourceKind: "file", status: "pending", addr: `${OLD}:9113`, displayName: "w" } as QueueItem],
  });
});

describe("a saved PS5 given a new address", () => {
  it("takes its queue along when the person says it is the same PS5", async () => {
    let commit: (v: string) => Promise<boolean> = async () => false;
    const d = drive(function Page() {
      const c = useConsoleAddressCommit();
      commit = c.commit;
      return c.dialog;
    }, {});
    const done = commit(NEW);
    d.render();
    (d.find((_p, type) => type === AddressChoiceDialog).onAnswer as (c: string) => void)("move");
    expect(await done).toBe(true);
    expect(useRosterStore.getState().profiles.map((p) => p.host)).toEqual([NEW]);
    expect(addrs()).toEqual([`${NEW}:9113`]);
  });

  it("takes it along when the address is changed on the console's card", () => {
    const card = drive(ConsoleCard, { profile: useRosterStore.getState().profiles[0] } as Parameters<typeof ConsoleCard>[0]);
    (card.find((_p, type) => type === ConsoleCardView).onSaveHome as (v: string) => void)(NEW);
    expect(useRosterStore.getState().profiles[0].host).toBe(NEW);
    expect(addrs()).toEqual([`${NEW}:9113`]);
  });
});
