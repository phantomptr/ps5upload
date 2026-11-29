// Did a payload that was just sent crash on the console? (#990)
//
// The PS5's kernel log carries a block for every user process that dies on a fatal signal:
//
//   # A user thread receives a fatal signal
//   #
//   # signal: 4 (SIGILL)
//   # thread ID: 101306
//   # thread name: SceSpZeroConfMain
//   # proc ID: 118
//   # proc name: payload.elf
//   # reason: privileged instruction fault
//
// A payload started by the loader is called `payload.elf` until it gives itself a name, so a
// block with that process name, new since just before the send, is the payload that was sent
// dying at its start. A sign-in payload that died this way wrote nothing, and "its sign-in data
// did not appear" told the user nothing they could act on.

export interface PayloadCrash {
  /** The signal's name as the console printed it ("SIGILL"), or its number when it gave none. */
  signal: string;
  /** The console's reason line ("privileged instruction fault"); empty when it gave none. */
  reason: string;
  procId: string;
  threadId: string;
}

/** The name a payload has on the console until it renames itself. */
const FRESH_PAYLOAD_NAME = "payload.elf";

const BLOCK_START = /A user thread receives a fatal signal/;

/** One line of the block without the log level tag and the leading `#`; null when the line is
 *  not part of a block (the block ends there). */
function blockLine(raw: string): string | null {
  const line = raw.replace(/^<\d+>/, "").trim();
  if (!line.startsWith("#")) return null;
  return line.slice(1).trim();
}

/** Every crash of a just-started payload in this kernel log text, oldest first. A block cut
 *  off before its process name (the log is a small ring) is left out: it can't be told whose
 *  it was. */
export function payloadCrashes(klog: string): PayloadCrash[] {
  const lines = klog.split(/\r?\n/);
  const out: PayloadCrash[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!BLOCK_START.test(lines[i])) continue;
    const fields = new Map<string, string>();
    for (let j = i + 1; j < lines.length; j++) {
      const body = blockLine(lines[j]);
      // The register dump follows the lines read here.
      if (body === null || body.startsWith("registers")) break;
      const at = body.indexOf(":");
      if (at > 0) fields.set(body.slice(0, at).trim().toLowerCase(), body.slice(at + 1).trim());
    }
    if (fields.get("proc name") !== FRESH_PAYLOAD_NAME) continue;
    const sig = fields.get("signal");
    if (!sig) continue;
    const named = /\((SIG[A-Z0-9]+)\)/.exec(sig);
    out.push({
      signal: named ? named[1] : sig,
      reason: fields.get("reason") ?? "",
      procId: fields.get("proc id") ?? "",
      threadId: fields.get("thread id") ?? "",
    });
  }
  return out;
}

const sameCrash = (a: PayloadCrash, b: PayloadCrash) =>
  a.procId === b.procId && a.threadId === b.threadId && a.signal === b.signal;

/** The payload crash that is in `after` (the kernel log read since the send) and was not
 *  already in `before` (read just before it), or null. Reading the log empties it on most
 *  firmware; on one where it does not, an older crash shows in both and is not counted. */
export function newPayloadCrash(before: string, after: string): PayloadCrash | null {
  const old = payloadCrashes(before);
  const fresh = payloadCrashes(after).filter((c) => !old.some((o) => sameCrash(o, c)));
  return fresh.length > 0 ? fresh[fresh.length - 1] : null;
}

/** "SIGILL, privileged instruction fault": what the console said, for the message. */
export function crashWords(c: PayloadCrash): string {
  return c.reason ? `${c.signal}, ${c.reason}` : c.signal;
}
