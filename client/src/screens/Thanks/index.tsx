// Thanks & Support (/thanks, in the sidebar under Bug Report): a thank-you to everyone who
// supported PS5Upload, and the ways to support it (Ko-fi, or crypto straight to the owner's
// wallet). The supporters list comes from scripts/supporters.mjs, run on the owner's computer
// over a Ko-fi export: only the names are kept, most first (no amounts, emails or messages).

import { writeClipboard } from "../../lib/clipboard";
import { useEffect, useMemo, useRef, useState } from "react";
import qrcode from "qrcode-generator";
import { Check, Coffee, Copy, MessageCircle, Pause, Play, ShieldAlert, Wallet } from "lucide-react";

import { SupportButton } from "../../components/SupportButton";
import { CRYPTO, type CryptoAddress } from "../../data/donate";
import supporters from "../../data/supporters.json";
import { openExternalUrl } from "../../lib/openExternalUrl";
import { useAccessibilityStore } from "../../state/accessibility";
import { useTr } from "../../state/lang";
import { drawStarHeart, type StarHeart } from "../../thanks/starHeart";

export interface SupporterList {
  /** Most first (scripts/supporters.mjs keeps only the order). */
  names: string[];
  anonymous: number;
}

const DISCORD = "https://discord.gg/fzK3xddtrM";
/** Brand names, the same in every language. */
const KOFI = "Ko-fi";

export default function ThanksScreen({ list = supporters as SupporterList }: { list?: SupporterList }) {
  const tr = useTr();
  return (
    <div className="app-page mx-auto max-w-5xl space-y-8 pb-10" data-testid="thanks">
      <ThankYou list={list} />

      {/* Ways to support: Ko-fi, or crypto to the wallet. */}
      <section aria-labelledby="thanks-support" className="space-y-3">
        <SectionTitle id="thanks-support" icon={<Wallet size={16} />}>
          {tr("thanks_support_title", undefined, "Support PS5Upload")}
        </SectionTitle>
        <div className="grid gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
          <KofiCard />
          <CryptoCard />
        </div>
        <p className="text-xs text-[var(--color-muted)]" data-testid="thanks-voluntary">
          {tr(
            "thanks_voluntary",
            undefined,
            "Support is voluntary: a donation is a gift that buys nothing, unlocks nothing, creates no obligation and isn't refundable. Ko-fi and the crypto networks handle payments under their own terms.",
          )}
        </p>
      </section>

      <footer className="flex flex-col items-center gap-3 border-t border-[var(--color-border)] pt-6 text-center">
        <button
          type="button"
          onClick={() => void openExternalUrl(DISCORD)}
          className="inline-flex items-center gap-1.5 rounded-full border border-[var(--color-border)] px-3 py-1.5 text-xs hover:bg-[var(--color-surface-raised)]"
        >
          <MessageCircle size={13} aria-hidden />
          {tr("discord_server_link", undefined, "UndefinedLab on Discord")}
        </button>
      </footer>
    </div>
  );
}

/** The night sky: a heart with one star for everyone who gave something, then all their names. The
 *  same picture in every PhantomPtr project; it shows nobody as bigger than another. */
