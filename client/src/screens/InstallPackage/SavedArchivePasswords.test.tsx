import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import { canRememberArchivePassword } from "../../state/archivePasswords";
import { RarPasswordForm } from "../Upload/RarPasswordPrompt";
import { SavedArchivePasswordsView } from "./SavedArchivePasswords";

const list = (n: number, max = 50) => ({
  count: n,
  max,
  kept: true,
  passwords: Array.from({ length: n }, (_, i) => ({
    id: `id${i}`,
    length: 8 + i,
    added_at_ms: 0,
    ends_with: String.fromCharCode(97 + i),
  })),
});
const view = (saved: ReturnType<typeof list>, error: string | null = null) =>
  renderToStaticMarkup(<SavedArchivePasswordsView saved={saved} error={error} run={async () => true} />);

describe("the saved archive passwords on the page", () => {
  it("says how many there are and shows each only as the engine does", () => {
    const html = view(list(2));
    expect(html).toContain("Saved archive passwords (2)");
    expect(html).toContain("never on the PS5");
    expect(html).toContain("•••••••a");
    expect(html).toContain("••••••••b");
    expect(html).toContain('aria-label="Remove: •••••••a (8)"');
    expect(html).toContain("2 / 50");
    expect(html).toContain("Clear all");
  });

  it("has nothing to clear with none or one, and takes no more when it is full", () => {
    expect(view(list(0))).not.toContain("Clear all");
    expect(view(list(1))).not.toContain("Clear all");
    expect(view(list(0))).toContain("Saved archive passwords (0)");
    const full = view(list(3, 3));
    expect(full).toMatch(/<input[^>]*disabled=""/);
    expect(view(list(2, 3))).not.toMatch(/<input[^>]*disabled=""/);
  });

  it("says what the engine refused", () => {
    expect(view(list(1), "a password is at most 256 bytes long")).toContain('role="alert"');
  });
});

describe("the password prompt", () => {
  const prompt = (saved: ReturnType<typeof list> | null) =>
    renderToStaticMarkup(
      <RarPasswordForm problem="required" onSubmit={() => {}} canRemember={canRememberArchivePassword(saved)} />,
    );

  it("offers to remember the password where the engine keeps such a list", () => {
    const html = prompt(list(0));
    expect(html).toContain("Remember this password");
    expect(html).toContain('type="checkbox"');
    // Not ticked until the person ticks it.
    expect(html).not.toMatch(/type="checkbox"[^>]*checked/);
  });

  it("does not offer it for an older engine, or when the list is full", () => {
    for (const html of [prompt(null), prompt(list(2, 2))]) {
      expect(html).not.toContain("Remember this password");
      // The prompt itself is as it was.
      expect(html).toContain("This archive needs a password.");
      expect(html).toContain('type="password"');
    }
  });
});
