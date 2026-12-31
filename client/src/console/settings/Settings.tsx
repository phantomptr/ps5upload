import { useCallback, useEffect, useRef, useState } from "react";
import { Heart } from "lucide-react";
import { ApiError, call, isOffline } from "../api";
import { fullscreenState, setFullscreenPref, watchFullscreen } from "../fullscreen";
import { onNavAction } from "../nav";
import { LANGUAGE_NAMES } from "../languages";
import { chooseLanguage, LANGUAGES, storedLanguage, t } from "../strings";
import {
  getContrast,
  getTextSize,
  getTheme,
  setContrast,
  setTextSize,
  setTheme,
  TEXT_SIZES,
  THEMES,
  type TextSize,
  type Theme,
} from "../theme";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { forgetPhoneUrl } from "../ui/PhoneHandoff";
import { formatZone, setConsoleZone, stepZone, timeInZone, ZONE_OFFSETS } from "../time";
import { TailscaleSection } from "./Tailscale";
import { UsbNetSection } from "./UsbNet";
import { DevicesSection } from "./Devices";

/** Where legal questions and takedown requests go (DISCLAIMER.md § 13). */
const LEGAL_EMAIL = "phantomptr@gmail.com";
const ISSUES_URL = "github.com/phantomptr/ps5upload/issues";

/** Per-file WebDAV download concurrency choices offered by helpers that support it. */
export const WEBDAV_CONNS_OPTIONS = [4, 6, 8, 12, 14, 16] as const;

/** Whether `n` is a concurrency this page and helper support (not merely a positive integer). */
export function isWebdavConns(n: unknown): n is (typeof WEBDAV_CONNS_OPTIONS)[number] {
  return typeof n === "number" && (WEBDAV_CONNS_OPTIONS as readonly number[]).includes(n);
}

/** Install request wait choices in seconds offered by helpers that support it. */
export const INSTALL_WAIT_OPTIONS = [120, 300, 420, 600] as const;

/** Whether `n` is an install request wait this page and helper support. */
export function isInstallWait(n: unknown): n is (typeof INSTALL_WAIT_OPTIONS)[number] {
  return typeof n === "number" && (INSTALL_WAIT_OPTIONS as readonly number[]).includes(n);
}

/** /api/settings (payload/src/webui_api.c send_settings). */
export interface WebSettings {
  lan: boolean;
  tile: boolean;
  /** The helper is still adding or removing the tile (Sony calls take seconds). */
  tile_busy?: boolean;
  /** The last add/remove failed: the tile is not as `tile` says. */
  tile_failed?: boolean;
  /** What the helper last did to the tile: "added", "removed", "hidden" (the PS5 kept its record,
   *  so the icon was hidden instead), "failed" or "" (#480; older helpers send none). */
  tile_result?: string;
  /** Why the last add/remove failed, a short code ("not_listed", "register_install_api_error", …);
   *  "" when it did not. Helpers from 11.6.1. */
  tile_error?: string;
  /** PS5Upload Minion as a whole (#480); older helpers send none and cannot turn it off. */
  enabled?: boolean;
  /** The page opens on Cheats instead of Home (#584); older helpers send none (Home). */
  start_cheats?: boolean;
  /** Copies from a network share read ahead on a second thread (#1017, experimental, off by
   *  default); older helpers send none and have no such setting. */
  smb_read_ahead?: boolean;
  /** Maximum simultaneous requests for each large WebDAV download; older helpers send none. */
  webdav_conns?: number;
  /** Seconds to wait for the installer daemon to accept an install request; older helpers send none. */
  install_wait_s?: number;
  /** Startup-only FW 4.03 banner preference; absent on unsupported firmware/older helpers. */
  hide_rp_connection_status?: boolean;
  /** "native": the PS5's own setting (FW 9.20+), changed at once; "restart": the 4.03 startup path. */
  rp_status_mode?: "native" | "restart";
  /** The page's time zone chosen by hand, minutes ahead of UTC; null: Automatic (#978). Older
   *  helpers send none and have no such setting. */
  tz_min?: number | null;
  /** What Automatic gives now (the console's own zone), null when the console does not say. */
  tz_auto?: number | null;
  /** Where Automatic's zone came from: "console", "registry" or "none". */
  tz_auto_src?: string;
  version: string;
}

