import { useEffect, useMemo, useState } from "react";
import { useTr } from "../state/lang";
import { useTaskStore, isTerminal, type Task } from "../state/tasks";
import { CONSOLE_TASK_KIND } from "../state/consoleTasks";
import { hostOf } from "../lib/addr";
import { TaskRow } from "./TaskList";

/** How long a task the PS5 finished stays in this list. */
export const PS5_TASK_KEEP_MS = 10 * 60_000;

/** The PS5's own tasks for `host` worth showing at `now`: running or waiting ones, then what ended in
 *  the last PS5_TASK_KEEP_MS, newest first. */
export function ps5StartedTasks(tasks: readonly Task[], host: string, now: number): Task[] {
  const key = hostOf(host);
  const mine = tasks.filter((t) => t.kind === CONSOLE_TASK_KIND && t.consoleId === key);
  const live = mine.filter((t) => !isTerminal(t.status));
  const ended = mine
    .filter((t) => isTerminal(t.status) && now - (t.endedAtMs ?? 0) < PS5_TASK_KEEP_MS)
    .sort((a, b) => (b.endedAtMs ?? 0) - (a.endedAtMs ?? 0));
  return [...live, ...ended];
}

/**
 * Installs, copies and other jobs started on the PS5 itself (PS5Upload Minion), with their progress,
 * speed and time left (#1299). They run on the console, so the screens that list this app's own work
 * would not show them; AppShell's status tick keeps the rows current (state/consoleTasks). Nothing is
 * drawn when there are none.
 */
export function PS5StartedTasks({ host, className }: { host: string; className?: string }) {
  const tr = useTr();
  const tasks = useTaskStore((s) => s.tasks);
  // The clock moves on its own so finished rows drop off after PS5_TASK_KEEP_MS; a row change
  // (progress ticks rewrite the list) filters again too.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);
  const shown = useMemo(() => ps5StartedTasks(tasks, host, now), [tasks, host, now]);
  if (shown.length === 0) return null;
  return (
    <section data-testid="ps5-started-tasks" className={className}>
      <h3 className="mb-2 text-[0.6875rem] font-bold uppercase tracking-[0.1em] text-[var(--color-muted)]">
        {tr("console_task_started_on_ps5", undefined, "Started on the PS5")}
      </h3>
      <ul className="space-y-2">
        {shown.map((t) => (
          <TaskRow key={t.id} task={t} />
        ))}
      </ul>
    </section>
  );
}
