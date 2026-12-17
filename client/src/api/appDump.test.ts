import { afterEach, describe, expect, it, vi } from "vitest";

import { appDump } from "./appDump";

describe("appDump request", () => {
  afterEach(() => vi.unstubAllGlobals());
  const ok = () => new Response(JSON.stringify({ path: "/x/PPSA01234-app", files: 3, bytes: 9 }), { status: 200 });

  // #1263
  it("sends to_computer only for a dump to the computer", async () => {
    const f = vi.fn(async () => ok());
    vi.stubGlobal("fetch", f);
    const base = { titleId: "PPSA01234", dest: "/mnt/usb0/ps5upload-dumps", decrypt: false, fself: false, dlc: true };
    await appDump("10.0.0.2", base, 7);
    expect(JSON.parse(String((f.mock.calls[0] as unknown[])[1] && ((f.mock.calls[0] as unknown[])[1] as RequestInit).body))).not.toHaveProperty("to_computer");
    const r = await appDump("10.0.0.2", { ...base, toComputer: "/Users/a/Games" }, 8);
    const body = JSON.parse(String(((f.mock.calls[1] as unknown[])[1] as RequestInit).body));
    expect(body.to_computer).toBe("/Users/a/Games");
    expect(body.op_id).toBe(8);
    expect(r.files).toBe(3);
  });
});
