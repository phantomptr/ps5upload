import { useEffect, useState } from "react";
import { Car, Check, Copy, Laptop, ListChecks, MonitorSmartphone, Pencil, Plus, RefreshCw, Smartphone, Tablet, Tv, X } from "lucide-react";
import { useNavigate } from "react-router";

import { Button, Input, Select, Toggle } from "../../components";
import { hostOf } from "../../lib/addr";
import { writeClipboard } from "../../lib/clipboard";
import { formatAgo } from "../../lib/formatDate";
import { safeGetItem, safeSetItem } from "../../lib/safeStorage";
import { useConnectionStore } from "../../state/connection";
import { useJoinStore } from "../../state/joinSession";
import { useTr } from "../../state/lang";
import { useRosterStore } from "../../state/roster";
import { PlayFromHere, SelfStage } from "./PlayFromHere";
import { SelfPlayLine } from "./SelfPlayLine";
import { codeLeftS, deviceKind, mmss, selfApi, tookSelf, useSelfHost, useSelfHostPoll, type SelfDeviceRow, type SelfPicture, type SelfView } from "./selfPlayState";

type Tr = ReturnType<typeof useTr>;

/** Set once the person has read the warning and made a first code: after that it is a small line. */
const WARNED_KEY = "ps5upload.self.warned";

const KIND_ICON = { car: Car, phone: Smartphone, tablet: Tablet, tv: Tv, computer: Laptop } as const;

const CARD = "min-w-0 rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface-raised)] p-5";

/** Why codes can't work now, in words. */
export function whyText(tr: Tr, why: string | null): string | null {
  switch (why) {
    case null:
      return null;
    case "internet_off":
      return tr("pfd_internet_off", undefined, "This needs Invites work set to Anywhere in Settings › App › Play Room.");
    case "old_engine":
      return tr("pfd_old_engine", undefined, "Update PS5Upload on this computer to use this.");
    case "hub_old":
      return tr("me_hub_old", undefined, "Codes aren't available right now. Try again later.");
    default:
      return tr("pfd_offline", undefined, "The PS5Upload service can't be reached right now. Try again in a moment.");
  }
}

export interface OutCardProps {
  view: SelfView | null;
  /** The PS5s in the app, and the one a code would be for. */
  consoles: Array<{ host: string; name: string }>;
  addr: string | null;
  leftS: number;
  warned: boolean;
  asking: boolean;
  busy: boolean;
  failed: string | null;
  copied: boolean;
  onPick: (host: string) => void;
  onStart: () => void;
  onMake: () => void;
  onCancel: () => void;
  onEnd: () => void;
  onCopy: () => void;
  onSetUp: () => void;
  onAdd: () => void;
}

