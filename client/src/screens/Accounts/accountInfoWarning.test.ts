import { describe, expect, it } from "vitest";

import en from "../../i18n/locales/en";
import type { Translator } from "../../state/lang";
import {
  ACCOUNT_INFO_LANGUAGE_WARNING_EN,
  accountIdConfirmMessage,
  npSignInConfirmMessage,
} from "./accountInfoWarning";

// The catalogue's English, with {name} filled in: what an English user reads.
const tr = ((key: string, a?: unknown, b?: unknown) => {
  const vars = typeof a === "object" && a ? (a as Record<string, string>) : {};
  const raw = (en as Record<string, string>)[key] ?? (typeof a === "string" ? a : typeof b === "string" ? b : key);
  return raw.replace(/\{(\w+)\}/g, (m, k: string) => vars[k] ?? m);
}) as Translator;

const WARNING = (en as Record<string, string>)["profile.accountId.region_language_warning"];

describe("region-lock language warning (#971)", () => {
  it("the fallback is the catalogue's English", () => {
    expect(WARNING).toBe(ACCOUNT_INFO_LANGUAGE_WARNING_EN);
  });

  it("names both account changes", () => {
    expect(WARNING).toMatch(/account ID/);
    expect(WARNING).toMatch(/offline sign-in/);
  });

  it("shows at the confirm when an account ID is set", () => {
    const m = accountIdConfirmMessage(tr, { slot: 1, current: null, next: "0x1234" });
    expect(m).toContain("0x1234");
    expect(m).toContain(WARNING);
  });

  it("shows at the confirm when an account ID is replaced", () => {
    const m = accountIdConfirmMessage(tr, { slot: 2, current: "0x1111", next: "0x2222" });
    expect(m).toContain("0x1111");
    expect(m).toContain(WARNING);
  });

  // Accounts and Play › Set up's sign-in step show the same section, so the same confirm.
  it("shows at the confirm before the offline sign-in runs", () => {
    const m = npSignInConfirmMessage(tr, { user: "Ava", slotWarn: null });
    expect(m).toContain("Ava");
    expect(m).toContain(WARNING);
    expect(m).not.toContain("\n\n\n");
  });

  it("keeps the second-account warning alongside it", () => {
    const m = npSignInConfirmMessage(tr, { user: "Ava", slotWarn: "SLOT WARN" });
    expect(m).toContain("SLOT WARN");
    expect(m).toContain(WARNING);
  });
});
