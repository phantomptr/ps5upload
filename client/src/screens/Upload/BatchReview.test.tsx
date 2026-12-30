import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import { BatchReview, type BatchReviewProps } from "./BatchReview";

const row = (id: string, over: object = {}) =>
  ({
    id,
    path: `/g/${id}`,
    isDir: true,
    size: null,
    include: true,
    status: "ready",
    source: { kind: "game-folder", path: `/g/${id}`, meta: null, wrappedHint: null, zipInfo: null },
    error: null,
    password: null,
    ...over,
  }) as BatchReviewProps["rows"][number];

const props = (over: Partial<BatchReviewProps> = {}): BatchReviewProps => ({
  rows: [row("A"), row("B", { status: "needs-password", source: null, path: "/dl/B.rar", isDir: false })],
  check: { issues: new Map(), skip: new Set(), space: [], blocked: false, blocking: new Set() },
  destFor: (r) => (r.source ? `/data/homebrew/${r.id}` : null),
  sizeFor: () => 1024,
  kindLabel: () => "Game folder",
  destination: <div data-slot="destination" />,
  strategy: "resume",
  onStrategy: () => {},
  options: null,
  addCount: 1,
  canAdd: true,
  onAdd: () => {},
  onRemove: () => {},
  onInclude: () => {},
  onPassword: () => {},
  onClear: () => {},
  ...over,
});

describe("the Upload review list", () => {
  it("shows each source, where it lands, and asks an encrypted archive for its password", () => {
    const out = renderToStaticMarkup(<BatchReview {...props()} />);
    expect(out).toContain("2 sources");
    expect(out).toContain("→ /data/homebrew/A");
    expect(out).toContain('type="password"');
    expect(out).toContain("Add 1 to queue");
    expect(out).toContain(`data-slot="destination"`);
  });

  it("shows what blocks adding, and disables Add", () => {
    const out = renderToStaticMarkup(
      <BatchReview
        {...props({
          canAdd: false,
          check: {
            issues: new Map([["A", [{ key: "batch_same_dest", vars: { dest: "/x" }, text: "same destination as another row (/x); remove one" }]]]),
            skip: new Set(),
            space: [{ key: "batch_space_short", vars: { drive: "/data", size: "2 GB", free: "1 GB" }, text: "/data: needs 2 GB, only 1 GB free" }],
            blocked: true,
            blocking: new Set(["A"]),
          },
        })}
      />,
    );
    expect(out).toContain("same destination as another row (/x)");
    expect(out).toContain("/data: needs 2 GB, only 1 GB free");
    expect(out).toMatch(/<button[^>]*disabled=""[^>]*>(?:(?!<\/button>)[\s\S])*Upload 1 now/);
  });

  it("leads with one Install when the list holds packages, and says what else goes", () => {
    const list = (over: Partial<BatchReviewProps>) =>
      renderToStaticMarkup(
        <BatchReview {...props({ installCount: 2, restCount: 0, canInstall: true, onInstall: () => {}, ...over })} />,
      );
    const out = list({});
    expect(out).toMatch(/data-testid="batch-install"[^>]*>(?:(?!<\/button>)[\s\S])*Install 2/);
    expect(out).toContain("Add 2 to queue");
    // No second button to choose between the two ways: the other one is behind More actions.
    expect(out).not.toContain("Upload 1 now");
    expect(out).not.toContain("Stream &amp; install");
    expect(out).toContain('aria-label="More actions"');
    expect(list({ restCount: 1 })).toContain("Install 2 and upload 1");
  });

  it("offers no Install without packages", () => {
    const out = renderToStaticMarkup(<BatchReview {...props({ installCount: 0, onInstall: () => {} })} />);
    expect(out).not.toContain("batch-install");
    expect(out).toContain("Upload 1 now");
  });

  it("lets each archive be unpacked or sent as it is, and asks when nothing is chosen (#645)", () => {
    const arc = (id: string, archiveChoice: "unpack" | "as-is" | null) =>
      row(id, {
        path: `/dl/${id}.zip`,
        isDir: false,
        archiveChoice,
        source: { kind: "archive", path: `/dl/${id}.zip`, meta: null, wrappedHint: null, zipInfo: null },
      });
    const out = renderToStaticMarkup(
      <BatchReview {...props({ rows: [arc("A", "as-is"), arc("B", null)], onArchiveChoice: () => {} })} />,
    );
    expect(out.match(/data-testid="batch-archive-as-is"/g)).toHaveLength(2);
    expect(out).toMatch(/aria-checked="true"[^>]*data-testid="batch-archive-as-is"/);
    expect(out).toContain("Choose: unpack it, or send it as it is");
  });

  it("lets each package be installed or copied as a file, even a refused one", () => {
    const pkg = (id: string, pkgChoice: "install" | "copy", over: object = {}) =>
      row(id, {
        path: `/dl/${id}.pkg`,
        isDir: false,
        pkgChoice,
        source: { kind: pkgChoice === "copy" ? "file" : "pkg", path: `/dl/${id}.pkg`, meta: null, wrappedHint: null, zipInfo: null },
        ...over,
      });
    const out = renderToStaticMarkup(
      <BatchReview
        {...props({
          rows: [
            pkg("A", "copy"),
            pkg("B", "install", { status: "error", include: false, source: null, error: "split" }),
            row("C"),
          ],
          onPkgChoice: () => {},
        })}
      />,
    );
    expect(out.match(/data-testid="pkg-choice-copy"/g)).toHaveLength(2);
    expect(out).toMatch(/aria-checked="true"[^>]*data-testid="pkg-choice-copy"/);
    expect(out).toMatch(/aria-checked="true"[^>]*data-testid="pkg-choice-install"/);
    expect(out).toContain("Copy as a file");
  });
});

describe("a list of thousands", () => {
  it("draws the first rows, and any that waits for an answer", () => {
    const rows = Array.from({ length: 3000 }, (_, i) => row(`f${i}`));
    rows[2500] = row("locked", { status: "needs-password", source: null, path: "/dl/locked.rar", isDir: false });
    const html = renderToStaticMarkup(<BatchReview {...props({ rows })} />);
    expect(html.match(/<li/g)).toHaveLength(101);
    expect(html).toContain("locked.rar");
    expect(html).toContain("Show more rows (2899 left)");
  });
});
