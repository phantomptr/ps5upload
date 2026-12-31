import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../state/lang", () => ({
  useTr: () => (key: string, _vars?: unknown, fallback?: string) => fallback ?? key,
}));
vi.mock("../../state/engine", () => ({ getEngineUrl: () => "http://engine" }));
vi.mock("../../lib/openExternalUrl", () => ({ openExternalUrl: vi.fn() }));
vi.mock("../Play/PhonePads", () => ({ QrCode: () => null }));

import { RemoteApiError, type SignIn } from "../../api/remote";
import { CloudSignInView, failedSignIn } from "./CloudSignIn";

const noop = () => {};

function html(state: SignIn) {
  return renderToStaticMarkup(
    <CloudSignInView service="OneDrive" state={state} busy={false} onOpen={noop} onFinish={noop} onRetry={noop} />,
  );
}

describe("a cloud sign-in that could not start or finish", () => {
  it("keeps the engine's code, so that the app's own words for it show", () => {
    const refused = new RemoteApiError("OneDrive needs your own client ID first", null, null, "key_missing");
    const state = failedSignIn(refused);
    expect(state).toEqual({ status: "failed", code: "key_missing", error: refused.message });
    const out = html(state);
    expect(out).toContain("The key was not accepted");
    expect(out).not.toContain("needs your own client ID");
    expect(html(failedSignIn(new RemoteApiError("x", null, null, "rate_limited")))).toContain("no more requests");
  });

  it("says what the engine said where the app has no words, or none came with a code", () => {
    expect(failedSignIn(new Error("Failed to fetch"))).toEqual({ status: "failed", code: "io", error: "Failed to fetch" });
    expect(html(failedSignIn(new Error("Failed to fetch")))).toContain("Failed to fetch");
    expect(failedSignIn("gone")).toMatchObject({ code: "io", error: "gone" });
    // An older engine sends no code.
    expect(failedSignIn(new RemoteApiError("HTTP 500"))).toMatchObject({ code: "io", error: "HTTP 500" });
    const unavailable = failedSignIn(new RemoteApiError("Dropbox is not available", null, null, "unavailable"));
    expect(html(unavailable)).toContain("Dropbox is not available");
  });

  it("gives a cloud drive that is not reached the engine's words and hint, not those for a server", () => {
    const hint = "Check this computer's internet connection.";
    const state = failedSignIn(new RemoteApiError("Can't reach Google Drive", hint, null, "not_reachable"));
    expect(state).toMatchObject({ code: "not_reachable", hint });
    const out = html(state);
    expect(out).toContain("Can&#x27;t reach Google Drive");
    expect(out).toContain(hint.replace("'", "&#x27;"));
    expect(out).not.toContain("Check the address");
    // As the engine's own status of a sign-in says it.
    const status: SignIn = { status: "failed", code: "not_reachable", error: "Can't reach OneDrive", hint };
    expect(html(status)).toContain(hint.replace("'", "&#x27;"));
  });
});
