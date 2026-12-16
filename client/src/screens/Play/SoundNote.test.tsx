// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";

import { SoundNote } from "./SoundNote";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let undo: (() => void) | null = null;
afterEach(() => undo?.());

function show(reason: string): HTMLElement {
  const el = document.body.appendChild(document.createElement("div"));
  const root = createRoot(el);
  act(() => root.render(<SoundNote key={reason} reason={reason} low={false} testId="note">why</SoundNote>));
  undo = () => {
    act(() => root.unmount());
    el.remove();
  };
  return el;
}

it("the silent-sound note closes and stays closed in the next session; another reason shows (#1254)", () => {
  const el = show("device");
  expect(el.textContent).toContain("why");
  act(() => el.querySelector<HTMLButtonElement>('[data-testid="note-dismiss"]')!.click());
  expect(el.textContent).toBe("");
  undo?.();
  expect(show("device").textContent).toBe("");
  undo?.();
  expect(show("none").textContent).toContain("why");
});