function ThankYou({ list }: { list: SupporterList }) {
  const tr = useTr();
  const host = useRef<HTMLDivElement>(null);
  const heart = useRef<StarHeart | null>(null);
  const [paused, setPaused] = useState(false);
  const motion = useAccessibilityStore((s) => s.motion);
  const named = list.names.length;
  const count = tr("thanks_count_named", { n: named }, `${named} supporters`);
  useEffect(() => {
    if (!host.current || named === 0) return;
    // What the setting here and the system's own come to (state/accessibility.ts).
    const still = document.documentElement.dataset.motion !== "full";
    const drawn = drawStarHeart(host.current, { names: list.names, anonymous: list.anonymous, rest: count, still });
    heart.current = drawn;
    return () => {
      heart.current = null;
      drawn.end();
    };
  }, [list, named, count, motion]);
  useEffect(() => heart.current?.pause(paused), [paused, list, named, count, motion]);
  return (
    <header className="thanks-sky" data-testid="thanks-sky">
      <h1 className="font-display text-3xl font-semibold tracking-[-0.02em] sm:text-4xl">
        {tr("thanks_title", undefined, "Thank you")}
      </h1>
      <p className="mx-auto mt-3 max-w-2xl text-sm leading-relaxed opacity-85 sm:text-base">
        {tr(
          "thanks_intro",
          undefined,
          "PS5Upload is free, and it keeps getting better because of the people below. Every coffee pays for test hardware, late nights and the next release. Thank you, all of you.",
        )}
      </p>
      {named > 0 && (
        <section aria-label={tr("thanks_wall_title", undefined, "Wall of thanks")}>
          <div ref={host} className="star-heart mt-4" data-testid="thanks-heart" />
          <p className="mx-auto max-w-xl text-sm opacity-85" data-testid="thanks-counts">
            {count}
            {list.anonymous > 0 && ` · ${tr("thanks_count_anonymous", { n: list.anonymous }, `+${list.anonymous} anonymous`)}`}
          </p>
          <p className="mx-auto mt-1 max-w-xl text-sm opacity-85" data-testid="thanks-family">
            {tr(
              "thanks_family",
              undefined,
              "A gift supports every PhantomPtr project, not just one app. That's why each of them thanks the same people.",
            )}
          </p>
          <ul
            className="thanks-names"
            data-testid="thanks-names"
            onPointerOver={(e) => {
              const li = (e.target as Element).closest("li");
              if (li?.parentElement) heart.current?.light([...li.parentElement.children].indexOf(li));
            }}
            onPointerLeave={() => heart.current?.light(null)}
          >
            {list.names.map((name) => (
              <li key={name} dir="auto">
                {name}
              </li>
            ))}
          </ul>
          {list.anonymous > 0 && (
            <p className="mt-6 text-sm" data-testid="thanks-anonymous">
              {tr(
                "thanks_anonymous",
                { n: list.anonymous },
                `…and ${list.anonymous} more who chose to stay anonymous. Thank you too.`,
              )}
            </p>
          )}
          <p className="mx-auto mt-3 max-w-xl text-xs opacity-75">
            {tr(
              "thanks_listing_note",
              undefined,
              "Names are shown as you gave them on Ko-fi, and the list grows with each release. Want yours changed or taken off? Just say so on Discord.",
            )}
          </p>
          <button
            type="button"
            className="absolute end-4 top-4 grid h-9 w-9 place-items-center rounded-full opacity-70 hover:bg-white/10 hover:opacity-100"
            data-testid="thanks-pause"
            aria-label={paused ? tr("upload_dialog_resume", undefined, "Resume") : tr("klog_pause", undefined, "Pause")}
            title={paused ? tr("upload_dialog_resume", undefined, "Resume") : tr("klog_pause", undefined, "Pause")}
            onClick={() => setPaused(!paused)}
          >
            {paused ? <Play size={15} aria-hidden /> : <Pause size={15} aria-hidden />}
          </button>
        </section>
      )}
    </header>
  );
}

function SectionTitle({ id, icon, children }: { id: string; icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <h2 id={id} className="flex items-center gap-2 text-base font-semibold">
      <span className="text-[var(--color-muted)]">{icon}</span>
      {children}
    </h2>
  );
}

function Card({ children, className = "", testId }: { children: React.ReactNode; className?: string; testId?: string }) {
  return (
    <div
      data-testid={testId}
      className={`rounded-[var(--radius-panel)] border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] p-5 shadow-[var(--edge-highlight),var(--shadow-1)] ${className}`}
    >
      {children}
    </div>
  );
}

