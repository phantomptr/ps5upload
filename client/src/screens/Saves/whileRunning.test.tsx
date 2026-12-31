import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import type { RunningAnswer, WhileRunning } from "../../api/saveBackup";
import { startingChoice } from "../../components/ConfirmDialog";
import { backUpAsking, RunWaits, runningChoices } from "./whileRunning";

const tr = ((_: string, _v: unknown, fallback: string) => fallback) as Parameters<typeof runningChoices>[0];

/** An engine with the save's game running (or not), and what it was asked. */
function engine(running: string | null) {
  const asked: WhileRunning[] = [];
  const send = async (w: WhileRunning): Promise<RunningAnswer & { file: string }> => {
    asked.push(w);
    if (running && w !== "now") return { file: "", running, queued: w === "later" };
    return { file: "a.zip", running, queued: false };
  };
  return { asked, send };
}

describe("Back up now of a save whose game is running (#1448)", () => {
  it("asks nothing when the game is closed, or an older engine doesn't say", async () => {
    const choose = vi.fn();
    const e = engine(null);
    expect((await backUpAsking(e.send, choose))?.file).toBe("a.zip");
    expect(e.asked).toEqual(["ask"]);
    const old = async () => ({ file: "b.zip" }) as RunningAnswer & { file: string };
    expect((await backUpAsking(old, choose))?.file).toBe("b.zip");
    expect(choose).not.toHaveBeenCalled();
  });

  it("copies nothing before the answer, then does what was picked", async () => {
    for (const [picked, file] of [["later", ""], ["now", "a.zip"]] as const) {
      const e = engine("PPSA00001");
      const done = await backUpAsking(e.send, async () => {
        expect(e.asked).toEqual(["ask"]);
        return picked;
      });
      expect(e.asked).toEqual(["ask", picked]);
      expect(done?.file).toBe(file);
      // Only this says "waits" to the person; anything else is a backup that was made.
      expect(done?.queued).toBe(picked === "later");
    }
  });

  it("does nothing more on Cancel", async () => {
    const e = engine("PPSA00001");
    expect(await backUpAsking(e.send, async () => null)).toBeNull();
    expect(e.asked).toEqual(["ask"]);
  });

  it("starts on waiting for the game to be closed", () => {
    const choices = runningChoices(tr);
    expect(choices.map((c) => c.label)).toEqual(["When the game is closed", "Back up now anyway"]);
    expect(startingChoice(choices)).toBe("later");
  });
});

it("a backup of every save names each running game it left, once", () => {
  const html = renderToStaticMarkup(<RunWaits waiting={{ a: ["PPSA00001"], b: ["PPSA00001", "PPSA00002"] }} />);
  expect(html.match(/<li/g)).toHaveLength(2);
  expect(html).toContain("PPSA00001: Will be backed up when the game is closed");
  expect(renderToStaticMarkup(<RunWaits waiting={undefined} />)).toBe("");
});