/** "Play on your other device", from its state (tests and screenshots render this). */
export function OutCard(p: OutCardProps) {
  const tr = useTr();
  const v = p.view;
  const name = p.consoles.find((c) => c.host === p.addr)?.name ?? "PS5";
  const unpaired = p.failed === "not_paired" || v?.canStart === false;
  const whyWord = p.failed && p.failed !== "not_paired" ? p.failed : v && !v.ready ? (v.why ?? "offline") : null;
  const why = whyText(tr, whyWord);
  // A code the service doesn't hold wouldn't work on the other device: not shown meanwhile.
  const code = v?.code && p.leftS > 0 && !whyWord ? v.code : null;
  return (
    <section className={`${CARD} flex flex-col gap-4`} data-testid="pfd">
      <div className="flex min-w-0 items-start gap-3">
        <MonitorSmartphone size={20} aria-hidden className="mt-0.5 shrink-0 text-[var(--color-accent)]" />
        <div className="min-w-0 flex-1 space-y-1">
          <h2 className="text-base font-semibold">{tr("ad_out_title", undefined, "Play on your other device")}</h2>
          <p className="text-sm text-[var(--color-muted)]">
            {tr("ad_out_body", undefined, "Your PS5 in a car, on a laptop, a TV or a phone. Nothing opens here.")}
          </p>
        </div>
      </div>
      {!p.addr ? (
        <div className="space-y-3" data-testid="pfd-no-ps5">
          <p className="text-sm">{tr("ad_no_ps5", undefined, "Add a PS5 here first, then you can play it on your other devices.")}</p>
          <Button size="sm" variant="secondary" leftIcon={<Plus size={14} />} onClick={p.onAdd} data-testid="pfd-add">
            {tr("cs_add_title", undefined, "Add a PS5")}
          </Button>
        </div>
      ) : code ? (
        <div className="space-y-4" data-testid="pfd-code-box">
          <div className="flex min-w-0 flex-wrap items-end gap-x-8 gap-y-4">
            <div className="min-w-0 space-y-3">
              <div className="min-w-0">
                <p className="text-xs text-[var(--color-muted)]">{tr("pfd_go_to", undefined, "On your other device, open")}</p>
                <p className="text-[clamp(0.9rem,4.4vw,1.125rem)] font-semibold [overflow-wrap:anywhere]" data-testid="pfd-page">
                  {/* Read left to right, but placed with the rest of the card. */}
                  <bdi dir="ltr">{v!.page}</bdi>
                </p>
                {v!.carPage && (
                  <p className="text-xs text-[var(--color-muted)]" data-testid="pfd-car-page">
                    {tr("ad_car", undefined, "In a car:")} <bdi dir="ltr">{v!.carPage}</bdi>
                  </p>
                )}
              </div>
              <div className="min-w-0">
                <p className="text-xs text-[var(--color-muted)]">{tr("pfd_enter", undefined, "and enter this code")}</p>
                <p
                  className="min-w-0 whitespace-nowrap font-mono text-[clamp(1.5rem,8vw,2.25rem)] font-bold leading-tight tracking-[0.1em]"
                  data-testid="pfd-code"
                >
                  <bdi dir="ltr">{code.display}</bdi>
                </p>
              </div>
            </div>
            <div className="min-w-0 space-y-2">
              <p className="text-sm tabular-nums" data-testid="pfd-left">
                {tr("pfd_works_for", { time: mmss(p.leftS) }, `Works for ${mmss(p.leftS)}, once.`)}
                <span className="block text-xs text-[var(--color-muted)]" data-testid="pfd-code-console">
                  {tr("ad_code_for", { console: code.consoleName ?? name }, `For ${code.consoleName ?? name}`)}
                </span>
              </p>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="secondary" leftIcon={p.copied ? <Check size={14} /> : <Copy size={14} />} onClick={p.onCopy} data-testid="pfd-copy">
                  {p.copied ? tr("pt_copied", undefined, "Copied") : tr("pfd_copy", undefined, "Copy")}
                </Button>
                <Button size="sm" variant="secondary" leftIcon={<RefreshCw size={14} />} onClick={p.onMake} disabled={p.busy} data-testid="pfd-new">
                  {tr("pfd_new_code", undefined, "New code")}
                </Button>
                <Button size="sm" variant="ghost" leftIcon={<X size={14} />} onClick={p.onEnd} data-testid="pfd-end">
                  {tr("pt_owner_end", undefined, "End")}
                </Button>
              </div>
            </div>
          </div>
          <p className="text-xs text-[var(--color-muted)]" data-testid="pfd-warning-small">
            {tr("pfd_warning_small", undefined, "Only enter this code on your own devices.")}
          </p>
        </div>
      ) : unpaired ? (
        <div className="space-y-3" data-testid="pfd-unpaired">
          {p.consoles.length > 1 && <ConsolePick consoles={p.consoles} addr={p.addr} onPick={p.onPick} />}
          <p className="text-sm">{tr("ad_not_paired", { console: name }, `${name} isn't set up for Play yet. Set it up once here, then your other devices can play it.`)}</p>
          <Button variant="primary" leftIcon={<ListChecks size={14} />} onClick={p.onSetUp} data-testid="pfd-set-up">
            {tr("play_setup_title", undefined, "Set up Play")}
          </Button>
        </div>
      ) : p.asking ? (
        <div className="space-y-3" role="alertdialog" aria-labelledby="pfd-warning" data-testid="pfd-confirm">
          <p id="pfd-warning" className="max-w-[60ch] text-sm" data-testid="pfd-warning">
            {v?.start === false
              ? tr("pfd_warning", undefined, "Whoever enters this code controls your PS5 as you, with your account. Only use it on your own devices. You can end it any time.")
              : tr(
                  "ad_warning",
                  undefined,
                  "Whoever enters this code controls your PS5 as you, with your account, and can wake it and start Play. Only use it on your own devices. You can end it any time.",
                )}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" onClick={p.onMake} disabled={p.busy} autoFocus data-testid="pfd-make">
              {tr("pfd_get_code", undefined, "Get a code")}
            </Button>
            <Button variant="ghost" onClick={p.onCancel} data-testid="pfd-cancel">
              {tr("cancel", undefined, "Cancel")}
            </Button>
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          <div className="flex flex-wrap items-end gap-3">
            {p.consoles.length > 1 && <ConsolePick consoles={p.consoles} addr={p.addr} onPick={p.onPick} />}
            <Button
              variant="primary"
              onClick={p.warned ? p.onMake : p.onStart}
              // Off only for what a try can't change: the service may be back by now.
              disabled={p.busy || whyWord === "internet_off" || whyWord === "no_hub" || whyWord === "old_engine"}
              data-testid="pfd-start"
            >
              {tr("pfd_get_code", undefined, "Get a code")}
            </Button>
          </div>
          <p className="text-xs text-[var(--color-muted)]" data-testid="pfd-how">
            {v?.code && p.leftS <= 0
              ? tr("pfd_expired", undefined, "The last code has expired.")
              : tr("ad_how", { page: v?.page ?? "ps5upload.phantomptr.com/me" }, `Open ${v?.page ?? "ps5upload.phantomptr.com/me"} there and enter the code. It works once, for 10 minutes.`)}
          </p>
        </div>
      )}
      {why && (
        <p className="text-sm text-[var(--color-warn)]" role="status" data-testid="pfd-why">
          {why}
        </p>
      )}
    </section>
  );
}

