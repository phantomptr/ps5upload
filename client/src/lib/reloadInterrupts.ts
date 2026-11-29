// Whether reloading the app window now would take something from the person: running work's
// progress in this window, or a stream. The top bar's Reload asks first when it would
// (layout/AppShell.tsx, which has the same test); so does a settings restore, which reloads.

import { useRemotePlayStore } from "../state/remotePlay";
import { useTaskStore } from "../state/tasks";

export function reloadWouldInterrupt(): boolean {
  return (
    useTaskStore.getState().tasks.some((t) => t.status === "running") ||
    useRemotePlayStore.getState().stream != null
  );
}
