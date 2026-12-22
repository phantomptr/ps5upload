import { expect, it } from "vitest";

import { isAbsence } from "./invokeLogged";

it("a folder or file that isn't there is an answer, not a failed command", () => {
  const list = "engine HTTP 404 Not Found: payload rejected FS_LIST_DIR(/mnt/usb6/ps5_autoloader): fs_list_dir_opendir_errno_2";
  expect(isAbsence("ps5_list_dir", list)).toBe(true);
  expect(isAbsence("fs_read_preview", "fs_read: payload rejected FS_READ(/data/x.log): fs_read_stat_failed")).toBe(true);
  // Refused (13) or failing drives (22) stay warnings, and so does anything else.
  expect(isAbsence("ps5_list_dir", list.replace("errno_2", "errno_13"))).toBe(false);
  expect(isAbsence("ps5_list_dir", list.replace("errno_2", "errno_22"))).toBe(false);
  expect(isAbsence("ps5_volumes", list)).toBe(false);
});
