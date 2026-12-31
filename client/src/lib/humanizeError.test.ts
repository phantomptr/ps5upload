import { describe, expect, it } from "vitest";

import { caughtText, humanizeCaught, humanizePs5Error, humanizeUninstallError, isPairPending, missingRarVolume } from "./humanizeError";
import en from "../i18n/locales/en";

describe("humanizePs5Error", () => {
  it("says that the PS5 is going to rest when the helper refuses for it", () => {
    expect(humanizePs5Error("AVA1 error 9: falling_asleep: the PS5 is going into rest mode or turning off")).toBe(
      "The PS5 is going into rest mode.",
    );
  });

  it("words this computer's lack of room in the user's language", () => {
    expect(humanizePs5Error("engine HTTP 507: Not enough space: needs 12.5 GiB, 1.0 GiB free.")).toBe(
      "Not enough free space on this computer: it needs 12.5 GiB, and 1.0 GiB is free. Free some space and try again.",
    );
  });

  it("says a link's file changed in the user's language", () => {
    expect(
      humanizePs5Error(
        "the file at this link changed while it was being read, so what was read so far can't be finished with it; start again",
      ),
    ).toBe(en.err_link_changed);
  });

  it("says which folder macOS is holding behind its dialog, and to click Allow (#1022)", () => {
    // The engine's 403 when the first read waited past its patience (local_access.rs).
    const m = humanizePs5Error(
      "engine HTTP 403: PS5Upload is still waiting to read your Documents folder (/Users/me/Documents/game). macOS is probably asking … (mac_folder_access_waiting:Documents)",
    );
    expect(m).toBe(en.err_mac_folder_waiting.replace("{folder}", en.err_mac_place_documents));
    expect(m).toContain("hidden behind other windows");
    expect(m).toContain("click Allow");
  });

  it("says where in System Settings to allow a folder macOS refused (#1022)", () => {
    const want = (place: string, sw: string) =>
      en.err_mac_folder_denied.replace("{folder}", place).replace("{switch}", sw);
    // The engine's own sentence, by its token.
    expect(humanizePs5Error("engine HTTP 403: macOS is not letting … (mac_folder_access_denied:Desktop)")).toBe(
      want(en.err_mac_place_desktop, en.err_mac_switch_desktop),
    );
    // A refusal mid-transfer, as the OS words it (EPERM and EACCES).
    expect(
      humanizePs5Error("open /Users/me/Downloads/game/eboot.bin: Operation not permitted (os error 1)"),
    ).toBe(want(en.err_mac_place_downloads, en.err_mac_switch_downloads));
    expect(humanizePs5Error("read_dir /Users/me/Documents: Permission denied (os error 13)")).toBe(
      want(en.err_mac_place_documents, en.err_mac_switch_documents),
    );
    expect(humanizePs5Error("cannot read source /Volumes/NAS/games/x.pkg: Operation not permitted (os error 1)")).toBe(
      want(en.err_mac_place_volumes, en.err_mac_switch_volumes),
    );
    expect(want(en.err_mac_place_documents, en.err_mac_switch_documents)).toContain(
      "Privacy & Security › Files and Folders, turn on Documents Folder under PS5Upload",
    );
  });

  it("leaves permission errors outside macOS's guarded folders alone", () => {
    // The console's own paths, and a folder of the home that macOS does not guard.
    const ps5 = "open /mnt/usb0/game/x: Permission denied (os error 13)";
    expect(humanizePs5Error(ps5)).not.toBe(
      en.err_mac_folder_denied.replace("{folder}", en.err_mac_place_volumes).replace("{switch}", en.err_mac_switch_volumes),
    );
    expect(humanizePs5Error("open /Users/me/Games/x: Permission denied (os error 13)")).not.toContain("System Settings");
    // A guarded folder's name, but no refusal.
    expect(humanizePs5Error("source directory not found or not a directory: /Users/me/Documents/x")).not.toContain(
      "System Settings",
    );
  });

  it("says in words why a folder's title ID is not put on the home screen", () => {
    // The helper's codes (install_guard.h) reached the user as they are.
    expect(humanizePs5Error("engine HTTP 502: register_system_title")).toBe(en.err_register_system_title);
    expect(humanizePs5Error("register failed: register_title_id_unsafe")).toBe(en.err_register_title_id_unsafe);
    expect(en.err_register_system_title).not.toMatch(/register_/);
    expect(en.err_register_title_id_unsafe).toContain("PPSA01234");
  });

  it("says the next step for a pairing the PS5 refuses as pending (80108b03)", () => {
    const m = humanizePs5Error("registration failed (HTTP 403): anything (reason 80108B03)");
    expect(m).toBe(en.err_pair_pending);
    expect(m).toContain("Enable Remote Play");
    expect(m).toContain("Pair again");
    // A PS5 that says "You're not signed in" refuses: the user has to show as signed in, and
    // pairing with the PIN is the way left when it still refuses.
    expect(m).toContain("Users and Accounts");
    expect(m).toContain(en.play_setup_pair_with_pin);
    // A user the PS5 removed after an account ID change is refused the same way (#971): the cause
    // known and the way out are in the list.
    expect(m).toContain("system language was changed");
    expect(m).toContain("original language");
    expect(isPairPending("registration failed (HTTP 403): x (reason 80108b03)")).toBe(true);
    expect(isPairPending("registration failed (HTTP 403): x (reason 80108b09)")).toBe(false);
  });

  it("says the changed-language cause of a refused pairing in every language (#971)", () => {
    const mods = import.meta.glob<{ default: Record<string, string> }>("../i18n/locales/*.ts", { eager: true });
    const seen = Object.entries(mods).filter(([f]) => !f.endsWith("/types.ts"));
    expect(seen.length).toBe(21);
    // The sentence is the last one; a language left at the old text would be as short as before.
    const japan = /jap[oaóá]n|japão|japoń|giappon|япон|日本|日版|일본|jepang|nhật|ญี่ปุ่น|जापान|জাপান|اليابان|ژاپن/i;
    for (const [file, mod] of seen) {
      const t = mod.default;
      expect(t.err_pair_pending, file).toMatch(japan);
      for (const key of ["profile.accountId.language_cause", "profile.accountId.user_gone_body"]) {
        expect(t[key], `${file} ${key}`).toBeTruthy();
      }
      expect(t["profile.accountId.language_cause"], file).toMatch(japan);
      expect(t["profile.accountId.user_gone_body"], file).toContain("{user}");
    }
  });

  it("names the PIN pairing button the way each language's setup screen shows it", async () => {
    const mods = import.meta.glob<{ default: Record<string, string> }>("../i18n/locales/*.ts", { eager: true });
    const seen = Object.entries(mods).filter(([f]) => !f.endsWith("/types.ts"));
    expect(seen.length).toBe(21);
    for (const [file, mod] of seen) {
      const t = mod.default;
      expect(t.err_pair_pending, file).toContain(t.play_setup_pair_with_pin);
      expect(t.err_pair_pending, file).toContain("80108b03");
    }
  });

  it("returns empty input unchanged", () => {
    expect(humanizePs5Error("")).toBe("");
  });

  it("passes through unrecognized messages as-is", () => {
    // Passthrough matters — we never want to silently rewrite a
    // message we don't understand, because that hides diagnostic
    // signal from bug reports.
    expect(humanizePs5Error("some brand new error")).toBe(
      "some brand new error",
    );
  });

  it("surfaces local source-walk failures verbatim", () => {
    const raw = "can't read source folder: /Users/me/game";
    expect(humanizePs5Error(raw)).toBe(raw);
  });

  describe("mid-transfer network errors", () => {
    it.each([
      "read frame header failed",
      "unexpected EOF",
      "unexpectedeof on read",
      "connection reset by peer",
      "broken pipe",
    ])("maps %s to the reload hint", (raw) => {
      expect(humanizePs5Error(raw)).toMatch(
        /PS5 stopped responding.*Reload the payload/i,
      );
    });
  });

  describe("PS5 unreachable", () => {
    it("maps mgmt-port refused → mgmt hint", () => {
      expect(humanizePs5Error("connect to 192.168.1.5:9114: refused")).toMatch(
        /management service/i,
      );
    });
    it("maps the helper's single port (:9120) refused → reachability hint", () => {
      expect(humanizePs5Error("connect to 192.168.1.5:9120: refused")).toMatch(
        /Can't reach your PS5/i,
      );
    });
    it("words the engine's console_unreachable (game check, covers) as the reachability hint", () => {
      expect(humanizePs5Error("console_unreachable")).toBe(en.err_connect_mgmt);
    });
    it("maps transfer-port refused → transfer hint", () => {
      expect(
        humanizePs5Error("connect to 192.168.1.5:9113: refused"),
      ).toMatch(/file transfer/i);
    });
  });

  describe("RAR archive errors", () => {
    it("maps rar_password_required → password-protected prompt", () => {
      expect(humanizePs5Error("rar_password_required")).toMatch(
        /password-protected/i,
      );
    });
    it("maps rar_password_wrong → wrong-password copy", () => {
      expect(humanizePs5Error("rar_password_wrong")).toMatch(/wrong password/i);
    });
    it("maps the Android 501 body → unsupported copy", () => {
      expect(humanizePs5Error("RAR is not supported on this build")).toMatch(
        /aren't supported on phones/i,
      );
    });
    it("maps an unsafe entry path → safety refusal copy", () => {
      expect(
        humanizePs5Error(
          'rar contains an unsafe or invalid entry path: "../escape"',
        ),
      ).toMatch(/outside the destination|refused for safety/i);
    });
    it("maps a refused zip entry path → extract-and-upload copy", () => {
      expect(
        humanizePs5Error(
          'zip contains an unsafe or invalid entry path: "Game\\sce_sys\\param.json"',
        ),
      ).toMatch(/upload the folder instead/i);
    });
    /* The engine now checks the volume set itself, so a generic failure
     * means the parts really are all present. Telling the user to "select
     * the FIRST part and put every volume in one folder" was the old copy,
     * and it was reported by a user who had done exactly that — the advice
     * was unactionable, so the message must no longer give it. */
    it.each([
      "open rar: archive open error",
      "read rar header: bad data",
      "extract rar entry: corrupt",
      "skip rar entry: failed",
    ])("maps generic unrar failure %s → damaged/unsupported copy", (raw) => {
      const msg = humanizePs5Error(raw);
      expect(msg).toMatch(/damaged|doesn't support|re-download/i);
      expect(msg).not.toMatch(/select the FIRST part/i);
      // The library's reason stays visible, so a report can be diagnosed.
      expect(msg).toContain(raw);
    });
    it("names the specific volume that is missing", () => {
      const msg = humanizePs5Error("rar_missing_volume: game.part2.rar");
      expect(msg).toMatch(/game\.part2\.rar/);
      expect(msg).toMatch(/incomplete|missing/i);
    });
    it.each([
      ["rar_missing_volume: My Game (v1.02).part2.rar", "My Game (v1.02).part2.rar"],
      ["extract rar entry: rar_missing_volume: My Game.r07 (os error 2)", "My Game.r07"],
      ['{"error":"rar_missing_volume: G.rar.part03.rar"}', "G.rar.part03.rar"],
    ])("names the missing volume whole in %s", (raw, file) => {
      expect(missingRarVolume(raw)).toBe(file);
      expect(humanizePs5Error(raw)).toContain(` ${file} `);
    });
    it("says that a RAR 7 dictionary over 4 GB can't be unpacked", () => {
      const msg = humanizePs5Error("rar_large_dictionary");
      expect(msg).toMatch(/4 GB/);
      expect(msg).not.toMatch(/damaged/i);
    });
    it("never blames the archive for the reader's crash", () => {
      const raw = "ps5upload-unrar stopped unexpectedly (exit status: 101)";
      const msg = humanizePs5Error(raw);
      expect(msg).toMatch(/doesn't mean the archive is damaged/);
      expect(msg).toContain(raw);
    });
    it("does not let the multi-part rule swallow unrelated text", () => {
      // 'rar' as a substring of other words must not trigger the open-failed
      // branch — it keys on the specific "open rar:" etc. prefixes.
      expect(humanizePs5Error("preparation already started")).toBe(
        "preparation already started",
      );
    });
  });

  describe("manifest_invalid (multi-file BEGIN_TX rejection)", () => {
    it("maps the raw BeginTx rejection to an actionable hint", () => {
      const raw = "BeginTx rejected (Error): manifest_invalid";
      const out = humanizePs5Error(raw);
      expect(out).not.toBe(raw);
      expect(out).toMatch(/rejected the list of files/i);
      expect(out).toMatch(/Send payload|rename/i);
    });
    it("passes the engine's pre-flight length error through verbatim", () => {
      // The engine names the offending file; that copy is already
      // readable, so the humanizer must not swallow it.
      const raw =
        "destination path is too long for the PS5 (640 bytes, limit 511): /data/game/very/long/path";
      expect(humanizePs5Error(raw)).toBe(raw);
    });
  });

  describe("filesystem errors", () => {
    it("maps EACCES → destination-write hint", () => {
      expect(humanizePs5Error("EACCES: permission denied on /data")).toMatch(
        /PS5 refused to write/i,
      );
    });
    it("maps fs_mkdir_permission_denied → destination-write hint", () => {
      expect(humanizePs5Error("fs_mkdir_permission_denied")).toMatch(
        /PS5 refused to write/i,
      );
    });
    it("does NOT match unrelated 'permission' strings", () => {
      // The earlier regex used /permission/i which matched
      // everything. Regression guard: these must NOT hit the
      // destination-write hint.
      const generic = "IPC permission error during updater check";
      expect(humanizePs5Error(generic)).toBe(generic);
    });
    it("maps ENOSPC → disk-full hint", () => {
      expect(humanizePs5Error("ENOSPC: no space left on device")).toMatch(
        /storage is full/i,
      );
    });
  });

  describe("firmware/Sony-API availability", () => {
    it("maps getmntinfo failure → retry hint", () => {
      expect(
        humanizePs5Error(
          "payload rejected FS_LIST_VOLUMES: fs_list_volumes_getmntinfo_failed",
        ),
      ).toMatch(/try again in a second/i);
    });
    it("maps sqlite_unavailable → library-feature hint", () => {
      expect(humanizePs5Error("sqlite_unavailable")).toMatch(
        /Title-registration lookups/i,
      );
    });
    it("maps launch_service_unavailable → Sony-service hint", () => {
      expect(humanizePs5Error("launch_service_unavailable")).toMatch(
        /Sony service that isn't exported/i,
      );
    });
  });

  describe("generic payload-rejection extraction", () => {
    it("extracts the reason tail from a 'payload rejected' frame", () => {
      expect(
        humanizePs5Error(
          "payload rejected FS_LIST_DIR(/data): fs_list_dir_opendir_errno_13",
        ),
      ).toMatch(/PS5 rejected the request: fs_list_dir_opendir_errno_13/);
    });
    it("handles the no-path form", () => {
      expect(humanizePs5Error("payload rejected COMMIT_TX: tx_not_found")).toMatch(
        /PS5 rejected the request: tx_not_found/,
      );
    });
  });

  describe("Sony launcher error codes (added 2.2.32)", () => {
    it("8094000F → no profile selected", () => {
      expect(humanizePs5Error("launch_sony_error_0x8094000f")).toMatch(
        /no profile selected/i,
      );
    });
    it("8094000C → not registered", () => {
      expect(humanizePs5Error("launch_sony_error_0x8094000c")).toMatch(
        /title isn't on its home screen/i,
      );
    });
    it("80940020 → busy", () => {
      expect(humanizePs5Error("launch_sony_error_0x80940020")).toMatch(
        /launcher is busy/i,
      );
    });
    it("8094001F → corrupted data", () => {
      expect(humanizePs5Error("launch_sony_error_0x8094001f")).toMatch(
        /corrupted/i,
      );
    });
    it("80020016 → the console refused the program (kstuff or the package)", () => {
      const out = humanizePs5Error(
        "payload rejected APP_LAUNCH: launch_sony_error_0x80020016",
      );
      expect(out).toMatch(/refused to start this game's program \(0x80020016\)/);
      expect(out).toMatch(/kstuff/);
      expect(out).not.toMatch(/launcher returned/i);
    });
    it("unknown launcher code falls back to generic 'returned 0xN' copy", () => {
      const out = humanizePs5Error("launch_sony_error_0x80940099");
      expect(out).toMatch(/launcher returned/i);
      expect(out).toMatch(/0x80940099/);
    });
    it("launch_no_user → sign in on the PS5 first", () => {
      expect(
        humanizePs5Error("payload rejected APP_LAUNCH: launch_no_user"),
      ).toMatch(/Sign in on the PS5 first, then press Play again/);
    });
    it("invalid title-id error", () => {
      expect(humanizePs5Error("launch_title_id_invalid")).toMatch(
        /title id doesn't look valid/i,
      );
    });
  });

  describe("Mount errors (added 2.2.32)", () => {
    it("missing image file", () => {
      expect(humanizePs5Error("fs_mount_image_not_a_file")).toMatch(
        /can't find that file/i,
      );
    });
    it("unsupported format", () => {
      expect(humanizePs5Error("fs_mount_unsupported_format")).toMatch(
        /\.ffpkg.*\.exfat/i,
      );
    });
    it("source unstable (still being written)", () => {
      expect(
        humanizePs5Error(
          "fs_mount_source_unstable: image modified 1 s ago (<3 s); wait for the upload to settle",
        ),
      ).toMatch(/wait.*upload/i);
    });
    it("path not allowed", () => {
      expect(humanizePs5Error("fs_mount_path_not_allowed")).toMatch(
        /doesn't allow mounts/i,
      );
    });
    it("attach failed", () => {
      expect(
        humanizePs5Error(
          "fs_mount_attach_failed: lvd=Permission denied md=Operation not permitted",
        ),
      ).toMatch(/couldn't attach.*re-uploading/i);
    });
    it("dev node missing", () => {
      expect(humanizePs5Error("fs_mount_dev_node_missing")).toMatch(
        /Reboot the PS5/i,
      );
    });
  });

  describe("System file read blocked by allowlist", () => {
    it("maps fs_read_path_not_allowed to the settings toggle hint", () => {
      expect(humanizePs5Error("fs_read_path_not_allowed")).toMatch(
        /Allow downloading system files/i,
      );
    });
    it("matches the token embedded in a longer error string", () => {
      expect(
        humanizePs5Error(
          "payload rejected FS_READ(/system/common/lib/libkernel.sprx): fs_read_path_not_allowed",
        ),
      ).toMatch(/system partition/i);
    });
  });

  describe("BGFT install error codes (added 2.2.32)", () => {
    it("0x80990088 → already installed", () => {
      expect(humanizePs5Error("BGFT err 0x80990088 already installed")).toMatch(
        /already installed/i,
      );
    });
    it("0x80990085 → defrag space", () => {
      expect(humanizePs5Error("BGFT err 0x80990085 needs defrag")).toMatch(
        /defragmented free space/i,
      );
    });
  });

  // Each Sony AppInstUtil code is matched in three forms (hex, decimal,
  // SCE_… symbol) so the engine's varying upstream representations all
  // route to the same actionable copy. A regression that drops one form
  // surfaces as "PS5 rejected the request: <raw>" in the UI, which is
  // exactly the silent-failure mode these tests exist to prevent.
  describe("Sony AppInstUtil error codes (0x80A2_FFXX / 0x80A3_00XX)", () => {
    it("0x80A30000 NOT_INITIALIZED → push latest payload", () => {
      expect(humanizePs5Error("0x80A30000")).toMatch(
        /Sony's installer subsystem isn't initialised/i,
      );
      expect(humanizePs5Error("err -2136862720")).toMatch(
        /Sony's installer subsystem isn't initialised/i,
      );
      expect(
        humanizePs5Error("SCE_APP_INST_UTIL_ERROR_NOT_INITIALIZED"),
      ).toMatch(/Sony's installer subsystem isn't initialised/i);
    });
    it("0x80A2FF02 NOSPACE → free up storage", () => {
      expect(humanizePs5Error("Sony rejected: 0x80A2FF02")).toMatch(
        /enough free space/i,
      );
      expect(humanizePs5Error("rc=-2136801278")).toMatch(/enough free space/i);
      expect(humanizePs5Error("SCE_APP_INSTALLER_ERROR_NOSPACE")).toMatch(
        /enough free space/i,
      );
    });
    it("0x80A2FF06 INVALID_DRM_TYPE → use Patch-DRM register", () => {
      expect(humanizePs5Error("0x80A2FF06")).toMatch(
        /Patch DRM|applicationDrmType/i,
      );
      expect(humanizePs5Error("err -2136801274")).toMatch(
        /Patch DRM|applicationDrmType/i,
      );
    });
    it("0x80A2FF09 INVALID_CONTENT_TYPE → patch / DLC pkg rejected", () => {
      expect(humanizePs5Error("Sony 0x80A2FF09")).toMatch(/content type/i);
      expect(humanizePs5Error("rc=-2136801271")).toMatch(/content type/i);
    });
    it("0x80A2FF14 BUSY → wait & retry", () => {
      expect(humanizePs5Error("0x80A2FF14")).toMatch(/busy/i);
      expect(humanizePs5Error("err=-2136801260")).toMatch(/busy/i);
    });
    it("0x80A2FF15 ALREADY_INSTALLED → uninstall first", () => {
      expect(humanizePs5Error("0x80A2FF15")).toMatch(/already installed/i);
      expect(humanizePs5Error("rc -2136801259")).toMatch(/already installed/i);
    });
    it("0x80A30001 OUT_OF_MEMORY → reboot suggestion", () => {
      expect(humanizePs5Error("err 0x80A30001")).toMatch(/Reboot the PS5/i);
      expect(humanizePs5Error("err -2136862719")).toMatch(/Reboot the PS5/i);
    });

    // Regression guard: an unknown 0x80A3_xxxx code must NOT silently
    // collide with the NOT_INITIALIZED branch (which is keyed on the
    // exact 0x80A30000 code). A too-loose `0x80A3` regex would absorb
    // every code in this range and ship users wrong copy.
    it("unknown 0x80A3_xxxx code falls through to generic copy", () => {
      const raw = "Sony returned 0x80A3FFFF";
      const out = humanizePs5Error(raw);
      expect(out).not.toMatch(/Sony's installer subsystem isn't initialised/i);
    });
  });
});

describe("0x80B21104", () => {
  it("says the console would not take this package, not a generic PlayGo error", () => {
    expect(humanizePs5Error("The PS5 declined the install. (0x80b21104)")).toContain("would not accept this package");
  });
});

describe("install and launch advice names today's app", () => {
  // These used to send people to FTP and to the retired Library screen.
  const cases: [string, string][] = [
    ["launch, unknown code", "launch_sony_error_0x80941234"],
    ["installer not initialised", "0x80A30000"],
    ["DRM type", "0x80A2FF06"],
    ["BGFT not loadable", "BGFT symbol missing: sceBgftServiceIntDownloadRegisterTaskByStorageEx"],
    ["ENOENT, not a DLC", "sceKernelOpen failed 0x80020002"],
  ];
  for (const [what, raw] of cases) {
    it(what, () => {
      const out = humanizePs5Error(raw);
      expect(out).not.toMatch(/FTP|Library/);
      expect(out).not.toBe(raw);
    });
  }
  it("points at the game's page in Games where a folder or image can be registered", () => {
    expect(humanizePs5Error("launch_sony_error_0x80941234")).toContain("the game's page in Games");
    expect(humanizePs5Error("0x80A2FF06")).toContain("the game's page in Games");
  });
});

describe("archive extract causes", () => {
  const cases: [string, string, Record<string, string>?][] = [
    ["fs_extract_no_space: needs 9 bytes, 1 free", "err_extract_no_space"],
    ["fs_extract_destination_exists", "err_extract_exists"],
    ["fs_extract_busy", "err_extract_busy"],
    ["fs_extract_password_required", "err_extract_password_required"],
    ["fs_extract_wrong_password", "err_extract_wrong_password"],
    ["fs_extract_rar_encrypted", "err_extract_rar_encrypted"],
    ["fs_extract_unsupported_method: PPMd", "err_extract_unsupported_method"],
    ["fs_extract_corrupt: CRC failed in a/b", "err_extract_corrupt"],
    ["fs_extract_truncated", "err_extract_corrupt"],
    ["fs_extract_not_archive", "err_extract_not_archive"],
    ["fs_extract_missing_volume: g.part2.rar", "err_extract_missing_volume", { name: "g.part2.rar" }],
    ["fs_extract_loader_unreachable", "err_extract_loader"],
    ["fs_extract_died", "err_extract_died"],
    ["fs_extract_not_started", "err_extract_died"],
    ["fs_extract_no_memory", "err_extract_no_memory"],
    ["fs_extract_write_failed: EIO", "err_extract_write_failed"],
    ["fs_extract_open_failed", "err_extract_open_failed"],
    ["fs_extract_path_not_allowed", "err_extract_path"],
    ["fs_extract_bad_dest", "err_extract_path"],
    // A conversion holds the drive: it is named, not "another extraction".
    ["convert_busy", "upload_as_image_busy"],
  ];
  for (const [raw, key, vars] of cases) {
    it(raw, () => {
      let want = (en as Record<string, string>)[key];
      expect(want, key).toBeTruthy();
      for (const [k, v] of Object.entries(vars ?? {})) want = want.replace(`{${k}}`, v);
      expect(humanizePs5Error(raw)).toBe(want);
    });
  }
  it("leaves an unknown extract cause as it is", () => {
    expect(humanizePs5Error("fs_extract_something_new")).toBe("fs_extract_something_new");
  });
  it("a stop after part of the archive was deleted says why, what is gone and where the files are", () => {
    const tr = en as Record<string, string>;
    const out = humanizePs5Error("fs_extract_partly_freed: 3 5 g.part4.rar.partial-deleted | /data/g | fs_extract_no_space: g/a, 0 free");
    expect(out).toBe(
      tr.err_extract_partly_freed.replace("{reason}", tr.err_extract_no_space).replace("{folder}", "/data/g").replace("{n}", "5"),
    );
    const stopped = humanizePs5Error("fs_extract_partly_freed: 1 2 x.7z.002.partial-deleted | /data/x | fs_extract_cancelled");
    expect(stopped.startsWith(tr.err_extract_free_stopped)).toBe(true);
    expect(stopped).toContain("/data/x");
    expect(humanizePs5Error("fs_extract_free_refused: /data/a.zip has a second name (a hard link)")).toBe(tr.err_extract_free_refused);
  });
});

describe("a React render loop in the queue", () => {
  it("says the transfer may have finished instead of React's text", () => {
    const out = humanizePs5Error(
      "Minified React error #185; visit https://react.dev/errors/185 for the full message",
    );
    expect(out).toContain("may have finished");
    expect(out).not.toContain("react.dev");
  });
});

describe("caughtText", () => {
  it("reads every shape a catch can receive", () => {
    expect(caughtText(new Error("boom"))).toBe("boom");
    expect(caughtText("plain")).toBe("plain");
    expect(caughtText({ message: "from a message" })).toBe("from a message");
    expect(caughtText({ error: "from an error" })).toBe("from an error");
    expect(caughtText({ code: 5 })).toBe('{"code":5}');
    expect(caughtText(undefined)).toBe("undefined");
  });
  it("never prints [object Object]", () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    expect(caughtText({ code: 1 })).not.toContain("[object");
    expect(typeof caughtText(cycle)).toBe("string");
  });
});

describe("humanizeCaught", () => {
  it("gives the sentence for a known code and the text for an unknown one", () => {
    expect(humanizeCaught(new Error("fs_unmount_busy"))).not.toContain("fs_unmount_busy");
    expect(humanizeCaught(new Error("something else"))).toBe("something else");
  });
});

describe("humanizeUninstallError", () => {
  it("says a refused uninstall is a refusal, not an install fetch failure (0x80B2 from Sony's uninstall)", () => {
    // The desktop showed the PlayGo install text for a refused Uninstall of a game.
    const helper = humanizeUninstallError("engine HTTP 502: payload rejected APP_UNREGISTER: uninstall_refused:0x80b21b02");
    expect(helper).toBe(en.err_uninstall_sony_refused.replace("{code}", "0x80B21B02"));
    expect(helper).toContain("sceAppInstUtilAppUnInstall");
    expect(helper).not.toBe(en.err_install_80b2_generic_v2);
    // Kraken Mount's remove answers with Sony's code in its own words.
    const kraken = humanizeUninstallError(
      "/api/delete/CUSA00001: Kraken Mount answered HTTP 500 (uninstall failed 0x80B2_1B02)",
    );
    expect(kraken).toBe(en.err_uninstall_sony_refused.replace("{code}", "0x80B21B02"));
    // The shared humanizer agrees for the helper's refusal.
    expect(humanizePs5Error("uninstall_refused:0x80B21B02")).toBe(helper);
    // The install path keeps its own wording.
    expect(humanizePs5Error("install failed 0x80B21B02")).toBe(en.err_install_80b2_generic_v2);
  });

  it("words the other uninstall failures as uninstall failures", () => {
    expect(humanizeUninstallError("uninstall_refused:unknown")).toBe(
      en.err_uninstall_refused.replace("{code}", "unknown"),
    );
    expect(humanizeUninstallError("engine HTTP 502: uninstall_unavailable")).toBe(en.err_uninstall_unavailable);
    expect(humanizeUninstallError("engine HTTP 502: unregister_unmount_failed")).toBe(en.err_uninstall_unmount_failed);
    // A registration-only removal of a game the PS5 installed itself keeps its own text (#884).
    const own = humanizeUninstallError("engine HTTP 502: unregister_title_installed:internal");
    expect(own).toBe(humanizePs5Error("engine HTTP 502: unregister_title_installed:internal"));
    expect(own).not.toBe("engine HTTP 502: unregister_title_installed:internal");
    // Anything else goes through the shared humanizer.
    expect(humanizeUninstallError("connect to 1.2.3.4:9114: Connection refused")).toBe(
      humanizePs5Error("connect to 1.2.3.4:9114: Connection refused"),
    );
  });
});

describe("a game that is running", () => {
  it("says to close it first, as the disabled buttons do", () => {
    for (const raw of ["game_running", "payload rejected APP_UNREGISTER: game_running", "uninstall failed (game_running)"]) {
      expect(humanizePs5Error(raw), raw).toBe("This game is running. Close it first.");
    }
    // Part of a longer word is another error.
    expect(humanizePs5Error("no_game_running")).not.toBe("This game is running. Close it first.");
  });
});

describe("a package whose inner header isn't where it should be", () => {
  it("is called damaged or incomplete, not a magic mismatch", () => {
    for (const raw of [
      "bad PKG header: PS5 FIH embedded CNT magic mismatch",
      "format error: embedded CNT magic mismatch",
    ]) {
      expect(humanizePs5Error(raw)).toBe("This package is damaged or incomplete. Download or copy it again, then retry.");
    }
  });
});

describe("a package that is still being downloaded", () => {
  it("is called not complete yet", () => {
    for (const raw of [
      "Couldn't read the .pkg header: PS5 FIH embedded CNT offset out of range",
      "split parse failed: header parse: PS5 FIH embedded CNT is still empty",
    ]) {
      expect(humanizePs5Error(raw)).toBe(en.err_pkg_unfinished);
    }
  });
});

describe("the helper was kept because the loader can't be reached (#1353)", () => {
  const raw = (seen: string) =>
    `The PS5's payload loader (port 9021) is closed, so the helper that runs now was kept and nothing was sent: replacing it through Payload Manager has crashed a PS5. ${seen}(connect 192.0.2.1:9021: refused (os error 10061))`;
  it("is said in the app's language, with the way through the autoloader", () => {
    const text = humanizePs5Error(raw("On the PS5 port 9021 is in use only by the PS5 itself. "));
    expect(text).toBe(en.err_helper_kept_no_loader);
    expect(text).toContain("autoloader");
  });
  it("keeps the engine's words when something on the way blocks the port", () => {
    const text = raw("On the PS5 port 9021 is open to the network, so something between this device and the PS5 blocks it. ");
    expect(humanizePs5Error(text)).toBe(text);
  });
});
