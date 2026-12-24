import { describe, expect, it } from "vitest";
import { isSystemPath } from "./consolePath";

describe("the PS5's own partitions", () => {
  it.each(["/system", "/system_data/priv/mms/app.db", "/system_ex/app"])("%s", (p) => expect(isSystemPath(p)).toBe(true));
  it.each(["/data/system", "/systematic", "/user/system_data", "/mnt/usb0/system", ""])("not %s", (p) =>
    expect(isSystemPath(p)).toBe(false),
  );
});