function ConsolePick({ consoles, addr, onPick }: { consoles: OutCardProps["consoles"]; addr: string; onPick: (h: string) => void }) {
  return (
    <Select
      label="PS5"
      block={false}
      className="min-w-[12rem] max-w-full"
      value={addr}
      onChange={(e) => onPick(e.target.value)}
      options={consoles.map((c) => ({ value: c.host, label: c.name }))}
      data-testid="pfd-which"
    />
  );
}

const PICTURES: Array<[number, number]> = [
  [1080, 60],
  [1080, 30],
  [720, 60],
  [720, 30],
  [540, 60],
  [540, 30],
];

export interface DevicesCardProps {
  devices: SelfDeviceRow[];
  start: boolean;
  picture: SelfPicture | null;
  onForget: (id: string) => void;
  onRename: (id: string, name: string) => void;
  onStart: (on: boolean) => void;
  onPicture: (height: number, fps: number) => void;
}

/** The remembered devices, and what holds for all of them. */
export function DevicesCard(p: DevicesCardProps) {
  const tr = useTr();
  const pic = p.picture ? `${p.picture.height}:${p.picture.fps}` : "1080:60";
  return (
    <section className={`${CARD} grid gap-x-10 gap-y-5 md:grid-cols-2`} data-testid="pfd-more">
      <div className="min-w-0 space-y-2" data-testid="pfd-devices">
        <h3 className="text-sm font-semibold">{tr("pfd_devices", undefined, "Remembered devices")}</h3>
        {p.devices.length === 0 ? (
          <p className="text-sm text-[var(--color-muted)]" data-testid="pfd-none">
            {tr("ad_none", undefined, "None yet. Choose Remember on your other device, and it comes straight in next time with no code.")}
          </p>
        ) : (
          <ul className="divide-y divide-[var(--color-border)]">
            {p.devices.map((d) => (
              <DeviceRow key={d.id} d={d} onForget={() => p.onForget(d.id)} onRename={(n) => p.onRename(d.id, n)} />
            ))}
          </ul>
        )}
      </div>
      <div className="min-w-0 space-y-4" data-testid="pfd-settings">
        <h3 className="text-sm font-semibold">{tr("ad_settings", undefined, "For your other devices")}</h3>
        <Toggle
          checked={p.start}
          onChange={p.onStart}
          label={tr("ad_start", undefined, "Let my devices start Play and wake the PS5")}
          hint={p.start ? undefined : tr("ad_start_off", undefined, "Off: your device waits until you press Start under Play here.")}
        />
        <Select
          label={tr("ad_picture", undefined, "Picture")}
          hint={p.picture && !p.picture.own ? tr("ad_picture_last", undefined, "As last used under Play here.") : undefined}
          block={false}
          className="min-w-[12rem]"
          value={pic}
          onChange={(e) => {
            const [h, f] = e.target.value.split(":").map(Number);
            p.onPicture(h, f);
          }}
          options={[
            ...(PICTURES.some(([h, f]) => `${h}:${f}` === pic) ? [] : [{ value: pic, label: `${p.picture!.height}p · ${p.picture!.fps}` }]),
            ...PICTURES.map(([h, f]) => ({ value: `${h}:${f}`, label: `${h}p · ${f}` })),
          ]}
          data-testid="pfd-picture"
        />
      </div>
    </section>
  );
}