/** Whether this helper has the time zone setting (it sends `tz_min`, null or a number). */
export function hasTimeZone(s: WebSettings | null): s is WebSettings & { tz_min: number | null } {
  return !!s && (s.tz_min === null || typeof s.tz_min === "number");
}

/** The note under Settings › Time zone: the zone the PS5's browser uses and its time now. */
export function timeZoneNote(s: Pick<WebSettings, "tz_min" | "tz_auto">, nowMs: number = Date.now()): string {
  if (typeof s.tz_min === "number")
    return t("cw_settings_tz_note_offset", { zone: formatZone(s.tz_min), now: timeInZone(nowMs, s.tz_min) });
  if (typeof s.tz_auto === "number")
    return t("cw_settings_tz_note_auto", { zone: formatZone(s.tz_auto), now: timeInZone(nowMs, s.tz_auto) });
  return t("cw_settings_tz_note_unknown");
}

/** The offset "UTC offset" starts at: the console's own zone when it said one, else UTC. */
export function firstOffset(s: Pick<WebSettings, "tz_auto">): number {
  return typeof s.tz_auto === "number" && Number.isInteger(s.tz_auto) && s.tz_auto % 15 === 0 ? s.tz_auto : 0;
}

/** The section the page opens on: Cheats when the helper saved that start page and the page has a
 *  Cheats section, else null (Home). */
export function startSection(s: Pick<WebSettings, "start_cheats"> | null, hasCheats: boolean): "cheats" | null {
  return s?.start_cheats === true && hasCheats ? "cheats" : null;
}

/** Whether this helper can turn Minion off (it sends `enabled`). */
export function canTurnOff(s: WebSettings | null): boolean {
  return typeof s?.enabled === "boolean";
}

/** The helper's short code for a failed add or remove of the tile (webui_tile.c, register.c), in
 *  words: a code like "not_listed" means nothing to whoever reads the note. */
export function tileWhy(code: string): string {
  if (code === "not_listed") return t("cw_tile_why_not_listed");
  if (code === "write_failed") return t("cw_tile_why_write_failed");
  if (code === "removal_incomplete") return t("cw_tile_why_removal");
  if (code.startsWith("register_")) return t("cw_tile_why_register");
  return t("cw_tile_why_other");
}

/** The note under the tile switch: says why the tile is missing when adding it failed (also at
 *  helper start, before anyone touched the switch), or when removing it could only hide its icon. */
export function tileNote(s: WebSettings): string | undefined {
  if (s.tile && !s.tile_busy && s.tile_failed && s.tile_error)
    return t("cw_settings_tile_failed_reason", { reason: tileWhy(s.tile_error) });
  if (s.tile || s.tile_busy || s.tile_failed || s.tile_result !== "hidden") return undefined;
  return t("cw_settings_tile_hidden");
}

/** How often, and how long at most, Settings re-reads after a tile switch. */
export const TILE_POLL_MS = 1000;
export const TILE_WAIT_MS = 60_000;

/**
 * After a tile switch: re-read /api/settings until the helper has applied it
 * (tile_busy false) or `maxMs` passed. Resolves to the last answer read.
 */
export async function waitTileApplied(
  first: WebSettings,
  read: () => Promise<WebSettings>,
  sleep: (ms: number) => Promise<void>,
  maxMs = TILE_WAIT_MS,
  stepMs = TILE_POLL_MS,
): Promise<WebSettings> {
  let last: WebSettings = first;
  // (an older helper sends no tile_busy: nothing to wait for)
  for (let waited = 0; last.tile_busy === true && waited < maxMs; waited += stepMs) {
    await sleep(stepMs);
    try {
      last = await read();
    } catch {
      // keep the last answer; try again
    }
  }
  return last;
}

/** Turning LAN access on asks first (it opens the page to the network); turning it off just does it. */
export function lanToggleStep(currentlyOn: boolean): "confirm" | "apply" {
  return currentlyOn ? "apply" : "confirm";
}

/** A failed call as one short translated line; null for a 401 (the reload banner says it). */
export function settingsErrorText(err: unknown): string | null {
  if (err instanceof ApiError && err.status === 401) return null;
  if (isOffline(err)) return t("cw_home_err_offline");
  return t("cw_settings_err_save");
}

