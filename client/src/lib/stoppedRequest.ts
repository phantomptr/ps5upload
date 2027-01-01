/** A request that was stopped on purpose: nothing failed. Our own stops are caught where they are
 *  made; one that still arrives here comes from an add-on reading the same answer (#1460). */
export function isStoppedRequest(reason: unknown): boolean {
  return (reason as { name?: unknown } | null | undefined)?.name === "AbortError";
}
