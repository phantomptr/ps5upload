// The words for a side's network (lib/room/netWhy) and for the connection check's report, the
// same wherever they show: the host's settings, the host's panel, the Rooms list.

import { forwardPort, type NetCheck, type NetReason, type NetTier } from "./netWhy";

type Tr = (key: string, vars?: Record<string, string | number>, fallback?: string) => string;

export function netTierLabel(tr: Tr, t: NetTier): string {
  switch (t) {
    case "open":
      return tr("net_tier_open", undefined, "Open");
    case "moderate":
      return tr("net_tier_moderate", undefined, "Moderate");
    case "strict":
      return tr("net_tier_strict", undefined, "Strict");
    default:
      return tr("net_tier_unknown", undefined, "Not known");
  }
}

/** Why a friend could not connect, as the host reads it (the engine's `reason` for a peer);
 *  null when it is not known (the panel keeps its general line then). */
export function hostWhyText(tr: Tr, r: NetReason | null): string | null {
  switch (r) {
    case "guest_udp":
      return tr("pt_net_why_guest_udp", undefined, "Their network blocks the kind of connection games need (UDP). They can try another Wi-Fi, or mobile data.");
    case "host_udp":
      return tr("pt_net_why_host_udp", undefined, "This network blocks the kind of connection games need (UDP), so friends on other networks can't reach you. Try another network.");
    case "both_strict":
      return tr(
        "pt_net_why_both_strict",
        undefined,
        "Your router and theirs are both strict. Turn on UPnP on your router, or forward the UDP port shown in Settings › App › Play Room to this computer.",
      );
    case "host_firewall":
      return tr(
        "pt_net_why_host_firewall",
        undefined,
        "Your router has a port open, but nothing reached this computer. Allow PS5Upload in this computer's firewall (Settings › App › Play Room › Connection check shows what to allow).",
      );
    case "guest_firewall":
      return tr("pt_net_why_guest_firewall", undefined, "Their router has a port open, but nothing reached their device. A firewall there is probably blocking PS5Upload.");
    case "host_strict":
      return tr(
        "pt_net_why_host_strict",
        undefined,
        "Your router is strict. Turn on UPnP on your router, or forward the UDP port shown in Settings › App › Play Room to this computer.",
      );
    case "guest_strict":
      return tr(
        "pt_net_why_guest_strict",
        undefined,
        "Their router is strict and your side has no open port. Turn on UPnP on your router, or forward the UDP port shown in Settings › App › Play Room to this computer.",
      );
    default:
      return null;
  }
}

/** The engine runs in Docker Desktop (netcheck `docker_desktop`): the same words in the check and
 *  the invite panel. */
export function dockerDesktopText(tr: Tr): string {
  return tr(
    "pt_docker_desktop",
    undefined,
    "PS5Upload is running in Docker Desktop, which can't open a port on your router, so friends on mobile data may not get in. Host the room from the PS5Upload app on this computer, or run the Docker version on a Linux server.",
  );
}

export interface CheckLines {
  /** What the word means for friends, with what to do about it. */
  body: string;
  /** The router, IPv6, the computer's firewall and the port, one sentence each. `warn`: something
   *  to fix. */
  notes: Array<{ id: string; text: string; warn: boolean }>;
}

/** The connection check's report in sentences. `fallbackPort`: the port in the settings, for a
 *  report that names none. */
