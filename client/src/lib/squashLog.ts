/**
 * The helper writes one line for every question it answered with an error, and "no such folder"
 * is an ordinary answer: on two PS5s 83% and 86% of the log was that one line, and a report that
 * keeps the log's last 256 KB kept little else. A run of lines that say the same becomes the first
 * of them and a count, so the lines that explain a crash stay in the report.
 */

/** What makes two lines the same: the text without its numbers and ids. */
function shape(line: string): string {
  return line.replace(/\b[0-9a-f]{8,}\b/gi, "#").replace(/\d+/g, "0");
}

/** Only these are counted instead of shown: a line that says something else each time it is
 *  written (a job's times, a temperature) is evidence, however alike the lines look. */
const REPEATS = /^\[ava1\] rpc method \d+ -> status /;

export function squashRepeats(text: string): string {
  const out: string[] = [];
  let last = "";
  let more = 0;
  const flush = () => {
    if (more > 0) out.push(`  [the same ${more} more time${more === 1 ? "" : "s"}]`);
    more = 0;
  };
  for (const line of text.split("\n")) {
    const s = REPEATS.test(line) ? `r${shape(line)}` : "";
    if (s && s === last) {
      more++;
      continue;
    }
    flush();
    last = s;
    out.push(line);
  }
  flush();
  return out.join("\n");
}
