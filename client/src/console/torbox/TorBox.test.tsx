import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TorBoxView, type TorBoxViewProps } from "./TorBox";
import type { TorboxItem } from "./model";

const noop = () => {};

const base = (over: Partial<TorBoxViewProps> = {}): TorBoxViewProps => ({
  signedIn: null,
  signin: null,
  note: null,
  kind: "torrents",
  items: null,
  loadFailed: false,
  sending: new Set(),
  started: null,
  error: null,
  onSignIn: noop,
  onSignOut: noop,
  onKind: noop,
  onSend: noop,
  ...over,
});

const render = (over: Partial<TorBoxViewProps> = {}) => renderToStaticMarkup(<TorBoxView {...base(over)} />);

const pkgItem: TorboxItem = {
  id: 77,
  name: "Game Pack",
  finished: true,
  files: [
    { id: 3, name: "GAME.pkg", size: 2048 },
    { id: 4, name: "notes.txt", size: 10 },
  ],
};

describe("TorBox section", () => {
  it("asks to sign in when there is no sign-in yet", () => {
    const html = render({ signedIn: false });
    expect(html).toContain("Sign in to TorBox</span>");
    expect(html).not.toContain("data-torbox-code");
  });

  it("shows the code and TorBox's page while the sign-in waits", () => {
    const html = render({
      signedIn: false,
      signin: {
        user_code: "ABCD-1234",
        verify_url: "https://torbox.app/link",
        expires_in: 600,
        interval: 5,
      },
    });
    expect(html).toContain("ABCD-1234");
    expect(html).toContain("https://torbox.app/link");
    expect(html).toContain("Waiting for TorBox to approve the sign-in");
    expect(html).not.toContain("Sign in to TorBox</span>");
  });

  it("says why a sign-in ended without a key", () => {
    expect(render({ signedIn: false, note: "expired" })).toContain("The code ran out. Start the sign-in again.");
    expect(render({ signedIn: false, note: "denied" })).toContain("TorBox did not approve the sign-in.");
  });

  it("lists finished packages with a Download to PS5 button", () => {
    const html = render({ signedIn: true, items: [pkgItem] });
    expect(html).toContain("GAME.pkg");
    expect(html).toContain('data-torbox-send="3"');
    expect(html).toContain("Download to PS5");
  });

  it("gives a file that is not a package no button, and says why", () => {
    const html = render({ signedIn: true, items: [pkgItem] });
    expect(html).not.toContain('data-torbox-send="4"');
    expect(html).toContain("Only packages can be downloaded here");
  });

  it("holds an unfinished download back and says it is still going", () => {
    const html = render({ signedIn: true, items: [{ ...pkgItem, finished: false }] });
    expect(html).not.toContain('data-torbox-send="3"');
    expect(html).toContain("Still downloading on TorBox");
  });

  it("marks the kind on screen and disables a send that is on its way", () => {
    const html = render({ signedIn: true, items: [pkgItem], kind: "usenet", sending: new Set([3]) });
    expect(html).toContain('aria-pressed="true" data-torbox-kind="usenet"');
    expect(html).toContain('aria-pressed="false" data-torbox-kind="torrents"');
    expect(html).toContain('data-torbox-send="3" aria-disabled="true"');
  });

  it("confirms a started send on its file", () => {
    const html = render({ signedIn: true, items: [pkgItem], started: 3 });
    expect(html).toContain("Download started. Follow it in the Queue.");
  });

  it("says when the list is empty, still loading, or could not load", () => {
    expect(render({ signedIn: true, items: [] })).toContain("Nothing here yet.");
    expect(render({ signedIn: true, items: null })).toContain("Loading your list");
    expect(render({ signedIn: true, items: null, loadFailed: true })).toContain(
      "TorBox could not be reached.",
    );
  });
});