export function checkLines(tr: Tr, c: NetCheck, fallbackPort: number | null = null): CheckLines {
  const port = forwardPort(c) ?? fallbackPort ?? 0;
  const p = port ? String(port) : "?";
  const body =
    c.tier === "open"
      ? c.openBy === "router"
        ? tr("pt_check_open_router_body", undefined, "Your router answers and will open a port when your room opens, so friends can connect from any network.")
        : tr("pt_check_open_body", undefined, "Friends can connect from any network.")
      : c.tier === "moderate"
        ? tr(
            "pt_check_moderate_body",
            { port: p },
            `Most friends can connect. A friend behind a strict router can't, unless you open a port: turn on UPnP on your router, or forward UDP port ${p} to this computer.`,
          )
        : c.tier === "strict"
          ? tr(
              "pt_check_strict_body",
              { port: p },
              `Your router gives each connection a different address or port, so only friends with an open port can connect. Turn on UPnP on your router, or forward UDP port ${p} to this computer.`,
            )
          : c.tell === "one_server"
            ? tr("pt_check_one_server_body", undefined, "Only one test server answered, so the check can't tell Moderate from Strict. Try again in a moment.")
            : tr("pt_check_no_answer_body", undefined, "No test server answered. This network may block the kind of connection games need (UDP), or the internet is down.");
  const notes: CheckLines["notes"] = [];
  if (c.port.taken) {
    notes.push({
      id: "port",
      warn: true,
      text: tr(
        "pt_check_port_taken",
        { wanted: c.port.wanted, port: p },
        `Port ${c.port.wanted} is used by another program on this computer, so PS5Upload is using ${p} for now. Choose another port, or close the other program and restart PS5Upload.`,
      ),
    });
  }
  if (c.dockerDesktop) {
    // The router is never reached from Docker Desktop's VM: the router lines below would only
    // send the host to settings that can't help.
    notes.push({ id: "docker", warn: true, text: dockerDesktopText(tr) });
  } else if (c.router.shared) {
    notes.push({
      id: "shared",
      warn: true,
      text: tr(
        "pt_check_shared",
        undefined,
        "Your router has no public address of its own: your provider shares one between customers, or a second router is in front. Opening or forwarding a port can't help here. IPv6 or Tailscale can.",
      ),
    });
  } else if (!c.router.asked) {
    notes.push({ id: "router", warn: false, text: tr("pt_check_router_off", undefined, "Asking your router is turned off above.") });
  } else if (c.router.answered || c.router.mapped) {
    notes.push({ id: "router", warn: false, text: tr("pt_check_router_yes", undefined, "Your router opens ports by itself (UPnP or NAT-PMP).") });
  } else {
    notes.push({
      id: "router",
      warn: c.tier !== "open",
      text: tr("pt_check_router_no", undefined, "Your router didn't answer UPnP or NAT-PMP. Turn on UPnP in your router's settings, or forward the port by hand."),
    });
  }
  notes.push(
    c.ipv6.works
      ? { id: "ipv6", warn: false, text: tr("pt_check_ipv6_yes", undefined, "IPv6 works here: friends who have it too connect over it.") }
      : c.ipv6.address
        ? { id: "ipv6", warn: false, text: tr("pt_check_ipv6_no_answer", undefined, "This computer has an IPv6 address, but no test server answered over it.") }
        : { id: "ipv6", warn: false, text: tr("pt_check_ipv6_none", undefined, "No IPv6 on this network.") },
  );
  const program = c.firewall.program || "ps5upload-engine";
  switch (c.firewall.state) {
    case "allowed":
      notes.push({ id: "firewall", warn: false, text: tr("pt_check_fw_allowed", undefined, "This computer's firewall allows PS5Upload.") });
      break;
    case "off":
      notes.push({ id: "firewall", warn: false, text: tr("pt_check_fw_off", undefined, "This computer's firewall is off.") });
      break;
    case "blocked":
      notes.push({
        id: "firewall",
        warn: true,
        text: tr(
          "pt_check_fw_blocked",
          { program, port: p },
          `This computer's firewall blocks PS5Upload. In your firewall's settings, allow incoming connections for ${program} (UDP port ${p}).`,
        ),
      });
      break;
    case "no_rule":
      notes.push({
        id: "firewall",
        warn: true,
        text: tr(
          "pt_check_fw_no_rule",
          { program, port: p },
          `This computer's firewall has no rule for PS5Upload yet, so it may stop friends. In your firewall's settings, allow incoming connections for ${program} (UDP port ${p}).`,
        ),
      });
      break;
    default:
      // This system gives no way to ask: nothing is claimed.
      break;
  }
  return { body, notes };
}
