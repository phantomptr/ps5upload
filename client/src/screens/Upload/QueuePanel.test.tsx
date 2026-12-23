import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import { useConnectionStore } from "../../state/connection";
import {
  FinishedRowNotes,
  QueueRow,
  queueItemsForHost,
  queueRowIcon,
  queueRowName,
  queueSections,
  rowLosesSentData,
} from "./QueuePanel";
import en from "../../i18n/locales/en";
import type { QueueItem } from "../../state/uploadQueue";

const base = {
  strategy: "overwrite",
  reconcileMode: "fast",
  excludes: [],
  mountAfterUpload: false,
  mountReadOnly: true,
  registerAfterUpload: false,
  txIdHex: "00",
  bytesSent: 0,
  totalBytes: 0,
  bytesPerSec: 0,
  filesFinalized: 0,
  filesFinalizingTotal: 0,
  mountedAt: null,
  registeredAs: null,
  mountWarnings: [],
  error: null,
  errorReason: null,
  errorDetail: null,
  addedAt: 1,
  startedAt: null,
  completedAt: null,
  resolvedDest: "",
} as const;

const item = (over: Record<string, unknown>) => ({ ...base, ...over }) as unknown as QueueItem;

describe("Queue panel", () => {
  const failedStream = item({
    id: "a",
    sourceKind: "install",
    sourcePath: "pc:/g/a.pkg",
    displayName: "Game A",
    addr: "10.0.0.2:9113",
    install: { via: "stream", source: "/g/a.pkg" },
    status: "failed",
    error: "unreachable",
    fallbackToUpload: true,
  });
  const waitingLibrary = item({
    id: "c",
    sourceKind: "install",
    sourcePath: "ps5:/q.pkg",
    displayName: "Game C",
    addr: "10.0.0.2:9113",
    install: { via: "library", path: "/q.pkg" },
    status: "pending",
  });
  const otherConsole = item({
    id: "b",
    sourceKind: "install",
    sourcePath: "ps5:/p.pkg",
    displayName: "Game B",
    addr: "10.0.0.3:9113",
    install: { via: "library", path: "/p.pkg" },
    status: "pending",
  });
  const noop = () => {};
  const row = (it: QueueItem, position?: number) =>
    renderToStaticMarkup(
      <QueueRow
        item={it}
        position={position}
        onMoveUp={noop}
        onMoveDown={noop}
        onRemove={noop}
        onCancel={noop}
        onRetry={noop}
        onRetryViaUpload={noop}
      />,
    );

  it("gives a movable waiting row a drag handle and shows where a dragged row lands", () => {
    const handle = {
      onPointerDown: noop,
      onPointerMove: noop,
      onPointerUp: noop,
      onPointerCancel: noop,
    };
    const html = renderToStaticMarkup(
      <QueueRow
        item={waitingLibrary}
        position={1}
        onMoveUp={noop}
        onMoveDown={noop}
        dragHandle={handle}
        dropSide="after"
        onRemove={noop}
        onCancel={noop}
        onRetry={noop}
        onRetryViaUpload={noop}
      />,
    );
    expect(html).toContain('data-testid="queue-drag-handle"');
    expect(html).toContain('data-drag-row="c"');
    expect(html).toMatch(/data-testid="queue-drop-line"[^>]*-bottom-1/);
    // The arrow buttons stay for the keyboard.
    expect(html).toContain('aria-label="Move up"');
    // A row that cannot move gets no handle and no drop line.
    const fixed = row(waitingLibrary, 1);
    expect(fixed).not.toContain("queue-drag-handle");
    expect(fixed).not.toContain("queue-drop-line");
  });

  it("offers Convert first on a waiting game folder, not on a package install", () => {
    const folderRow = item({
      id: "f",
      sourceKind: "game-folder",
      sourcePath: "/Users/me/Games/PPSA00001-app",
      displayName: "PPSA00001-app",
      addr: "10.0.0.2:9113",
      status: "pending",
    });
    const inRouter = (it: QueueItem) =>
      renderToStaticMarkup(
        <MemoryRouter>
          <QueueRow
            item={it}
            onMoveUp={noop}
            onMoveDown={noop}
            onRemove={noop}
            onCancel={noop}
            onRetry={noop}
            onRetryViaUpload={noop}
          />
        </MemoryRouter>,
      );
    expect(inRouter(folderRow)).toContain('data-testid="queue-convert-first"');
    expect(inRouter(waitingLibrary)).not.toContain('data-testid="queue-convert-first"');
    // Outside a router (a bare render) the row still draws, without the button.
    expect(row(folderRow)).not.toContain('data-testid="queue-convert-first"');
  });

  it("a row that failed for lack of room leads with Make room, and an upload can go to another drive", () => {
    const failedRow = (over: Record<string, unknown>) =>
      renderToStaticMarkup(
        <MemoryRouter>
          <QueueRow
            item={item({
              id: "s",
              sourceKind: "file",
              sourcePath: "/g/big.bin",
              displayName: "big.bin",
              resolvedDest: "/data/homebrew/big.bin",
              addr: "10.0.0.2:9113",
              status: "failed",
              error: "no room",
              ...over,
            })}
            onMoveUp={noop}
            onMoveDown={noop}
            onRemove={noop}
            onCancel={noop}
            onRetry={noop}
            onRetryViaUpload={noop}
          />
        </MemoryRouter>,
      );
    const full = failedRow({ errorReason: "preflight_insufficient_space" });
    expect(full).toContain('data-testid="queue-make-room"');
    expect(full).toContain("Use another drive");
    expect(full).toContain("Retry");
    // Inside a game image, freeing the drive does not help.
    expect(failedRow({ errorReason: "preflight_insufficient_space_image" })).not.toContain("queue-make-room");
    const install = failedRow({
      sourceKind: "install",
      install: { via: "library", path: "/p.pkg" },
      noSpace: { neededBytes: 1, drive: "internal" },
    });
    expect(install).toContain('data-testid="queue-make-room"');
    expect(install).not.toContain("Use another drive");
  });

  it("a finished game leads to Play and its page; a mounted image to the home screen", () => {
    const finished = (over: Record<string, unknown>) =>
      renderToStaticMarkup(
        <MemoryRouter>
          <QueueRow
            item={item({
              id: "f",
              sourceKind: "install",
              sourcePath: "ps5:/p.pkg",
              displayName: "Game",
              addr: "10.0.0.2:9113",
              install: { via: "library", path: "/p.pkg" },
              contentId: "UP0000-CUSA01234_00-GAME000000000000",
              category: "gd",
              status: "done",
              installPhase: "done",
              ...over,
            })}
            onMoveUp={noop}
            onMoveDown={noop}
            onRemove={noop}
            onCancel={noop}
            onRetry={noop}
            onRetryViaUpload={noop}
          />
        </MemoryRouter>,
      );
    // Rendered on the server, the store answers with its first state.
    const here = useConnectionStore.getInitialState().host;
    expect(finished({ addr: here })).toContain('data-testid="queue-play"');
    expect(finished({ addr: here })).toContain("Open game page");
    // Play acts on the connected console only.
    expect(finished({ addr: "10.0.0.9" })).not.toContain('data-testid="queue-play"');
    const image = finished({ sourceKind: "image", installPhase: null, contentId: null, mountedAt: "/data/G", homeScreenPath: "/data/G" });
    expect(image).toContain("Add to home screen");
    expect(image).not.toContain('data-testid="queue-play"');
  });

  it("offers Pause on a sending upload, not once its pkg is installing", () => {
    const pkg = (over: Record<string, unknown>) =>
      item({
        id: "p",
        sourceKind: "pkg",
        sourcePath: "/g/p.pkg",
        displayName: "Game P",
        addr: "10.0.0.2:9113",
        status: "running",
        ...over,
      });
    expect(row(pkg({}))).toContain('data-testid="queue-pause"');
    expect(row(pkg({ installPhase: "installing" }))).not.toContain('data-testid="queue-pause"');
    expect(row(pkg({ uploadDone: true }))).not.toContain('data-testid="queue-pause"');
  });

  it("offers Stop install, not Cancel upload, once a package row is installing", () => {
    const stoppable = row(
      item({
        id: "p",
        sourceKind: "pkg",
        sourcePath: "/g/p.pkg",
        displayName: "Game P",
        addr: "10.0.0.2:9113",
        status: "running",
        uploadDone: true,
        installPhase: "installing",
      }),
    );
    expect(stoppable).toContain("Stop this install");
    expect(stoppable).not.toContain("Cancel this upload");
  });

  it("a finished row says why a game is not on the home screen", () => {
    const notes = (over: Record<string, unknown>) =>
      renderToStaticMarkup(
        <FinishedRowNotes
          item={{ sourceKind: "folder", registeredAs: null, mountWarnings: [], mountedAt: null, ...over } as never}
        />,
      );
    expect(notes({ mountWarnings: ["Couldn't add it to the home screen"] })).toContain(
      "Couldn&#x27;t add it to the home screen",
    );
    expect(notes({ registeredAs: "Game" })).toContain("On your PS5 home screen");
    expect(notes({})).toContain("Next: open the game in Games");
    // A plain file has no next step, and a mounted image has already taken it.
    expect(notes({ sourceKind: "file" })).toBe("");
    expect(notes({ sourceKind: "image", mountedAt: "/mnt/x" })).toBe("");
  });

  it("shows only the given console's items", () => {
    const items = [failedStream, waitingLibrary, otherConsole];
    expect(queueItemsForHost(items, "10.0.0.2").map((i) => i.id)).toEqual(["a", "c"]);
    expect(queueItemsForHost(items, undefined)).toHaveLength(3);
  });

  it("offers Retry via upload on a failed stream install that asked for it", () => {
    const html = row(failedStream);
    expect(html).toContain("Retry via upload");
    expect(html).toContain("Retry");
  });

  it("says where an install comes from and where it waits in line", () => {
    expect(row(failedStream)).toContain("Stream install from this computer");
    const waiting = row(waitingLibrary, 1);
    expect(waiting).toContain("Install from the PS5");
    expect(waiting).toContain("Queued (#1)");
    expect(waiting).not.toContain("Overwrite");
  });

  const runningInstall = (over: Record<string, unknown> = {}) =>
    item({
      id: "r",
      sourceKind: "install",
      sourcePath: "pc:/g/big.pkg",
      displayName: "Big Game",
      addr: "10.0.0.2:9113",
      install: { via: "stream", source: "/g/big.pkg" },
      status: "running",
      installPhase: "installing",
      ...over,
    });

  it("shows a running install's phase, bytes, rate and time left in its own row", () => {
    const html = row(
      runningInstall({
        installPct: 13,
        installProgress: {
          phase: "install",
          current: 13_000_000_000,
          total: 100_000_000_000,
          bytesPerSec: 100_000_000,
        },
      }),
    );
    expect(html).toContain("Installing on the PS5");
    expect(html).toContain("13%");
    expect(html).toMatch(/of [\d.]+ GiB/);
    expect(html).toMatch(/\/s/);
    expect(html).toContain("left");
  });

  it("names both legs of a link install", () => {
    const html = row(
      runningInstall({
        installPct: 40,
        installProgress: {
          phase: "transfer",
          current: 4e9,
          total: 1e10,
          bytesPerSec: 50e6,
          originBytesPerSec: 90e6,
        },
      }),
    );
    expect(html).toContain("Sending to the PS5");
    expect(html).toContain("downloading");
    expect(html).toContain("sending");
  });

  it("says it is getting ready, with the status note, before numbers arrive", () => {
    const html = row(runningInstall({ installNote: "Waiting for the PS5 to be ready…" }));
    expect(html).toContain("Getting ready…");
    expect(html).toContain("Waiting for the PS5 to be ready…");
    expect(html).not.toContain("0%");
  });

  it("offers reorder only on waiting rows", () => {
    expect(row(waitingLibrary, 1)).toContain("Move up");
    expect(row(runningInstall())).not.toContain("Move up");
    expect(row(failedStream)).not.toContain("Move up");
  });

  it("orders a console's rows: running, then waiting in run order, then finished", () => {
    const done = item({ ...waitingLibrary, id: "d", status: "done", completedAt: 5 });
    const update = item({ ...waitingLibrary, id: "u", category: "gp" });
    const baseGame = item({ ...waitingLibrary, id: "g", category: "gd" });
    const sections = queueSections([done, update, failedStream, runningInstall(), baseGame]);
    expect(sections.map((s) => s.key)).toEqual(["now", "next", "finished"]);
    expect(sections[0].items.map((i) => i.id)).toEqual(["r"]);
    // base before update, whatever the list order
    expect(sections[1].items.map((i) => i.id)).toEqual(["g", "u"]);
    // a failure wants a decision, so it leads the finished rows
    expect(sections[2].items.map((i) => i.id)).toEqual(["a", "d"]);
  });

  it("leaves out empty sections", () => {
    expect(queueSections([waitingLibrary]).map((s) => s.key)).toEqual(["next"]);
  });

  it("titles the panel Queue", () => {
    expect(en.queue_title).toBe("Queue");
  });

  describe("row art (spec 2026-10-22 §2)", () => {
    const folder = (over: Record<string, unknown> = {}) =>
      item({
        id: "f",
        sourceKind: "game-folder",
        sourcePath: "/Users/me/Games/PPSA00001-app",
        displayName: "PPSA00001-app",
        addr: "10.0.0.2:9113",
        resolvedDest: "/data/homebrew/PPSA00001-app",
        status: "pending",
        ...over,
      });
    const sourceArt = {
      icon: "data:image/png;base64,AA==",
      title: "Astro's Playroom",
      contentId: "UP9000-PPSA00001_00-ASTROSPLAYROOM00",
      titleId: "PPSA00001",
      size: 1,
    };

    it("never sends a path on this computer to the console's icon route", () => {
      expect(queueRowIcon(folder(), null).gamePath).toBeNull();
      expect(queueRowIcon(folder({ status: "running" }), null).gamePath).toBeNull();
      expect(queueRowIcon(folder({ status: "failed" }), null).gamePath).toBeNull();
      const html = row(folder());
      expect(html).not.toContain(encodeURIComponent("/Users/me/Games"));
      expect(html).not.toContain("game-icon");
    });

    it("uses the console's copy of a folder once the upload put it there", () => {
      expect(queueRowIcon(folder({ status: "done" }), null).gamePath).toBe("/data/homebrew/PPSA00001-app");
    });

    it("puts the source's icon first and fills a missing title id from the source", () => {
      const icon = queueRowIcon(folder(), sourceArt);
      expect(icon.sourceSrc).toBe(sourceArt.icon);
      expect(icon.titleId).toBe("PPSA00001");
      // The queued content id wins over the source's.
      expect(
        queueRowIcon(
          item({ sourceKind: "pkg", contentId: "EP0001-CUSA00002_00-0000000000000000", status: "pending" }),
          sourceArt,
        ).titleId,
      ).toBe("CUSA00002");
    });

    it("names a row by the source's title only when its name is just the file's name", () => {
      expect(queueRowName(folder(), undefined, sourceArt.title, "/Users/me/Games/PPSA00001-app")).toBe(
        "Astro's Playroom",
      );
      const offer = item({ sourceKind: "install", displayName: "Game · Update 1.02" });
      expect(queueRowName(offer, undefined, sourceArt.title, "/pc/g-patch.pkg")).toBe("Game · Update 1.02");
      expect(queueRowName(item({ sourceKind: "pkg", displayName: "x.pkg" }), undefined, "T", "/x.pkg")).toBe("T");
    });
  });
});