function DeviceRow({ d, onForget, onRename }: { d: SelfDeviceRow; onForget: () => void; onRename: (n: string) => void }) {
  const tr = useTr();
  const [edit, setEdit] = useState<string | null>(null);
  const Icon = KIND_ICON[deviceKind(d.name)];
  const name = d.name || tr("pt_owner_device", undefined, "your device");
  if (edit !== null)
    return (
      <li className="py-2" data-testid="pfd-device">
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (edit.trim()) onRename(edit.trim());
            setEdit(null);
          }}
        >
          <div className="min-w-[10rem] flex-1">
            <Input label={tr("ad_rename_label", undefined, "Name")} value={edit} maxLength={32} autoFocus onChange={(e) => setEdit(e.target.value)} data-testid="pfd-rename-input" />
          </div>
          <Button size="sm" type="submit" variant="primary" disabled={!edit.trim()} data-testid="pfd-rename-save">
            {tr("save", undefined, "Save")}
          </Button>
          <Button size="sm" type="button" variant="ghost" onClick={() => setEdit(null)}>
            {tr("cancel", undefined, "Cancel")}
          </Button>
        </form>
      </li>
    );
  return (
    <li className="flex min-w-0 flex-wrap items-center gap-x-3 py-2" data-testid="pfd-device">
      <Icon size={18} aria-hidden className="shrink-0 text-[var(--color-muted)]" />
      <p className="flex min-w-0 flex-1 basis-[12rem] flex-wrap items-baseline gap-x-2">
        <span className="min-w-0 break-words text-sm font-medium">{name}</span>
        <span className="text-xs text-[var(--color-muted)]">
          {d.lastUsedUnix
            ? tr("pfd_last_used", { when: formatAgo(d.lastUsedUnix * 1000) }, `Last used ${formatAgo(d.lastUsedUnix * 1000)}`)
            : tr("pfd_never_used", undefined, "Not used yet")}
        </span>
      </p>
      <span className="flex shrink-0 items-center">
        <Button size="sm" variant="ghost" aria-label={tr("ad_rename", { device: name }, `Rename ${name}`)} title={tr("ad_rename", { device: name }, `Rename ${name}`)} onClick={() => setEdit(d.name)} data-testid="pfd-rename">
          <Pencil size={14} />
        </Button>
        <Button size="sm" variant="ghost" onClick={onForget} data-testid="pfd-forget">
          {tr("pfd_forget", undefined, "Forget")}
        </Button>
      </span>
    </li>
  );
}

