import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import type { GameView } from "../../api/games";
import { useUploadQueueStore, type QueueItem } from "../../state/uploadQueue";
import { GamePackages } from "./GamePackages";

const TID = "PPSA34056";
const HOST = "192.168.18.243";
const GAME = "Rayman Legends Retold";
const CID = `EP0001-${TID}_00-RLRDELUXEPACK005`;
const PATH = `/files/Downloads/Rayman/DLC/${CID}.pkg`;

// One add-on of the game in the collection on this computer, which the console lacks.
const view = {
  consoles: [{ host: HOST, installed: true, version: "01.000.000" }],
  copies: [
    {
      root: "/files",
      container: "",
      name: `${CID}.pkg`,
      type: "pkg",
      path: `DLC/${CID}.pkg`,
      absolute_path: PATH,
      size_bytes: 1320867,
      added_ts: 0,
      pkg: {
        title_id: TID,
        content_id: CID,
        kind: "dlc",
        version: "01.000.000",
        title: "Betilla",
        complete: true,
      },
    },
  ],
} as unknown as GameView;

const queueItem = (status: QueueItem["status"]) =>
  ({
    id: "q1",
    addr: HOST,
    sourceKind: "install",
    sourcePath: PATH,
    install: { via: "stream", source: PATH },
    status,
  }) as unknown as QueueItem;

const render = () =>
  renderToStaticMarkup(
    <MemoryRouter>
      <GamePackages
        titleId={TID}
        title={GAME}
        host={HOST}
        view={view}
        kind="addons"
        installed={[]}
        inventoryReady
      />
    </MemoryRouter>,
  );

/** The Install button of the not-installed row. */
const hasInstallButton = (html: string) =>
  />\s*(<[^>]+>\s*)*Install\s*</.test(html.replace(/<svg[\s\S]*?<\/svg>/g, ""));

/** The queue the tab sees. A server render reads the store's initial state (zustand's server
 *  snapshot is `getInitialState()`, the store's own object), so that object is what is set. */
const initial = useUploadQueueStore.getInitialState();
const initialItems = initial.items;
function setQueue(items: QueueItem[]) {
  useUploadQueueStore.setState({ items });
  (initial as { items: QueueItem[] }).items = items;
}

afterEach(() => {
  (initial as { items: QueueItem[] }).items = initialItems;
  useUploadQueueStore.setState({ items: [] });
});

describe("Add-ons tab: a package from this computer on its way in", () => {
  it("offers Install while nothing of it is in the queue", () => {
    setQueue([]);
    const html = render();
    expect(html).toContain("Betilla");
    expect(hasInstallButton(html)).toBe(true);
    expect(html).not.toContain("Installing…");
  });

  it("says Queued while its stream install waits", () => {
    setQueue([queueItem("pending")]);
    const html = render();
    expect(html).toContain("Queued");
    expect(hasInstallButton(html)).toBe(false);
  });

  it("says Installing… while its stream install runs", () => {
    setQueue([queueItem("running")]);
    const html = render();
    expect(html).toContain("Installing…");
    expect(hasInstallButton(html)).toBe(false);
  });

  it("the Updates tab says the same about an update", () => {
    const UPD = `EP0001-${TID}_00-RAYMANUPDATE0000`;
    const upPath = `/files/Downloads/Rayman/${UPD}-v01.002.pkg`;
    const v = {
      ...view,
      copies: [
        {
          ...view.copies[0],
          name: `${UPD}.pkg`,
          absolute_path: upPath,
          pkg: {
            title_id: TID,
            content_id: UPD,
            kind: "patch",
            version: "01.002.000",
            title: "",
            complete: true,
          },
        },
      ],
    } as unknown as GameView;
    setQueue([
      {
        ...queueItem("running"),
        sourcePath: upPath,
        install: { via: "stream", source: upPath },
      } as never,
    ]);
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <GamePackages
          titleId={TID}
          title={GAME}
          host={HOST}
          view={v}
          kind="updates"
          installed={[]}
          inventoryReady
        />
      </MemoryRouter>,
    );
    expect(html).toContain("v01.002.000");
    expect(html).toContain("Installing…");
    expect(hasInstallButton(html)).toBe(false);
  });

  it("does not count another console's install", () => {
    setQueue([{ ...queueItem("running"), addr: "192.168.18.50" }]);
    expect(render()).not.toContain("Installing…");
  });
});
