import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { RoomClosedCard } from "./PlayTogether";

// After Close room the panel shows this, not a new room (Your room used to open one at once, so
// closing seemed to do nothing).
describe("RoomClosedCard", () => {
  it("says the room is closed and offers a new one", () => {
    const out = renderToStaticMarkup(<RoomClosedCard onOpen={() => {}} onHide={() => {}} />);
    expect(out).toContain('data-testid="pt-room-closed"');
    expect(out).toContain("This room is closed.");
    expect(out).toContain('data-testid="pt-room-reopen"');
    expect(out).toContain("Open a new room");
  });
});
