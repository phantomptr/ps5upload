import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import de from "../locales/de.json";
import { _setStringsLoaderForTests, chooseLanguage, getLanguage, setLanguage, storedLanguage, stringsReady, t } from "../strings";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import {
  canTurnOff,
  firstOffset,
  hasTimeZone,
  INSTALL_WAIT_OPTIONS,
  isInstallWait,
  isWebdavConns,
  lanToggleStep,
  SettingsView,
  startSection,
  timeZoneNote,
  TurnedOff,
  tileNote,
  tileWhy,
  waitTileApplied,
  WEBDAV_CONNS_OPTIONS,
  type SettingsViewProps,
  type WebSettings,
} from "./Settings";

function elements(node: ReactNode): ReactElement<Record<string, unknown>>[] {
  const out: ReactElement<Record<string, unknown>>[] = [];
  const walk = (n: ReactNode) => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!isValidElement(n)) return;
    const el = n as ReactElement<Record<string, unknown>>;
    out.push(el);
    walk(el.props.children as ReactNode);
  };
  walk(node);
  return out;
}

const base = (over: Partial<SettingsViewProps> = {}): SettingsViewProps => ({
  settings: { lan: false, tile: true, version: "7.1.0" },
  loadFailed: false,
  language: "",
  askLan: false,
  busy: false,
  error: null,
  onToggleLan: vi.fn(),
  onConfirmLan: vi.fn(),
  onDismissLan: vi.fn(),
  onToggleTile: vi.fn(),
  onLanguage: vi.fn(),
  ...over,
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  _setStringsLoaderForTests(null);
  // The page remembers the shown language even after the reset above. Return to English explicitly so
  // these English assertions do not depend on the host's system language.
  setLanguage("en");
  chooseLanguage("");
});