export interface SettingsViewProps {
  /** Tests: leave out the Tailscale section (it reads the helper itself). */
  noTailscale?: boolean;
  /** null until the first answer. */
  settings: WebSettings | null;
  loadFailed: boolean;
  /** "" = system default. */
  language: string;
  askLan: boolean;
  busy: boolean;
  error: string | null;
  onToggleLan: () => void;
  onConfirmLan: () => void;
  onDismissLan: () => void;
  onToggleTile: () => void;
  /** Choose the start page (#584): true opens on Cheats. Absent, or a helper without the setting: hidden. */
  onStartPage?: (cheats: boolean) => void;
  /** Choose the time zone (#978): minutes ahead of UTC, or null for Automatic. Absent, or a helper
   *  without the setting: hidden. */
  onTimeZone?: (min: number | null) => void;
  /** Faster copy from network shares (#1017). Absent, or a helper without the setting: hidden. */
  onToggleReadAhead?: () => void;
  /** Save the per-file WebDAV download concurrency. Absent, or a helper without the setting: hidden. */
  onWebdavConns?: (n: number) => void;
  /** Save how long an install request waits for the installer daemon. Absent on older helpers. */
  onInstallWait?: (seconds: number) => void;
  /** Save the startup-only Remote Play banner preference; no immediate UI change. */
  onToggleRpConnectionStatus?: () => void;
  onLanguage: (code: string) => void;
  /** The Full screen switch: whether the page is full screen now, or null where the browser cannot
   *  or refused (the switch is hidden). */
  fullscreen?: boolean | null;
  onToggleFullscreen?: () => void;
  /** The page's theme and high-contrast switch (the Display section). */
  theme?: Theme;
  contrast?: boolean;
  onTheme?: (theme: Theme) => void;
  onToggleContrast?: () => void;
  /** The page's text size on this screen (#505). */
  textSize?: TextSize;
  onTextSize?: (size: TextSize) => void;
  /** The Controls screen and the first-run tips (App's overlays); each button shows only when given. */
  onOpenControls?: () => void;
  onShowTips?: () => void;
  /** About › Thanks & Support (the section opens its page). */
  onOpenThanks?: () => void;
  /** About › Rules & responsibility (Play Rooms' notice). */
  onOpenRules?: () => void;
  /** Read /api/settings again after a failed load. */
  onRetry?: () => void;
  /** Turn off PS5Upload Minion: the confirm dialog is open (askOff), and its answers. */
  askOff?: boolean;
  onTurnOff?: () => void;
  onConfirmOff?: () => void;
  onDismissOff?: () => void;
  /** Minion was turned off from here: the page says so (and how to turn it back on) instead. */
  turnedOff?: boolean;
}

/** What the page shows once Minion was turned off from it: the server stops right after. */
export function TurnedOff() {
  return (
    <div className="cw-settings" data-setting="minion-off">
      <h1 className="cw-h1">{t("cw_minion_off_title")}</h1>
      <div className="cw-msg" role="status">
        {t("cw_settings_minion_off_confirm_body")}
      </div>
    </div>
  );
}

function Switch({
  action,
  label,
  on,
  disabled,
  onClick,
  note,
}: {
  action: string;
  label: string;
  on: boolean;
  disabled: boolean;
  onClick: () => void;
  note?: string;
}) {
  return (
    <div className="cw-setting">
      <button
        type="button"
        role="switch"
        aria-checked={on}
        disabled={disabled}
        className="cw-focusable cw-button"
        data-action={action}
        onClick={onClick}
      >
        <span>{label}</span>
        <span className={`cw-tag${on ? " is-on" : ""}`}>{t(on ? "cw_settings_on" : "cw_settings_off")}</span>
      </button>
      {note ? <p className="cw-dim cw-setting-note">{note}</p> : null}
    </div>
  );
}

/** A plain button row (Controls, Show tips again) with an optional note under it. */
function ActionRow({ setting, label, note, onClick }: { setting: string; label: string; note?: string; onClick: () => void }) {
  return (
    <div className="cw-setting" data-setting={setting}>
      <button type="button" className="cw-focusable cw-button" data-action={setting} onClick={onClick}>
        <span>{label}</span>
      </button>
      {note ? <p className="cw-dim cw-setting-note">{note}</p> : null}
    </div>
  );
}

