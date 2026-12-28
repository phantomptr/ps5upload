import type { ProfileInfo, ProfileSlot, ProfileUser } from "../../api/ps5";

/** Each user's account slot: the slot carrying the user's name (how the console's account and the
 *  sign-in tools find it), or, with one user and one named slot, that slot. */
export function userSlots(users: ProfileUser[], slots: ProfileSlot[]): Map<number, ProfileSlot> {
  const out = new Map<number, ProfileSlot>();
  for (const u of users) {
    const name = u.username.trim();
    const s = name ? slots.find((x) => x.name.trim() === name) : undefined;
    if (s) out.set(u.uid, s);
  }
  const named = slots.filter((s) => s.name.trim());
  if (users.length === 1 && out.size === 0 && named.length === 1) out.set(users[0].uid, named[0]);
  return out;
}

export function idIsZero(id: string): boolean {
  return !/[1-9a-f]/i.test(id.replace(/^0x/i, ""));
}

/** The users with `activated` where the slots say it. A name two users or two slots carry says
 *  nothing about either, and neither does a user no slot goes with. */
export function withActivation(info: ProfileInfo): ProfileInfo {
  if (!info?.users || !info.slots) return info;
  const once = (list: readonly string[], name: string) => list.filter((x) => x.trim() === name).length < 2;
  const slotOf = userSlots(info.users, info.slots);
  const users = info.users.map((u) => {
    const slot = slotOf.get(u.uid);
    const name = u.username.trim();
    const sure = once(info.users.map((x) => x.username), name) && once(info.slots.map((x) => x.name), name);
    return slot && sure ? { ...u, activated: slot.activated && !idIsZero(slot.id) } : u;
  });
  return { ...info, users };
}