describe("settings", () => {
  it("lan_toggle_requires_confirm", () => {
    expect(lanToggleStep(false)).toBe("confirm");
    expect(lanToggleStep(true)).toBe("apply");

    // Asking shows the warning in a confirm dialog; confirming is a separate action.
    const props = base({ askLan: true });
    const dialog = elements(SettingsView(props)).find((e) => e.type === ConfirmDialog);
    expect(dialog).toBeTruthy();
    expect(dialog?.props.body).toBe(t("cw_settings_lan_warning"));
    expect(t("cw_settings_lan_warning")).toBe("Anyone on your network can then use this page and manage your files.");
    expect(props.onConfirmLan).not.toHaveBeenCalled();
    (dialog?.props.onConfirm as () => void)();
    expect(props.onConfirmLan).toHaveBeenCalledTimes(1);

    // No dialog until asked; the toggle only reports the press.
    const idle = base();
    expect(elements(SettingsView(idle)).some((e) => e.type === ConfirmDialog)).toBe(false);
    const lan = elements(SettingsView(idle)).find((e) => e.props.action === "lan");
    (lan?.props.onClick as () => void)();
    expect(idle.onToggleLan).toHaveBeenCalledTimes(1);
  });

  it("turn_off_minion_confirms_first_then_says_how_to_turn_it_back_on", () => {
    // Older helpers send no `enabled`: no action, nothing to turn off.
    expect(canTurnOff({ lan: false, tile: true, version: "7.1.0" })).toBe(false);
    const old = base({ onTurnOff: vi.fn() });
    expect(elements(SettingsView(old)).some((e) => e.props.setting === "minion-off")).toBe(false);

    const onTurnOff = vi.fn();
    const props = base({ settings: { lan: false, tile: true, enabled: true, version: "7.1.19" }, onTurnOff });
    const row = elements(SettingsView(props)).find((e) => e.props.setting === "minion-off");
    expect(row?.props.label).toBe("Turn off PS5Upload Minion");
    (row?.props.onClick as () => void)();
    expect(onTurnOff).toHaveBeenCalledTimes(1);

    // Asking opens a confirm dialog; only confirming turns it off.
    const onConfirmOff = vi.fn();
    const asking = base({
      settings: { lan: false, tile: true, enabled: true, version: "7.1.19" },
      onTurnOff,
      askOff: true,
      onConfirmOff,
    });
    const dialog = elements(SettingsView(asking)).find(
      (e) => e.type === ConfirmDialog && e.props.title === t("cw_settings_minion_off_confirm_title"),
    );
    expect(dialog?.props.danger).toBe(true);
    expect(String(dialog?.props.body)).toContain("Settings → PS5Upload Minion");
    expect(onConfirmOff).not.toHaveBeenCalled();
    (dialog?.props.onConfirm as () => void)();
    expect(onConfirmOff).toHaveBeenCalledTimes(1);

    // Once off, the page says so and how to turn it back on, instead of the settings.
    const off = elements(SettingsView(base({ turnedOff: true })));
    expect(off.some((e) => e.type === TurnedOff)).toBe(true);
    const msg = elements(TurnedOff());
    expect(msg.some((e) => e.props.children === t("cw_minion_off_title"))).toBe(true);
    expect(t("cw_settings_minion_off_confirm_body")).toContain("open the PS5Upload app on your PC");
  });

  it("tile_switch_waits_for_the_real_result", async () => {
    const at = (over: Partial<WebSettings>): WebSettings => ({ lan: false, tile: false, version: "7.1.0", ...over });
    const reads = [at({ tile_busy: true }), at({ tile_busy: false, tile_failed: true })];
    const read = vi.fn(async () => reads.shift()!);
    const sleep = vi.fn(async () => undefined);
    // The reply to the switch says "still working": re-read until it is done; the failure comes back.
    const done = await waitTileApplied(at({ tile_busy: true }), read, sleep);
    expect(read).toHaveBeenCalledTimes(2);
    expect(done?.tile_failed).toBe(true);
    // Already applied: no re-read.
    const read2 = vi.fn();
    expect(await waitTileApplied(at({ tile_busy: false }), read2, sleep)).toMatchObject({ tile_busy: false });
    expect(read2).not.toHaveBeenCalled();
    // A helper that never finishes: gives up after the limit, failed reads are retried.
    const stuck = vi.fn<() => Promise<WebSettings>>().mockRejectedValueOnce(new Error("x")).mockResolvedValue(at({ tile_busy: true }));
    const last = await waitTileApplied(at({ tile_busy: true }), stuck, sleep, 5000, 1000);
    expect(stuck).toHaveBeenCalledTimes(5);
    expect(last?.tile_busy).toBe(true);
  });

  it("tile_note_says_when_removal_could_only_hide_the_icon", () => {
    const at = (over: Partial<WebSettings>): WebSettings => ({ lan: false, tile: false, version: "7.1.18", ...over });
    // #480: the PS5 kept its record, the helper hid the icon instead: the switch says so.
    expect(tileNote(at({ tile_result: "hidden" }))).toBe(t("cw_settings_tile_hidden"));
    const sw = elements(SettingsView(base({ settings: at({ tile_result: "hidden" }) }))).find((e) => e.props.action === "tile");
    expect(sw?.props.note).toBe(t("cw_settings_tile_hidden"));
    // Removed for real, still working, failed, turned back on, or an older helper: no note.
    expect(tileNote(at({ tile_result: "removed" }))).toBeUndefined();
    expect(tileNote(at({ tile_result: "hidden", tile_busy: true }))).toBeUndefined();
    expect(tileNote(at({ tile_result: "hidden", tile_failed: true }))).toBeUndefined();
    expect(tileNote(at({ tile: true, tile_result: "hidden" }))).toBeUndefined();
    expect(tileNote(at({}))).toBeUndefined();
  });

  it("tile_errors_are_words_not_codes", () => {
    // The helper's codes, in the page's language (never the raw code).
    for (const [code, key] of [
      ["not_listed", "cw_tile_why_not_listed"],
      ["write_failed", "cw_tile_why_write_failed"],
      ["removal_incomplete", "cw_tile_why_removal"],
      ["register_install_api_error", "cw_tile_why_register"],
      ["register_drm_patch_oom", "cw_tile_why_register"],
      ["failed", "cw_tile_why_other"],
      ["something_new", "cw_tile_why_other"],
    ] as const) {
      expect(tileWhy(code)).toBe(t(key));
      expect(tileWhy(code)).not.toContain("_");
    }
  });

  it("tile_note_says_why_the_tile_could_not_be_added", () => {
    const at = (over: Partial<WebSettings>): WebSettings => ({ lan: false, tile: true, version: "11.6.1", ...over });
    // Also at helper start, before anyone touched the switch: the reason the helper gave.
    expect(tileNote(at({ tile_failed: true, tile_result: "failed", tile_error: "not_listed" }))).toBe(
      t("cw_settings_tile_failed_reason", { reason: t("cw_tile_why_not_listed") }),
    );
    expect(t("cw_settings_tile_failed_reason", { reason: "not_listed" })).toContain("not_listed");
    // Still being applied, no reason (an older helper), or working: no note.
    expect(tileNote(at({ tile_failed: true, tile_busy: true, tile_error: "not_listed" }))).toBeUndefined();
    expect(tileNote(at({ tile_failed: true }))).toBeUndefined();
    expect(tileNote(at({ tile_result: "added", tile_error: "" }))).toBeUndefined();
  });

  it("full screen switch shows only where the browser supports it", () => {
    const onToggleFullscreen = vi.fn();
    const on = elements(SettingsView(base({ fullscreen: true, onToggleFullscreen }))).find((e) => e.props.action === "fullscreen");
    expect(on?.props.on).toBe(true);
    (on?.props.onClick as () => void)();
    expect(onToggleFullscreen).toHaveBeenCalledTimes(1);
    const hidden = elements(SettingsView(base({ fullscreen: null }))).find((e) => e.props.action === "fullscreen");
    expect(hidden).toBeUndefined();
  });

  it("language_choice_persists_and_survives_storage_errors", async () => {
    _setStringsLoaderForTests((code) => (code === "de" ? Promise.resolve(de) : Promise.reject(new Error("offline"))));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    chooseLanguage("de");
    expect(getLanguage()).toBe("de");
    expect(storedLanguage()).toBe("de");
    await stringsReady();
    expect(t("cw_nav_settings")).toBe(de.cw_nav_settings);
    expect(t("cw_nav_settings")).not.toBe("Settings");
    chooseLanguage("");
    expect(storedLanguage()).toBe("");

    // Blocked storage: the choice still applies, nothing throws.
    const boom = () => {
      throw new Error("blocked");
    };
    vi.stubGlobal("localStorage", { getItem: boom, setItem: boom, removeItem: boom });
    expect(() => chooseLanguage("fr")).not.toThrow();
    expect(getLanguage()).toBe("fr");
    expect(storedLanguage()).toBe("");
  });

  it("theme_row_changes_the_theme_and_contrast_switch_toggles", () => {
    const onTheme = vi.fn();
    const onToggleContrast = vi.fn();
    const els = elements(SettingsView(base({ theme: "dark", contrast: false, onTheme, onToggleContrast })));
    const choices = els.filter((e) => e.props["data-theme-choice"] !== undefined);
    expect(choices.map((e) => e.props["data-theme-choice"])).toEqual(["dark", "light", "oled", "peach"]);
    expect(choices.map((e) => e.props["aria-pressed"])).toEqual([true, false, false, false]);
    (choices[3].props.onClick as () => void)();
    expect(onTheme).toHaveBeenCalledWith("peach");
    const sw = els.find((e) => e.props.action === "contrast");
    expect(sw?.props.on).toBe(false);
    (sw?.props.onClick as () => void)();
    expect(onToggleContrast).toHaveBeenCalled();
  });

  it("start_page_choice_shows_with_a_helper_that_saves_it_and_opens_cheats_only_when_saved", () => {
    // An older helper sends no start_cheats: no row, and the page opens on Home.
    const old = elements(SettingsView(base({ onStartPage: vi.fn() })));
    expect(old.some((e) => e.props["data-start-choice"] !== undefined)).toBe(false);
    expect(startSection({}, true)).toBeNull();

    const onStartPage = vi.fn();
    const settings: WebSettings = { lan: false, tile: true, start_cheats: false, version: "10.0.3" };
    const els = elements(SettingsView(base({ settings, onStartPage })));
    const choices = els.filter((e) => e.props["data-start-choice"] !== undefined);
    expect(choices.map((e) => e.props["data-start-choice"])).toEqual(["home", "cheats"]);
    expect(choices.map((e) => e.props["aria-pressed"])).toEqual([true, false]);
    (choices[1].props.onClick as () => void)();
    expect(onStartPage).toHaveBeenCalledWith(true);

    expect(startSection({ start_cheats: true }, true)).toBe("cheats");
    expect(startSection({ start_cheats: true }, false)).toBeNull();
    expect(startSection({ start_cheats: false }, true)).toBeNull();
    expect(startSection(null, true)).toBeNull();
  });

  // #1017: a copy from a share was read, then written, then read. The helper now reads several parts
  // at once by default; the switch (shown as the helper reports it) turns that off.
  it("faster_copy_from_shares_is_a_switch_only_with_a_helper_that_has_it", () => {
    // An older helper sends no smb_read_ahead: no switch.
    const old = elements(SettingsView(base({ onToggleReadAhead: vi.fn() })));
    expect(old.some((e) => e.props.action === "smb-read-ahead")).toBe(false);

    const onToggleReadAhead = vi.fn();
    const settings: WebSettings = { lan: false, tile: true, smb_read_ahead: false, version: "13.0.9" };
    const els = elements(SettingsView(base({ settings, onToggleReadAhead })));
    const sw = els.find((e) => e.props.action === "smb-read-ahead");
    expect(sw?.props.on).toBe(false);
    expect(sw?.props.label).toBe(t("cw_settings_smb_read_ahead"));
    expect(sw?.props.note).toBe(t("cw_settings_smb_read_ahead_note"));
    expect(t("cw_settings_smb_read_ahead")).not.toContain("experimental");
    expect(t("cw_settings_smb_read_ahead_note")).toContain("On by default");
    (sw?.props.onClick as () => void)();
    expect(onToggleReadAhead).toHaveBeenCalled();

    const on = elements(SettingsView(base({ settings: { ...settings, smb_read_ahead: true }, onToggleReadAhead })));
    expect(on.find((e) => e.props.action === "smb-read-ahead")?.props.on).toBe(true);
  });

  it("webdav_concurrency_is_optional_and_shows_only_valid_options_from_a_newer_helper", () => {
    expect(WEBDAV_CONNS_OPTIONS).toEqual([4, 6, 8, 12, 14, 16]);
    for (const valid of WEBDAV_CONNS_OPTIONS) expect(isWebdavConns(valid)).toBe(true);
    for (const invalid of [undefined, null, 0, 5, 10, 18, "12", Number.NaN]) expect(isWebdavConns(invalid)).toBe(false);

    // Older helpers omit webdav_conns; even with a handler there is no control to save by accident.
    const onWebdavConns = vi.fn();
    const old = elements(SettingsView(base({ onWebdavConns })));
    expect(old.some((e) => e.props["data-setting"] === "webdav-conns" || e.type === "select")).toBe(false);

    // A malformed response from a newer helper is also treated as unsupported.
    for (const bad of [0, 5, 10, 18, null, "12"]) {
      const settings = { lan: false, tile: true, webdav_conns: bad, version: "14.0.0" } as unknown as WebSettings;
      const els = elements(SettingsView(base({ settings, onWebdavConns })));
      expect(els.some((e) => e.props["data-setting"] === "webdav-conns" || e.type === "select")).toBe(false);
    }

    // A helper with the field but no callback wired by the page is likewise read-only.
    const settings: WebSettings = { lan: false, tile: true, webdav_conns: 4, smb_read_ahead: false, version: "14.0.0" };
    expect(elements(SettingsView(base({ settings }))).some((e) => e.type === "select")).toBe(false);

    const els = elements(SettingsView(base({ settings, onWebdavConns })));
    const select = els.find((e) => e.type === "select");
    expect(select?.props.id).toBe("cw-webdav-conns");
    expect(select?.props.value).toBe(4);
    expect(select?.props.disabled).toBe(false);
    expect(els.find((e) => e.type === "label")?.props.htmlFor).toBe("cw-webdav-conns");
    expect(t("cw_settings_webdav_conns")).toBe("WebDAV download concurrency");
    expect(t("cw_settings_webdav_conns_default")).toBe("4 (default)");
    const options = els.filter((e) => e.type === "option");
    expect(options.map((o) => o.props.value)).toEqual([4, 6, 8, 12, 14, 16]);
    expect(options.map((o) => o.props.children)).toEqual(["4 (default)", "6", "8", "12", "14", "16"]);
    const note = t("cw_settings_webdav_conns_note");
    expect(note).toContain("each large file");
    expect(note).toContain("default is 4");
    expect(note).toContain("Faster copy from network shares");
    expect(note).toContain("lower");
    expect(note).toContain("turn that switch off");
    expect(els.find((e) => e.type === "p" && e.props.id === "cw-webdav-conns-note")?.props.children).toBe(note);

    // The select is controlled by the saved value; its callback receives only curated numbers.
    const onChange = select?.props.onChange as (e: { target: { value: string } }) => void;
    onChange({ target: { value: "12" } });
    expect(onWebdavConns).toHaveBeenCalledTimes(1);
    expect(onWebdavConns).toHaveBeenCalledWith(12);
    onChange({ target: { value: "10" } });
    onChange({ target: { value: "" } });
    expect(onWebdavConns).toHaveBeenCalledTimes(1);
    expect(elements(SettingsView(base({ settings: { ...settings, webdav_conns: 12 }, onWebdavConns }))).find((e) => e.type === "select")?.props.value).toBe(12);

    const busy = elements(SettingsView(base({ settings, onWebdavConns, busy: true }))).find((e) => e.type === "select");
    expect(busy?.props.value).toBe(4);
    expect(busy?.props.disabled).toBe(true);
    // The concurrency select is below read-ahead in the network section.
    const ordered = elements(SettingsView(base({ settings, onWebdavConns })));
    expect(ordered.findIndex((e) => e.props.action === "smb-read-ahead")).toBeLessThan(ordered.findIndex((e) => e.type === "select"));
  });

  it("install_wait_is_optional_and_shows_only_supported_choices_from_a_newer_helper", () => {
    expect(INSTALL_WAIT_OPTIONS).toEqual([120, 300, 420, 600]);
    for (const valid of INSTALL_WAIT_OPTIONS) expect(isInstallWait(valid)).toBe(true);
    for (const invalid of [undefined, null, 0, 60, 121, 240, 480, 720, 900, "300", Number.NaN]) expect(isInstallWait(invalid)).toBe(false);

    // Older helpers omit install_wait_s; even with a handler there is no control to save by accident.
    const onInstallWait = vi.fn();
    const old = elements(SettingsView(base({ onInstallWait })));
    expect(old.some((e) => e.props["data-setting"] === "install-wait" || e.type === "select")).toBe(false);

    // A malformed response from a newer helper is also treated as unsupported.
    for (const bad of [0, 60, 121, 240, 480, 720, null, "300"]) {
      const settings = { lan: false, tile: true, install_wait_s: bad, version: "14.0.10" } as unknown as WebSettings;
      const els = elements(SettingsView(base({ settings, onInstallWait })));
      expect(els.some((e) => e.props["data-setting"] === "install-wait" || e.type === "select")).toBe(false);
    }

    // A helper with the field but no callback wired by the page is likewise read-only.
    const settings: WebSettings = { lan: false, tile: true, install_wait_s: 120, version: "14.0.10" };
    expect(elements(SettingsView(base({ settings }))).some((e) => e.type === "select")).toBe(false);

    const els = elements(SettingsView(base({ settings, onInstallWait })));
    const select = els.find((e) => e.type === "select");
    expect(select?.props.id).toBe("cw-install-wait");
    expect(select?.props.value).toBe(120);
    expect(select?.props.disabled).toBe(false);
    expect(els.find((e) => e.type === "label")?.props.htmlFor).toBe("cw-install-wait");
    expect(t("cw_settings_install_wait")).toBe("Install request wait");
    expect(t("cw_settings_install_wait_default")).toBe("120 seconds (default)");
    const options = els.filter((e) => e.type === "option");
    expect(options.map((o) => o.props.value)).toEqual([120, 300, 420, 600]);
    expect(options.map((o) => o.props.children)).toEqual(["120 seconds (default)", "300 seconds", "420 seconds", "600 seconds"]);
    const note = t("cw_settings_install_wait_note");
    expect(note).toContain("installer daemon");
    expect(note).toContain("started after you change it");
    expect(els.find((e) => e.type === "p" && e.props.id === "cw-install-wait-note")?.props.children).toBe(note);

    // The select is controlled by the saved value; its callback receives only curated numbers.
    const onChange = select?.props.onChange as (e: { target: { value: string } }) => void;
    onChange({ target: { value: "420" } });
    expect(onInstallWait).toHaveBeenCalledTimes(1);
    expect(onInstallWait).toHaveBeenCalledWith(420);
    onChange({ target: { value: "480" } });
    onChange({ target: { value: "" } });
    expect(onInstallWait).toHaveBeenCalledTimes(1);
    expect(
      elements(SettingsView(base({ settings: { ...settings, install_wait_s: 600 }, onInstallWait }))).find((e) => e.type === "select")
        ?.props.value,
    ).toBe(600);

    const busy = elements(SettingsView(base({ settings, onInstallWait, busy: true }))).find((e) => e.type === "select");
    expect(busy?.props.value).toBe(120);
    expect(busy?.props.disabled).toBe(true);
    // The install wait select follows WebDAV concurrency in the network section.
    const ordered = elements(
      SettingsView(
        base({
          settings: { ...settings, webdav_conns: 4 },
          onWebdavConns: vi.fn(),
          onInstallWait,
        }),
      ),
    );
    const ids = ordered.filter((e) => e.type === "select").map((e) => e.props.id);
    expect(ids).toEqual(["cw-webdav-conns", "cw-install-wait"]);
  });

  it("remote_play_status_switch_requires_a_supported_helper_and_describes_startup_behavior", () => {
    const onToggleRpConnectionStatus = vi.fn();
    const old = elements(SettingsView(base({ onToggleRpConnectionStatus })));
    expect(old.some((e) => e.props.action === "hide-rp-connection-status")).toBe(false);

    const settings: WebSettings = { lan: false, tile: true, hide_rp_connection_status: false, version: "13.1.31" };
    const noHandler = elements(SettingsView(base({ settings })));
    expect(noHandler.some((e) => e.props.action === "hide-rp-connection-status")).toBe(false);
    const els = elements(SettingsView(base({ settings, onToggleRpConnectionStatus })));
    const sw = els.find((e) => e.props.action === "hide-rp-connection-status");
    expect(sw?.props.on).toBe(false);
    expect(sw?.props.label).toBe(t("cw_settings_hide_rp_connection_status"));
    expect(sw?.props.note).toBe(t("cw_settings_hide_rp_connection_status_note"));
    expect(t("cw_settings_hide_rp_connection_status_note")).toContain("next helper start");
    expect(t("cw_settings_hide_rp_connection_status_note")).toContain("before P2 connects");
    expect(t("cw_settings_hide_rp_connection_status_note")).toContain("restart the console");
    // FW 9.20 and later: the PS5's own setting, changed at once (#1252).
    const nat = elements(SettingsView(base({ settings: { ...settings, rp_status_mode: "native" }, onToggleRpConnectionStatus }))).find(
      (e) => e.props?.action === "hide-rp-connection-status",
    );
    expect(nat?.props.label).toBe(t("cw_settings_hide_rp_connection_status_native"));
    expect(nat?.props.note).toBe(t("cw_settings_hide_rp_connection_status_native_note"));
    (sw?.props.onClick as () => void)();
    expect(onToggleRpConnectionStatus).toHaveBeenCalledOnce();

    const on = elements(SettingsView(base({ settings: { ...settings, hide_rp_connection_status: true }, busy: true, onToggleRpConnectionStatus })));
    const saved = on.find((e) => e.props.action === "hide-rp-connection-status");
    expect(saved?.props.on).toBe(true);
    expect(saved?.props.disabled).toBe(true);
  });

  // #978: backup times 3 hours ahead on a console in Recife. Settings › Time zone sets it by hand.
  it("time_zone_choice_shows_with_a_helper_that_has_it_and_steps_through_real_offsets", () => {
    // An older helper sends no tz_min: no section.
    const old = elements(SettingsView(base({ onTimeZone: vi.fn() })));
    expect(old.some((e) => e.props["data-setting"] === "time-zone")).toBe(false);
    expect(hasTimeZone({ lan: false, tile: true, version: "12.6.31" })).toBe(false);

    // Automatic, the console said UTC-3: pressed, the note says the zone, no stepper.
    const onTimeZone = vi.fn();
    const auto: WebSettings = { lan: false, tile: true, version: "12.6.45", tz_min: null, tz_auto: -180, tz_auto_src: "console" };
    let els = elements(SettingsView(base({ settings: auto, onTimeZone })));
    const choices = els.filter((e) => e.props["data-tz-choice"] !== undefined);
    expect(choices.map((e) => e.props["data-tz-choice"])).toEqual(["auto", "offset"]);
    expect(choices.map((e) => e.props["aria-pressed"])).toEqual([true, false]);
    expect(els.some((e) => e.props["data-tz-step"] !== undefined)).toBe(false);
    const at = Date.UTC(2026, 10, 27, 3, 1, 53);
    expect(timeZoneNote(auto, at)).toContain("UTC−03:00");
    expect(timeZoneNote(auto, at)).toMatch(/\b(00|12):01\b/); // the page's language decides 24 or 12 hours
    // "UTC offset" starts at the console's own zone; Automatic again is a no-op while on it.
    (choices[1].props.onClick as () => void)();
    expect(onTimeZone).toHaveBeenCalledWith(-180);
    (choices[0].props.onClick as () => void)();
    expect(onTimeZone).toHaveBeenCalledTimes(1);

    // By hand: the stepper moves to the next real offset either way.
    const set: WebSettings = { ...auto, tz_min: -180 };
    els = elements(SettingsView(base({ settings: set, onTimeZone })));
    const step = (dir: string) => els.find((e) => e.props["data-tz-step"] === dir);
    (step("earlier")?.props.onClick as () => void)();
    expect(onTimeZone).toHaveBeenLastCalledWith(-210);
    (step("later")?.props.onClick as () => void)();
    expect(onTimeZone).toHaveBeenLastCalledWith(-150);
    expect(timeZoneNote(set, at)).toContain("UTC−03:00");
    (els.find((e) => e.props["data-tz-choice"] === "auto")?.props.onClick as () => void)();
    expect(onTimeZone).toHaveBeenLastCalledWith(null);

    // The console said nothing: UTC to start from, and the note says so.
    const none: WebSettings = { ...auto, tz_auto: null, tz_auto_src: "none" };
    expect(firstOffset(none)).toBe(0);
    expect(timeZoneNote(none)).toBe(t("cw_settings_tz_note_unknown"));
    // The ends of the map do not step further.
    els = elements(SettingsView(base({ settings: { ...auto, tz_min: 840 }, onTimeZone })));
    expect(step("later")?.props.disabled).toBe(true);
  });
});
