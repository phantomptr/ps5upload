import { expect, it, vi } from "vitest";

const { homeAssistant } = vi.hoisted(() => ({ homeAssistant: vi.fn() }));
vi.mock("../../api/homeAssistant", async (orig) => ({ ...(await orig<typeof import("../../api/homeAssistant")>()), homeAssistant }));

import { drive } from "../../test-utils/drive";
import { HomeAssistantSettings } from "./HomeAssistantSettings";

const view = { enabled: false, host: "h", port: 1883, user: "", has_password: false, control: false, connected: true, error: "", consoles: [] };

it("a state that couldn't be read once isn't an error any more when it can", async () => {
  homeAssistant.mockResolvedValue(view);
  const d = drive(HomeAssistantSettings, {});
  await d.settle();
  const alert = () => d.has((p) => p.role === "alert");
  homeAssistant.mockRejectedValue(new Error("no answer"));
  d.hide();
  d.show();
  await d.settle();
  expect(alert()).toBe(true);
  homeAssistant.mockResolvedValue(view);
  d.hide();
  d.show();
  await d.settle();
  expect(alert()).toBe(false);
});
