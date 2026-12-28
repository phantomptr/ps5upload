// @ts-expect-error -- the app tsconfig has no node types; Vitest runs this under Node.
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import { AppLogo } from "./AppLogo";

it("is part of the page, so there is no file that can fail to load (#1394)", () => {
  expect(renderToStaticMarkup(<AppLogo />)).toContain('src="data:image/png;base64,');
});

it("is the same picture as the tab's icon", () => {
  const read = (p: string) => readFileSync(new URL(p, import.meta.url)).toString("base64");
  expect(read("../assets/logo.png")).toBe(read("../../public/logo-square.png"));
});
