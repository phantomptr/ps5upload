import { LayoutGrid, LogIn, Plus, Users } from "lucide-react";
import { useNavigate } from "react-router";

import { Button } from "../../components";
import { useTr } from "../../state/lang";

/**
 * For someone with no PS5 in the app: joining a friend's Play Room or watching one needs no PS5,
 * only hosting does. On the first screen (Consoles' Add a PS5) it is the way past adding one.
 */
export function JoinFriendsOnly({ testId = "join-friends-only" }: { testId?: string }) {
  const tr = useTr();
  const navigate = useNavigate();
  return (
    <div
      className="flex flex-wrap items-center gap-3 rounded-[var(--radius-field)] border border-[var(--color-border)] p-3 text-start text-sm"
      data-testid={testId}
    >
      <Users size={16} aria-hidden className="shrink-0 text-[var(--color-accent)]" />
      <p className="min-w-[12rem] flex-1 text-[var(--color-muted)]">
        {tr(
          "noconsole_join_only_body",
          undefined,
          "No PS5? You can still join a friend's Play Room or watch one. Only the host needs a PS5.",
        )}
      </p>
      <Button
        size="sm"
        variant="secondary"
        onClick={() => navigate("/play?mode=rooms")}
        data-testid={`${testId}-go`}
      >
        {tr("noconsole_join_only", undefined, "I only want to join friends")}
      </Button>
    </div>
  );
}

/** Play with no PS5 in the app, in place of Play my PS5 / Your room: what works without one. */
export function NoPs5Card({ onRooms, onCode }: { onRooms: () => void; onCode: () => void }) {
  const tr = useTr();
  const navigate = useNavigate();
  return (
    <section
      className="space-y-3 rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface-raised)] p-4"
      data-testid="play-no-ps5"
    >
      <h2 className="text-sm font-semibold">{tr("noconsole_play_title", undefined, "No PS5 added")}</h2>
      <p className="text-sm text-[var(--color-muted)]">
        {tr(
          "noconsole_play_body",
          undefined,
          "Join a friend's Play Room or watch one: no PS5 needed. Playing your own PS5 or hosting a room needs one added first.",
        )}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" size="sm" leftIcon={<LayoutGrid size={14} />} onClick={onRooms} data-testid="play-no-ps5-rooms">
          {tr("noconsole_find_room", undefined, "Find a room")}
        </Button>
        <Button variant="secondary" size="sm" leftIcon={<LogIn size={14} />} onClick={onCode} data-testid="play-no-ps5-code">
          {tr("rooms_code_link", undefined, "Join with a code/link")}
        </Button>
        <Button variant="ghost" size="sm" leftIcon={<Plus size={14} />} onClick={() => navigate("/connection?add=1")} data-testid="play-no-ps5-add">
          {tr("cs_add_title", undefined, "Add a PS5")}
        </Button>
      </div>
    </section>
  );
}
