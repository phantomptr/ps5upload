# Security Policy

## Supported versions

ps5upload ships from `main` as a rolling release; only the **latest
release** receives fixes. Please reproduce any issue on the most recent
[release](https://github.com/phantomptr/ps5upload/releases) before
reporting.

## Report a security problem

**Please don't write about it in public first:** no issue, no Discord message with details, no
video. Others could use it before there is a fix.

**With a GitHub account (best):**

1. Open **[Report a vulnerability](https://github.com/phantomptr/ps5upload/security/advisories/new)**. Or in the repository: **Security** tab ›
   **Report a vulnerability**.
2. Give it a short title, for example "The app sends X to Y".
3. In the description, write:
   - **What happens**, and what someone could do with it.
   - **How to see it**, step by step.
   - **Your versions:** PS5Upload, your system (Windows, macOS, Linux, Android, iPhone, Docker) and,
     if it matters, the PS5's firmware.
   - What you tested, and what you only suspect.
4. Leave the fields you don't know empty and send it. Only you and the maintainers can see it.

Please use made-up addresses and keys in examples, and never test on someone else's console without
their yes.

**Without a GitHub account:** write in **#ps5upload-bugs** on the
[UndefinedLab Discord](https://discord.gg/fzK3xddtrM) only that you have a security problem to
report, **without any details**. You then get a private way to send it.

**What happens next:** you get an answer in the report. We check it, fix it with priority, and tell
you when the update is out. Then the report is published, with your name if you want that. This is a
free project run in spare time, so there is no fixed deadline and no paid bounty.

### Is it a security problem?

| Report it privately | A normal [issue](https://github.com/phantomptr/ps5upload/issues/new/choose) is right |
|---|---|
| Someone can see, change or use something they shouldn't | Something doesn't work, crashes or looks wrong |
| Keys, passwords, account IDs or private data end up in the wrong place | Your antivirus warns about the app ([what to do](https://ps5upload.phantomptr.com/faq/)) |
| A way past a code, an invite or the check of who may connect | A question or an idea |

Not sure? Report it privately. That is never wrong.

## Scope

ps5upload talks to a **jailbroken PS5 over a LAN**, and it trusts that LAN.

**The helper on the PS5.** AVA1 (port 9120) uses the Noise XX handshake and
encrypts and authenticates every byte. By default it trusts on first connect:
any device that reaches port 9120 is let in, and the console remembers it. A
device needs a code shown on the TV only when **Ask before a new device can
connect** is on, and a blocked device is refused. So by default, anyone on the
network can read, write and delete on the console through the helper. Weaknesses
in the handshake, in approval and blocking, or in AVA1's message parsers are in
scope. The helper also serves PS5Upload Minion on port 9180: to the PS5's own
browser, and to other devices once **Allow other devices on the network** is on.

The helper starts an **installer daemon on port 9115**, which the
engine reaches across the LAN during an install. It is a plaintext JSON line
protocol with no keys of its own. It follows the same choices as port 9120: the
address of a blocked device is refused, and with **Ask before a new device can
connect** on, only addresses of allowed devices get in. By default any device on
the network can start an install through it, as through the helper. An address is
not proof of identity, so someone who can take over an allowed device's address
on your network gets past this check.

**The engine.** The engine listens on every interface (`0.0.0.0:19113`), in the
desktop app, in Docker and in the Android and iPhone apps, so the PS5 can fetch
packages from it. A guard answers only loopback callers and addresses listed in
`PS5UPLOAD_ALLOW_IP`. A set of routes is open to any peer, and each checks for
itself (the full list is `loopback_allows` in the engine):

- `/pkg-host/` and `/app-icon/`: packages for the PS5, each behind its own
  unguessable address, and the Home Screen icons the pages below link to.
- `/pad` and `/api/pad/ws`: a phone as a controller. The socket checks the QR
  code's key or waits for the computer to allow it.
- `/join`, its per-language files and `/api/join/ws`: a friend joining Play
  Together. The socket checks the invite or the resume token.
- `/api/join/signal`, `/api/join/probe`, `/api/join/preview` and
  `/api/join/bridge`: signalling, reachability checks and the preview for an
  internet Play Room, plus the bridge a PS5 uses to reach a friend's room
  through this engine. Each still checks the link's fingerprint and key; the
  bridge therefore opens outbound sessions on a LAN peer's behalf.
- `/api/play/app`: PS5Upload Play on the host's PS5, which checks its own token.
- `/share` and `/api/share/ws`: a friend receiving a Share, served only what the
  sender allowed.
- `/api/support`: public names and links for PS5Upload Play.

A way past that guard or past those checks is in scope. The engine API has no
sign-in of its own: anyone the guard lets through can use all of it.

Reports most in scope:

- the desktop and phone apps and the local engine service,
- the PS5 payload's network-facing handlers,
- the release/build pipeline and bundled dependencies.

Out of scope: an attack that only uses what the defaults above already allow to
anyone on your LAN, physical access to an unlocked machine, and the security of
the third-party jailbreak/loader the payload depends on.

## Not a security problem?

Legal questions and copyright or takedown requests: write to phantomptr@gmail.com or open an
[issue](https://github.com/phantomptr/ps5upload/issues) (keep private details out of public
issues). See [DISCLAIMER.md](DISCLAIMER.md#13-contact-legal-and-takedown-requests). Abuse in a
Play Room (chat, voice, names) is handled by the room's host and each player's mute, hide, block
and leave; nobody behind PS5Upload monitors or moderates rooms.
