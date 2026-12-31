import type { CloudService } from "../../api/remote";
import { PlaceIcon } from "../../components/PlaceIcon";
import { isCloud, placeHint, placeName, PLACES, type Place, type PlaceGroup } from "../../lib/places";
import { useTr } from "../../state/lang";

/** Add's first step: where the games are. `services`: the cloud drives this engine offers. */
export function PlacePicker({
  services,
  onPick,
}: {
  services: readonly CloudService[];
  onPick: (p: Place) => void;
}) {
  const tr = useTr();
  const offered = (p: Place) => !isCloud(p.protocol) || services.some((s) => s.id === p.protocol && s.available);
  const groups: { id: PlaceGroup; title: string }[] = [
    { id: "network", title: tr("place_group_network", undefined, "On your network") },
    { id: "cloud", title: tr("place_group_cloud", undefined, "Cloud drives") },
    { id: "webdav", title: tr("place_group_webdav", undefined, "Through WebDAV") },
  ];
  return (
    <div className="space-y-5" data-testid="place-picker">
      {groups.map((g) => {
        const places = PLACES.filter((p) => p.group === g.id && offered(p));
        if (places.length === 0) return null;
        return (
          <section key={g.id} aria-labelledby={`place-group-${g.id}`}>
            <h4 id={`place-group-${g.id}`} className="mb-2 text-xs font-medium text-[var(--color-muted)]">
              {g.title}
            </h4>
            <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {places.map((p) => {
                const hint = placeHint(p.id, tr);
                return (
                  <li key={p.id}>
                    <button
                      type="button"
                      onClick={() => onPick(p)}
                      data-testid={`place-${p.id}`}
                      className="flex h-full min-h-12 w-full items-center gap-3 rounded-[var(--radius-card)] border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] px-3 py-2 text-start hover:bg-[var(--color-surface-3)]"
                    >
                      <PlaceIcon id={p.id} size={18} className="text-[var(--color-accent)]" />
                      <span className="min-w-0">
                        <span className="block text-sm font-medium">{placeName(p.id, tr)}</span>
                        {hint && <span className="block text-xs text-[var(--color-muted)]">{hint}</span>}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
    </div>
  );
}
