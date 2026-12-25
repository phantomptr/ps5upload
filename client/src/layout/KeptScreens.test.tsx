import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import { KeptScreens } from "./KeptScreens";

afterEach(() => vi.unstubAllGlobals());

describe("the screens kept behind the one on show", () => {
  // The browser's address changes at the click, the page a moment later. The shell used the
  // browser's: on a busy computer the old page was built again under the new address.
  it("goes by the router's address while the browser's is already the next one", () => {
    vi.stubGlobal("location", { pathname: "/tasks", search: "", hash: "" });
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={["/faq"]}>
        <Routes>
          <Route element={<KeptScreens className="x" />}>
            <Route path="/faq" element={<hr id="help" />} />
            <Route path="/tasks" element={<hr id="tasks" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    expect(html).toContain('data-screen="/faq"');
    expect(html).toContain('id="help"');
    expect(html).not.toContain("tasks");
  });
});
