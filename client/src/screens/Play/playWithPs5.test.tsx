import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

// Play with a PS5 added (its own file: a server render reads the roster store's first state, so the
// PS5 is put in through the store's hook here). The stream and the guest side are stand-ins.
vi.mock("./StreamPanel", () => ({
  StreamPanel: ({ together }: { together?: boolean }) => <div data-testid="stream-panel" data-together={String(!!together)} />,
}));
vi.mock("./JoinAFriend", () => ({ JoinAFriend: () => <div data-testid="join-a-friend" /> }));
vi.mock("../../state/roster", async (orig) => {
  const real = (await orig()) as typeof import("../../state/roster");
  const withPs5 = { ...real.useRosterStore.getState(), profiles: [{ id: "p1", name: "Living room", host: "192.168.1.100" }], active_id: "p1" };
  const hook = <T,>(pick: (s: typeof withPs5) => T) => pick(withPs5);
  return { ...real, useRosterStore: Object.assign(hook, real.useRosterStore) };
});

describe("Play with a PS5 added", () => {
  it("Play here, Another device and Rooms, in that order; Play here first (Receive is on Share)", async () => {
    const { default: PlayScreen } = await import("./index");
    const out = renderToStaticMarkup(
      <MemoryRouter initialEntries={["/play"]}>
        <PlayScreen />
      </MemoryRouter>,
    );
    const radios = [...out.matchAll(/role="radio" aria-checked="(true|false)"[^>]*>(?:<svg[\s\S]*?<\/svg>)?([^<]+)</g)].map((m) => [m[2], m[1]]);
    expect(radios).toEqual([
      ["Play here", "true"],
      ["Another device", "false"],
      ["Rooms", "false"],
    ]);
    expect(out).toContain('data-testid="stream-panel" data-together="false"');
    expect(out).not.toContain("play-no-ps5");
    // the first import loads the whole Play screen (its room setup too): seconds on a busy machine
  }, 20_000);
});
