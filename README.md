# PS5Upload

<p align="center">
  <a href="https://ps5upload.phantomptr.com/"><img src="site/assets/og.jpg" alt="Your PS5, on every screen: one game on a TV, a phone and a laptop." width="100%" /></a>
</p>

<h3 align="center">Play your PS5 from any screen, and manage everything on it from one app.</h3>

<p align="center">
  Free and open source, for a jailbroken PS5. On macOS, Windows, Linux, Android, iPhone or in any browser. In 21 languages.
</p>

<p align="center">
  <a href="https://github.com/phantomptr/ps5upload/releases/latest"><img alt="Download" height="36" src="https://img.shields.io/badge/⬇_Download-0b72ec?style=for-the-badge&logo=github&logoColor=white" /></a>
  <a href="https://ps5upload.phantomptr.com/"><img alt="Website" height="36" src="https://img.shields.io/badge/Website-ff5c7a?style=for-the-badge&logo=safari&logoColor=white" /></a>
  <a href="https://discord.gg/fzK3xddtrM"><img alt="Discord" height="36" src="https://img.shields.io/badge/Discord-5865F2?style=for-the-badge&logo=discord&logoColor=white" /></a>
  <a href="https://ps5upload.phantomptr.com/faq/"><img alt="Help" height="36" src="https://img.shields.io/badge/Help-8a7dff?style=for-the-badge&logo=readthedocs&logoColor=white" /></a>
  <a href="https://ps5upload.phantomptr.com/rooms/"><img alt="Play Rooms" height="36" src="https://img.shields.io/badge/Play_Rooms-f59e0b?style=for-the-badge&logo=gamejolt&logoColor=white" /></a>
</p>

<p align="center">
  <a href="https://github.com/phantomptr/ps5upload/releases"><img alt="release" src="https://img.shields.io/github/v/release/phantomptr/ps5upload?display_name=tag&sort=semver&color=blue" /></a>
  <a href="https://github.com/phantomptr/ps5upload/releases"><img alt="downloads" src="https://img.shields.io/github/downloads/phantomptr/ps5upload/total?color=blue" /></a>
  <a href="https://github.com/phantomptr/ps5upload/stargazers"><img alt="stars" src="https://img.shields.io/github/stars/phantomptr/ps5upload?color=f5b301" /></a>
  <a href="LICENSE"><img alt="license" src="https://img.shields.io/badge/license-GPL--3-green" /></a>
  <img alt="firmware" src="https://img.shields.io/badge/PS5_firmware-1.00_–_14.42_supported_•_5.10,_9.60_&_13.60_tested-brightgreen" />
  <a href="https://scorecard.dev/viewer/?uri=github.com/phantomptr/ps5upload"><img alt="OpenSSF Scorecard" src="https://api.scorecard.dev/projects/github.com/phantomptr/ps5upload/badge" /></a>
</p>

## What it does

<table>
  <tr>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: light)" srcset="site/assets/shots/play-light.webp" />
        <img src="site/assets/shots/play-dark.webp" alt="Play: a PS5 game streaming in the app, with the stream's controls on the picture." width="100%" />
      </picture>
      <h4>🎮 Play anywhere</h4>
      Stream your PS5 to a computer, phone or browser, with a controller, keyboard or touch.
    </td>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: light)" srcset="site/assets/shots/together-net-light.webp" />
        <img src="site/assets/shots/together-net-dark.webp" alt="Play Room: friends joining a game from a link or a QR code." width="100%" />
      </picture>
      <h4>👥 Friends join from a link</h4>
      Open a Play Room, and up to three friends play along on your PS5, from anywhere.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: light)" srcset="site/assets/shots/games-light.webp" />
        <img src="site/assets/shots/games-dark.webp" alt="Games: a grid of game covers with their sizes and where they are." width="100%" />
      </picture>
      <h4>📚 All your games in one place</h4>
      Covers, sizes, updates and DLC, from every drive and folder. Play, move or back up with a click.
    </td>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: light)" srcset="site/assets/shots/files-light.webp" />
        <img src="site/assets/shots/files-dark.webp" alt="Files: the folders on the PS5 with everything you can do with them." width="100%" />
      </picture>
      <h4>📤 Uploads that don't start over</h4>
      Games, folders and archives, checked file by file. If the connection drops, it goes on where it stopped.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: light)" srcset="site/assets/shots/home-light.webp" />
        <img src="site/assets/shots/home-dark.webp" alt="Home: a PS5's state, temperatures and shortcuts." width="100%" />
      </picture>
      <h4>🩺 Your PS5 at a glance</h4>
      Temperatures, storage, running work and what needs your attention, for every PS5 you have.
    </td>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: light)" srcset="site/assets/shots/connection-light.webp" />
        <img src="site/assets/shots/connection-dark.webp" alt="Connection: a PS5 and its set-up steps." width="100%" />
      </picture>
      <h4>🔌 Set up in minutes</h4>
      It finds your PS5 on the network and ticks off each step with you.
    </td>
  </tr>
</table>

<details>
<summary><b>Everything it does, in detail</b></summary>
<br />

- **Fast, resumable uploads** of games, folders, disk images and `.zip` / `.7z` / `.rar` / tar
  (`.tar`, `.tar.zst`, `.tar.gz`, `.tar.xz`, `.tar.bz2`) / `.zst` archives (unpacked on the way with nothing extracted to your disk, or sent as they are: a
  game archive unpacks, anything else is sent as the file, and you can choose either). Everything runs over
  **AVA1**, one encrypted connection on port 9120. Every file is verified, and an upload
  continues after a dropped connection, a helper restart or rest mode. A job that will not
  fit is refused up front, counting what is already on the console. Queue, live speed, time
  elapsed and time left (and "Stalled" when nothing moves for 15 seconds) on every transfer;
  pause an upload and resume it later where it stopped, or **Send now** to let another item go
  first.
- **Upload & Install.** One drop zone takes packages, game folders and dumps, disk images,
  archives and any other file, and works out what each is. PS4 `.pkg` and PS5 fake packages
  (base, update, DLC) install from your computer (**Stream & install** or **Upload & install**),
  a NAS/SMB share, a USB drive or a link. If the PS5 refuses one route, the app offers another.
  A picked fake package shows **Name on the PS5**: change it there and the game installs under
  that name.
  A fake PS5 package plays in one of two ways: **install** it (on firmware 11.61 to 13.60 with
  the latest kstuff, which has fake-package support up to 13.60), or **mount** it with **Kraken
  Mount** (copied as a plain file to a folder Kraken Mount scans; nothing is installed). PS4 fake
  packages are installed, on any firmware.
- **Games.** One grid with every game once: your copies in your folders (including folders on
  a NAS, scanned in place) grouped with their updates and DLC, what each PS5 has installed (at
  its real version, a PS4 game's update included), and the games on its drives. Play (or close) an installed game right from its card. Each game's
  page holds everything you can do with it: install, play, mount, add to the home screen, move,
  back up, convert, dump, and see its trophies. Organize, de-duplicate and clean up the
  drives.
- **Convert games (Workshop).** Build an installable package from a decrypted game folder or an
  image, or write a game folder as a game image (`.exfat`, `.ffpkg`, `.ffpfs`, or the smaller
  `.ffpfsc`) that ShadowMount+ mounts. A PS4 game (or a PS4 game merged with its update) can
  also become a PS4 fake package. A game kept in zstd or LZ4 asset packs is unpacked into plain
  files when it becomes a package. An image or folder can be written straight to a server (SMB,
  NFS, FTP, SFTP or WebDAV) with nothing stored on your computer. A queue makes games one after
  another and hands each to Upload & Install to install or upload.
- **Browse and manage.** Files, games, disk images (mount, edit in place), screenshots and
  video clips; register, launch, stop and uninstall games; copy, move (Move to…), delete, set
  permissions. On a phone, Files keeps one compact bar on top, a long press starts selecting,
  and Copy, Move, Rename and Delete sit in a bar at the bottom.
- **Save Data.** Automatic backups to a folder (or a server), **Back up now** and **Restore…**;
  **Save sync** keeps a game's save in step between two PS5s by itself (after you close the game
  on one, it's copied to the other; if both changed, you choose, and nothing is overwritten
  without a backup);
  **Copy to…** another user on the same PS5, or a file for a friend or another PS5 that loads
  under their own account; open a save for save editors. PS1 (PSSwanStation), PS2 (Crux2,
  PS5SX2) and Switch (ProsperoEden) emulator saves are backed up and restored too.