function KofiCard() {
  const tr = useTr();
  return (
    <Card className="flex flex-col gap-4" testId="thanks-kofi">
      <div className="flex items-center gap-3">
        <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-[color-mix(in_srgb,#ff5e5b_16%,transparent)] text-[#ff5e5b]">
          <Coffee size={20} aria-hidden />
        </span>
        <div>
          <h3 className="text-sm font-semibold">{KOFI}</h3>
          <p className="text-xs text-[var(--color-muted)]">{tr("thanks_kofi_sub", undefined, "Card or PayPal, once or monthly")}</p>
        </div>
      </div>
      <p className="text-sm text-[var(--color-muted)]">
        {tr(
          "thanks_kofi_body",
          undefined,
          "The easiest way: a coffee, or whatever you like. Your name joins the wall with the next release (or stay anonymous).",
        )}
      </p>
      <div className="mt-auto">
        <SupportButton className="min-h-10 px-5 text-sm" />
      </div>
    </Card>
  );
}

function CryptoCard() {
  const tr = useTr();
  const [pick, setPick] = useState<CryptoAddress["id"]>("btc");
  const c = CRYPTO.find((x) => x.id === pick) ?? CRYPTO[0];
  return (
    <Card className="flex flex-col gap-4" testId="thanks-crypto">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold">{tr("thanks_crypto_title", undefined, "Crypto")}</h3>
          <p className="text-xs text-[var(--color-muted)]">{tr("thanks_crypto_sub", undefined, "Straight to my hardware wallet")}</p>
        </div>
        <div role="tablist" aria-label={tr("thanks_crypto_title", undefined, "Crypto")} className="flex gap-1 rounded-full border border-[var(--color-border)] bg-[var(--color-surface)] p-1">
          {CRYPTO.map((x) => {
            const on = x.id === pick;
            return (
              <button
                key={x.id}
                type="button"
                role="tab"
                aria-selected={on}
                data-testid={`thanks-coin-${x.id}`}
                onClick={() => setPick(x.id)}
                className="rounded-full px-3 py-1 text-xs font-semibold transition-colors"
                style={
                  on
                    ? { background: x.color, color: "#fff", boxShadow: `0 4px 14px -6px ${x.color}` }
                    : { color: "var(--color-muted)" }
                }
              >
                {x.coin}
              </button>
            );
          })}
        </div>
      </div>
      <div className="flex flex-col items-center gap-4 sm:flex-row sm:items-start" role="tabpanel">
        <div className="shrink-0 rounded-2xl p-1.5" style={{ background: `linear-gradient(135deg, ${c.color}, color-mix(in srgb, ${c.color} 40%, transparent))` }}>
          <Qr text={c.address} label={`${c.name} ${tr("thanks_qr", undefined, "QR code")}`} />
        </div>
        <div className="min-w-0 flex-1 space-y-3">
          <div>
            <p className="text-sm font-semibold" style={{ color: c.color }}>
              {c.name}
            </p>
            <p className="text-xs text-[var(--color-muted)]">
              {tr("thanks_network", { network: c.network }, `Network: ${c.network}`)}
            </p>
          </div>
          <Address value={c.address} />
          <p className="flex items-start gap-1.5 text-xs text-[var(--color-warn)]" data-testid="thanks-network-warning">
            <ShieldAlert size={14} className="mt-px shrink-0" aria-hidden />
            {tr(
              "thanks_network_only",
              { coin: c.coin, network: c.network },
              `Send only ${c.coin} on the ${c.network} network. Anything else can't be recovered.`,
            )}
          </p>
          {c.id === "xrp" && (
            <p className="text-xs text-[var(--color-muted)]">
              {tr("thanks_xrp_no_tag", undefined, "No destination tag needed: this is my own wallet, not an exchange.")}
            </p>
          )}
        </div>
      </div>
    </Card>
  );
}

/** The address in groups of four (easier to check by eye); Copy takes it exactly. */
function Address({ value }: { value: string }) {
  const tr = useTr();
  const [copied, setCopied] = useState(false);
  const groups = value.match(/.{1,4}/g) ?? [value];
  const copy = async () => {
    // writeClipboard also works on plain http, where the browser has no navigator.clipboard.
    if (await writeClipboard(value)) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    }
  };
  return (
    <div className="flex items-stretch gap-2">
      <code
        className="min-w-0 flex-1 select-all break-all rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 font-mono text-[13px] leading-relaxed"
        data-testid="thanks-address"
        aria-label={value}
      >
        {groups.map((g, i) => (
          <span key={i} className={i % 2 ? "text-[var(--color-muted)]" : undefined}>
            {g}
          </span>
        ))}
      </code>
      <button
        type="button"
        onClick={() => void copy()}
        data-testid="thanks-copy"
        className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-[var(--color-border)] px-3 text-xs font-medium hover:bg-[var(--color-surface)]"
      >
        {copied ? <Check size={14} className="text-[var(--color-good)]" aria-hidden /> : <Copy size={14} aria-hidden />}
        {copied ? tr("thanks_copied", undefined, "Copied") : tr("thanks_copy", undefined, "Copy")}
      </button>
    </div>
  );
}

/** A QR code, dark on white (wallet cameras read it in either theme). */
function Qr({ text, label }: { text: string; label: string }) {
  const { path, n } = useMemo(() => {
    const qr = qrcode(0, "M");
    qr.addData(text);
    qr.make();
    const count = qr.getModuleCount();
    let d = "";
    for (let y = 0; y < count; y++) for (let x = 0; x < count; x++) if (qr.isDark(y, x)) d += `M${x + 3} ${y + 3}h1v1h-1z`;
    return { path: d, n: count + 6 };
  }, [text]);
  return (
    <svg viewBox={`0 0 ${n} ${n}`} role="img" aria-label={label} className="block h-36 w-36 rounded-xl bg-white" shapeRendering="crispEdges">
      <path d={path} fill="#111" />
    </svg>
  );
}
