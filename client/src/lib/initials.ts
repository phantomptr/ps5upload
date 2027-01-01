/** Up to two initials of a game's name ("Quiet Ocean" → "QO"), or "" for none. */
export function iconInitials(label: string | null | undefined): string {
  return (label ?? "")
    .split(/\s+/)
    .filter((w) => /^[\p{L}\p{N}]/u.test(w))
    .slice(0, 2)
    .map((w) => [...w][0]!.toUpperCase())
    .join("");
}
