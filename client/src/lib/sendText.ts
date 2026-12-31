// Send text to the PS5 (#1446): what the dialog says about a line, its layouts and its errors.

import type { SendTextLayout } from "../api/sendText";
import type { Translator } from "../state/lang";
import { KBM_BLOCK_TEXT, kbmErrorBlock } from "./kbmInput";

/** The different characters of `text` that `layout` can't type, in the order they come. */
export function cantType(text: string, layout: SendTextLayout | undefined): string[] {
  const no = layout?.cant_type ?? "";
  return [...new Set(text)].filter((c) => c < " " || c > "~" || no.includes(c));
}

/** A character as the message shows it: a line break and a tab can't be seen. */
export function showChar(c: string): string {
  if (c === "\n" || c === "\r") return "↵";
  if (c === "\t") return "⇥";
  return c.trim() === "" ? "␣" : c;
}

/** A copied line often ends in a line break: that one is not part of it. */
export function cleanPaste(text: string): string {
  return text.replace(/[\r\n]+$/, "");
}

const LAYOUTS: Readonly<Record<string, { tag: string; en: string }>> = {
  us: { tag: "en-US", en: "English (US)" },
  uk: { tag: "en-GB", en: "English (UK)" },
  de: { tag: "de", en: "German" },
  fr: { tag: "fr", en: "French" },
  es: { tag: "es", en: "Spanish" },
  it: { tag: "it", en: "Italian" },
  ja: { tag: "ja", en: "Japanese" },
};

/** A layout's name in the app's language. */
export function layoutName(id: string, uiLang: string): string {
  const l = LAYOUTS[id];
  if (!l) return id;
  try {
    return new Intl.DisplayNames([uiLang, "en"], { type: "language" }).of(l.tag) ?? l.en;
  } catch {
    return l.en;
  }
}

/** Why it can't be done, or why it ended, in words. */
export function sendTextErrorText(tr: Translator, code: string): string {
  switch (code) {
    case "rp_session_owns_input":
      return tr(
        "send_text_err_streaming",
        undefined,
        "Play is showing this PS5. Type there: open the text field, and a box for your text comes up over the picture.",
      );
    case "in_use_here":
      return tr(
        "send_text_err_in_use_here",
        undefined,
        "Touchpad & keyboard, or a script, is using this PS5's keyboard through this app. Close it, wait a few seconds and try again.",
      );
    case "in_use_elsewhere":
    case "vinput_taken":
      return tr("kbm_alone_taken", undefined, "Another device is using this PS5's mouse and keyboard.");
    case "vinput_no_user":
      return tr("kbm_alone_no_user", undefined, "Nobody is signed in on the PS5. Sign in there first.");
    case "text_busy":
      return tr("send_text_err_busy", undefined, "Another text is still being typed on this PS5.");
    case "too_slow":
      return tr("send_text_err_slow", undefined, "The connection to the PS5 is too slow to type without mistakes.");
    case "vinput_starting":
      return tr("rp_kbm_companion_failed", undefined, "The keyboard & mouse helper could not start on the PS5");
    case "vinput_unsupported":
      return tr(
        "send_text_err_unsupported",
        undefined,
        "This PS5 has no virtual keyboard: its firmware doesn't offer one, or it is switched off. You can still type while you play: start Play and open the text field there.",
      );
  }
  const block = kbmErrorBlock(code);
  if (block) return tr(KBM_BLOCK_TEXT[block].key, undefined, KBM_BLOCK_TEXT[block].en);
  return tr("send_text_err_other", { code }, "The text could not be sent ({code}).");
}