/**
 * Settings without state: everything comes in through props (tests render it directly).
 * Order: Theme · Language · Full screen · Controls · Show tips again · Allow other devices ·
 * Show PS5Upload Minion on the home screen · Faster copy from network shares · Turn off PS5Upload Minion · Tailscale · About (each row carries
 * data-setting).
 */
export function SettingsView(p: SettingsViewProps) {
  const s = p.settings;
  if (p.turnedOff) return <TurnedOff />;
  return (
    <div className="cw-settings">
      <h1 className="cw-h1">{t("cw_nav_settings")}</h1>
      {p.error ? (
        <div className="cw-msg is-error" role="alert">
          {p.error}
        </div>
      ) : null}

      {p.theme ? (
        <section className="cw-home-section" data-setting="theme">
          <h2 className="cw-h2">{t("cw_settings_theme")}</h2>
          <div className="cw-quick" role="group" aria-label={t("cw_settings_theme")}>
            {THEMES.map((th) => (
              <button
                key={th}
                type="button"
                className="cw-focusable cw-button"
                data-theme-choice={th}
                aria-pressed={p.theme === th}
                onClick={() => p.onTheme?.(th)}
              >
                <span>{t(`cw_theme_${th}`)}</span>
              </button>
            ))}
          </div>
          {typeof p.contrast === "boolean" ? (
            <Switch
              action="contrast"
              label={t("cw_settings_contrast")}
              on={p.contrast}
              disabled={false}
              onClick={() => p.onToggleContrast?.()}
            />
          ) : null}
        </section>
      ) : null}

      {p.textSize ? (
        <section className="cw-home-section" data-setting="text-size">
          <h2 className="cw-h2">{t("cw_settings_text_size")}</h2>
          <div className="cw-quick" role="group" aria-label={t("cw_settings_text_size")}>
            {TEXT_SIZES.map((size) => (
              <button
                key={size}
                type="button"
                className="cw-focusable cw-button"
                data-text-size-choice={size}
                aria-pressed={p.textSize === size}
                onClick={() => p.onTextSize?.(size)}
              >
                <span>{`${size}%`}</span>
              </button>
            ))}
          </div>
          <p className="cw-dim cw-setting-note">{t("cw_settings_text_size_note")}</p>
        </section>
      ) : null}

      <section className="cw-home-section" data-setting="language">
        <h2 className="cw-h2">{t("cw_settings_language")}</h2>
        <div className="cw-quick" role="group" aria-label={t("cw_settings_language")}>
          {[""].concat(LANGUAGES).map((code) => (
            <button
              key={code || "system"}
              type="button"
              className="cw-focusable cw-button"
              data-lang={code || "system"}
              aria-pressed={p.language === code}
              onClick={() => p.onLanguage(code)}
            >
              <span>{code ? (LANGUAGE_NAMES[code] ?? code) : t("cw_settings_language_system")}</span>
            </button>
          ))}
        </div>
      </section>

      <section className="cw-home-section">
        <h2 className="cw-h2">{t("cw_settings_using")}</h2>
        {typeof p.fullscreen === "boolean" ? (
          <div data-setting="fullscreen">
            <Switch
              action="fullscreen"
              label={t("cw_settings_fullscreen")}
              on={p.fullscreen}
              disabled={false}
              onClick={() => p.onToggleFullscreen?.()}
              note={t("cw_settings_fullscreen_note")}
            />
          </div>
        ) : null}
        {p.onOpenControls ? (
          <ActionRow
            setting="controls"
            label={t("cw_settings_controls")}
            note={t("cw_settings_controls_note")}
            onClick={p.onOpenControls}
          />
        ) : null}
        {p.onShowTips ? <ActionRow setting="tips" label={t("cw_settings_tips")} onClick={p.onShowTips} /> : null}
      </section>

      {s && typeof s.start_cheats === "boolean" && p.onStartPage ? (
        <section className="cw-home-section" data-setting="start">
          <h2 className="cw-h2">{t("cw_settings_start")}</h2>
          <div className="cw-quick" role="group" aria-label={t("cw_settings_start")}>
            {[false, true].map((cheats) => (
              <button
                key={cheats ? "cheats" : "home"}
                type="button"
                className="cw-focusable cw-button"
                data-start-choice={cheats ? "cheats" : "home"}
                aria-pressed={s.start_cheats === cheats}
                onClick={() => p.onStartPage?.(cheats)}
              >
                <span>{t(cheats ? "cw_cheats_title" : "cw_nav_home")}</span>
              </button>
            ))}
          </div>
          <p className="cw-dim cw-setting-note">{t("cw_settings_start_note")}</p>
        </section>
      ) : null}

      {hasTimeZone(s) && p.onTimeZone ? (
        <section className="cw-home-section" data-setting="time-zone">
          <h2 className="cw-h2">{t("cw_settings_tz")}</h2>
          <div className="cw-quick" role="group" aria-label={t("cw_settings_tz")}>
            <button
              type="button"
              className="cw-focusable cw-button"
              data-tz-choice="auto"
              aria-pressed={s.tz_min === null}
              disabled={p.busy}
              onClick={() => {
                if (s.tz_min !== null) p.onTimeZone?.(null);
              }}
            >
              <span>{t("cw_settings_tz_auto")}</span>
            </button>
            <button
              type="button"
              className="cw-focusable cw-button"
              data-tz-choice="offset"
              aria-pressed={s.tz_min !== null}
              disabled={p.busy}
              onClick={() => {
                if (s.tz_min === null) p.onTimeZone?.(firstOffset(s));
              }}
            >
              <span>{t("cw_settings_tz_offset")}</span>
            </button>
          </div>
          {s.tz_min !== null ? (
            <div className="cw-quick" role="group" aria-label={t("cw_settings_tz_offset")}>
              <button
                type="button"
                className="cw-focusable cw-button"
                data-tz-step="earlier"
                aria-label={t("cw_settings_tz_earlier")}
                disabled={p.busy || s.tz_min <= ZONE_OFFSETS[0]}
                onClick={() => p.onTimeZone?.(stepZone(s.tz_min as number, -1))}
              >
                <span aria-hidden="true">{"\u2212"}</span>
              </button>
              <span className="cw-tz-value" data-tz-value="">
                {formatZone(s.tz_min)}
              </span>
              <button
                type="button"
                className="cw-focusable cw-button"
                data-tz-step="later"
                aria-label={t("cw_settings_tz_later")}
                disabled={p.busy || s.tz_min >= ZONE_OFFSETS[ZONE_OFFSETS.length - 1]}
                onClick={() => p.onTimeZone?.(stepZone(s.tz_min as number, 1))}
              >
                <span aria-hidden="true">+</span>
              </button>
            </div>
          ) : null}
          <p className="cw-dim cw-setting-note" data-tz-note="">
            {timeZoneNote(s)}
          </p>
        </section>
      ) : null}

      <section className="cw-home-section">
        <h2 className="cw-h2">{t("cw_settings_network")}</h2>
        {s ? (
          <>
            <div data-setting="lan">
              <Switch
                action="lan"
                label={t("cw_settings_lan")}
                on={s.lan}
                disabled={p.busy}
                onClick={p.onToggleLan}
                note={t(s.lan ? "cw_settings_lan_off_note" : "cw_settings_lan_warning")}
              />
            </div>
            <div data-setting="tile">
              <Switch
                action="tile"
                label={t("cw_settings_tile")}
                on={s.tile}
                disabled={p.busy}
                onClick={p.onToggleTile}
                note={tileNote(s)}
              />
            </div>
            {typeof s.smb_read_ahead === "boolean" && p.onToggleReadAhead ? (
              <div data-setting="smb-read-ahead">
                <Switch
                  action="smb-read-ahead"
                  label={t("cw_settings_smb_read_ahead")}
                  on={s.smb_read_ahead}
                  disabled={p.busy}
                  onClick={p.onToggleReadAhead}
                  note={t("cw_settings_smb_read_ahead_note")}
                />
              </div>
            ) : null}
            {isWebdavConns(s.webdav_conns) && p.onWebdavConns ? (
              <div className="cw-setting" data-setting="webdav-conns">
                <label
                  htmlFor="cw-webdav-conns"
                  style={{ display: "block", fontWeight: 600, marginBottom: ".35rem" }}
                >
                  {t("cw_settings_webdav_conns")}
                </label>
                <select
                  id="cw-webdav-conns"
                  className="cw-focusable cw-input"
                  style={{ marginTop: 0 }}
                  aria-describedby="cw-webdav-conns-note"
                  value={s.webdav_conns}
                  disabled={p.busy}
                  onChange={(e) => {
                    const next = Number(e.target.value);
                    if (isWebdavConns(next)) p.onWebdavConns?.(next);
                  }}
                >
                  {WEBDAV_CONNS_OPTIONS.map((n) => (
                    <option key={n} value={n}>
                      {n === 4 ? t("cw_settings_webdav_conns_default") : String(n)}
                    </option>
                  ))}
                </select>
                <p id="cw-webdav-conns-note" className="cw-dim cw-setting-note">
                  {t("cw_settings_webdav_conns_note")}
                </p>
              </div>
            ) : null}
            {isInstallWait(s.install_wait_s) && p.onInstallWait ? (
              <div className="cw-setting" data-setting="install-wait">
                <label
                  htmlFor="cw-install-wait"
                  style={{ display: "block", fontWeight: 600, marginBottom: ".35rem" }}
                >
                  {t("cw_settings_install_wait")}
                </label>
                <select
                  id="cw-install-wait"
                  className="cw-focusable cw-input"
                  style={{ marginTop: 0 }}
                  aria-describedby="cw-install-wait-note"
                  value={s.install_wait_s}
                  disabled={p.busy}
                  onChange={(e) => {
                    const next = Number(e.target.value);
                    if (isInstallWait(next)) p.onInstallWait?.(next);
                  }}
                >
                  {INSTALL_WAIT_OPTIONS.map((seconds) => (
                    <option key={seconds} value={seconds}>
                      {seconds === 120
                        ? t("cw_settings_install_wait_default")
                        : t("cw_settings_install_wait_seconds", { seconds: String(seconds) })}
                    </option>
                  ))}
                </select>
                <p id="cw-install-wait-note" className="cw-dim cw-setting-note">
                  {t("cw_settings_install_wait_note")}
                </p>
              </div>
            ) : null}
            {typeof s.hide_rp_connection_status === "boolean" && p.onToggleRpConnectionStatus ? (
              <div data-setting="hide-rp-connection-status">
                <Switch
                  action="hide-rp-connection-status"
                  label={t(
                    s.rp_status_mode === "native"
                      ? "cw_settings_hide_rp_connection_status_native"
                      : "cw_settings_hide_rp_connection_status",
                  )}
                  on={s.hide_rp_connection_status}
                  disabled={p.busy}
                  onClick={p.onToggleRpConnectionStatus}
                  note={t(
                    s.rp_status_mode === "native"
                      ? "cw_settings_hide_rp_connection_status_native_note"
                      : "cw_settings_hide_rp_connection_status_note",
                  )}
                />
              </div>
            ) : null}
            {canTurnOff(s) && p.onTurnOff ? (
              <ActionRow
                setting="minion-off"
                label={t("cw_settings_minion_off")}
                onClick={p.onTurnOff}
              />
            ) : null}
          </>
        ) : p.loadFailed ? (
          <div className="cw-msg is-error" role="alert">
            {t("cw_settings_err_load")}
            {p.onRetry ? (
              <button type="button" className="cw-focusable cw-button cw-msg-action" data-action="retry" onClick={p.onRetry}>
                <span>{t("cw_files_retry")}</span>
              </button>
            ) : null}
          </div>
        ) : (
          <p className="cw-dim">{t("cw_home_loading")}</p>
        )}
      </section>

      {p.turnedOff || p.noTailscale ? null : <TailscaleSection />}

      {p.turnedOff ? null : <UsbNetSection />}

      {p.turnedOff ? null : <DevicesSection />}

      <section className="cw-home-section" data-setting="about">
        <h2 className="cw-h2">{t("cw_settings_about")}</h2>
        <p className="cw-dim">
          {t("cw_settings_app_name")}
          {s ? ` · ${t("cw_settings_version", { version: s.version })}` : ""}
        </p>
        <div className="cw-quick">
          {p.onOpenThanks ? (
            <button type="button" className="cw-focusable cw-button" data-action="open-thanks" onClick={p.onOpenThanks}>
              <Heart aria-hidden />
              <span>{t("cw_thanks_title")}</span>
            </button>
          ) : null}
          {p.onOpenRules ? (
            <button type="button" className="cw-focusable cw-button" data-action="open-rules" onClick={p.onOpenRules}>
              <span>{t("cw_room_rules")}</span>
            </button>
          ) : null}
        </div>
        <p className="cw-dim cw-setting-note">{t("cw_about_disclaimer")}</p>
        {/* 13.0.0 legal audit: the same words as DISCLAIMER.md in short. */}
        <p className="cw-dim cw-setting-note" data-about="risk">
          {t("cw_about_risk")}
        </p>
        <p className="cw-dim cw-setting-note" data-about="responsibility">
          {t("cw_about_responsibility")}
        </p>
        <p className="cw-dim cw-setting-note" data-about="privacy">
          {t("cw_about_privacy")}
        </p>
        <p className="cw-dim cw-setting-note" data-about="contact">
          {t("cw_about_contact", { email: LEGAL_EMAIL, url: ISSUES_URL })}
        </p>
      </section>

      {p.askLan ? (
        <ConfirmDialog
          title={t("cw_settings_lan_confirm_title")}
          body={t("cw_settings_lan_warning")}
          confirmLabel={t("cw_settings_lan_allow")}
          busy={p.busy}
          onConfirm={p.onConfirmLan}
          onCancel={p.onDismissLan}
        />
      ) : null}
      {p.askOff ? (
        <ConfirmDialog
          title={t("cw_settings_minion_off_confirm_title")}
          body={t("cw_settings_minion_off_confirm_body")}
          confirmLabel={t("cw_settings_minion_off_confirm")}
          danger
          busy={p.busy}
          onConfirm={() => p.onConfirmOff?.()}
          onCancel={() => p.onDismissOff?.()}
        />
      ) : null}
    </div>
  );
}