describe("Cancel and Remove on a row that has sent data", () => {
  const upload = (over: Record<string, unknown>) =>
    item({
      id: "u",
      sourceKind: "folder",
      sourcePath: "/g/Game",
      displayName: "Game",
      addr: "10.0.0.2:9113",
      resolvedDest: "/data/homebrew/Game",
      totalBytes: 1000,
      ...over,
    });

  it("asks before deleting what the PS5 has: running, paused and failed rows with bytes sent", () => {
    expect(rowLosesSentData(upload({ status: "running", bytesSent: 400, startedAt: 5 }))).toBe(true);
    expect(rowLosesSentData(upload({ status: "pending", bytesSent: 400, interrupted: true }))).toBe(true);
    expect(rowLosesSentData(upload({ status: "failed", bytesSent: 400, error: "x" }))).toBe(true);
  });

  it("does not ask when there is nothing on the PS5 to lose", () => {
    // Waiting, never ran.
    expect(rowLosesSentData(upload({ status: "pending" }))).toBe(false);
    // Running, nothing sent yet.
    expect(rowLosesSentData(upload({ status: "running", startedAt: 5 }))).toBe(false);
    // Finished: removing the row keeps the game.
    expect(rowLosesSentData(upload({ status: "done", bytesSent: 1000, startedAt: 5 }))).toBe(false);
    expect(rowLosesSentData(upload({ status: "running", bytesSent: 1000, startedAt: 5, uploadDone: true }))).toBe(false);
    // An install sends a package the PS5 keeps or drops itself.
    expect(
      rowLosesSentData(upload({ status: "running", sourceKind: "install", bytesSent: 400, startedAt: 5 })),
    ).toBe(false);
  });

  it("names the Cancel button for screen readers", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <QueueRow
          item={upload({ status: "running", bytesSent: 400, startedAt: 5 })}
          onMoveUp={() => {}}
          onMoveDown={() => {}}
          onRemove={() => {}}
          onCancel={() => {}}
          onRetry={() => {}}
          onRetryViaUpload={() => {}}
        />
      </MemoryRouter>,
    );
    expect(html).toMatch(/data-testid="queue-cancel"[^>]*aria-label="Cancel this upload/);
    expect(en.queue_sent_deleted_body).toContain("deleted from the PS5");
  });
});
