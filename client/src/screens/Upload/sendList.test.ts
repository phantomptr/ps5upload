import { beforeEach, describe, expect, it, vi } from "vitest";

const { reachForPress } = vi.hoisted(() => ({ reachForPress: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => ({})) }));
vi.mock("../../state/installWay", async (orig) => ({
  ...(await orig<typeof import("../../state/installWay")>()),
  reachForPress,
  readStreamReach: vi.fn(async () => null),
}));
vi.mock("../../api/ps5", async (orig) => ({
  ...(await orig<typeof import("../../api/ps5")>()),
  uploadQueueLoad: vi.fn(async () => ({ items: [] })),
  uploadQueueSave: vi.fn(async () => {}),
}));
vi.mock("react-router", async (orig) => ({
  ...(await orig<typeof import("react-router")>()),
  useNavigate: () => () => {},
  useLocation: () => ({ pathname: "/send", search: "", hash: "", state: null, key: "k" }),
  useSearchParams: () => [new URLSearchParams(), () => {}],
}));

import { useConnectionStore } from "../../state/connection";
import { useInstallSettingsStore } from "../../state/installSettings";
import { useUploadBatch, type BatchRow } from "../../state/uploadBatch";
import { useUploadQueueStore } from "../../state/uploadQueue";
import { useUploadSettingsStore } from "../../state/uploadSettings";
import { drive } from "../../test-utils/drive";
import { installWindowStub } from "../../test-utils/storage";
import { BatchReview, type BatchReviewProps } from "./BatchReview";
import UploadScreen from "./index";

const HOST = "192.168.1.10";
const row = (id: string, path: string, source: object): BatchRow =>
  ({ id, path, isDir: false, size: 10, include: true, status: "ready", error: null, password: null, archiveChoice: null, setIssue: null, source: { path, ...source } }) as unknown as BatchRow;
const pkg = row("p", "/pc/Game.pkg", {
  kind: "pkg",
  pkgInfo: { contentId: "UP0000-PPSA01234_00-GAME000000000000", title: "Game", category: "gd", totalBytes: 10, parts: 1 },
});
const file = row("f", "/pc/readme.txt", { kind: "file" });

const list = (d: ReturnType<typeof drive>) => d.find((_p, type) => type === BatchReview) as unknown as BatchReviewProps;
const queued = () => useUploadQueueStore.getState().items.map((i) => i.sourcePath.replace(/^.*\//, ""));

beforeEach(() => {
  installWindowStub();
  useUploadSettingsStore.setState({ queueAutoStart: false });
  useInstallSettingsStore.setState({ autoInstallAfterUpload: true });
  useConnectionStore.getState().setHost(HOST);
  useUploadQueueStore.setState({ items: [], loaded: true, isLeader: true, runningHosts: {}, running: false });
  useUploadBatch.setState({ rows: [pkg, file] });
});

describe("sending the list", () => {
  it("one press sends it once, however long the PS5 takes to answer", async () => {
    const asked: ((v: unknown) => void)[] = [];
    reachForPress.mockImplementation(() => new Promise((r) => asked.push(r)));
    const d = drive(UploadScreen, {});
    list(d).onInstall!(false);
    // The second press comes before the button could change.
    list(d).onInstall!(false);
    d.render();
    expect(list(d).busy).toBe(true);
    const late = row("late", "/pc/late.txt", { kind: "file" });
    useUploadBatch.setState((s) => ({ rows: [...s.rows, late] }));
    asked.forEach((answer) => answer({ blocked: true, reach: null, netDiag: null }));
    await d.settle();
    expect(queued().sort()).toEqual(["Game.pkg", "readme.txt"]);
    expect(list(d).busy).toBe(false);
    // Dropped on the list meanwhile: still there to send.
    expect(useUploadBatch.getState().rows.map((r) => r.id)).toEqual(["late"]);
  });

  it("doesn't call the other way an install while packages are only copied", async () => {
    const other = (d: ReturnType<typeof drive>) => {
      const view = drive(BatchReview, list(d));
      const menu = view.find((p) => Array.isArray(p.items)).items as { testId: string; label: string; description?: string; onSelect: () => void }[];
      return menu.find((m) => m.testId === "batch-other-way")!;
    };
    expect(other(drive(UploadScreen, {})).label).toBe("Upload & install");
    useInstallSettingsStore.setState({ autoInstallAfterUpload: false });
    const d = drive(UploadScreen, {});
    expect(other(d).label).toBe("Upload 2 now");
    expect(other(d).description).toBeUndefined();
    other(d).onSelect();
    await d.settle();
    const [game] = useUploadQueueStore.getState().items;
    expect(game).toMatchObject({ sourceKind: "pkg", installAfterUpload: false });
  });
});