/** The Settings section: theme, language, full screen, controls and tips, network, About. */
export function Settings({
  onOpenControls,
  onShowTips,
  onOpenThanks,
  onOpenRules,
}: { onOpenControls?: () => void; onShowTips?: () => void; onOpenThanks?: () => void; onOpenRules?: () => void } = {}) {
  const [settings, setSettings] = useState<WebSettings | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [askLan, setAskLan] = useState(false);
  const [askOff, setAskOff] = useState(false);
  const [turnedOff, setTurnedOff] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [language, setLanguageState] = useState(storedLanguage);
  const [fs, setFs] = useState(fullscreenState);
  // The switch shows the real state: entered, left (the browser's own way too) or refused.
  useEffect(() => watchFullscreen(setFs), []);
  const fullscreen = fs.supported ? fs.on : null;
  const [theme, setThemeState] = useState<Theme>(getTheme);
  const [contrast, setContrastState] = useState(getContrast);
  const [textSize, setTextSizeState] = useState<TextSize>(getTextSize);
  /** Bumped by Create (refresh) to read /api/settings again. */
  const [tick, setTick] = useState(0);

  useEffect(
    () =>
      onNavAction((a) => {
        if (a === "refresh") setTick((n) => n + 1);
        return false;
      }),
    [],
  );

  useEffect(() => {
    let live = true;
    setLoadFailed(false);
    call<WebSettings>("/api/settings").then(
      (r) => {
        if (live) setSettings(r);
      },
      () => {
        if (live) setLoadFailed(true);
      },
    );
    return () => {
      live = false;
    };
  }, [tick]);

  const live = useRef(true);
  useEffect(() => {
    // Set true here too: StrictMode runs the cleanup and then the effect again.
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  /** Turn off PS5Upload Minion: saved and answered before the helper stops this page. */
  const turnOff = useCallback(() => {
    setBusy(true);
    setError(null);
    call<WebSettings>("/api/settings/set", { enabled: false })
      .then(
        (s) => {
          if (!live.current) return;
          if (s.enabled === false) setTurnedOff(true);
          else setError(t("cw_settings_err_save"));
        },
        (e: unknown) => setError(settingsErrorText(e)),
      )
      .finally(() => {
        if (!live.current) return;
        setBusy(false);
        setAskOff(false);
      });
  }, []);

  const save = useCallback((change: Partial<Pick<WebSettings, "lan" | "tile" | "start_cheats" | "smb_read_ahead" | "webdav_conns" | "install_wait_s" | "hide_rp_connection_status" | "tz_min">>) => {
    setBusy(true);
    setError(null);
    call<WebSettings>("/api/settings/set", change)
      .then(
        async (s) => {
          setSettings(s);
          if (change.lan !== undefined) forgetPhoneUrl(); // "Continue on your phone" asks again
          // The new zone at once, not at the next status poll (it applies on the PS5's own browser only).
          if (change.tz_min !== undefined) setConsoleZone(s.tz_min ?? s.tz_auto ?? null);
          if (change.tile === undefined) return;
          // The tile is added or removed after the reply: wait for the real result (the switch stays
          // disabled meanwhile) and say so when it did not work.
          const done = await waitTileApplied(
            s,
            () => call<WebSettings>("/api/settings"),
            (ms) => new Promise((res) => setTimeout(res, ms)),
          );
          if (!live.current) return;
          setSettings(done);
          if (done.tile_failed) setError(t(done.tile ? "cw_settings_err_tile_add" : "cw_settings_err_tile_remove"));
        },
        (e: unknown) => setError(settingsErrorText(e)),
      )
      .finally(() => {
        if (!live.current) return;
        setBusy(false);
        setAskLan(false);
      });
  }, []);

  return (
    <SettingsView
      settings={settings}
      loadFailed={loadFailed}
      language={language}
      askLan={askLan}
      busy={busy}
      error={error}
      onToggleLan={() => {
        if (!settings || busy) return;
        if (lanToggleStep(settings.lan) === "confirm") setAskLan(true);
        else save({ lan: false });
      }}
      onConfirmLan={() => {
        if (!busy) save({ lan: true });
      }}
      onDismissLan={() => {
        if (!busy) setAskLan(false);
      }}
      onToggleTile={() => {
        if (settings && !busy) save({ tile: !settings.tile });
      }}
      onStartPage={(cheats) => {
        if (settings && !busy && settings.start_cheats !== cheats) save({ start_cheats: cheats });
      }}
      onTimeZone={(min) => {
        if (settings && !busy && settings.tz_min !== min) save({ tz_min: min });
      }}
      onToggleReadAhead={() => {
        if (settings && !busy && typeof settings.smb_read_ahead === "boolean") save({ smb_read_ahead: !settings.smb_read_ahead });
      }}
      onWebdavConns={(n) => {
        if (settings && !busy && isWebdavConns(settings.webdav_conns) && isWebdavConns(n) && settings.webdav_conns !== n)
          save({ webdav_conns: n });
      }}
      onInstallWait={(seconds) => {
        if (settings && !busy && isInstallWait(settings.install_wait_s) && isInstallWait(seconds) && settings.install_wait_s !== seconds)
          save({ install_wait_s: seconds });
      }}
      onToggleRpConnectionStatus={() => {
        if (settings && !busy && typeof settings.hide_rp_connection_status === "boolean")
          save({ hide_rp_connection_status: !settings.hide_rp_connection_status });
      }}
      onLanguage={(code) => {
        chooseLanguage(code);
        setLanguageState(code);
      }}
      theme={theme}
      contrast={contrast}
      onTheme={(next) => {
        setTheme(next);
        setThemeState(next);
      }}
      onToggleContrast={() => {
        setContrast(!contrast);
        setContrastState(!contrast);
      }}
      textSize={textSize}
      onTextSize={(next) => {
        setTextSize(next);
        setTextSizeState(next);
      }}
      onOpenControls={onOpenControls}
      onShowTips={onShowTips}
      onOpenThanks={onOpenThanks}
      onOpenRules={onOpenRules}
      onRetry={() => setTick((n) => n + 1)}
      askOff={askOff}
      turnedOff={turnedOff}
      onTurnOff={() => {
        if (settings && !busy) setAskOff(true);
      }}
      onConfirmOff={() => {
        if (!busy) turnOff();
      }}
      onDismissOff={() => {
        if (!busy) setAskOff(false);
      }}
      fullscreen={fullscreen}
      onToggleFullscreen={() => {
        if (fullscreen !== null) setFullscreenPref(!fullscreen);
      }}
    />
  );
}
