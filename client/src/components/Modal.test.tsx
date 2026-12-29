import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import { Modal } from "./Modal";

const TEXT = "Backup progress";
const body = (el: React.ReactElement) =>
  /<div class="min-h-0 flex-1 overflow-y-auto ([^"]*)">/.exec(renderToStaticMarkup(el))?.[1];

describe("a dialog's inner spacing (#1413)", () => {
  it("is there when the dialog says nothing", () => {
    expect(
      body(
        <Modal open onClose={() => {}} title={TEXT}>
          {TEXT}
        </Modal>,
      ),
    ).toBe("px-4 py-4 sm:px-6");
  });

  it("is left to a body that pads itself", () => {
    expect(
      body(
        <Modal open onClose={() => {}} title={TEXT} bodyClassName="">
          <div className="p-4">{TEXT}</div>
        </Modal>,
      ),
    ).toBe("");
  });
});