/**
 * Play › Another device: the PS5 on another screen of the person's own, or another house's PS5 on
 * this one. No Start, no picture and no stream of this page's: the engine does it all
 * (join_self.rs), this asks and shows.
 */
export function AnotherDevice({ code, onRoomCode }: { code: string | null; onRoomCode: (text: string) => void }) {
  const navigate = useNavigate();
  const self = useJoinStore((s) => s.self);
  const profiles = useRosterStore((s) => s.profiles);
  const current = useConnectionStore((s) => s.host)?.trim() || null;
  const consoles = profiles.map((x) => ({ host: hostOf(x.host), name: x.name?.trim() || hostOf(x.host) }));
  const [picked, setPicked] = useState<string | null>(null);
  const addr = picked ?? (current && consoles.some((c) => c.host === hostOf(current)) ? hostOf(current) : (consoles[0]?.host ?? null));
  useSelfHostPoll(1000, addr);
  const view = useSelfHost((s) => s.view);
  const readError = useSelfHost((s) => s.error);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [warned, setWarned] = useState(() => safeGetItem(WARNED_KEY) === "1");
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, []);
  const make = async () => {
    if (!addr) return;
    setBusy(true);
    try {
      const r = await selfApi.code(addr);
      setAsking(false);
      if ("error" in r) return setFailed(r.error);
      setFailed(null);
      tookSelf(r);
      safeSetItem(WARNED_KEY, "1");
      setWarned(true);
    } finally {
      setBusy(false);
    }
  };
  if (self)
    return (
      <div className="space-y-4" data-testid="another-device">
        <SelfStage self={self} />
      </div>
    );
  const here = <PlayFromHere code={code} onRoomCode={onRoomCode} onStarted={() => {}} />;
  return (
    <div className="space-y-4" data-testid="another-device">
      <SelfPlayLine watch />
      <div className="grid min-w-0 gap-4 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
        <OutCard
          view={view}
          consoles={consoles}
          addr={addr}
          leftS={view ? codeLeftS(view, now) : 0}
          warned={warned}
          asking={asking}
          busy={busy}
          failed={failed ?? readError}
          copied={copied}
          onPick={(h) => {
            setPicked(h);
            setFailed(null);
          }}
          onStart={() => setAsking(true)}
          onMake={() => void make()}
          onCancel={() => setAsking(false)}
          onEnd={() => void selfApi.end().then(tookSelf)}
          onCopy={() => {
            const c = view?.code?.display;
            if (c)
              void writeClipboard(c).then((ok) => {
                if (!ok) return;
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1500);
              });
          }}
          onSetUp={() => {
            // Set up is about the console selected in the app.
            if (addr && current && hostOf(current) !== addr) {
              const to = profiles.find((x) => hostOf(x.host) === addr);
              if (to) useRosterStore.getState().setActive(to.id);
            }
            navigate("/play/setup");
          }}
          onAdd={() => navigate("/connection?add=1")}
        />
        {here}
      </div>
      {addr && (
        <DevicesCard
          devices={view?.devices ?? []}
          start={view?.start ?? true}
          picture={view?.picture ?? null}
          onForget={(id) => void selfApi.forget(id).then(tookSelf)}
          onRename={(id, name) => void selfApi.rename(id, name).then(tookSelf)}
          onStart={(start) => void selfApi.settings({ start, addr }).then(tookSelf)}
          onPicture={(height, fps) => void selfApi.settings({ picture: { height, fps }, addr }).then(tookSelf)}
        />
      )}
    </div>
  );
}
