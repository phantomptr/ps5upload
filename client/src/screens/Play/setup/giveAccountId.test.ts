import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ profileInfo: vi.fn(), profileActivate: vi.fn() }));
vi.mock("../../../api/ps5", () => api);

import { installWindowStub } from "../../../test-utils/storage";
import { keptAccountId } from "../../Accounts/accountIdMemory";
import { canGiveId, giveAccountId, giveIdMessage } from "./giveAccountId";

const HOST = "192.0.2.10";
const BEN = { uid: 0x2000, slot: 2, username: "Ben" };
const info = (id: string, users = [{ uid: 0x2000, uid_hex: "", username: "Ben" }]) =>
  ({ ok: true, uid: 0x2000, uid_hex: "", username: "Ben", users, slots: [{ slot: 2, name: "Ben", id, type: "", flags: 0, activated: false, offline_activated: false }] }) as never;

describe("an account ID for an offline user, made in Set up", () => {
  beforeEach(() => {
    installWindowStub();
    api.profileInfo.mockReset();
    api.profileActivate.mockReset();
  });

  it("only for a user whose account was read and holds none", () => {
    expect(canGiveId(info("0x0"), BEN)).toBe(true);
    expect(canGiveId(info("0x1122334455667788"), BEN)).toBe(false);
    expect(canGiveId(null, BEN)).toBe(false);
    expect(canGiveId(info("0x0"), null)).toBe(false);
    expect(canGiveId(info("0x0"), { ...BEN, slot: 5 })).toBe(false);
  });

  it("the PS5 makes it from the name, it is read back, and this device keeps it", async () => {
    api.profileInfo.mockResolvedValueOnce(info("0x0")).mockResolvedValueOnce(info("0x00ab12"));
    api.profileActivate.mockResolvedValue({ ok: true, id: "0x000000000000ab12" });
    expect(await giveAccountId(HOST, `${HOST}:9114`, BEN)).toEqual({ kind: "given", id: "0xab12" });
    expect(api.profileActivate).toHaveBeenCalledWith(2, null, `${HOST}:9114`, 0x2000);
    expect(keptAccountId(HOST, BEN.uid)).toEqual({ id: "0xab12", name: "Ben" });
  });

  it("never over an ID the user got while the question was open", async () => {
    api.profileInfo.mockResolvedValue(info("0x1122334455667788"));
    expect(await giveAccountId(HOST, HOST, BEN)).toEqual({ kind: "has_one" });
    expect(api.profileActivate).not.toHaveBeenCalled();
  });

  it("an ID the PS5 did not keep is not called given", async () => {
    api.profileInfo.mockResolvedValueOnce(info("0x0")).mockResolvedValueOnce(info("0x0"));
    api.profileActivate.mockResolvedValue({ ok: true, id: "0xab12" });
    expect(await giveAccountId(HOST, HOST, BEN)).toEqual({ kind: "not_kept", id: "0xab12" });
    expect(keptAccountId(HOST, BEN.uid)).toBeNull();
  });

  it("asks first, with what it does to saves and the region-language warning", () => {
    const tr = ((_k: string, _v: unknown, f: string) => f) as Parameters<typeof giveIdMessage>[0];
    expect(giveIdMessage(tr)).toContain("Saves made from now on are tied to this ID");
    expect(giveIdMessage(tr)).toContain("region-locked market");
  });
});