- **Play.** Play the PS5 from your computer, phone or browser, no PS Remote Play app
  needed:
  - Start wakes a console in rest mode and signs your user in; the stream keeps playing while
    you use other screens, and a dropped connection rejoins by itself.
  - Play with a controller connected to this device, the keyboard (keys you can remap) or an
    on-screen controller on phones and tablets; the controller vibrates with the game.
    Third-party controllers (8BitDo, Switch Pro, Logitech and more) are mapped for you, and
    **Check your controller** sets up the buttons of any other. There is always a way to press PS,
    even when the system takes a controller's home button: the PS button on the stream's bar, the
    H key, or PS on the on-screen controller (tap for the control center, hold for the home
    screen).
  - **Away from home:** Tailscale is built in. Put the PS5 on your tailnet from its card in
    **Connection** and sign in on each device under **Settings › Tailscale**, with no Tailscale
    app needed. A phone that was never at home finds the PS5 on Tailscale by itself; only
    Remote Play and PS5Upload are reachable through it, unless you add more ports (FTP, a
    payload's web page) on the PS5's Tailscale panel, which is off until you do.
  - Or give the PS5 your computer's keyboard and mouse as its own (any firmware), and use a
    phone as its touchpad and keyboard.
  - If the user has a PS5 passcode, the app asks for it (never saved).
  - Picture in picture: a small always-on-top window while you do something else (desktop app,
    Chrome and Edge; picture only in Safari).
  - 1080p or 720p at 60 or 30 fps, full screen, volume, stats on the picture, and low-delay
    sound.
  - A step-by-step setup (Play › Set up) that checks each requirement on the console and fixes
    what it can (sign-in, account ID, Remote Play switches, pairing, or pairing with the PIN the
    PS5 shows). The offline sign-in step gets the sign-in payload from its own project page, shows
    its version and checksum before sending, lists what it needs in order, and after the restart
    says why the sign-in didn't take. If you prefer another Remote Play app, **Accounts** has a PIN
    for it.
  - **Stick dead zones** per controller (Play › Settings › Controls › Controllers) for a stick
    that drifts.
  - **Play on your other device:** **Play › Another device** gives you a code for your car, laptop,
    TV or phone. Open [ps5upload.phantomptr.com/play](https://ps5upload.phantomptr.com/play/) there
    (no app needed): it wakes your PS5 at home, starts Play and ends it when you leave.
  - **Play Rooms:** open a room for the game you're playing and friends join as Player 2, 3 and
    4, each with their own controller on the PS5. Keep it **Private** (not listed: people join with
    your room link or room code, and people you've played with see it's open) or **Public** (anyone
    finds it in **Rooms**, in the app and [on the website](https://ps5upload.phantomptr.com/rooms/)),
    with an optional password. Rooms has a Public and a Private tab; a Private room shows there
    only as a locked card (the game and the player count). People can also watch a room without
    taking a seat. You still decide who plays (people you've played with can get in without asking,
    if you turn that on), and can remove, block, move or lock. Each open room has a 6-character
    **room code** that finds it from anywhere: in the app, under **Have a room code?** on the
    website's Rooms and join pages, and in PS5Upload Play; the password, if set, is still asked.
    Friends join from a link, a QR code, the room code, the Rooms list, **Play again**, or nearby
    on your Wi-Fi; from any browser (a phone, a TV with its remote, Android TV), the PS5Upload app,
    or their own PS5 or PS4 with **PS5Upload Play**. Room settings show the five that matter (who
    can see it, password, size, people you've played with, viewers); the rest is under **Advanced**.
    The app picks the best way for each friend (home network, Tailscale or the internet) and
    shows how good it is. Friends play with a controller, the keyboard or the on-screen controls
    on a phone, and hear the game (with Mute); a short drop keeps their place, and they play as
    the PS5 profile you choose or the TV asks them. Rooms have **chat** and **voice** (your mic
    stays off until you turn it on, push-to-talk in public rooms; the host can mute anyone or turn
    them off) and pings per player, and the app asks before anything ends friends' game. Phone
    controllers and watch links work over the internet too. The hub only introduces you: picture,
    sound, chat and voice go straight between you.
- **PS5Upload Play:** native console apps that join Play Rooms on the TV. PS5Upload itself
  stays a PS5 app.
  - **PS5Upload Play PS5:** on a friend's PS5 it joins your Play Room full screen with their own
    controller (picture, sound, rumble, chat and voice with the DualSense mic), from the Rooms
    list, with a room code or nearby, several controllers on one PS5 if they like; on your own PS5
    it runs your room from the couch (who's asking, who's playing, the room code and its QR code).
    Install it from ProsperoStore, or from PS5Upload (Settings › This PS5, the Play Room screen, or
    Minion on the PS5), which also updates and removes it. It pairs with PS5Upload by itself when
    the helper runs. Each release also has it as a PS5 package
    (`PS5Upload-Play-PS5-FAKE99261-<version>.pkg`) for consoles that install fake packages;
    ProsperoStore and PS5Upload's own install stay the main way.
  - **PS5Upload Play PS4:** the same app for a PS4 that installs packages
    (`Play-for-PS4-FAKE99262-<version>.pkg` in each release). It joins rooms from the Rooms
    list or with a room code, on the same network or over the internet, with room voice, and plays
    as Player 2, 3 or 4 or watches. It can't host a room. It refuses to run on a PS5; don't install
    it on one. Not tested on a PS4 yet.
  - **Go live** to YouTube, Twitch, Kick, Facebook or any RTMP/SRT server, several at once,
    straight from Play (desktop apps and the web UI), or add the stream to **OBS** for your own
    scenes and overlays.
  - A script or AI agent on the engine's computer can watch and play a running session
    ([AUTOMATION.md](AUTOMATION.md)), and drive everything else too ([API and AI agents](#api-and-ai-agents)).
- **Cheats, fan curve, hardware view,** payload sender with a payload guide and playlists, and
  backport tools. The payload guide links to each project page; add a GitHub, Gitea or Forgejo
  project as your own payload source and the app downloads the file you picked when you ask, shows
  its SHA-256 and sends it. **Payload updates** says when a newer release is out, rolls back, and
  keeps Payload Manager's copies and boot list in step.
- **Bug reports in one place.** Bug Report (always in the sidebar) gathers the app's, the
  engine's and the PS5 helper's logs for the time you pick into one `.zip`, with addresses,
  serials and keys removed, ready to post on GitHub or Discord. **Detailed logs** (Logs tab)
  record the hard Remote Play and Play Room cases for 24 hours. A report carries the Play Room's,
  PS5Upload Play's and the USB adapter's state as counts, never chat, names or addresses.
- **Power.** Rest mode, reboot, shut down, and wake over the network (optionally straight
  into your signed-in user).
- **PS5Upload Minion.** A page the helper serves to the PS5's own browser (a tile on the home
  screen, port 9180), made for the controller: games, save backups, files, payloads, cheats, fan,
  processes, clean-up and settings, with no PC nearby.
  - **Games** is one grid of the games installed on the PS5 and the ones in your **Library** (your
    network servers and drives), each marked **Installed**, **Update available** or **Not
    installed**, with filters and search. A game's page installs the game and its update in one
    go, or a newer full copy over the installed one, and asks first with the size and free space
    it needs. A package on an SMB, FTP, FTPS, WebDAV or SFTP server, or on a USB or extended
    drive, installs straight from where it is, so the PS5 needs room for it only once (a server
    that can't read from the middle of a file is copied first).
  - **Files › Network servers** connects the PS5 itself to SMB, FTP, FTPS, WebDAV and SFTP
    servers to browse, copy and install from. On the PC, **Servers on the PS5** adds them too.
  - **Library care:** remove extra copies of a game (on the PS5's drives they go to a trash you
    can undo for 7 days; a network server has no trash), **Organize…** folders with a preview and
    **Undo**, **Check this copy**, mount an image, make a compressed image, and unpack `.zip`,
    `.7z` and `.rar` files.
  - A **queue** runs game copies and installs one after another, Minion closed too, with speed
    and time left; extracting can **delete the archive as it unpacks** so a game needs about its
    own size of free space; and it installs PS5Upload Play, shows your Play Room and has Thanks &
    Support.
  - The app, Minion and your other devices see what each other is doing: installs take turns,
    something still being copied or installed can't be moved or deleted, and Minion shows
    **In use by** with the device's name.
- **USB Ethernet adapter (experimental).** Plug a USB 2.5G, 5G or 10G adapter (Realtek RTL8156B,
  RTL8157, RTL8159) into the PS5 and uploads and Stream & install from your computer go through it
  when they can, through the PS5's own network otherwise. It hasn't been tried with every adapter
  or PS5: use it at your own risk. A separate **Large packets** switch (off unless you turn it on)
  uses 9000-byte packets for more speed where your computer's network adapter and the switch
  between them have jumbo frames turned on; Settings › This PS5 › USB Ethernet adapter has more
  speed settings to try. Slow uploads in general: see "Why is my upload slow?" in the
  [FAQ](FAQ.md).
- **Your PS5s on one page.** **Connection** shows each PS5 as a card: online or not, how this
  device reaches it, its helper and firmware. **Add a PS5** scans your home network and your
  Tailscale network, opens an invite, or takes an address. **Invite a device** gives a new phone
  or computer a code and link (nothing in it lets anyone in), and with approval on, a new device
  waits for your **Allow** on any device that uses the PS5 or on the PS5's own page.
- **Share with a friend.** Send a game's saves, screenshots and clips, cheats, controls and
  homebrew apps straight to a friend's PS5Upload, after you allow them. Retail games are never
  shared.
- **Several devices, one PS5.** Computers, phones and Docker connect at once with no pairing
  code, see what the others are doing (Devices), share your consoles and settings, and stay out
  of each other's way. Settings are backed up daily, to the engine and to each console.
  **Mesh Drive** keeps a folder the same on all of them, at home on the
  console, with an optional join password and every device's state visible from any of them.
- **Runs everywhere:** macOS, Windows, Linux, Android (phones, tablets, Android TV and Google TV), iPhone (sideloaded), or any browser through the self-hosted
  Docker web UI ([compose file](engine/compose.yaml), see
  [Self-hosted engine and web UI](#self-hosted-engine-and-web-ui)). 21 languages.

</details>

## What it doesn't do

- **System package patches** (NPXS Store or Settings updates). Use the PS5's own
  Settings → Debug Settings → Game → Package Installer.
- **Re-sign retail packages.** The packages Workshop builds are fake packages, and they need
  fake-package support (kstuff) running on the console.

## Start in three steps

1. **Jailbreak your PS5** and keep an ELF loader running on port **9021**.
2. **[Download PS5Upload](https://github.com/phantomptr/ps5upload/releases/latest)** (GitHub slow or blocked? [SourceForge](https://sourceforge.net/projects/phantomptr/files/PS5Upload/)), open **Connection** and press **Add a PS5**.
3. Press **Check**, then **Send helper**. That's it: play, upload and manage.

More about each step is in [Quick start](#quick-start). Stuck? The [help](https://ps5upload.phantomptr.com/faq/) has hundreds of answers, and on
[Discord](https://discord.gg/fzK3xddtrM) you get a first one within a minute.

## Install

Pre-built downloads land on the
[Releases page](https://github.com/phantomptr/ps5upload/releases).

**Can't reach GitHub well?** The newest version is also on **[SourceForge](https://sourceforge.net/projects/phantomptr/files/PS5Upload/)**: open the folder with the
highest version number. The files are the same.<br>
**GitHub 下载慢或打不开？** 最新版本也可以在 **[SourceForge](https://sourceforge.net/projects/phantomptr/files/PS5Upload/)** 下载：打开版本号最大的文件夹即可，文件完全相同。


| Platform | File | How to install |
|---|---|---|
| macOS (Apple Silicon / Intel) | `PS5Upload-<ver>-mac-{arm64,x64}.dmg` | Open the `.dmg`, drag PS5Upload into Applications. See [First-launch warnings](#first-launch-warnings-and-why-theyre-there) below — Gatekeeper blocks downloaded apps the first time. |
| Windows (x64 / ARM64) | `PS5Upload-<ver>-win-{x64,arm64}-setup.exe` or `PS5Upload-<ver>-win-{x64,arm64}.zip` | Run the `-setup.exe` installer (it updates itself later), or unzip the `.zip` and double-click `PS5Upload.exe` — portable, no installer. See [First-launch warnings](#first-launch-warnings-and-why-theyre-there) — SmartScreen warns on first run. |
| Linux — Debian / Ubuntu (x64 / ARM64) | `PS5Upload-<ver>-linux-{x64,arm64}.deb` | `sudo apt install ./PS5Upload-<ver>-linux-<arch>.deb` — installs a normal app with a menu entry; pulls in the WebKitGTK deps automatically. |
| Linux — Fedora / RHEL / Bazzite (x64 / ARM64) | `PS5Upload-<ver>-linux-{x64,arm64}.rpm` | `sudo dnf install ./PS5Upload-<ver>-linux-<arch>.rpm` (Bazzite/Silverblue: `rpm-ostree install`; to update, `rpm-ostree uninstall ps5-upload --install ./<new>.rpm` and reboot, which Settings → Updates shows ready to copy) — menu entry + auto deps. |
| Linux — any distro (x64 / ARM64) | `PS5Upload-<ver>-linux-{x64,arm64}.zip` | Universal fallback (no install). Unzip, then `chmod +x PS5Upload.sh PS5Upload.AppImage` and run **`./PS5Upload.sh`** (the wrapper — handles the FUSE-less and WebKit white-screen cases for you). Running `./PS5Upload.AppImage` directly also works if your system has libfuse2 and a happy WebKitGTK. |
| Linux — AppImage (x64 / ARM64) | `PS5Upload-<ver>-linux-{x64,arm64}.AppImage` | The bare AppImage, for AppImage managers (Gear Lever, AppImageLauncher). `chmod +x` and run it. On Wayland with an NVIDIA card it restarts itself once with the system `libwayland-client`, which is what the `.zip`'s `PS5Upload.sh` does. |
| Linux — NixOS (x64 / ARM64) | no release artifact | Packaged in [NUR](https://github.com/GriefNorth/nur-packages) as `ps5upload` — see **NixOS** below. |
| Android | `PS5Upload-<ver>-android.apk` (older 32-bit phones: `-android-armv7.apk`) | Enable "install unknown apps" for your browser/file manager, then open the `.apk`. Same interface, mobile-friendly; connects to and manages your PS5 over Wi-Fi. On Android 17, allow local network access ("nearby devices") when asked. |
| iPhone | `PS5Upload-<ver>-ios-unsigned.ipa` | iOS 14 or later; Play needs iOS 16 or later (on iOS 14 and 15 it has no sound and controllers may not work). Sideload with AltStore or Sideloadly and an Apple ID (a free one works; it is re-signed every 7 days). AltStore, SideStore and Feather can also add the source `https://ps5upload.phantomptr.com/altstore.json` and update the app from there (a raw GitHub link doesn't work; see the FAQ). Turn on Developer Mode and trust your Apple ID on the iPhone; see the FAQ. Copy games into the app's folder with the Files app. |
| PS5Upload Play PS5 (on the PS5) | `PS5Upload-Play-PS5-FAKE99261-<ver>.pkg` | Usually installed from ProsperoStore or from PS5Upload (Settings › This PS5), which also update it. The `.pkg` is for consoles set up to install packages. |
| PS5Upload Play PS4 (on a PS4) | `Play-for-PS4-FAKE99262-<ver>.pkg` | For a PS4 set up to install packages: joins and watches Play Rooms, can't host. Don't install it on a PS5. |
| Engine only (servers, Docker, advanced) | `ps5upload-engine-<ver>-<system>` | Not the app: the engine on its own, with no window. See [Self-hosted engine and web UI](#self-hosted-engine-and-web-ui). For the app, use the files above. |

### NixOS

No NixOS artifact is published on the Releases page, but ps5upload is
packaged in [GriefNorth's NUR](https://github.com/GriefNorth/nur-packages) as
`ps5upload` (x64 and ARM64) — it wraps the same `.AppImage` and needs no
FUSE. With flakes:

```nix
{
  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    nur.url = "github:GriefNorth/nur-packages";
  };

  outputs = { nixpkgs, nur, ... }: {
    nixosConfigurations.myhost = nixpkgs.lib.nixosSystem {
      system = "x86_64-linux";
      modules = [
        ({ pkgs, ... }: {
          environment.systemPackages = [
            nur.packages.${pkgs.system}.ps5upload
          ];
        })
      ];
    };
  };
}
```

Then `nixos-rebuild switch --flake .#myhost` and launch **ps5upload** from
your app menu. Without flakes, call the package straight out of the repo —
and note that ps5upload bundles UnRAR for `.rar` support, so nixpkgs needs
`config.allowUnfree = true`:

```nix
{ pkgs, ... }:
{
  nixpkgs.config.allowUnfree = true;

  environment.systemPackages = [
    (pkgs.callPackage
      ((builtins.fetchTarball
        "https://github.com/GriefNorth/nur-packages/archive/refs/heads/main.tar.gz")
        + "/pkgs/ps5upload")
      { })
  ];
}
```

Or try it without installing anything:

```bash
nix run github:GriefNorth/nur-packages#ps5upload
```

The Nix expression pins one release version, so bump it there when a new
ps5upload comes out. Prefer to run the AppImage yourself? Prefer the
`./PS5Upload.sh` wrapper from the zip above — on NixOS the bare
`.AppImage` usually renders an empty window, because its bundled
`libwayland-client` shadows the host one and WebKitGTK then fails to create
an EGL display. The Nix package works around that for you.

### First-launch warnings (and why they're there)

ps5upload is not code-signed with paid OS certificates — same as
every other PS5 scene tool. The OS's verification layers
(Gatekeeper on macOS, SmartScreen on Windows) treat unsigned downloads
as suspicious until you allow them once. The one-time bypass:

**macOS** — "App is damaged" or "cannot be opened":
```bash
xattr -dr com.apple.quarantine /Applications/PS5Upload.app
```
That removes the *quarantine* attribute macOS slaps on every file
downloaded from a browser. Alternatively, right-click PS5Upload in
Applications → **Open** → click **Open** in the prompt. Either method
only needs to be done once per install.

**Windows** — "Windows protected your PC" SmartScreen prompt:
- Click **More info** → **Run anyway**.
- Only shown until SmartScreen builds reputation for the binary;
  subsequent launches are silent.
- If your IT policy blocks "Run anyway", unzip + right-click
  `PS5Upload.exe` → **Properties** → check **Unblock** → **OK**.

**Windows** — "the engine failed to start … An Application Control policy
has blocked this file (os error 4551)":
- Smart App Control (or an app-control policy on a managed PC) only runs
  code-signed programs, and Windows builds aren't signed yet, so it stops
  the app's engine (`ps5upload-engine.exe`). The app says so when it
  happens.
- On a work or school PC, ask your administrator to allow the PS5Upload
  folder (`%LOCALAPPDATA%\com.phantomptr.ps5upload`).
- Otherwise you can turn Smart App Control off in **Windows Security** →
  **App & browser control**. Once off, Windows can only turn it back on
  after a reset, so decide first. Or run the Docker version
  ([engine/README.md](engine/README.md)) on another computer and use it
  from a browser.

**Linux** — no equivalent warning. Just `chmod +x` and launch.

### System requirements

- **macOS** 11 (Big Sur) or newer. No dependencies — ad-hoc signed,
  see *First-launch warnings* above for the one-line quarantine bypass.
- **Windows** 10 (build 19041+) or Windows 11. Ships with the
  Microsoft Edge WebView2 runtime by default; LTSC / stripped
  installs may need
  [WebView2](https://developer.microsoft.com/microsoft-edge/webview2/)
  installed once.
- **Linux** — the `.deb` and `.rpm` packages **pull in their
  dependencies automatically** (WebKitGTK 4.1, gtk3, libsoup3, etc.) via
  the package manager, so they're the easiest route on Debian/Ubuntu and
  Fedora/RHEL/Bazzite. The universal `.AppImage` bundles WebKitGTK and GTK,
  and takes glibc, X11 or Wayland client libraries and FUSE from the host;
  install commands for a stripped-down system on
  Debian/Ubuntu/Fedora/RHEL/Arch are in
  [the FAQ](FAQ.md#prerequisites).
  **Minimum distro version:** all three Linux artifacts are built against
  **glibc 2.39**, so they need a reasonably recent distro — **Ubuntu
  24.04+, Debian 13+ (trixie), Fedora 40+, RHEL/Rocky/Alma 10+**, or equivalent. (This is a
  glibc floor, not a package dependency — the `.deb`/`.rpm` install fine
  on older releases but the app won't launch, and the AppImage bundles
  WebKitGTK yet still uses the host's glibc.) On an older distro, build
  from source with `make dist-linux` on that machine.

The app updates itself. It checks GitHub at launch and downloads a new release in the background,
never during a transfer:

| Installed as | The update |
|---|---|
| Windows installer or `.zip`, macOS, Linux AppImage | Installs as you quit, or press **Restart now** |
| Linux `.deb` or `.rpm` | **Install and restart** in **Settings → Updates** asks for your password |
| Android | **Settings → Updates**, then confirm in Android's dialog |
| iPhone | Through an AltStore, SideStore or Feather source |

**Settings → Updates** has the switches, and **Get pre-release versions**. Afterwards, the app offers
to update the helper.

### Build it yourself

You don't have to use our downloads: everything in them can be built on your own computer, from this
source, on Windows, macOS and Linux. The FAQ has the same steps with more help:
[Can I build PS5Upload myself?](FAQ.md#build-it-yourself)

**1. Get the source.** Take a released version, not the newest work in progress. You need `git` (and
on Linux `make` and `curl`) for these first steps: on Ubuntu or Debian
`sudo apt-get update && sudo apt-get install -y git make curl`; on Windows
`winget install Git.Git`, then work in a **Git Bash** window; a Mac asks to install them by itself.

```bash
git clone --recurse-submodules https://github.com/phantomptr/ps5upload.git
cd ps5upload
git checkout v<version>      # for example the number on the Releases page
git submodule update --init --recursive
```

**2. Install the tools**, once. Read the script first if you like; it can be run again safely.

| System | Run | It installs |
|---|---|---|
| **Windows 11** | In PowerShell, opened as administrator: `Set-ExecutionPolicy -Scope Process Bypass -Force`, then `.\scripts\install-windows.ps1` | Node.js, Rust, Visual Studio 2022 Build Tools (C++), WebView2, 7-Zip, LLVM, the PS5 Payload SDK. For the `make` commands below also GNU Make: `winget install ezwinports.make`, and a Git Bash window |
| **macOS** | `make install-macos` | Xcode's command line tools, Homebrew, Node.js, LLVM, Rust, the PS5 Payload SDK |
| **Ubuntu, Debian, WSL2** | `make install-ubuntu` | the Tauri libraries through `apt`, Node.js 26, Rust, LLVM, the PS5 Payload SDK |

The SDK is checked against the SHA-256 in `scripts/ps5-sdk.env`, the same one our releases use. Then
**open a new terminal window** in the same folder, so that the tools just installed are found, and
say where the SDK is. Keep the line in your shell's profile (without it the build stops with "SDK
files not found"):

```bash
export PS5_PAYLOAD_SDK="$HOME/ps5-payload-sdk"
```

**3. Build the app for your system.** Each command builds the PS5 helper, the engine and the app:

| For | Command | Result, under `client/src-tauri/target/` |
|---|---|---|
| Windows (x64) | `make dist-win` | `x86_64-pc-windows-msvc/release/bundle/` |
| Windows (ARM) | `make dist-win-arm` | `aarch64-pc-windows-msvc/release/bundle/` |
| Mac (Apple chip) | `make dist-mac` | `aarch64-apple-darwin/release/bundle/` |
| Mac (Intel) | `make dist-mac-x64` | `x86_64-apple-darwin/release/bundle/` |
| Linux (x64) | `make dist-linux` | `x86_64-unknown-linux-gnu/release/bundle/` |
| Linux (ARM) | `make dist-linux-arm` | `aarch64-unknown-linux-gnu/release/bundle/` |

Build on the system the app is for. On Windows the result is the installer, in `bundle/nsis/`.
**Tried on a clean machine:** the Linux steps, on Ubuntu 24.04. **Not tried on a clean machine:** the
Mac and Windows steps. On Windows we have never built the PS5 helper itself (our releases build it on
Ubuntu): if `make dist-win` stops in the helper, build it in WSL2 with `make payload` in the same
folder, then run `make dist-win` again. **Only the PS5 helper:** `make payload` makes
`payload/ps5upload.elf`. **Android:** `make android-build`. **To work on the code:** `make build`, then
`make run-client`.

**What to expect.** Your files won't be byte for byte the same as ours: ours are packed on GitHub's
computers, and the Mac app is signed with our certificate. Two parts are built in Docker and are left out
without them: converting games on the PS5 itself (`make console-convert`) and the PS5Upload Play package
that the app installs (`make play-app`). Run those before step 3 if you want them.

**Or check ours.** `gh attestation verify <file> -R phantomptr/ps5upload` proves that a download was
built from this source by this repository's [release workflow](.github/workflows/publish.yml) and not
changed since.

## Quick start

1. Jailbreak the PS5 and keep an ELF loader running on port **9021**.
2. Launch ps5upload, open **Connection** and press **Add a PS5**: **Scan** finds it on your
   network, or type its IP address.
3. On its card, click **Check**, then **Send helper**. The app launches the helper and connects
   to it. (Other payloads, such as kstuff or etaHEN, are sent from **Payloads → Send payload**.)
4. Other computers, phones and Docker setups connect to the same helper with no code; the console
   remembers each one (**Devices allowed to use it** on its card). **Invite a device** adds the
   PS5 on a new phone or computer. To approve each new device yourself, turn on **Ask before a
   new device can connect**: new devices then wait for your **Allow**.

The helper stays until the PS5 reboots, and usually keeps running through rest mode; if the dot
stays red after a wake, send it again. The app connects to ports **9120**
(the helper) and **9021** (the loader); allow both in your firewall. For **Stream & install**
the PS5 connects back to this computer on port **19113**, so allow the app through the firewall
too (on Windows, for Private and Public networks). If the app says the helper is older, the
banner's **Send helper** replaces it in one click.

## Architecture

```
client/ (Tauri 2 · React · TypeScript)   Android and iPhone apps · Docker web UI
   │
   └── spawns ── ps5upload-engine (HTTP :19113)
                          │
                          ▼  AVA1 (Noise-encrypted, port 9120)
                payload/ps5upload.elf  (PS5 C payload)
```

- **`payload/`**: C payload on the PS5 (FreeBSD 11). Transfers, BLAKE3 verification, mounts,
  file operations and every management call, over [AVA1](https://github.com/phantomptr/ava1), the
  transfer protocol (its own repository, checked out as `third_party/ava1`).
- **`engine/`**: Rust workspace with the AVA1 client, transfer logic, HTTP API and lab tools.
- **`client/`**: Tauri 2 desktop app (and the Android, iPhone and web builds), talking to the engine.

## Build and test

All workflows go through the root `Makefile` (`make help`).

| Command | What it does |
|---|---|
| `make build` | Payload + engine + client |
| `make run-client` | Tauri dev app |
| `make run-engine` | Engine on port 19113 (binds all interfaces; see [SECURITY.md](SECURITY.md) for who it answers) |
| `make test-engine` | Rust tests, no PS5 needed |
| `make test-payload` | Console C code compiled and run on the host |
| `npm run validate` | The main non-hardware gate; [TESTING.md](TESTING.md) has what it leaves out |
| `make dist` | Tauri bundle |

See [`TESTING.md`](TESTING.md) for the full workflow, and [`CONTRIBUTING.md`](CONTRIBUTING.md).

## Tech stack

- **Payload**: C (FreeBSD 11), prospero-clang, PS5 Payload SDK v0.50
- **Engine**: Rust, tokio + axum
- **Client**: Tauri 2, React, TypeScript, Zustand, Tailwind CSS v4, Vite
- **Protocol**: AVA1 (Noise XX handshake, ChaCha20-Poly1305, BLAKE3 verification)

## Supported platforms

- **Desktop:** macOS, Linux and Windows, x64 and arm64.
- **Android:** the `.apk` from Releases.
- **iPhone:** the unsigned `.ipa` from Releases, sideloaded with AltStore or Sideloadly (see the
  FAQ). iOS 14 or later; Play needs iOS 16 or later. New and not yet widely tested.
- **Web UI:** the self-hosted Docker image, in any browser on your LAN (see below). Play,
  controllers and the microphone in a browser need an `https://` page: open
  `https://<its IP>:19114/` (the engine's own certificate; the browser warns once, see the FAQ).
- **PS5 firmware:** 1.00 through 14.42 on every model; one payload binary for all. Tested on
  5.10, 9.60 and 13.60. On 14.42 a user confirmed uploads, a package install and the list of saves. In practice the limit is your jailbreak's ELF loader on port 9021.

Fake package install needs live kernel patches (kstuff / fpkg-enable) on the console; where
they are missing the app says so instead of reporting a false success.

## Self-hosted engine and web UI

Run the engine on a NAS or server and use it from a browser, or point the desktop app at it
with **Settings → Engine URL**.

- Images: `ghcr.io/phantomptr/ps5upload-engine-webui` (full web UI) and
  `ghcr.io/phantomptr/ps5upload-engine` (engine only). Every release tag pushes `:<version>`;
  `:latest` and `:<major.minor>` move only when a pre-release is promoted to a release.
- Start from [`engine/compose.yaml`](engine/compose.yaml). It uses host networking (stream
  installs need the PS5 to reach the engine). `PS5UPLOAD_ALLOW_IP` (who may use the page) is required
  for a web UI used from other devices on the LAN; without it every browser but the host's own gets
  a `403`. `PS5_ADDR` (the console) is listed for the first browser, so it need not be typed in again.
- Open `http://<host>:19113`. The file picker browses the engine's disk; mount your games
  folder into the container and set `PS5UPLOAD_BROWSE_ROOTS`.
- Map `/data` to a host folder (on Unraid, `/mnt/user/appdata/ps5upload`): it holds the
  container's key, so the PS5 knows it as the same device (and its Mesh Drive folders) after the
  container is recreated.
- An upload keeps running when you close the tab.
- **No password.** Anyone allowed can read, write and delete on your PS5. Keep it on a trusted
  LAN, never on the internet.
- For a dedicated reverse-proxy hostname, leave `PS5UPLOAD_BASE_URL` unset. It is a **path prefix**,
  not a full URL, and the web page is built with it, so a prefix needs its own image build. The
  variables a self-hoster may need are in [engine/README.md](engine/README.md#environment-variables). See [reverse-proxy setup](REVERSE_PROXY.md) for nginx,
  proxy authentication, Docker bridge networking, and sub-path hosting.
- **Play Rooms through your own name:** the engine can run the invite hub and guest pages
  itself, published on their own port while the engine stays on the LAN. See
  [SELF_HOSTING.md](SELF_HOSTING.md).
- **Scripting it:** see [API and AI agents](#api-and-ai-agents) below. [ps5upctl](https://github.com/yuanzhengze/ps5upctl)
  is a community command-line client for the engine API (unofficial; the API can change between
  versions).

## API and AI agents

Everything the app does with a console also works from a script or an AI agent, with nothing extra
to install. The engine, in the desktop app or the Docker image, serves all of this itself:

- **[HTTP API](API.md):** `http://127.0.0.1:19113`, described route by route at `GET /api/openapi.json`
  (OpenAPI 3.1). The guide covers who it answers, errors, long calls and events.
- **[MCP server](MCP.md):** `http://127.0.0.1:19113/mcp`, for Claude, Cursor, Codex, Gemini CLI and
  other MCP clients: more than 120 tools, including a generic one for any route.
  `claude mcp add --transport http ps5upload http://127.0.0.1:19113/mcp` and you're connected.
- **[Remote Play automation](AUTOMATION.md):** watch and play a session from a script, without taking
  it over.

There is no password, by design: it answers only the engine's own computer unless you open it with
`PS5UPLOAD_ALLOW_IP`. An agent can do whatever you can on your console, including delete files, so
"Agents can change things" under MCP & API (or `PS5UPLOAD_MCP_READ_ONLY=1`) is there if you only want
it to look.

## FAQ

Common questions (connection problems, install errors, USB drives, firmware) are in
[`FAQ.md`](FAQ.md), also available inside the app.

## Contributing

- Report bugs:
  [GitHub Issues](https://github.com/phantomptr/ps5upload/issues)
- Pull requests welcome. Read [`CONTRIBUTING.md`](CONTRIBUTING.md) and run the checks in
  [`TESTING.md`](TESTING.md) before opening.

## How this project is built

ps5upload is a vibe-coded project. The code is written with AI coding
tools, directed, tested on real consoles and released by one maintainer.
That is what keeps the development cycle fast: bug reports, feature
requests and enhancements are usually turned around in days, not months.

The trade-off is that the code has not had the slow, line-by-line human
review a hand-written project of this size would get. Every release is
tested on hardware, but you should expect rough edges, read the
[disclaimer](DISCLAIMER.md), keep backups of anything you care about on
the console, and use the tool at your own discretion.

## Disclaimer

> **ps5upload is provided for research, educational, interoperability,
> and homebrew development purposes only.** It is not affiliated with,
> endorsed by, or connected to Sony Interactive Entertainment Inc.
> "PlayStation", "PS4" and "PS5" are trademarks of Sony Interactive
> Entertainment Inc., used here for identification only.
>
> **Use this software entirely at your own risk.** It is provided
> "as is", without warranty of any kind, express or implied,
> including but not limited to warranties of merchantability, fitness
> for a particular purpose, and non-infringement.

**➡ Full terms: [DISCLAIMER.md](DISCLAIMER.md).** By downloading,
building, installing, or using this software you accept them in full.
If you do not agree, do not use it.

You are solely responsible for how, where, and on what hardware you
use this tool. By downloading, installing, or running it, you
acknowledge and accept that:

- **It interacts with a modified PS5.** This tool only works on a
  console that has been jailbroken / has kernel exploits loaded by
  the user. Modifying console state, bypassing platform integrity
  checks, or running unsigned code may void your manufacturer
  warranty, violate the platform's terms of service, and — under
  certain operations — leave your console unrecoverable without a
  reinstall. You took those steps before this tool entered the
  picture; this tool does not put you in that state and cannot
  reverse it.
- **It writes to your PS5's filesystem and can install / register
  packages with Sony's installer.** Mistakes can corrupt the
  console's app database, leave orphaned mount points, or wedge
  Sony's mgmt service mid-install. Recovery normally means a
  reboot or — worst case — a factory reset. Back up anything
  important before bulk operations.
- **It is intended for use only with content you legally own and
  hardware that belongs to you.** Using it to install, mount, or
  distribute software you do not have the legal right to use is
  your responsibility, not the project's.
- **No support is guaranteed.** This is a free, volunteer-built
  tool. The author may answer questions on the UndefinedLab Discord but is under no
  obligation to provide fixes, updates, or compensation if anything
  goes wrong.
- **No piracy.** This tool must not be used to copy, distribute, or
  run software you do not lawfully own or are licensed to use. The
  authors do not condone or assist with piracy in any form, and
  requests for such help will be refused.
- **You accept the real risks.** Operating a modified console can
  permanently damage it, irreversibly destroy saves and licences, and
  get your account or console banned from online services. Back up
  anything you cannot afford to lose *before* you begin.
- **Indemnity.** You agree to hold the authors, contributors, and
  distributors harmless from any claim arising out of your use or
  misuse of this software.
- **Not liable.** The authors, contributors and distributors are not
  liable for lost data, damage to a console or any other device, a
  banned or restricted account or console, or any other action a
  platform takes against you.
- **What you do with it is up to you.** You're responsible for what you
  install, copy, share, stream and send with it, using only content you
  own or have the right to use, and for following the laws where you
  live and the terms of the platforms you use. PS5Upload manages your
  own games and backups; it doesn't provide games or help anyone get
  games they don't own.
- **Play Rooms, chat and voice.** PS5Upload only provides the tool. Nobody
  behind it runs, monitors, records or moderates rooms, chat, voice,
  player names or room names, and it isn't responsible for what users
  say, share or do. Each user is responsible for their own conduct, and
  parents and guardians for supervising children. Protect yourself: share
  no personal details with strangers, keep a room Private or give it a
  password, mute, hide or block anyone, and leave any room you don't like.
- **Privacy.** No accounts and no usage data (no telemetry, analytics or
  tracking). Your games, files, settings and logs stay on your own
  devices and PS5s. The Play Rooms hub only helps devices connect over the
  internet: it sees their network addresses and a listed room's card,
  keeps them in memory only for as long as needed, logs no addresses or
  names, and never carries chat, voice or video. Details:
  [DISCLAIMER.md § 9](DISCLAIMER.md#9-privacy) and the
  [hub's privacy notes](engine/crates/ps5upload-hub/PROTOCOL.md#privacy).
- **Experimental features** (such as the USB Ethernet adapter) are barely
  tested and may not work. Use them at your own risk.
- **Other people's tools and services.** Payloads, cheats, artwork and
  services the app works with belong to their authors, under their own
  licences and terms.
- **Donations are voluntary.** A donation is a gift: it buys nothing,
  unlocks nothing, creates no obligation and isn't refundable.
- **Contact.** Legal questions and copyright or takedown requests:
  phantomptr@gmail.com or a [GitHub issue](https://github.com/phantomptr/ps5upload/issues).
  Security problems: [report them privately](https://github.com/phantomptr/ps5upload/security/advisories/new), never in a
  public issue. [SECURITY.md](SECURITY.md) explains how.

This section and [DISCLAIMER.md](DISCLAIMER.md) are a plain-language
summary, not legal advice.

If any of the above is not acceptable to you, do not use this
software.

## Credits

ps5upload builds on other people's work. Each entry says how: **included** (their source is in
this repository), **ported** (their code rewritten in another language or
adapted file by file), **library** (a dependency the build pulls in), **fetched at runtime**
(downloaded from its own home when you use the feature; not shipped with ps5upload), or
**reference** (read to learn how something works; no code taken).

**Included code:**
* [PS5 Payload SDK](https://github.com/ps5-payload-dev/sdk) (John Törnblom) — builds every payload; its startup code is in [`payload/third_party/sdk-crt`](payload/third_party/sdk-crt) with one fix so payloads start on firmware where two kernel lookups fail (FW 5.50)
* [elfldr](https://github.com/ps5-payload-dev/elfldr) (John Törnblom) — the ELF loader, in [`third_party/elfldr`](third_party/elfldr) with a fix for a loader that hangs on a silent client; the app sends this build to the console
* [PS5 Dump Forge](https://github.com/quer3q/ps5-dump-forge) (quer3q) — the zstd asset pack writer and reader (`engine/crates/ps5-dump-forge-zstd`), the UFS2 (`.ffpkg`) and PFS (`.ffpfs`) image writers and the streaming `.ffpfsc` container, in `engine/crates/ps5-dump-forge-ufs2` and `-pfs`; quer3q also contributed reader and safety fixes to the package crates, the fake-signing of unsigned executables and the reading of more package layouts (ported from Forge), and the ideas behind hash-checked images and spare space for read-write mounts
* [Monocypher](https://github.com/LoupVaillant/Monocypher) (Loup Vaillant et al.) and [BLAKE3](https://github.com/BLAKE3-team/BLAKE3) — AVA1's cryptography and file verification on the console, in [`third_party/ava1/c/third_party`](third_party/ava1/c/third_party)
* [SQLite](https://sqlite.org/) — reading the console's app database, in [`payload/third_party/sqlite3`](payload/third_party/sqlite3)
* [tiny-AES-c](https://github.com/kokke/tiny-AES-c) (kokke) — MC4 cheat decryption, in [`payload/third_party/tiny_aes`](payload/third_party/tiny_aes)
* [libsmb2](https://github.com/sahlberg/libsmb2) (Ronnie Sahlberg) — network shares on the console's own Files page, in [`payload/third_party/libsmb2`](payload/third_party/libsmb2), built into a separate on-demand daemon (`payload/smb/`), never into the helper
* [7-Zip](https://7-zip.org) (Igor Pavlov) — the decoders of the on-console archive extractor, in [`payload/third_party/7zip`](payload/third_party/7zip) (no RAR code), built into a separate on-demand payload (`payload/extractor/`)
* [libarchive](https://github.com/libarchive/libarchive) — that extractor's RAR and RAR5 readers, in [`payload/third_party/libarchive`](payload/third_party/libarchive)
* [sevenz-rust2](https://github.com/hasenbanck/sevenz-rust2) — `.7z` extraction, in [`third_party/sevenz-rust2`](third_party/sevenz-rust2) with a fix for archives over 4 GiB on 32-bit Android
* [unrar](https://crates.io/crates/unrar) — the Rust wrapper for `.rar` extraction, in [`third_party/unrar`](third_party/unrar) with a fix for an out-of-bounds read on multi-volume archives (see the UnRAR library entry below)
* Brad Conte's [crypto-algorithms](https://github.com/B-Con/crypto-algorithms) SHA-256 — in `payload/src/app_dump_sha256.c`, as ps5-app-dumper carries it
* FreeBSD `newfs` — portions of its cylinder-group arithmetic, in `engine/crates/ps5-dump-forge-ufs2/src/geom.rs`
* [Noto Sans](https://fonts.google.com/noto) (Google, Adobe) — font subsets in `client/src/assets/fonts`

**Ported:**
* [PS5 Dump Forge](https://github.com/quer3q/ps5-dump-forge) (quer3q) — more of its code, adapted into this repo's crates and files: the PS5 Rust toolchain that builds the on-console converter (`payload/convert/`: target file, std patch, linker wrapper, CPU-count fix, pool allocator), patch-package (`\x7FLIH`) reading (`engine/crates/ps5upload-fpkg/src/lih.rs`), protected container entries (`protected.rs`, including strongt1me's work), the undo journal and in-place image editors, removing backport libraries, zstd packs for games that don't use AMPR, pack rules for zstd, unpacking packs, and keeping `.ini` files out of the packs; from its v0.5.7 and v0.6.0 (including strongt1me's fixes): reading a PFS image whose last block is short (`engine/crates/ps5-dump-forge-pfs/src/read.rs`), saying why an `ampr_emu.index` doesn't read, and leaving a dumper's and a GP5 generator's leftovers out of packages (`sdk_rules.rs`)
* [ps5-ai-cli](https://github.com/saawant12/ps5-ai-cli) (saawant12) — the syscall shims the on-console converter's toolchain uses, by way of PS5 Dump Forge, in `payload/convert/shim/`
* [ps5-app-dumper](https://github.com/EchoStretch/ps5-app-dumper) (EchoStretch, slopmaster33) — the on-console game dump: its dumper, package, PFS, decrypt and elf2fself code, adapted into `payload/src/app_dump_*.c`; its 14.xx GPU decryption companion and host protocol are in `payload/gpudec/` and `payload/src/app_dump_gpu.c`
* [ps5-self-pager](https://github.com/idlesauce/ps5-self-pager) (idlesauce) — the self-pager SELF decryption and its firmware table, in `payload/src/app_dump_self.c`
* [elf-arsenal](https://git.etawen.dev/soniciso/elf-arsenal) (soniciso and contributors) — the cheat engine (`payload/src/cheats.c`), the drive sensors (`drive_sensors.c`) and the Remote Play account-id lookup (`remoteplay.c`); the wake watchdog adapts its algorithm, and its launch and jailbreak code was a reference for ours
* [Alembic](https://github.com/fthdgn-gh/Alembic) (fthdgn-gh) and [PS4pkg_to_ffpfsc](https://github.com/SadykovIV/PS4pkg_to_ffpfsc) (SadykovIV) — the `param.json` a PS4 game's image needs, how a PS4 fake package is read (`engine/crates/ps5upload-fpkg/src/ps4_pkg.rs`, also following [LibOrbisPkg](https://github.com/maxton/LibOrbisPkg)), and Alembic's console findings on the AMPR emulator and ShadowMount+'s rescan
* [ampr-emu-ng](https://github.com/quer3q/ampr-emu-ng) (quer3q) — the emulator that reads zstd packs, fetched from its release and checked by SHA-256, never bundled
* [ampr_emu](https://github.com/drakmor/ampr_emu) (drakmor) — the LZ4 asset packer is a Rust port of its `ampr_pack.py`, and "Measure how it plays" of `ampr_pack_profile.py`; the index writer follows the format `build_ampr_index.py` writes
* [playactor](https://github.com/dhleong/playactor) (Daniel Leong) — Remote Play registration (with its key tables) and the control session that wakes a console and signs its user in, ported to Rust in `engine/crates/ps5upload-core/src/rp_regist*.rs` and `rp_session.rs`
* [ProsperoSunshine](https://github.com/Darkatek7/ProsperoSunshine) (Darkatek7, from ps5-mcp's RemoteEye) — the `/dev/hid` requests that make Play Rooms' virtual controllers (add, insert, delete, output, and the state block layout), written anew in `payload/src/vpad.c` (GPL-3.0-only, as its source)
* [ps5-restart-dashboard](https://github.com/gangouskhan/ps5-restart-dashboard) (gangouskhan) — "Restart home screen": its way of restarting the home screen (find the one home screen process in the process table, keep its pid and start time, ask it to quit, and end it only when it is still that same process), written anew in `payload/src/home_restart.c` with the helper's own locks and refusals (GPL-3.0-or-later, as its source files say)
* [tom-ps5-usbnet](https://github.com/wujiezero/tom-ps5-usbnet) (wujiezero) — the user-space driver for USB 2.5G/5G/10G Ethernet adapters (Realtek RTL8156B/8157/8159, after Linux's `r8152`), its lwIP setup and connection joining, adapted file by file into the experimental adapter daemon `payload/usbnet/` (GPL-3.0-or-later; [NOTICE](payload/usbnet/NOTICE.md))
* [chiaki-ng](https://github.com/chiaki-ng/chiaki-ng) (Streetpea and the Chiaki authors) — Remote Play streaming: its session, control, Takion, crypto, FEC, video and audio receiving code, ported to Rust in `engine/crates/ps5upload-core/src/rp_stream/`
* [Tailscale](https://github.com/tailscale/tailscale) (Tailscale Inc & contributors, BSD-3-Clause) and [wireguard-go](https://git.zx2c4.com/wireguard-go) (WireGuard LLC, MIT) — the tailnet core in `tailnet/` (its Noise IK client, control, netmap, DERP, disco and WireGuard handshake) ports their protocol code to C; no Go code is linked ([tailnet/NOTICE](tailnet/NOTICE))
* PS5Term (its native app boilerplate is by BlackBearReloaded; GPL-3.0-or-later) — PS5Upload Play's native app boilerplate, toolchain and clean-room libc, its tiled framebuffer and pad structures, and its font, asset and translation tools, adapted in `apps/play/` ([apps/play/NOTICE.md](apps/play/NOTICE.md))
* [OpenOrbis PS4 Toolchain](https://github.com/OpenOrbis/OpenOrbis-PS4-Toolchain) (OpenOrbis contributors, GPL-3.0; its LLVM binaries Apache-2.0) — builds PS5Upload Play PS4: its headers, its musl libc and libc++, the libkernel and libSce* import stubs, its start files and `link.x` link script, and `create-fself`, which makes the package's `eboot.bin`; the package also carries `sce_module/libc.prx`, `sce_module/libSceFios2.prx` and `sce_sys/about/right.sprx` as its samples do (pinned release v0.5.4, downloaded and checked at build time; `scripts/play-app-ci.sh`, `apps/play/tools/ps4-spike.sh`)

**Libraries:**
* Desktop client: [Tauri](https://tauri.app/), [React](https://react.dev/), [react-router](https://reactrouter.com/), [Zustand](https://github.com/pmndrs/zustand), [lucide-react](https://lucide.dev/) icons, built with [Vite](https://vitejs.dev/) and [Tailwind CSS](https://tailwindcss.com/)
* Remote Play instant replay: [Mediabunny](https://mediabunny.dev/) (MPL-2.0, used unmodified from npm) writes the saved clip as MP4
* Remote Play sound on devices with no Opus decoder (older Safari and WebKit): [opus-decoder](https://github.com/eshaz/wasm-audio-decoders/tree/main/src/opus-decoder) (MIT, from npm; on iOS 14 with its WebAssembly rewritten for the older system), [libopus](https://opus-codec.org/) (BSD-3-Clause) compiled to WebAssembly, loaded only where it is needed
* PS5 screenshots in the phone apps and the browser: [jpegxr](https://github.com/brion/jpegxr) (Brooke Vibber, BSD-3-Clause, used unmodified from npm), Microsoft's jxrlib (BSD) compiled to WebAssembly, loaded only for a preview
* Remote Play upscaling: [AMD FidelityFX Super Resolution 1](https://github.com/GPUOpen-Effects/FidelityFX-FSR) (MIT) — **ported**: its EASU and RCAS shaders rewritten as WebGL 2 GLSL in `client/src/lib/rpPicture.ts` and `client/src/lib/pictureShaders.ts`
* Remote Play smart upscaling: [ArtCNN](https://github.com/Artoriuz/ArtCNN) (Joao Chrisostomo, Kacper Michajłow, MIT) — its C4F16 network, the numbers in `client/src/lib/nets/artcnn-c4f16.json`; and for slower devices [Anime4K](https://github.com/bloc97/Anime4K) (bloc97, MIT) — its v3.2 x2 network (M) in `client/src/lib/shaders/anime4k-m.glsl`, unmodified, drawn as WebGL 2 passes by `client/src/lib/rpNetwork.ts` and `rpPicture.ts`
* Engine: [tokio](https://tokio.rs/), [axum](https://github.com/tokio-rs/axum), [serde](https://serde.rs/), [anyhow](https://github.com/dtolnay/anyhow), [uuid](https://github.com/uuid-rs/uuid), [zip](https://github.com/zip-rs/zip2), and the other crates in the `Cargo.lock` files
* PS5Upload Play (`apps/play/`): [Opus](https://opus-codec.org/) (Xiph.Org and contributors, BSD-3-Clause) linked into the app; the [QR Code generator library](https://www.nayuki.io/page/qr-code-generator-library) (Project Nayuki, MIT) in `apps/play/third_party/qrcodegen`; [BearSSL](https://www.bearssl.org/) (Thomas Pornin, MIT) for the hub's TLS; [JetBrains Mono](https://www.jetbrains.com/lp/mono/) and Noto Sans (SIL OFL 1.1) baked into its font pictures; [PS5 AT9 Converter](https://github.com/BlackBearRevived/ps5-at9-converter) (GPL-3.0-or-later) run at build time to encode its music, not shipped
* [lwIP](https://savannah.nongnu.org/projects/lwip/) (Adam Dunkels and contributors, BSD-3-Clause) — the TCP/IP stack of the tailnet core and the experimental USB adapter daemon, the `third_party/lwip` submodule
* [BearSSL](https://www.bearssl.org/) (Thomas Pornin, MIT) — TLS for the tailnet core, the `third_party/bearssl` submodule
* [UnRAR](https://www.rarlab.com/) (Alexander Roshal) — `.rar` extraction on **desktop and Docker**, compiled from the source the `unrar_sys` crate bundles into its own program, `ps5upload-unrar`, which holds only ps5upload's own code and UnRAR and which the engine runs over pipes (UnRAR is never linked into the engine); used to *extract only*, never to compress.

**Fetched at runtime:**
* The Payloads catalogue — kstuff-lite (EchoStretch, drakmor), [ShadowMountPlus](https://github.com/drakmor/ShadowMountPlus) and nanoDNS (drakmor), etaHEN and Itemzflow (LightningMods), ftpsrv, websrv, shsrv and klogsrv (ps5-payload-dev), ps5-app-dumper, CheatRunner, BackPork, itsPLK's Payload Manager and WebKit Autoloader, earthonion's tools (np-fake-signin, Remote Play Unlock and more), Hush (disco-trooper), ps5debug-NG and more — each downloaded from its own releases when you choose it
* ampr_emu's debug build (drakmor) — downloaded for "Measure how it plays"
* [etaHEN PS5_Cheats](https://github.com/etaHEN/PS5_Cheats), [GoldHEN Cheat Repository](https://github.com/GoldHEN/GoldHEN_Cheat_Repository) and [HEN-Cheats-Collection](https://github.com/TeeKay87/HEN-Cheats-Collection) (TeeKay87) — cheat files
* [PROSPEROPatches](https://prosperopatches.com/) and [ORBISPatches](https://orbispatches.com/) — game details and artwork

**References:**
* [ShadowMountPlus](https://github.com/drakmor/ShadowMountPlus) (drakmor) — the mount tool that shows our game images on the home screen; the images we write are the ones it mounts
* [Kraken Mount](https://github.com/quer3q/kraken-mount) ([quer3q](https://github.com/quer3q)) — the mount tool that puts debug packages (`.pkg`) and game folders on the home screen without installing them; PS5Upload recognises it on a console and puts games where it finds them
* [garlic-savemgr](https://github.com/earthonion/garlic-savemgr) (earthonion) — how a save image is opened on the console: the sealed key unsealed through `/dev/pfsmgr` and the image mounted with `sceFsMountSaveData` from a copy under `/data`, which "Open save" follows
* cy33hc's [ps5-ezremote-dpi](https://github.com/cy33hc/ps5-ezremote-dpi), etaHEN and elf-arsenal's DPI payloads, and itsPLK's PKG Manager — behavioural references for our installer daemon (no code taken)
* [LibOrbisPkg](https://github.com/maxton/LibOrbisPkg) — its documentation of the PlayGo chunk format
* [NeoEnabler](https://github.com/gasb07/NeoEnabler) (gasb07) — the `/dev/mp1` read requests and table layout behind the Hardware screen's GPU and per-core CPU clocks (`payload/src/mp1_clock.c`); only its reads are used, written anew, and we never change clocks
* [chiaki](https://git.sr.ht/~thestr4ng3r/chiaki) — cross-checked while porting playactor's registration
* [TMDB](https://www.themoviedb.org/) — cover art in earlier versions (no longer used)
* The PS5 [VLC port](https://github.com/ZiZc3/VLC) (GPL-2.0-or-later) — the libSceVideodec2 structure layouts and call order PS5Upload Play's decoder follows
* [shadPS4](https://github.com/shadps4-emu/shadPS4) (GPL-2.0-or-later), renan-marcel's PS5_PayloadSDK pull request #1 and ThatRetiredDude's TokenStation5 pull request #19 — the libSceAudioIn call signatures behind PS5Upload Play's microphone (no code copied)
* [BlurHash](https://github.com/woltapp/blurhash) (Wolt) and [ThumbHash](https://github.com/evanw/thumbhash) (Evan Wallace) — the idea behind the blurred game covers on Play Rooms cards: a picture described by its average colour and a few low-frequency cosine components, luminance apart from colour, in a couple of dozen bytes. Our code's layout, integer encoder and decoder are written anew (`engine/crates/ps5upload-engine/src/room_art.rs`, `client/src/lib/room/roomArt.ts`); no code taken, and the codes are not compatible with either
* [ProsperoStore](https://github.com/darkxex/ProsperoStore) (darkxex) — how it installs a homebrew app, which PS5Upload follows so either one can update or remove the other's copy of PS5Upload Play

License texts and the notices these projects require are in [`LICENSES/`](LICENSES/).

## Thanks

* Everyone who contributed code, translations and docs, and the testers on the UndefinedLab Discord

ps5upload stands on the shoulders of the **PS5 homebrew scene**. Huge
thanks to everyone who makes this ecosystem possible — the exploit and
kernel researchers, the ELF/payload loader authors, the PS5 Payload SDK
maintainers, the homebrew tool developers whose work this lives alongside,
and everyone in the community who tests, reports bugs, and shares
knowledge. None of this exists without your collective effort. 🙏

ps5upload is one tool among many. The scene is full of great work:
loaders, kernel patches, mount tools, dumpers, cheat engines, file
managers, save tools and more, most of it made by people in their spare
time. If something here saves you time, the people behind the tools it
lives alongside deserve the same thanks. **Please support them too.**

## License

GNU General Public License v3.0 (GPLv3).
Free to use, free to modify. See [`LICENSE`](LICENSE).

**`.rar` support / UnRAR:** the desktop and Docker builds ship the UnRAR source
compiled into a separate program, `ps5upload-unrar`, that contains only
ps5upload's own code and UnRAR (used only to *extract* RAR — never to compress or
build a RAR-compatible archiver). The engine starts it and talks to it over pipes;
it does not link UnRAR. A GPLv3 §7 exception covers combining ps5upload's code
with UnRAR in that program, and UnRAR's own license is reproduced as required. See
[`LICENSES/UnRAR-exception.md`](LICENSES/UnRAR-exception.md) and
[`LICENSES/UnRAR-license.txt`](LICENSES/UnRAR-license.txt).

**Remote Play streaming:** the code ported from chiaki-ng
(`engine/crates/ps5upload-core/src/rp_stream/`) is under the GNU Affero General Public License
v3.0, which GPLv3 §13 allows combining with; see [`LICENSES/AGPL-3.0.txt`](LICENSES/AGPL-3.0.txt).

Included third-party code keeps its own license, next to the code or in [`LICENSES/`](LICENSES/);
see [Credits](#credits).

**Source code.** Every release's complete source (the apps, the engine and its Docker images,
the PS5 helper and payloads, PS5Upload Play and the hub) is this repository at the release's
tag. GitHub's "Source code" downloads leave out the three git submodules; get everything with
`git clone --recursive --branch <tag> https://github.com/phantomptr/ps5upload`. Files the builds
fetch (the payload SDK, libopus, the Noto fonts, the AT9 converter) are pinned by commit or
SHA-256 in the build scripts.

**Trademarks.** PlayStation, PS4 and PS5 are trademarks of Sony Interactive Entertainment Inc.
Other names belong to their owners. They are used only to say what PS5Upload works with;
PS5Upload is not affiliated with or endorsed by any of them.

## UndefinedLab

<img src="branding/undefinedlab/undefinedlab-256.png" alt="UndefinedLab" width="64" align="right" />

PS5Upload is made at **UndefinedLab**, PhantomPtr's home for console homebrew tools. The
[UndefinedLab Discord](https://discord.gg/fzK3xddtrM) is where to go for:

* **Help**: open a post in `#ps5upload-help`. A bot answers within a minute with the help pages that fit, then people do. Or type `/faq` and a few words.
* **Bug reports**: `#ps5upload-bugs` for a quick question, [GitHub issues](https://github.com/phantomptr/ps5upload/issues) with a Bug Report zip for anything that needs a fix.
* **News**: every new version lands in `#releases` by itself.
* **Ideas**: one post per idea in `#ideas`; a 👍 counts as a vote.

Also from UndefinedLab:

* [**AVA1**](https://github.com/phantomptr/ava1): the fast, encrypted, resumable transfer protocol PS5Upload runs on, with its written spec and Rust and C versions.
* [**PS5Term**](https://github.com/phantomptr/ps5term): a terminal for a jailbroken PS5, with a native shell, a real Linux shell, SSH and SFTP.
* [**NS2Bench**](https://github.com/phantomptr/ns2bench): see, hear and drive a Nintendo Switch 2 from your computer, by hand or by AI agents.

## Author

Created and maintained by **PhantomPtr** at UndefinedLab.

* [Follow me on X (@phantomptr)](https://x.com/phantomptr)

## Support

If you find this tool useful, consider buying me a coffee!

* Join UndefinedLab on Discord: [https://discord.gg/fzK3xddtrM](https://discord.gg/fzK3xddtrM)
* Support me on Ko-fi: [https://ko-fi.com/B0B81S0WUA](https://ko-fi.com/B0B81S0WUA)
* More from the maker of PS5Upload: [phantomptr.com](https://phantomptr.com/), with the stories behind it, like
  [a 10G adapter that was stuck at 220 MB/s](https://phantomptr.com/blog/usb-adapter) and
  [how a friend ends up on your PS5](https://phantomptr.com/blog/how-a-friend-joins)

[![Support me on Ko-fi](https://storage.ko-fi.com/cdn/kofi3.png?v=3)](https://ko-fi.com/B0B81S0WUA)

**Crypto**, straight to my hardware wallet. Send each coin only on its own network; anything
else can't be recovered.

| Coin | Network | Address |
| --- | --- | --- |
| BTC | Bitcoin | `bc1q36gxkvd3wfxy9azm8hft3rru9m6m9hjvn7u20n` |
| ETH | Ethereum | `0x2e787654db543B69FB011E16995C274dFAfc2286` |
| SOL | Solana | `G1q5XCCn3mePYpcx7uY17CwDsUaAZTcty56huUDvVqjG` |
| XRP | XRP Ledger | `rEVq3si3sm9NuWNuZiUZFKsUtwC3w9SrjR` (no destination tag needed) |

QR codes for each are on [the website](https://ps5upload.phantomptr.com/#thanks) and in the app
under **Thanks & Support**.

### Thank you

Thank you to everyone who has supported PS5Upload. Every coffee keeps it going. (The app and
the website list you too, under Thanks & Support.)

<!-- supporters:start (scripts/supporters.mjs) -->
aazzawe · AciDFliX · ALi · Andre · Angry Cj · Ayan Bhattacharya · b1ackcoffee · B3aver08 · Bakasur · Beetle · BigPapii420 · broski · Bud · Christian · clincher · cybercho · Dan · David Rabilero · Dennis · DM · Doobey · drsam · f0d · Ferko · Florian · gabuscus · GerardoPTC · giorgen71 · GorFMan · Gr33k420 · Griffdaddy · Heng · here · hernanr1993 · Ice · J. R. Acosta · Jakob Trammell · Jasx316 · JB · Joe Szymkowicz · Joey Lam · John Malpas · Jojo007 · K3n1ch1V · Khairul Hazziq Zufar Che Zulkifly · kheops · Kojo220 · Kornakkel · KreeD · LEO · LSSwart · Luc56 · Lucky · maephisto · MagneTo · mais · Man Nguyen · Marc · Marv530e · Matt · Mayankk! · Mehmet · Meylan · mikekay1 · Milan Jana · Moes · Mohd Rahimi Samsuddin · Moleculdoooo · Muucuusss · nebula · Niftyas · Niko · OLEKSII MARTYNOV · Pablo · Pedro Madureira · Peejay571 · peter · PS5FOREVA · Reinyaa · reo · Ronnie K. · Rubén · RunWhiteboyRun · Ry · SailorJill · Saketh · San · Slappula · Snowcone Wizard · Sponge Bob · StrijderNL · thanks · Thanks man · thdork · The One Piece Is Real · TheOnlyDRAGooN (z3rounit) · TheSpielor · Tom · TOPMUSICMAN8 · Turcan Vadim · USER · Waleed · washbear · WordsWorthLess · YouTube: Clawh · Zeiko

…and 14 anonymous supporters. Thank you all! 💛

<!-- supporters:end -->
