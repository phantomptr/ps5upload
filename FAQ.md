# FAQ

Answers to the questions that come up most often while using ps5upload. In the app's FAQ
screen, the tabs are the sections below, each topic lists its questions, and the search box
finds a word or an error code (for example `0x80B2116F`) in any answer.

---

# Start here

## What ps5upload does (and doesn't)

**Q: Where did a screen go?**
The sidebar is shorter; old links still land. **Collection**, **Installed games** and **Game
files** are all **Games** now: one grid with every game once, and each game's page holds
everything you can do with it; **Manage → Dump games** is **Dump this game** on each installed
game's page. **Upload** and **Install Package** (later **Send to PS5**) are **Upload & Install**,
**Convert Games** is **Workshop**, the PS5's **On-screen messages** are the **On the PS5** tab of
**Notifications**, **Network shares** and **Mesh Drive** are **Shared Folders**,
**Profile** and the Remote Play PIN screen are **Accounts**, and **Remote Play** is **Play**,
right under Home. **Bug Report** and **Thanks & Support** are always shown.
Game Activity's play time is in **Games**; **Search**, **Disk usage** ("What takes space?") and
**Console snapshots** are in **Files**; processes and ports are the **Running** tab of
**Payloads**; the **Firmware spoof check** is a card in **Console**; **Devices** and **Health
Check** are tabs of **Connection**; **Shell** is under Diagnostics; **Tasks**, **Logs** and the
**Audit log** are **Activity & Logs**; and **FAQ**, **About** and **What's new** are **Help**. A
pinned screen shows only under Pinned.

**Q: What is ps5upload?**
An app (desktop, Android, iPhone, or a self-hosted web UI) for moving games, apps and homebrew to a
jailbroken PS5 and managing the console. A small payload on the PS5, the **helper**, talks to
the app over **AVA1**, one encrypted connection on port 9120.

**Q: What does it actually do?**
- **Upload** files, folders, disk images and `.zip` / `.7z` / `.rar` / tar / `.zst` archives, verified end to
  end. Uploads resume after a dropped connection or a helper restart, and can be paused, resumed
  or overtaken with **Send now**. RAR handles multi-part and password-protected archives
  (not on phones).
- **Install packages**: PS4 `.pkg` and PS5 fake packages (base, update, DLC) through ps5upload's
  own on-console installer, from your computer (**Stream & install** or **Upload & install**),
  a NAS, a USB drive or a link.
- **Convert games** (Workshop): build an installable package from a decrypted game folder or an
  image, or write a game folder as a game image (`.ffpkg`, `.exfat` or `.ffpfs`, optionally
  compressed to the smaller `.ffpfsc`) that ShadowMount+ mounts.
- **Health check and speed test**: checks the PS5, the app and the network between them, says
  what to fix, and measures how fast files move.
- **Games**: every game once in one grid (on this computer, installed, on the PS5's drives);
  each game's page mounts images, adds games to the home screen, plays, closes and uninstalls
  them. Browse and manage files.
- **Remote Play**: stream the PS5 into the app and play it with a controller, the keyboard or
  touch, or give the PS5 your keyboard and mouse as its own. It asks for a user's PS5 passcode
  when the console wants one. A **Play Room** lets friends join your game as Player 2, 3 and 4
  from a link, a QR code, a room code or the Rooms list, in any browser, the app, or on their own
  PS5 or PS4 with **PS5Upload Play**, with chat and voice; **Go live** streams it to
  YouTube, Twitch, Kick or Facebook. Local scripts can watch and play too ([AUTOMATION.md](https://github.com/phantomptr/ps5upload/blob/main/AUTOMATION.md)).
- **Save Data**: automatic and on-demand backups, restore, copy a save to another user on the
  same PS5, or as a file for a friend or another PS5; PS1, PS2 and Switch emulator saves too.
- **Cheats, fan curve, hardware view, power and wake, payload sender and backport tools.**

**Q: What does it NOT do?**
Install **system packages** (NPXS Store or Settings updates): the PS5 freezes its installer
service on them. Use Settings → Debug Settings → Game → Package Installer on the console.

---

## Quick start for new users

New to PS5 homebrew? Read this section first. Everything here is covered in
more depth further down.

**Q: Does PS5Upload jailbreak my PS5? Where do I start?**
No. PS5Upload starts **after** the jailbreak. Getting your PS5 jailbroken is done with other
projects' tools, outside PS5Upload, and we can't help with that part. You're ready for PS5Upload
when your PS5 runs a payload loader (it listens on port **9021**; the jailbreak's own guide says
how to start it). From there, the steps below take you to your first game.

**Q: My first steps in PS5Upload, after the jailbreak.**
1. **Install PS5Upload** on a computer (Windows, Mac or Linux) or an Android phone, from the
   [Releases page](https://github.com/phantomptr/ps5upload/releases). A wired connection for the
   PS5 helps, but Wi-Fi works.
2. **Start the loader on the PS5** (the way your jailbreak does it). Do this after every PS5
   restart: payloads are gone after a restart.
3. **Use the same network:** connect the computer or phone and the PS5 to the same router. A guest
   Wi-Fi or a VPN often keeps them apart.
4. **Add your PS5:** on a computer, **Connection › Add a PS5 › Scan**; on a phone, the same from
   **More › Connection**. No PS5 found? Type its address under **Or type its address**. The PS5
   shows it in **Settings › Network › View Connection Status**, as **IPv4 Address**.
5. **Send the helper:** the PS5's card says **Finish setting up**; press **Check**, then **Send
   helper**. The card says **Ready for uploads** when it's done, and the `helper` dot at the bottom
   turns green. In the computer app, **Open setup wizard** (on the card, under **Other ways**) also
   sends the other payloads you pick, in the right order.
6. **Your first game:** open **Upload & Install**, drop or choose a game folder or package, pick
   the drive and press **Upload** (for a package, **Install**). PS5Upload checks the free space
   before it sends anything.
7. **Play it:** the game shows on the PS5's home screen; in PS5Upload, **Games** lists it with its
   actions.
8. **Turn on save backups:** open **Save Data**, then **Backup settings › Automatic backups**. Press
   **Choose folder**, tick **Back up changed saves automatically**, and check that your PS5 is on
   under **Consoles to back up**.

**Q: The first steps don't work. What now?**
- **Nothing found, or the PS5 doesn't answer:** is it on, not in rest mode, and on the same network?
  Turn off a VPN, leave a guest Wi-Fi, and compare the address with the one the PS5 shows: it can
  change after a restart. Then press **Check**.
- **"Port 9021 is not open":** the loader isn't running. Start it on the PS5
  again, then **Check**. On Android 17, allow **nearby devices** for PS5Upload (see Android).
- **Send helper fails or the dot stays red:** wait a few seconds after starting the loader, then
  press **Send helper** once. Sending it again and again while one is starting doesn't help.
- **The game won't start:** see "My uploaded game won't launch" further down.
- Still stuck? Open **Bug Report › Create report** and attach the zip to a new issue, or ask in
  the Discord's #ps5upload-chat.

**Q: What are the pieces, in plain words?**
- **Jailbreak and ELF loader.** The jailbreak leaves an *ELF loader* on port **9021**; every
  payload is sent to it. ps5upload does not jailbreak your console.
- **kstuff.** Live kernel patches. Installing fake packages and launching them needs it.
- **Kraken Mount.** Puts a fake PS5 package on the home screen straight from the `.pkg` file,
  without installing it.
- **ShadowMount+.** Auto-mounts game images and folders so they appear on the home screen.
- **etaHEN.** A separate homebrew environment. If it already loads kstuff for you, send only
  ps5upload; a second kstuff stacks another copy.
- **ps5upload helper.** Our payload (`ps5upload.elf`), the `helper` dot at the bottom of the
  app. The app sends it for you.

**Q: In what order do I load payloads?**
Send **elfldr** first (if your setup uses it), then **kstuff**, then
**ShadowMount+**, then **ps5upload**. The **Set up your PS5** wizard does the
last three in this order for you, with the delays the Payloads catalogue
recommends. The built-in catalogue only links to payloads: get kstuff and ShadowMount+ from their
project pages (Payloads › Catalog links to them) and choose the files in the wizard. Send them one at a time; the loader takes one file per
connection. After a reboot the payloads are gone, so load them again. Rest mode
can stop them too; the PS5Upload helper usually keeps running through it.

**Q: Which payloads must be running before I install a package?**
**kstuff** first, then **ShadowMount+**, plus the ps5upload helper. To install a fake PS5 package
on firmware 11.61 to 13.60, the kstuff has to be the latest one (with fake-package support up to
13.60); up to 11.60 any kstuff with fake-package support works. The catalog's kstuff may be older
than that; send the latest one with **Payloads › Send payload**. If the console refuses the
install, also load **a53_ppr_install_fast.elf** (built from drakmor/ppr-patch on GitHub).
Installing is one of the two ways to play a fake PS5 package; mounting it with Kraken Mount is the
other (see the next question). Many setups also run **nanoDNS** (keeps the console away from PSN
and update servers) and **ftpsrv-ps5**; send those from **Payloads**. ps5upload itself does not
use ftpsrv-ps5. If an install is refused, first check that kstuff is running.

**Q: What are the two ways to play a fake PS5 package?**
- **Install it.** The PS5 installs the package like a game from the store. This needs kstuff
  running (and ShadowMount+, which registers the installed title). On firmware 11.61 to 13.60
  it has to be the latest kstuff (with fake-package support up to 13.60): with an older kstuff
  the package installs, but the game does not start. Up to 11.60 any kstuff with fake-package
  support works. The catalog's kstuff may be older than that; send the latest one with
  **Payloads › Send payload**. If the console refuses the install, also load
  **a53_ppr_install_fast.elf** (built from drakmor/ppr-patch on GitHub).
- **Mount it with Kraken Mount.** The `.pkg` goes to the PS5 as a plain file, in a folder Kraken
  Mount scans (such as `/data/homebrew`), and Kraken Mount puts the game on the home screen
  without installing it. This needs Kraken Mount running, without ShadowMount+ beside it. In
  **Upload & Install**, choose **Copy as a file** for the package; when Kraken Mount runs, the
  folder is filled in for you. Kraken Mount mounts PS5 packages made with the debug key only,
  not PS4 or retail packages.

PS4 fake packages are installed, and play on any firmware. The note at the top of **Upload &
Install** shows both ways side by side, and says when Kraken Mount is running on the PS5.

**Q: Which firmware limits apply to what I install?**
- **PS5 fake *game* packages:** installed, they play on firmware 11.61 to 13.60 only with the
  latest kstuff (with fake-package support up to 13.60); with an older kstuff the package
  installs, but the game does not start. Up to 11.60 any kstuff with fake-package support works.
  Mounting the package with Kraken Mount is the other way to play it (see the question above).
- PS4 fake packages work and PS5 homebrew apps launch.
- On **13.60**, Stream & install is the dependable install route.

**Q: Quick start: from a fresh jailbreak to my first upload.**
1. Confirm the console's ELF loader is running (port 9021) and note the console's IP
   (**Settings → Network → View Connection Status**).
2. Install ps5upload (or open the web UI). Use a wired connection if you can.
3. Open **Connection** and press **Add a PS5**. **Scan** finds it on your home network; or type
   its IP under **Or type its address**. Its card then shows **Finish setting up**: **Check**,
   then **Send helper**.
4. First time? In the computer app, **Open setup wizard** (on the card, under **Other ways**) runs **Set up your PS5**: it sends the kstuff and
   ShadowMount+ files you choose (get them from their project pages), then the helper, in order.
   If something already loads kstuff, send only ps5upload.
5. Wait for the card to say **Ready for uploads** (the `helper` dot at the bottom turns green).
6. Open **Upload & Install**, drop or choose your game, pick the drive and click **Upload**. The
   free-space check runs before anything is sent.
7. Open **Games** to see it, and open the game for its actions (**On the PS5's drives** on its
   page). A `.pkg` goes in the same drop zone: press **Install** on its card. If it will not launch, see "My uploaded game won't launch".

## Short guides: phone, away from home, friends, TV, delay

**Q: How do I use PS5Upload from my phone?**
Three ways, easiest first:

- **The app on the phone.** Android: the `.apk` from Releases. iPhone: the `.ipa`, sideloaded with
  AltStore or Sideloadly and an Apple ID (a free one works); "How do I install it with AltStore?"
  under iPhone has the steps. The app has its own engine and talks to the PS5 directly: open
  **Connection › Add a PS5** and scan, open an invite from a device that already uses the PS5,
  or type its IP. This is also the way to **Play** on a phone.
- **A browser, with a computer at home running the web UI.** Run the
  `ps5upload-engine-webui` Docker image on a computer or NAS and open `http://<its IP>:19113/` on
  the same Wi-Fi ("How do I use PS5Upload from my phone or another computer?" walks through it).
  The desktop app can't be used this way: its engine refuses other devices. Play in a browser
  needs a secure page (`https://`, or the computer running the engine): over plain
  `http://<IP>:19113/` every browser on another device says it cannot play a stream. Open
  `https://<its IP>:19114/` instead (see "Why does the web UI have an https address?"), play with
  the app, or put the engine behind an https proxy ([REVERSE_PROXY.md](REVERSE_PROXY.md)).
- **The console's own page (PS5Upload Minion).** No computer needed: with the helper running,
  turn on **Settings → Allow other devices on the network** on the console's page, then open
  `http://<PS5's IP>:9180/` on the phone. It has no password while that is on, so turn it off
  when you're done.

**Q: Can I play, or use the app, away from home?**
Yes, with **Tailscale** built in (12.0.0): the PS5 and your devices join your own tailnet. Never
forward the engine's ports on your router instead: it has no password.

1. **The PS5:** at home, open **Connection**; on the PS5's card, under **Ways to reach it**, press
   **Set up** next to Tailscale, then **Put this PS5 on Tailscale**. Sign in with the link (or scan
   the QR code on your phone) to add the PS5 to your tailnet. It is named after the PS5's own name
   plus `-ps5u`; change the name any time in the same panel.
2. **Each device you play from** (phone, laptop): **Settings › Tailscale › Sign in to Tailscale**
   adds that device the same way, named after the device plus `-ps5u`. If the **Tailscale app**
   already runs on that device, the app asks whether to use it (recommended) or to sign
   PS5Upload in as its own device.
3. **Test it now:** **Test** on the card's Tailscale row (or **Try Tailscale now** in its panel)
   sends the app through Tailscale for two minutes, from home, so you can see it work before you
   leave. **Back to the home network** ends it early. The row then says **Tested**.

The home network always comes first: the app uses Tailscale only when the PS5 doesn't answer at
home, and says so ("Living room PS5: now through Tailscale", then "back on your home network").
The connection chip says how it gets there: **via Tailscale (direct, 24 ms)**, **relayed** when it
goes through Tailscale's servers (slower), or **the Tailscale app**. The **Check** in a card's
setup steps shows what answered on the home network and, when nothing did, over Tailscale.

**A device the PS5's list turned away:** when a device that isn't on the PS5's Tailscale list
tries to reach it, the PS5's Tailscale panel says "*phone* tried to reach this PS5 over Tailscale",
with **Allow** (adds it to the list) and **Ignore**. The PS5's own page (Settings › Tailscale) shows
the same.

**Settings › Tailscale** lists the devices on your tailnet with **Online**, **Offline** (and when
it was last seen) or **Connected** (direct with its delay, or relayed), and **Refresh** reads the
list again.

**Who can reach the PS5:** only Remote Play and PS5Upload are reachable on it through Tailscale
(unless you add more ports, see the next question), and only from the devices on its list: the ones signed in through PS5Upload (each adds itself the
next time it talks to the PS5 at home) and the ones you tick in the PS5's panel. **Every device on
my Tailscale network** is a choice you can make there; don't, if you share your tailnet with other
people.

**Pause and renew:** the switch on the PS5's panel and in Settings › Tailscale pauses Tailscale and
keeps the sign-in (it stays paused after a restart). **Sign out** forgets it, and the device may
get a new address when it signs in again. When a key is about to expire, **Renew** signs in again
and keeps the address and the name. For the PS5, turn off key expiry in Tailscale's admin page
(open the PS5 under Machines › **Disable key expiry**) so it never has to.

Using **Headscale**? Put its address under **Advanced › Control server** before you sign in. If
your tailnet needs approval for new devices, approve them in its admin page. To relay through your
own server instead of Tailscale's, see
[SELF_HOSTING.md](SELF_HOSTING.md#your-own-tailscale-server-control-and-relay).

- **Keep the PS5 on.** In rest mode the PS5 drops off Tailscale, and waking it works only on its
  home network, so leave it on (or wake it at home) before you go. It rejoins Tailscale after a
  wake by itself.
- **Through Tailscale the app can't** send payloads, install packages (any kind: the PS5 would
  have to download from your device) or open the console's own page: it says so instead of
  waiting. Uploads, files, games and Remote Play work.
- A large upload (over 1 GB) on a relayed path or on phone data asks first. Play runs only as well
  as your home connection's upload speed allows; on a relayed path the app offers 720p.
- **Friends without a Tailscale account** don't need one: a Play Room's invite link works over the
  internet too (see "Can a friend who isn't at my place play together").
- **The web UI:** see the next question.

**Q: How do I let friends play my PS5 from anywhere?**
Each friend connects straight to your PS5 with PS5Upload over Tailscale, with their own
controller and their own PS5 user: no room, no picker, and it works from their Wi-Fi or mobile
data. A PS5 has one Remote Play at a time, so it's one friend per PS5.

**On your side (once per PS5)**

1. Put the PS5 on Tailscale (the question above, step 1). Note its Tailscale address (100.x…).
2. In Tailscale's admin page (login.tailscale.com › **Machines**), open the PS5 › **Share…** and
   invite your friend's email. They see only that PS5, nothing else on your tailnet. Turn off key
   expiry for it too (**Disable key expiry**), so it stays on.
3. Add your friend's PSN account as a user on that PS5, so their saves and trophies stay theirs,
   and keep **Settings › System › Remote Play › Enable Remote Play** on.
4. Make a Remote Play PIN for them: **Accounts › Remote Play › Generate PIN** in PS5Upload. It's
   valid for a few minutes.

**On your friend's side**

1. Install PS5Upload (phone or computer), make a free Tailscale account and accept your share.
2. **Settings › Tailscale › Sign in to Tailscale**.
3. **Connection › Add a PS5** with the 100.x address you sent.
4. Pair in Play setup with your PIN and their own PSN account, then **Play › Start**.

The first time they try, the PS5 turns their device away (it isn't on the PS5's list yet): your
PS5's Tailscale panel says "*their device* tried to reach this PS5 over Tailscale". Press
**Allow**, and they try again.

Good to know: keep the PS5 on, since a PS5 in rest mode leaves Tailscale and can't be woken from
outside your home. When the connection says **relayed** (common on mobile data), it goes through
Tailscale's servers and can be slower than at home. Game uploads and payloads don't go over
Tailscale; only Play and the app do.

**Q: Can I reach FTP, a payload manager or a payload's web page on the PS5 over Tailscale?**
Yes, if you turn it on. The PS5's Tailscale panel (Connection, or Settings › This PS5) has **Also
reach these ports on the PS5 over Tailscale**. It is off until you use it.

- **A list of ports:** type them with commas, for example `2121, 8084`, and ranges like
  `2122-2130` work too (up to 32 entries and 1024 ports). Typical uses: FTP (2121), a payload
  manager (8084), a payload's own web page.
- **All TCP ports:** every TCP port on the PS5 becomes reachable, including whatever other payloads
  open. Use it only if you trust every device on the PS5's list.
- PS5Upload's own console-only ports (9181 to 9187) are never shared. Remote Play and PS5Upload
  keep working as before.
- The ports in your list carry UDP too (for example a payload's game or media server); **All TCP
  ports** is TCP only. Ping works too (the PS5's Tailscale address answers it).

Each connection goes to the same port on the PS5 itself. The same rules as for Remote Play apply:
your tailnet's access rules and the PS5's device list. Anything else is refused at once. The panel
shows how many connections are open, how many there were since Tailscale started on the PS5 and
how many were refused (a port that isn't on, nothing listening there, or too many at once: up to
16 at a time). The PS5 answers a new connection only once the service on it has taken it, so an
app sees "connection refused" at once when nothing is listening. A connection that sends nothing
for 15 minutes is closed, and one whose device has gone away is closed after about 2 minutes. An
FTP connection stays open while a long copy runs over it.

**FTP:** use the PS5's Tailscale address (100.x.y.z) and port 2121. The PS5's FTP server only
offers passive mode with the address it was reached on, which is not one your device can use, and
a new port for each listing or copy. Turn on **Make FTP passive mode work on port 2121**: the PS5
then gives your FTP app its Tailscale address and lets that one passive connection in. Without it,
your FTP app needs both **All TCP ports** on the PS5 and its own setting to use the server's
address instead of the one in the passive reply (many apps do this by themselves for a 127.0.0.1
reply). Extended passive mode (EPSV) doesn't help: the PS5's FTP server doesn't support it.

**Q: Away from home every device shows "relayed", and Remote Play is too slow. Can I fix that?**
"Relayed" means Tailscale found no direct way between your device and the PS5, so everything goes
through Tailscale's shared relay servers, which are too slow for a steady stream. At home the
same device usually shows **direct**. The usual cause is a home router you can't open ports on (for
example one your internet provider locks, or one behind the provider's own shared address).

If you have a server with a public internet address (a rented cloud server, say), you can give
Tailscale a direct way in through it:

1. On that server and a computer at home, run **a UDP port forwarder or tunnel you control** that
   forwards one UDP port of the server (for example `40000`) to the PS5's Tailscale port on your
   home network: UDP, the PS5's home address and port `41641` (the panel shows the exact port).
   The server's firewall must let that UDP port in.
2. In the PS5's Tailscale panel, open **Extra public address (advanced)**, enter the server's
   public address and that port, for example `203.0.113.5:40000`, and press **Save**. Up to 4,
   IPv4 only, separated by commas.
3. Connect from away again. The PS5 offers that address to your devices as one more way to reach
   it; when it works, your device shows **direct** instead of relayed, and the panel counts the
   devices that came in through a forwarded port.

It only adds an address for Tailscale to try: if the forward is wrong or down, Tailscale doesn't
use it and keeps relaying, as before. It doesn't open anything else on the PS5: the traffic is
the same end-to-end encrypted Tailscale traffic, and only the devices on the PS5's list get in.
Leave the field empty if your router already allows direct connections.

**Q: How do I select several files on a phone?**
Long-press a row in **Files** (or ⋮ → **Select**). The top bar then shows how many are selected
and **Select all**, and a bar at the bottom has **Copy**, **Move**, **Rename**, **Delete** and
**More**. The phone's Back button leaves selection. On a phone the top of Files is one compact bar
that stays in place while you scroll: the folder's name, Search, the drive switcher and ⋮, with
the path under it. Tablets and computers keep their checkboxes and toolbar.

**Q: Can I add my PS5 from a phone that was never at home?**
Yes, when the PS5 is on Tailscale (set up once, at home, from another device: see above).

1. On the phone, **Settings › Tailscale › Sign in to Tailscale** with the same tailnet.
2. **Connection › Add a PS5 › Scan** looks on the home network and then on your Tailscale
   network. A PS5 with PS5Upload's helper shows with a **Tailscale** badge; press **Add**. A PS5
   found both ways is one row.
3. If the phone uses the **Tailscale app** instead, PS5Upload can't read the device list: type the
   PS5's Tailscale address (`100.x.y.z`, from Tailscale's app or admin page) or its Tailscale name
   under **Or type its address**.

The PS5 lets in only the devices on its Tailscale list. A phone that isn't on it yet is turned
away, and the PS5's Tailscale panel then shows it with **Allow**: press it on a device that
already uses the PS5, or on the PS5's own page. Or ask that device for an invite (see "How do I
invite another phone or computer to my PS5?"). The card keeps the PS5's home address once the
phone finds it at home; until then its **Home network** row says **Not known yet**.

**Q: I run the engine in Docker on a NAS at home. Can I use it away from home?**
Yes, through Tailscale. Put the NAS on your tailnet (Tailscale's own app or package for your NAS,
or the `tailscale` container next to it), then on the device you're away with, open
`http://<the NAS's Tailscale address>:19113/`, the 100.x address the Tailscale admin page lists
for it. The engine only answers devices it was told to trust: add `100.64.0.0/10` (Tailscale's
addresses) to `PS5UPLOAD_ALLOW_IP` in the compose file, for example
`PS5UPLOAD_ALLOW_IP=192.168.1.0/24,100.64.0.0/10`, and restart the container. The engine at home
still reaches the PS5 on the home network, so uploads, installs and the console's page all work
from there. Play in the browser still needs an `https://` page: `https://<the NAS's Tailscale
address>:19114/`.

**Q: Why does the web UI have an https address, and why does my browser warn about it?**
Browsers only let a page use controllers, the microphone and fast video decoding when it is a
secure page: `https://`, or the computer the page comes from. Over plain `http://<IP>:19113/`
from a phone or another computer, a controller does nothing and Play can't show video. So the
Docker web UI also answers on `https://<same address>:19114/` (the engine's port plus one).
Settings › Secure connection on the plain page has an **Open the secure version** link.

The engine makes its own certificate the first time it starts, so the browser warns once that it
isn't trusted. Check that the fingerprint the browser shows (the certificate's SHA-256) matches the
one in Settings › Secure connection, or in the engine log's `listening on https://` line, then
continue: in Chrome and Edge **Advanced › Proceed**, in Safari **Show Details › visit this
website**, in Firefox **Advanced › Accept the Risk and Continue**. After that the page is a secure
page in every browser. Chrome asks again after a week, and doesn't keep the page in its cache;
Firefox and Safari remember your choice. The certificate is made again (with a new warning) when
the engine gets an address or name it doesn't cover yet, and about every two years.

Plain http keeps working: the PS5 downloads packages from it, and the desktop app uses it. To use
another port set `PS5UPLOAD_HTTPS_PORT` (with Docker's bridge network, publish it too); to turn
it off, `PS5UPLOAD_HTTPS=0`. A standalone engine has it off unless `PS5UPLOAD_HTTPS=1` is set.

**Q: How do I play with a friend as Player 2?**
With a **Play Room** (13.0.0; before that it was called Play Together). Your friend uses their own
phone, tablet, computer or TV, or their own PS5 or PS4 with **PS5Upload Play**, on your network or
anywhere else, and plays your PS5 as Player 2, 3 or 4 while you play as Player 1.

1. **Make your room.** Open **Play › Rooms › Your room**. It shows what will open: your last room,
   or a Private one for 4 players the first time. **Change** sets its name, the size (2, 3 or 4
   players), who can see it, an optional password and what your friends play on. Press **Open
   room**: it starts Remote Play and opens your room. While you play, **Play Room** on the picture's
   bar (on a phone: **⋯ › Play Room**) opens it too; just looking at **Your room** opens nothing.
2. **Invite.** Your friend scans the QR code with their phone's camera, or you send the link
   (**Copy link**, or **Share** on a phone). The same link works on your Wi-Fi and over the
   internet, for as long as your room is open; **New link** ends the old one. With the PS5Upload app they can instead type the room code (like `K7M-2QX`; it works
   from anywhere) in **Play › Rooms › Join with a code/link**, pick you under **Playing
   nearby**, or find your room under **Rooms** when it is Public. No app? The link opens a page in any browser.
   They type their name and press **Play here**. The same page also has **Ask to watch** when your
   room takes viewers, **Open in the PS5Upload app** (with a link to download it) and **Play on my
   PS5 / PS4** (PS5Upload Play on their own console).
3. **Let in.** Their name pops up over your picture: press **Let in** (or **Say no**). People you've
   played with get in without asking, unless you turn that off (see "Who can find my Play Room, and
   who gets in?").
4. **They get a user.** If the PS5 has a free user signed in, a player gets it by themselves.
   Otherwise, on the PS5's own "Who's using this controller?" picker, each player chooses **Add
   User › Play quickly**, one at a time, and **never your profile** (picking it ends the game for
   everyone, so PS5Upload holds back that ✕). On a phone or browser they press the PS button (on a
   phone the on-screen one); in PS5Upload Play they hold **OPTIONS + TOUCHPAD** to press PS. See
   "Which PS5 user does a player play as?".

They play with a controller connected to their device, the keyboard, or the on-screen controls on
a phone, and hear the game. **Block PS & Create for friends** is on by default, so a stray press
can't pull everyone out of the game; you can turn it off in the room (they can still press PS once
when they join to pick a user on the TV). Each friend has a card in the room with what they're
doing, how they connect and their delay; its menu moves, mutes or removes them (see "What can I do
as the host of a Play Room?"). **New link** makes a fresh invite and the old one stops working. If
a friend's connection can't keep up, the room offers to lower the stream for everyone (**Lower to …
Mbps**), or take 720p or 30 fps in Play › Settings › Picture.

**Q: What does my friend see and press in a Play Room?**
Your friend types a name (and the password, if the room has one and they didn't come from your
invite) and waits while you press **Let in**. A **You are Player 2** chip (in the controller's
light-bar colour) shows which player they are, and a note reminds them to press **PS** and pick
**Add User › Play quickly** on the TV. On the PS5's home screen only you, the host, control the menus; in games
their controller plays.

- **Controls.** A controller connected to their device (USB or Bluetooth: press any button), or
  the keyboard (11.0.2): **WASD** moves, the **arrows** are the D-pad, **Enter** ✕,
  **Backspace** ○, **Q** □, **E** △, **Tab** Options. **Esc** stays the browser's and leaves full
  screen. On a phone, tap full screen to get the on-screen controller (the phone turns sideways).
- **Buttons on a phone or tablet** (11.0.4). The buttons over the game start hidden so taps go to
  the game. **Press and hold** the picture (away from the controller) to show them; hold again or
  tap **Hide** to put them away. On a computer, in full screen, they hide after 3 seconds; move
  the mouse, press Esc or the controller's menu button to bring them back.
- **Sound.** The first tap starts the sound (browsers need one; **Tap for sound** says so).
  **Mute** turns the game's sound off for them and is remembered on that device. If a browser
  can't play the sound at all, the page says **No sound in this browser**.
- **Chat and voice** (13.0.0), when the room has them: see "Can we chat and talk in a Play Room?".
- **Leave** is always one tap away, also while it waits or reconnects.

In the PS5Upload app the same happens in **Play › Rooms › Join with a code/link**: paste the
link, type the room code, press **Scan QR** (Android and desktop; the app asks for the camera the
first time), or pick a host under **Playing nearby**. On an iPhone, point the Camera app at the
code: it opens the invite. An invite opened on a phone with the app closed lands straight on the
join screen with your last name filled in: one tap on **Join** (11.0.3).

**Q: What happens in a Play Room when the host stops, or a connection drops?**
- **The host stops Play** (Stop, the banner or the mini player): the app asks first while friends
  are in ("… are playing on this PS5. Stop anyway?", with **Keep playing** and **Stop anyway**).
  Stopped, friends see "The host stopped playing" at once and wait a while for the host to start
  again. Joining a friend's game while your own Play runs, or starting Play while you're in a
  friend's game, also asks first: one stream at a time.
- **The host's phone sleeps or the host closes the app:** friends keep playing, for up to 4 hours
  without the host's device (13.0.0; see "Do friends keep playing if I close the app, or my phone sleeps?").
- **The host's stream ends while the room is open** (13.1.13): PS5Upload doesn't start it again
  by itself. The host sees why (for example, "a player picked your profile on the PS5, and the PS5
  stops Remote Play when that happens") and **Restart with the same settings**: the same console,
  user and picture, and the same room with the same code. Friends see "The host's stream stopped.
  Waiting for the host…" and come back within a minute; later, they join again with the same
  code. **Close room** ends it.
- **The host's stream drops by itself** (Wi-Fi, the console): friends wait for it to come back,
  with a countdown and **Leave**. When the stream restarts, friends keep their controllers and
  nobody picks a user again (13.0.0).
- **A friend's connection drops:** within half a second their controller lets go of every button
  and stick, and their place is kept for a minute. Coming back in time, they are the same player,
  still signed in on the TV, without asking again. After that, **Ask to join again**.
- **The host closes the room or removes a friend:** the friend is told ("… closed the room", "…
  removed you from the room"), and can ask again unless the host also blocked them.

**Q: Can I play on my TV with the console's DualSense, and use the app only to invite friends?**
Yes, with two PS5 users. In your Play Room, switch off **Picture on this device** (11.1.0): the app
keeps the room, and shows no picture, plays no sound and takes no controller on this device. Then
press PS on the console's DualSense and pick a **different user** from the one you paired with
PS5Upload. That user is you on the TV. If there's only one user on the console, add one first.
- **Picking the stream's own user ends the stream for everyone**, friends included. The PS5 does
  this, and the app can't change it.
- **Keep the app open, or running in the background.** Friends' picture comes through the stream.
  It keeps running when the window is hidden, and with the picture off it stays up while friends
  are in or an invite is out, even if the app is closed for a while.
- **Room for 3 friends.** A PS5 takes 4 controllers, and the stream's user holds one. With
  **Friends may get Player 1 (when this device shows no picture)** on, the first friend uses the
  stream's own controller and plays as its user, with no user to pick, and 2 more get a controller
  of their own. With it off, every friend gets their own controller, which leaves room for 2; a
  third sees "No more controllers can be connected" on the TV. People from the public Rooms list
  never get your PS5 user.
- **Some games count the stream's user as a player too**, even though it presses nothing, so a
  two-player game may have no place left for a friend. This setup hasn't been tried with every
  game.

**Q: Can a friend join a Play Room from a TV?**
Yes (12.6.30). The invite's join page works in a TV's browser with nothing but the remote: the
arrows move between buttons, OK presses one, and Back closes what is open, then shows the
buttons, then leaves full screen. On Android TV or Google TV, the Android app's first screen has
**Join a Play Room** ("Got a link or a code from a friend? Play their PS5 on this TV."), and the
game opens in full screen. During the game the remote's arrows and OK play the game. A friend with
their own PS5 or PS4 can join on its TV with PS5Upload Play (see "PS5Upload Play (on a friend's PS5)").

**Q: Can a friend who isn't at my place play together, or use a phone controller?**
A Play Room, yes: the invite link works anywhere (12.1.0). Your friend needs nothing installed; the
link opens in any browser, a phone on mobile data included. Send it, or let them scan the QR code;
then, as at home, they type a name, you press **Let in**, and they pick **Add User › Play quickly** on the TV.
The link takes the shortest way by itself: your Wi-Fi when they're on it, Tailscale when you both
use the Tailscale app, or the internet.

A small server (hub.phantomptr.com) only introduces the two of you. The game's picture, sound and
controls go straight between your computer and your friend's device, never through it, and the
link carries your app's fingerprint, so it can only ever reach you. Most home routers work as they
are; where yours allows it, the app opens a port on it while an invite is open (UPnP / NAT-PMP /
PCP). Some strict
networks (some offices, schools and mobile carriers) can't connect directly, and nothing relays the
game: the room then says **Couldn't connect from their network** with the reason when it can tell
(13.0.8), and Tailscale is the way that always gets through. "A friend can't connect to my room.
What can I do?" has the steps. How smooth it is depends on both connections' upload speed (take 720p if it
stutters). **Settings › App › Play Room** has the hub address, the router port and the other
options; **Invites work: Only on my Wi-Fi** keeps links to your Wi-Fi (and your Tailscale network).

A phone controller and a watch link work from somewhere else too (12.0.0): choose **Internet**
for them. Over the internet a watcher only watches and can't be handed the controller.
We don't support forwarding the engine's port on your router: its pages use plain `http`.

**Q: How do I get my PS5 ready to host a Play Room?**
Set up Remote Play in PS5Upload, and be in front: the PS5 should show your own user, the one your
Remote Play is set up with, when you open the room. That's all; players choose **Add User › Play quickly** on
the PS5 when they join, so you don't need a user per friend. A PS5 takes 4 players at most, and you
are Player 1. **Your room** checks this live and says when someone else is in front.

Tip: if you want a friend's saves kept, make them their own user on the PS5 once (**PS button** ›
your profile picture › **Switch user** › **Add user**, then switch back to yourself) and give it to
them in the room (see the next answer). Do this before you open the room: the PS5 doesn't allow
switching users while Remote Play is on, and extra users are signed out after a PS5 restart.

**Q: Which PS5 user does a player play as?**
**A free user first, else Play quickly.** When a player's turn comes and the PS5 has a free user
signed in (one without a PlayStation account, or a Quick Play guest an earlier player left),
PS5Upload gives it to them at once, with no picker (13.1.13). Their card says "plays as User1
(given automatically)"; you can take it back or give them another user. Your own user and users
with a PlayStation account are never given this way.

Otherwise the PS5 asks "Who's using this controller?" and they choose **Add User › Play quickly**.
On the join page they press the PS button (on a phone, the on-screen PS button); in PS5Upload
Play they hold **OPTIONS + TOUCHPAD** to press PS. Only one player picks at a time; the others
wait a few seconds for their turn.

**Players never pick your profile.** The picker's cursor starts on your profile, and picking it
makes the PS5 stop Remote Play for everyone. So PS5Upload follows the cursor and holds back a ✕
there; the player sees "That's your profile: picking it ends the game for everyone. Move to Add
User › Play quickly, or another user, then press ✕." While they pick, a line at the top of their
screen says the same. If a pick of your profile or of another player's user still happens,
PS5Upload puts their controller back at once so the picker shows again. After 3 such picks in 10
minutes their controller stays off until you give it back. If Remote Play stops anyway, the room
offers **Restart with the same settings** (see "What happens in a Play Room when the host stops,
or a connection drops?").

On a player's card, **Take back controller** leaves them in the room to watch, and **Give
controller back** returns it; **Take back all controllers** is in the room menu. Want a friend's
saves to stay with one user? **Give a PS5 user instead** on their card lets you choose one of the
PS5's users for them.

A Quick Play guest has no PlayStation account, so online-only game modes don't work for them. For
those, give that player a user with an account with **Give a PS5 user instead**. A Quick Play guest
left signed in by an earlier player is given to the next player by itself. The PS5 allows 4 users
signed in at once.

**Q: A friend's controller has its buttons mixed up.**
On the invite page, **Check your controller** lights up what they press (12.0.0), and a
controller the app doesn't know is offered it. **Set up the buttons** has them press each face
button as asked, and it's saved for that controller on that device. 8BitDo controllers work best in X-input mode, and the page
says how to switch.

**Q: Can a friend join over WireGuard (or another VPN) instead?**
Yes (11.0.1). Your friend only needs to reach the computer that plays, on TCP 19113. If their VPN
puts them on your home network, the usual link works. If they reach the computer on its own VPN
address (a WireGuard server on the computer, like `10.8.0.1`), the link for **Invites work:
Anywhere** finds that way by itself; with **Only on my Wi-Fi** (Settings › App › Play Room), the
room lists that address too, and so does the phone controller panel: pick it under "This computer
is on more than one network". Let incoming TCP 19113 through the
computer's firewall on the VPN's network (Windows often counts a WireGuard tunnel as a Public
network and blocks it).

**Q: A link asks "Open in the PS5Upload app?". What should I pick?**
A phone controller link or a watch link opened in a browser asks first (11.0.1); a Play Room
invite has it as a button under **Play here**. **Open in the app** opens the PS5Upload app on that
device (Windows, macOS, Linux, Android or iPhone) through a `ps5upload://` link: an invite opens in
**Play › Rooms › Join with a code/link** ready to join, a controller link makes the device that
computer's controller.
**Continue in browser** plays in the page, no app needed. Tick **Remember my choice on this
device** to skip the question next time. If **Open in the app** does nothing, the app isn't on that
device: press **Continue in browser** (that also forgets a remembered "app"). A remembered
"browser" lasts until you clear that page's site data in the browser.

**Q: What can I share with a friend, and what can't I?**
Open a game's page (or **Share…** on a Collection item) and press **Share**. You can send:

- **The app itself, homebrew only**, in any form: a folder, a dump, a mount image (`.exfat`,
  `.ffpkg`, `.ffpfs`) or a homebrew package.
- **Saves of any game**, homebrew or retail: that's your progress, not the game. Your friend puts
  it into their own save of the game; their trophies and account stay theirs.
- **Screenshots and clips** of that game, which **cheats** you have on, your
  **controls** (button remaps, keyboard and mouse, macros), and **a short note**.

PS5Upload **never shares a retail game**: not as a folder, dump, image or package, and not its
updates or add-ons. It doesn't go by the game's name or ID, which homebrew often borrows: it looks
at how the app was built, from the app's own files, and a game made for the PlayStation Store is
built differently from homebrew. The check runs in the engine, on your side and again on your
friend's, so the app's screens can't skip it. A retail game gets "This is a retail game
(PPSA01234). PS5Upload only shares homebrew." When the app's build can't be read at all (an
archive, an encrypted package, a folder missing its `sce_sys`), it says "PS5Upload can't confirm
this is homebrew, so it can't share it." Sharing games you bought would be piracy, and PS5Upload
is for your own console and homebrew.

You get a link and a QR code. Your friend opens the link (or pastes it in PS5Upload's **Share** screen), sees what you offer and
picks what they want; nothing is sent until you press **Allow**. The files go straight from your
computer to theirs, encrypted (over your Wi-Fi, Tailscale or the internet). PS5Upload's hub only
introduces the two computers and never sees the files. A link stops working after 1 hour, 24
hours or 7 days, as you choose. With **One friend**, it also stops working once you allow the
first person; with **Anyone with the link**, you can allow several friends. You can cancel a
share at any time.

**Q: Can the app wake the PS5 without turning on the TV?**
Yes. The TV comes on because of HDMI-CEC: a PS5 that wakes up tells the TV to turn on and switch
to it. Turn that off on either side:

- **On the PS5:** Settings › System › HDMI › **Enable HDMI Device Link** off (or only **Enable
  One-Touch Play** under it, where your firmware shows it).
- **On the TV:** its CEC setting off (Samsung **Anynet+**, LG **SIMPLINK**, Sony **BRAVIA Sync**,
  Philips **EasyLink**, or simply **HDMI-CEC**).

Wake and Play then bring the console up with the TV left off; Play doesn't need the TV. The other
side of it: picking up the controller won't turn the TV on any more either.

**Q: Play feels delayed. Where does the delay come from?**
Turn on **Stats** (on the picture's bar, or in the **⋯** menu on a phone). Under the Latency line,
`net · queue · decode · screen` shows each stage of a frame, in ms (the median of the last two
seconds):

- **net**: the engine had the frame from the PS5 → this device got it. Near zero in the desktop
  app (the engine is on the same computer); on a phone or in the web UI it's your Wi-Fi.
- **queue**: waiting to be handed to the video decoder.
- **decode**: the device's video decoder.
- **screen**: from decoded to shown by the browser, about one refresh of the screen.

Not counted: the PS5 itself and its leg to the engine (the two share no clock, so it can't be
measured honestly), and your TV or monitor's own delay (use its game mode). A big **net** means
the network: a cable for the PS5 and 5 GHz Wi-Fi help most. A big **decode** means the device is
slow to decode; 720p eases it. **Play › Settings › Low latency** trims the queue and the sound
buffer (see "How much delay does Remote Play have, and what does Low latency do?").

**Q: How do I stream to YouTube or Twitch?**
Start Play, then press **Stream** (the round button with a red dot on the picture's bar). Two
ways, on a computer (the desktop app, or the web UI, where it runs on the engine's computer;
not in the phone apps yet):

- **Go live**: PS5Upload sends the stream to the site itself, no other program needed. Add a
  site (**YouTube**, **Twitch**, **Kick**, **Facebook**, or **Custom** for any `rtmp://`,
  `rtmps://` or `srt://` server) and paste its **stream key**: each site's form says where the
  key is. Keys are kept encrypted on the engine's computer and never shown again (only their
  last four characters). Tick one or more sites and press **Go live**. A **LIVE** badge with the
  time and bitrate shows on the picture; **Stop streaming** ends it. The first time, it asks to
  download a free helper (ffmpeg, 30 to 90 MB depending on the system) that turns the PS5's
  sound into the format the sites take; the picture is sent as the PS5 made it, nothing is
  re-encoded. If the connection drops, it reconnects by itself while you keep playing.
- **OBS**: the stream goes into OBS on the same computer (for your own scenes, overlays, or to
  record). Copy the link from the **OBS** tab, then in OBS: Sources › **+** › **Media Source**,
  untick **Local file**, paste the link into **Input**, set **Input format** to `mpegts`, tick
  **Restart playback when source becomes active**, and set **Network Buffering** to its lowest.
  OBS then streams at the bitrate set in OBS.

Things to know:

- **An older computer.** In the Stream panel, switch off **Picture on this device** (11.1.0): the
  computer sends the stream on without decoding or showing it, with no sound there either. The
  broadcast and its controls carry on, and one click brings the picture back without restarting.
- **Upload speed.** Go live sends the Remote Play video as it is: about 15 Mbps at 1080p unless
  you lower **Bitrate** in Play › Settings › Picture, and each site you stream to at once needs
  that again. Your internet upload has to keep up; the panel says roughly how much is needed.
- **Each site's limits.** Twitch takes H.264 at up to about 6 Mbps, Kick H.264 up to 8 Mbps,
  Facebook H.264 up to about 9 Mbps; YouTube also takes HEVC. When a site needs something
  else, the panel says so and offers to restart Play in H.264 at the right bitrate (the game
  keeps running; the picture comes back in about 15 s, friends in your Play Room stay in, and Play
  keeps those settings until you change them in Settings › Picture). HDR can't be streamed.
- **YouTube** turns live streaming on for a channel the first time you ask, which can take up to
  24 hours. To try it privately, set the stream to Unlisted or Private in YouTube Studio.
- **Twitch**: **Test without going public** (on by default when you add Twitch) sends a
  bandwidth test that nobody sees. Turn it off to go live for real.
- **Playing on the console while you stream**: a controller connected to the PS5 ends the Remote
  Play stream, and the broadcast with it. Start Play as a second PS5 user and play on the console
  as your main one: see "Can I play on the PS5 itself while Play (Remote Play) runs?".
- **A refused key**: "refused the stream" almost always means the key is wrong or was reset
  on the site: copy it again.
- **Docker image**: it can't run the ffmpeg download (the image has no system libraries), and the
  panel says so. Mount a static ffmpeg into the container and point `PS5UPLOAD_FFMPEG` at it, with
  `SSL_CERT_FILE` at a certificate bundle for `rtmps://` sites.
- **Certificate errors**: if the site's certificate can't be checked, set `SSL_CERT_FILE` to this
  computer's certificate bundle.

---

## Getting started

**Q: Do I need the helper?**
Yes. The PS5 has to be running `ps5upload.elf` before the app can do anything beyond the
Connection page. The app walks you through sending it on first run.

**Q: How do I add a PS5?**
Open **Connection** (its page lists your PS5s as cards) and press **Add a PS5**. Three ways, in
one sheet:

- **Scan** looks on your home network, then on your Tailscale network. A PS5 found both ways is
  one row, with both badges. One already on your list says **On your list · Open**.
- **An invite** from a device that already uses the PS5: scan its code with this device's camera,
  or paste its `ps5upload://console?…` link (see the next question).
- **Or type its address**: the IP from the PS5's **Settings → Network → View Connection Status**,
  or its `100.x` Tailscale address.

Each PS5 then has a card: whether it's online and how this device reaches it (home network or
Tailscale), its helper and firmware, **Ways to reach it**, **Devices allowed to use it**, and,
until it is ready, **Finish setting up**.

**Q: How do I send the helper?**
On the PS5's card in **Connection**, **Finish setting up** shows **Check**, then **Send helper**.
The app waits up to 20 seconds for the payload to come up, then unlocks the rest of the app.
Once it runs, **Resend helper** (or **Replace helper** when it is older than the app) stays on
the card.

**Q: How long until a PS5 shows as connected?**
About a second when its helper is running. Right after the app opens, a card says **Checking…**
until the PS5 answers. A PS5 that was connected stays connected through a slow answer (a long
scan or a busy upload keeps the helper busy); it shows **Not reachable** only after three checks
in a row get no answer, a few seconds apart. A PS5 in rest mode says **In rest mode**, with
**Wake** where this device can wake it. After you press Wake, or the network comes back, the app
checks more often for a while. If it keeps saying Not reachable, check that the PS5 is on and
on the same network, then use **Check** on its card. A bug report includes how the last checks
went.

**Q: Can the app load everything by itself after the console starts?**
Yes, on the desktop. **Quick bring-up** (in the selected PS5's **Finish setting up** steps, on
the Connection page) runs your bring-up playlist,
sends the helper and runs your auto-loader playlist in one click, once your playlists are set.
Its **Bring up automatically** switch (also in **Settings → Connecting**) does that with no
clicks: when a saved PS5's loader (elfldr, port 9021) is up and the helper isn't running, the
app waits about 90 seconds so the console's own autoloader can finish, then brings it up. Once
each time the console starts; after rest mode only the helper is sent again, if it stopped. Off by default.

**Q: How do I send a different payload (kstuff, kernel patches,
plugin scripts, etc)?**
Open **Payloads → Send payload** (a PS5's setup steps in Connection have an **Open Send
payload** button that goes there; Connection itself only sends the PS5Upload helper), click
**Choose**, pick any `.elf`,
`.bin`, `.js`, `.lua`, or `.jar` file, set the port to whatever your
loader listens on (the screen has a built-in cheat sheet — `.elf` →
9021, `.js` → 50000, `.lua` → 9026, `.jar` → 9025 for BD-JB / BDJ),
and click **Send**. The app probes
the file, shows you whether it looks like a ps5upload payload or
something else, and records the send in a history panel so you
can replay it without re-picking the file.

**Q: How do I keep my payloads up to date?**
For a payload from a project you added as your own payload source, its card says **New version
available** and **Update** downloads it (see *How do I add my own payload source?*). The built-in
catalogue's payloads aren't downloaded by the app: get a newer release from the payload's project
page and send the file from **Payloads → Send payload**. **Payloads › Catalog › Payload updates** still tells you
when one is out: **Check for payload updates** compares each payload saved in the app (copies
earlier versions of the app downloaded) with its latest release, and links to the release page.
A copy an earlier update replaced is kept: **Roll back** puts it back.

If you use itsPLK's Payload Manager on the PS5, tick **Keep in Payload Manager** (and **Payload
Manager loads it at boot** if you want it at boot) on a payload, and **Sync with Payload Manager**
copies the ones you keep into it when they change and adds the marked ones to its boot list.
Nothing else in its list is changed. Payload Manager has to be running on the PS5 for this.

**Q: How do I add my own payload source (a custom GitHub or Gitea repo)?**
In **Payloads › Catalog**, under **Your payload sources**, press **Add a payload source** and paste
the project's address: `https://github.com/owner/project`, or a Gitea or Forgejo project
(`https://your-server/owner/project`; a server on your home network and its own port is fine).
Only https addresses work, without a user name or password in them. **Show its files** lists the
`.elf` and `.bin` files of the project's newest release: pick the payload once and press **Add
source**. PS5Upload will download and send whatever that project publishes under that name, so
only add projects you trust.

Newer releases are matched by name: the same name apart from its version numbers. If you picked
`kstuff-v1.6.0.elf`, a later `kstuff-v1.7.elf` is the update; a name like `ftpsrv-ps5.elf` (no
version in it) has to stay exactly the same. The card shows the rule it uses. If the project
renames the file, use **Change file**.

Each source gets a card. Nothing happens on its own: the app looks for new releases when you open
Payloads or press **Check** (at most every ten minutes otherwise; GitHub allows 60 checks an hour,
and when it says to wait, the card says until when). **Download** (or **Update**, when the card
says *New version available*) saves the file in the app's payload folder, checked against the
size the release gives and against its checksum file when it has one. The card then shows the
file's name, release, size and SHA-256, and **Send to PS5** asks once more, naming them, before
it sends. **Remove source** deletes the source and its downloaded file. The built-in catalogue
stays a list of project pages: PS5Upload never downloads those for you, so for them download the
file yourself and send it from **Payloads → Send payload**.

Repos you added before 12.6.0 come back as sources: press **Pick the file** on their card once.

**Q: The Send button says "Waiting for the helper to start…" for a long time.**
That is the normal probe window, up to 20 seconds. If it times out, the helper likely crashed on
load; send it again.

**Q: Can I use a helper that is already running (loaded by another tool)?**
Yes. Open **Connection** while it is up and the app skips the send step and connects. If the
helper is older than this app, a banner says so: its **Send helper** sends this app's helper
right there and waits until the new version answers.

**Q: How do I invite another phone or computer to my PS5?**
On a device that already uses the PS5, open **Connection** and press **Invite a device** on the
PS5's card. It shows a code and a `ps5upload://console?…` link. On the new device, open
**Connection › Add a PS5** and scan the code with its camera, or paste the link; the PS5 shows in
the list with an **Invite** badge, and **Add** puts it on that device.

The link only says where the PS5 is (its home and Tailscale addresses) and which PS5 it is. It
lets nobody in by itself: the PS5 lets the new device in the way it lets in any device. If the
address in an invite answers as a different PS5, Add says so and adds nothing.

**Q: How do I approve a new device, and what happens when approval is off?**
**Ask before a new device can connect** is a switch in the invite sheet and under **Devices
allowed to use it** on the PS5's card.

- **On:** a new device waits until someone allows it. "*Pixel* wants to use *Living room PS5*"
  shows with **Allow** and **Decline** on every device that already uses the PS5 (over any
  screen, and on the PS5's card in Connection), and on the PS5's own page (Home, and Settings ›
  Devices). The new device's pairing window waits and gets in by itself once allowed. An ask runs
  out after 10 minutes. A device can't allow itself from the PS5's page.
- **Off (the default):** any device that reaches the helper gets in without asking: any device on
  your home network, and over Tailscale the devices on the PS5's Tailscale list. Turn it on if
  other people use your network.

Devices already on the list keep working either way.

**Q: Who may use my PS5, and how do I take a device off?**
Open **Devices allowed to use it** on the PS5's card (or **Connection › Devices**, or Settings ›
Devices on the PS5's own page). Each device shows how it got in: on the home network, over
Tailscale, invited and approved, or paired with a code (or sent the helper). **Revoke** takes it
off the list; with approval on it has to be allowed again, with it off it can come back on the
home network. **Block** keeps it out until you unblock it.

**Q: Can multiple computers connect to the same PS5 at the same time?**
Yes: computers, phones and Docker, up to 16 at once, with no pairing code. **Devices**
lists them and what each is doing; installs take turns, and an upload into a folder another
device is writing into says so. See "Several devices and Mesh Drive".

**Q: What is the pairing code, and which ports does ps5upload use?**
Outgoing from this computer to the PS5, two ports: **9120** (the helper, AVA1) and **9021** (the
ELF loader). Stream & install also needs the PS5 to connect **in** to this computer on **19113**
(the engine); on Windows allow ps5upload on both Private and Public networks, since a cable
straight to the console is a Public network.

| Port | On | Used for |
|---|---|---|
| 9120 TCP | PS5 | The helper: uploads, files, management (encrypted) |
| 9021 TCP | PS5 | ELF loader: sending the helper |
| 9115 TCP | PS5 | The installer the helper starts |
| 8084 TCP | PS5 | Payload Manager, when there is no ELF loader |
| 9180 TCP | PS5 | PS5Upload Minion, the page the helper serves to the PS5's browser (and to your phone or PC once you allow other devices) |
| 19113 TCP | this computer | The engine: the PS5 fetches packages from it during Stream & install |
| 9295–9304 TCP/UDP | PS5 | Remote Play: pairing, wake and streaming |

To see every port in use on your PS5, and which payload usually sits on it, open **Payloads →
Running**.

The AVA1 connection on 9120 is encrypted, and the console remembers each device the first time it
connects. The installer the helper starts (9115) is not encrypted; it refuses devices you blocked, and
with **Ask before a new device can connect** on, devices you haven't allowed. The ELF loader (9021)
isn't part of PS5Upload: it is not encrypted and checks nobody.
With **Ask before a new device can connect** on (on the PS5's card, or **Connection → Devices**),
a new device waits for an Allow, or types the 6-digit code the TV shows. If a different PS5
answers at an address you reuse, forget the old one and connect again.

**Q: The web UI says it isn't paired, and no code shows on the console.**
This only happens when **Ask before a new device can connect** is on, or the device is blocked
(Devices). With approval on, the PS5 lists it as asking: press **Allow** on a device that already
uses the PS5 (the prompt shows there, and on the PS5's card in Connection) or on the PS5's own
page (Settings › Devices). Or press **Send helper** in the web UI: the helper it sends lets it in.

**Q: I updated and the app says the helper is old.**
Press **Send helper** in the banner that says the helper is older (or **Replace helper** on the
PS5's card in Connection)
and the app replaces it, waiting until the new version
answers. If the old helper will not exit, restart the
console and try again.

**Q: Why is there no Engine URL in the Android or iPhone app?**
The phone apps always use the engine built into the app, so the setting isn't there. To use a
self-hosted engine from a phone, open its web UI in the phone's browser, at
`http://<server>:19113`. An Engine URL saved by an older version is ignored.

**Q: How do I cap the upload speed?**
Set `PS5UPLOAD_BANDWIDTH_MBPS` (megabytes per second) before starting the app or engine. Unset or
zero means no cap. The pre-6.0 name of this variable still works as an alias.

**Q: Can I run the engine on a different machine (self-hosted)?**
Yes. Run it on a server or NAS and point the desktop app at it in **Settings → Engine URL**. For a
step-by-step guide that ends with the app open on a phone, see "How do I use PS5Upload from my phone
or another computer?" below. Images:
`ghcr.io/phantomptr/ps5upload-engine` (engine only) and `ghcr.io/phantomptr/ps5upload-engine-webui`
(full web UI). Every release tag pushes `:<version>`; `:latest` and `:<major.minor>` (for example
`:7.1`) move only when a pre-release is promoted to a release, so `:latest` never points at a
pre-release.

- The API has **no password**. Set `PS5UPLOAD_ALLOW_IP` to the IPs or ranges allowed to use it
  (`192.168.1.0/24`); anything else gets a `403` naming the refused address. Trusted LAN only,
  never the internet.
- With `PS5UPLOAD_ALLOW_IP` set, the engine does not fetch links that lead to its own machine or
  to link-local addresses. A server on your LAN still works. `PS5UPLOAD_ALLOW_LOCAL_LINKS=1` turns
  this off.
- Start from [`engine/compose.yaml`](engine/compose.yaml) (set `PS5_ADDR`, `PS5UPLOAD_ALLOW_IP`
  and your package folder). It uses **host networking**: a stream install makes the PS5 download
  the package *from the engine*, and on Docker's bridge network the engine offers an address the
  PS5 cannot reach. Docker Desktop (macOS/Windows) has no host networking: publish port 19113 and
  set `PS5UPLOAD_PKG_HOST_IP` to the computer's LAN IP.
- **Map `/data` to a folder on the host** (on Unraid: `/mnt/user/appdata/ps5upload`). It holds
  the engine's pairing key as well as saved servers, install history and the artwork cache.
  Without it, recreating the container (an Unraid update or edit does) makes a new key the PS5
  has never seen, and it stops accepting the web UI.
- With a remote engine the app's file pickers browse the **engine's** disk.

**Q: After restarting or updating the Docker container, the web UI says "This PS5 is not accepting new pairings".**
The container lost its key: `/data` was not mapped to a host folder (see above), so it came back
as a new device. With an 8.0.0 helper a new device simply connects, unless approval is turned on
in Devices. Map `/data` to a host folder first so it stops happening, then press **Send helper**
in the web UI (the helper it sends lets it in), or press **Allow** for it in the desktop app (the
prompt, or the PS5's card in **Connection**). If Send helper says it can't reach the loader (port 9021),
start the standard elfldr on the PS5 first.

**Q: Can Docker keep PS5Upload's settings outside `/data`?**
Yes. Mount a place for them and say so: `-e PS5UPLOAD_DATA_DIR=/config -v ps5upload-config:/config`.
To bring the settings you have along, stop the container and copy what is **inside** `.ps5upload`
in your `/data` folder into that place first (copy hidden files too). Downloads and game packages
stay in `/data`.

**Q: Docker or a NAS says "Permission denied" when I save or upload.**
The image runs as UID:GID 65532 and keeps its state in `/data`. If you bind-mount a folder someone
else owns, the engine names the folder, its own UID:GID and the folder's owner. Either set `user:`
in the compose file to the folder's owner (`ls -ln` shows the numbers), or run
`chown -R 65532:65532 <host folder>`. `PS5UPLOAD_DATA_DIR` does not fix this.

**Q: How do I run PS5Upload on a NAS (fnOS, Synology, QNAP, Unraid, ZSpace, UGREEN)?**
With Docker and a compose file. Any NAS that runs Docker containers for its own processor type
(64-bit Intel, AMD or ARM) should do.

**1. The compose file.** Make a folder on the NAS, and in it a file named `compose.yaml`:

```yaml
services:
  ps5upload:
    image: ghcr.io/phantomptr/ps5upload-engine-webui:latest
    container_name: ps5upload
    restart: unless-stopped
    network_mode: host
    # user: "1000:1000"                    # optional, see step 2
    environment:
      PS5UPLOAD_ALLOW_IP: "192.168.1.0/24" # your home network
      PS5UPLOAD_BROWSE_ROOTS: "/pkgs"
    volumes:
      - ps5upload-data:/data
      - ./ps5:/pkgs:ro                     # your packages and game folders

volumes:
  ps5upload-data:
```

Change `192.168.1.0/24` to your own network: if the NAS is `192.168.31.5`, write
`192.168.31.0/24`. Then create a project from this file in your NAS's Docker app (on QNAP:
**Container Station → Applications → Create**), or run `docker compose up -d` in the folder over
SSH.

**2. Folder permissions.** PS5Upload must be able to read the folder with your packages and to
write to `/data`, where it keeps the key it pairs with.
- Without a `user:` line it runs as user 65532. The `ps5upload-data` volume above fits that, and
  your package folder must be readable for everyone.
- Or set `user:` to the owner of your package folder: `ls -ln` in that folder shows both numbers.
  Decide before the first start. If you change it later, `/data` still belongs to the old user:
  the page then says that PS5Upload can't write to its data folder, and pairing fails. Run this
  once, with your own two numbers, and restart the container:

```sh
docker run --rm --user 0 --volumes-from ps5upload alpine chown -R 1000:1000 /data/.ps5upload
```

**3. Open the page.** In a browser on the same network: `http://<the NAS's address>:19113/`. Add
your PS5 under **Connection** and press **Send helper**.

**4. Update.** In the folder with the compose file, run `docker compose pull && docker compose up -d`,
or let your NAS's Docker app pull the newest image and create the container again. The volume
keeps your settings. Then press **Send helper** again, so the PS5 gets the new helper too.

**There is no password.** Whoever can open the page can install, delete and read files on your
PS5. Keep it on your home network: no port forwarding on the router, and no public address through
the NAS maker's remote access.

**Q: 如何在 NAS（飞牛 fnOS、群晖、威联通、Unraid、极空间、绿联）上运行 PS5Upload？**
用 Docker 和一个 compose 文件。只要 NAS 能运行 Docker 容器（64 位 Intel、AMD 或 ARM 处理器），一般都可以。

**1. compose 文件。** 在 NAS 上新建一个文件夹，在里面创建 `compose.yaml`：

```yaml
services:
  ps5upload:
    image: ghcr.io/phantomptr/ps5upload-engine-webui:latest
    container_name: ps5upload
    restart: unless-stopped
    network_mode: host
    # user: "1000:1000"                    # 可选，见第 2 步
    environment:
      PS5UPLOAD_ALLOW_IP: "192.168.1.0/24" # 你的家庭网络
      PS5UPLOAD_BROWSE_ROOTS: "/pkgs"
    volumes:
      - ps5upload-data:/data
      - ./ps5:/pkgs:ro                     # 存放安装包和游戏的文件夹

volumes:
  ps5upload-data:
```

把 `192.168.1.0/24` 改成你自己的网段：如果 NAS 的地址是 `192.168.31.5`，就写 `192.168.31.0/24`。
然后在 NAS 的 Docker 应用里用这个文件创建项目（威联通：**Container Station → Applications → Create**），
或者通过 SSH 在该文件夹中运行 `docker compose up -d`。

**2. 文件夹权限。** PS5Upload 需要能读取存放安装包的文件夹，并能写入 `/data`，配对用的密钥就保存在那里。
- 不写 `user:` 时，它以用户 65532 运行。上面的 `ps5upload-data` 卷可以直接使用，但安装包文件夹必须允许所有用户读取。
- 也可以把 `user:` 设为安装包文件夹的所有者：在该文件夹中运行 `ls -ln` 可以看到这两个数字。请在第一次启动之前决定。
  如果以后再改，`/data` 仍属于原来的用户：页面会提示 PS5Upload 无法写入数据文件夹，配对也会失败。
  这时运行一次下面的命令（换成你自己的两个数字），然后重启容器：

```sh
docker run --rm --user 0 --volumes-from ps5upload alpine chown -R 1000:1000 /data/.ps5upload
```

**3. 打开页面。** 在同一网络的浏览器中打开 `http://<NAS 的地址>:19113/`。在**连接**页面添加 PS5，然后点击**发送助手**。

**4. 更新。** 在 compose 文件所在的文件夹运行 `docker compose pull && docker compose up -d`，
或者在 NAS 的 Docker 应用里拉取最新镜像并重新创建容器。设置保存在卷里，不会丢失。
更新后请再发送一次助手，这样 PS5 上的助手也会更新。

**没有密码。** 能打开这个页面的人，都可以在你的 PS5 上安装、删除和读取文件。请只在家庭网络中使用：
不要在路由器上做端口转发，也不要通过 NAS 厂商的远程访问功能把它公开到互联网。

**Q: Docker says "Read-only file system" (os error 30) when I make a package or image.**
The package is written into the Output folder, or next to the source when that is chosen, and
that folder is mounted into the container read-only. Folder permissions on the host don't change
this: a read-only mount (`:ro` in the compose file, or Access Mode **Read Only** on Unraid) can't
be written by anyone in the container. The error names the exact file. Either mount that folder
read-write (drop `:ro`, or set it to Read/Write), or leave the game folders read-only and choose
an Output folder the container can write, such as `/data/Downloads/fpkgs` (the default) or another
folder you mount read-write. Reading the source never needs write access.

**Q: I added consoles in the web UI on one computer. Why doesn't another computer see them?**
Since 7.4.2 it does: the web UI keeps your consoles (names, addresses, order, notes and Wake
keys) in the container's `/data`, so every browser that opens it sees the same list, and a change
made in one shows up in the others within about 30 seconds (at once when you switch back to that
tab). The first browser to open 7.4.2 hands over the consoles it had saved. What stays in each
browser: which console is selected, theme, language and text size. The sidebar's pins, hidden items
and folded sections are shared too. Before 7.4.2 the list lived in each browser only. Anyone who can open the web UI can see the Wake keys, so keep
`PS5UPLOAD_ALLOW_IP` to your own devices.

**Q: How do automatic save backups work, and how do I restore one?**
Save Data → Automatic backups: choose a folder, how often to back up (**Back up every**, from 5
minutes to a day; 10 minutes unless you change it) and how many versions to keep, then turn it on.
Each round the engine copies each console's saves that changed since their last backup (a save
written in the last few minutes waits for the next round); the next round starts that long after
the last one ends. While one runs, the activity indicator shows how far it is, whoever started it;
click it to open **Backup progress**. In the desktop app this runs while the
app runs; in Docker it runs all the time, with no browser open. Use a folder the container keeps,
such as `/data/save-backups`, or a NAS share you mount into the container. To restore, close the
game, then in Save Data press **Restore…** on the game's save (or open its page in PS5Upload and
go to Saves) and press Restore on the version you want. The save on the PS5 is backed up first,
so you can go back. A backup holds every part of the game's save, and a restore puts them all
back. **Restore to another user…** puts a backup into another account's save of the game on the
same PS5 instead (that account must have a save of the game; its current save is backed up
first).

**Q: Restoring saves after a factory reset**
When you first connect after a reset, the app says **A different PS5 answered at this address**: the
PS5 has a new key. Press **Forget the old one and pair this one**.

After a reset you sign in as a new user with a new account, so your old backups belong to a user
the PS5 no longer has. Before restoring, sign in on the PS5, start any PS5 game once and save, then
close it. Plug in the USB drive with your backups, open **Save Data** and press **Restore from a
USB backup…**. Every backup on the drive is listed, by game and date; yours show as **From another
account** with the name you had. Press **Restore to…** on the one you want and pick your user. The
save is made yours (your user and account are written into it), even for a game you haven't
played since the reset. If you already have a save of that game, you are asked first, and it is
backed up before it is replaced. The backup on the drive is never changed or deleted. Close the
game before you restore. Backups in a folder on your computer or on a server are listed under the
game's save once you have one, and **Restore to another user…** works the same way there.

The saves of ProsperoEden, the Switch emulator (PPSA99008, or PPSA99016 for "ProsperoEden
(Mirror)" on ProsperoStore), are backed up too, locally and to a server, and "after a game
closes" means after ProsperoEden closes. Each game's save of each
profile is its own backup, in a folder named after the game's 16-character title ID. They are
listed under Saves, in "Switch games (ProsperoEden)": each game by its title ID (no names are
known), per profile ("Console" is the console's own save), with Back up now and its backups. To
put one back, close ProsperoEden and press Restore on the version you want; the save there now is
backed up first. A restore is refused while ProsperoEden runs.

EglantinePS5 (PPSA98515) is included too. Its saves stay in
`/data/eglantineps5/user/nand/user/save/0000000000000000/<profile>/<title ID>/`,
regardless of where its games are kept. Each profile and game's folder is backed up by the same
local, console-drive and server passes, including after EglantinePS5 closes. Save Data lists them
in their own “Switch / Switch 2 games (EglantinePS5)” group. A restore waits for EglantinePS5 to close and
backs up the save there first. Its backups have their own profile numbers, so
copies of the same game and profile in ProsperoEden stay separate, including retention. The
profile label still shows the emulator's profile, and older ProsperoEden backup names stay valid.


The saves of the PS2 emulators Crux2 (PPSA99249) and PS5SX2 (PPSA99203) are backed up the same
way, after the emulator closes: its memory cards folder and its saved states folder, each as one
save under the emulator's own title ID (user 0 the cards, user 1 the saved states). Crux2 keeps
them in `memcards` and `sstates` of `/data/crux2` when you made that folder, of `crux2-data` at
the top of a USB drive, or of Crux2's own folder; PS5SX2 in `/data/PCSX2/memcards` and
`/data/PCSX2/savestates` when those folders are there, else loose in `/data/PCSX2` (as installed
from the Prospero Store), where only its `.ps2` and `.p2s` files are taken, never its BIOS, games
or caches. The backups are in the backup folder under the emulator's title ID. **Saves** lists
them under **PS2 emulators (Crux2, PS5SX2)**, each emulator's cards and saved states with their
backups, **Back up now** and **Restore**. A restore puts back all the emulator's cards, or all its
saved states, and is refused while the emulator runs. A restore into `/data/PCSX2` itself is
refused if the backup holds anything other than that save's own files, so it never overwrites the
emulator's BIOS, games or settings.

The PS1 emulator PSSwanStation (PPSA99248) is backed up the same way: its memory cards
(`data/saves`, with the copies of each card it keeps in `data/saves/backups`) as user 0 and its
saved states (`data/states`) as user 1, under its own title ID. They are in the folder its files
are kept in: its own folder, wherever it is installed, or `/data/psswanstation` or
`PSSwanStation` at the top of a USB drive when "Where my files are kept" says so. **Saves** lists
them under **PS1 emulator (PSSwanStation)**, with the same **Back up now** and **Restore**.

**Q: How does save sync between two PS5s work?**
It keeps a user's saves the same on two PS5s (13.0.0). In **Saves › Backup and sync settings ›
Save sync**, press **Keep in step with another PS5** and pick the user on this PS5, the other PS5
and the user there. Each pair keeps one user's saves in step and says whose (to sync another user's
too, use **Add another**). Every save of that user then shows where it stands on its own row in the
list: click that label to open what you can do, such as send it, pick the side to keep, or turn on
**Keep this game's save in step**. After you close the game on one PS5, its save is copied to the
other, as long as the game isn't running there and that save hasn't changed since the last sync.
Saves that are only on the other PS5 are listed under **Only on …**, and the **Save sync** filter
shows only the saves in one state, such as those that need you.

- **Both changed?** Both are backed up and you pick which to keep (**Conflict: choose**); nothing is
  overwritten without asking. The save that gets replaced is always backed up first.
- **Off or resting:** that PS5 gets the save when it's back. It's woken only if you turn on **Wake a
  resting PS5 to take a waiting save** (needs the PS5 paired for Remote Play).
- Each game shows **In step**, **Waiting**, **Conflict** or **Can't sync** (with the reason), and has
  **Sync now**.
- **The other user has no save of the game yet:** **Copy to … (… has no save yet)** copies it there
  once and makes it theirs; nothing there is replaced. After that it's kept in step like the others.
  It keeps a copy in your save backups, so choose a backup folder or server in Automatic backups
  first. When it can't (the helper there is too old, or that user has never saved a PS5 game on
  that console), it says what to do.
- **PS4 saves** can't be kept in step: they only go back to the same user on the same PS5.

The PS5's own page (Minion › Saves) lists the games kept in step for that user and where each one
stands; changes are made in the app.

**Q: How do I make room for a big game?**
Open Clean Up and press Make room, or follow "Plan space" when an install says there isn't enough
room. Enter the size and pick the drive. The plan only suggests safe steps: removing leftovers,
moving games to another PS5 drive, and uninstalling games your Collection on this computer has a
copy of. It never deletes a game you have no copy of and never moves games to the computer.
"Last played" is when the app saw the game running, so a game played while the app was closed
shows unknown.

**Q: My uploads to the PS5 are slow. How do I find out why?**
Open Health Check and press Diagnose under "Diagnose slow transfers". It checks how the PS5 and this
computer are connected (cable, Wi-Fi or VPN), the cable speed, whether replies slow down while
sending and the packet size, and runs a speed test unless one ran in the last 10 minutes. The most
common causes are the PS5 on Wi-Fi (about 30 MiB/s; a cable gets about 105) and a cable or switch
port that connected at 100 Mb/s (about 11 MiB/s). In Docker, the checks of this computer's
connection only see the container, and the result says so.

**Q: Can I send a package or link to my PS5 from another app on my phone?**
Yes, on Android. Use Share in your browser, Files app or download manager and pick PS5Upload. A
link opens in Install from a link, where you choose how it is fetched and start it. A .pkg in your
phone's storage installs from where it is, with no copy. A file only the sharing app can read (for
example from Google Drive or Telegram) is copied into PS5Upload first, up to 2 GB; for anything
bigger, download it to the phone first and share it from the Files app. The iPhone app can't offer
this.

**Q: Can I double-click a .pkg to install it with PS5Upload?**
On Windows and Linux, yes, once the app is installed. On macOS, .pkg also means a Mac installer, so
PS5Upload doesn't take it over: right-click the file and choose Open With → PS5Upload. Either way
the app shows the file and asks "Send to <console>?" before it installs.

**Q: Can I use ps5upload from a web browser (no desktop app)?**
Yes. The `webui` image (above) serves the full app over HTTP; open `http://<host>:19113` from an
allowed IP. Same security rules: no password, trusted LAN only. "How do I use PS5Upload from my
phone or another computer?" below walks through it from start to finish.

- **Upload works**, but the file picker browses the **engine's** disk, not your browser machine's.
  Mount your games into the container (`-v /host/games:/pkgs:ro`) and set
  `PS5UPLOAD_BROWSE_ROOTS=/pkgs` (comma-separated for several) so the picker opens there.
  In **Upload & Install**, **From this device…** stages files from your browser machine on the
  engine, then opens the normal review before sending to the PS5. Keep the tab open until
  staging finishes. This needs free space on the engine, in its data folder (`/data` in the Docker
  image; `PS5UPLOAD_STAGING_DIR` puts it elsewhere); temporary uploads expire after seven days. A
  package staged this way offers **Stream & install** on its card like any other.
- The running upload keeps going when you close the tab; reopening shows it. What comes after it
  runs in the page: the next item in the queue, the install, the register and rest after upload
  wait until a tab is open. Only one tab runs the queue.
- **Payloads → Send payload** accepts an ELF from your browser machine and forwards it through
  the engine to the selected console's loader (9021 by default). Sending bytes does not confirm
  execution. The other payload formats still use the native app.
- Archives: a `.zip`, `.7z`, `.rar`, tar or `.zst` on the engine's disk uploads like on desktop. An archive on
  the device your browser runs on can't be read as an archive; unpack it first.
- Hidden in the browser: saving a save backup or downloading files to your computer, and attaching
  files to a bug report. Right-click **Copy to the server…** in **Files** saves to the engine's disk,
  not to the computer in front of you. Everything that works on the PS5 itself is the same as on desktop.
- `PS5UPLOAD_BASE_URL` hosts the app below a path (`/ps5/`) with the published image: see
  [REVERSE_PROXY.md](REVERSE_PROXY.md).

**Q: The web UI runs behind my reverse proxy. What should I set?**
Turn on **HTTP/2**. In nginx that is one line in the `server` block, next to `listen 443 ssl;`:

```nginx
http2 on;
```

(nginx 1.25.1 and newer; older ones take `listen 443 ssl http2;`.) Without it a browser opens only
about six connections to the server at once, and slow answers, such as those about a PS5 that is
switched off, make the rest of the page wait. Until 14.0.17 that could even look like a dead
engine: the page said that it can't reach it while it was fine. Play, the phone controller and
Play Together also need the WebSocket lines: [REVERSE_PROXY.md](REVERSE_PROXY.md) has a whole
example.

**Q: Does the engine need the internet?**
No. Uploads, installs, saves, files and everything else between PS5Upload and your PS5 work without
it, so you can keep a Docker container off the internet. What comes from the internet is missing
then: names and covers of games that neither your PS5 nor the app knows yet, the cheat lists,
payload downloads, and the check for a new version. Names and covers that are already known still
show.

When a site can't be reached, the engine leaves it alone for one minute, then two, then five, so
nothing waits for it. Once the internet is back, missing names and covers come by themselves within
about five minutes. To ask right away, press **Refresh** in **Save Data**, **Scan** in the
**Collection**, or search again in **Cheats**.

**Q: How do I use PS5Upload from my phone or another computer?**
Run PS5Upload on one machine, for example a Mac tucked away next to the router, and use the whole
app from a browser anywhere on your home network, including Safari on an iPhone or iPad. This
uses the web UI Docker image, not the desktop app.

**Why not the desktop app?** Its engine only takes orders from its own window: a request from any
other device is refused, and it has no web version of the app to give a browser. The Docker image
`ghcr.io/phantomptr/ps5upload-engine-webui` is the same engine with the full app built in.

**1. Install Docker.** On a Mac, install [Docker Desktop](https://www.docker.com/products/docker-desktop/)
and start it. On Linux, a NAS or a mini PC, any recent Docker with Compose works.

**2. Write the compose file.** Make a folder (for example `~/ps5upload`), and in it a file
named `compose.yaml`. On **Linux**, copy [`engine/compose.yaml`](engine/compose.yaml) as it is and
edit the three values marked `EDIT`. On a **Mac or Windows PC**, Docker Desktop has no host
networking, so publish the engine's port instead and tell the engine the computer's own address:

```yaml
services:
  ps5upload:
    image: ghcr.io/phantomptr/ps5upload-engine-webui:latest
    container_name: ps5upload
    restart: unless-stopped
    ports:
      - "19113:19113"
    environment:
      PS5_ADDR: "192.168.1.50"            # your PS5's IP
      PS5UPLOAD_PKG_HOST_IP: "192.168.1.10" # this computer's IP (step 3)
      PS5UPLOAD_ALLOW_IP: "192.168.1.0/24"  # who may use it (step 5)
      PS5UPLOAD_BROWSE_ROOTS: "/pkgs"
    volumes:
      - ps5upload-data:/data
      - /Users/you/PS5:/pkgs:ro             # your packages and game folders

volumes:
  ps5upload-data:
```

- Keep port **19113** the same on both sides (`"19113:19113"`). The PS5 downloads packages from
  that port during Stream & install, and the engine tells it to use 19113. If you publish another
  port (`"8080:19113"`), set `PS5UPLOAD_PKG_HOST_PORT` to it (`"8080"`).
- `PS5UPLOAD_PKG_HOST_IP` is the address the PS5 is told to download from. Without it, a stream
  install hands the PS5 an address inside Docker that it cannot reach.
- `/pkgs` is what the web UI's file picker shows: change `/Users/you/PS5` to the folder that holds
  your `.pkg` files and games. The picker browses this computer, not your phone. To send a package
  that is on the phone itself, use **Upload & Install → From this device…**, then **Stream &
  install** on its card.
- `ps5upload-data` holds the engine's pairing key and saved settings. Don't delete it, or the PS5
  sees a new device and you pair again.
- Quit the PS5Upload desktop app on this computer first: it also uses port 19113.

**3. Find the computer's IP address.** On a Mac: **System Settings → Wi-Fi** (or **Network →
Ethernet**) → **Details** → **TCP/IP**, or run `ipconfig getifaddr en0` in Terminal. Put it in
`PS5UPLOAD_PKG_HOST_IP`. Give the computer and the PS5 fixed addresses in your router if you can,
so they don't change.

**4. Start it.** In that folder run `docker compose up -d`. To update it later, run
`docker compose pull && docker compose up -d`, then
`docker image prune -af --filter label=org.opencontainers.image.source=https://github.com/phantomptr/ps5upload`.
A pull keeps the replaced image (about 170 MB each release); the last command deletes the
ps5upload images no container uses, and nothing else.

**5. Open it on your phone.** On the same Wi-Fi, open `http://<computer's IP>:19113/` in Safari
(or any browser), for example `http://192.168.1.10:19113/`. On an iPhone, tap **Share → Add to
Home Screen** to get an app icon. If the page says **"loopback only: this engine refused"**
followed by an address, the engine saw your phone as that address. Add it to `PS5UPLOAD_ALLOW_IP`
(comma-separated, for example `"192.168.1.0/24,192.168.65.1"`) and run `docker compose up -d`
again. Docker Desktop often shows every device as one internal address like that one. The PS5's own
package downloads skip this list, so it does not need to be on it.

**6. Connect to the PS5.** The first browser finds the console from `PS5_ADDR` already listed. On
the **Connection** screen press **Check**; if the helper isn't running yet, press **Send helper**.
The web UI connects by itself.

**7. Keep the computer awake.** A sleeping computer takes the engine with it, and the page stops
answering. On a Mac, turn on **System Settings → Battery → Options → Prevent automatic sleeping on
power adapter when the display is off** (desktop Macs: **Energy**), or run `caffeinate -s` in a
Terminal window and leave it open. A MacBook still sleeps when its lid is closed unless an
external display is attached, so leave the lid open. In Docker Desktop's settings, turn on
**Start Docker Desktop when you sign in to your computer** so it comes back after a restart;
`restart: unless-stopped` brings the engine back with it.

**Keep it on your home network.** The engine has **no password**: anyone who can open the page can
install, delete and read files on your PS5. `PS5UPLOAD_ALLOW_IP` limits who that is; keep it to
your own network, and never forward port 19113 on your router or open it to the internet.

**Q: What is "Stream & install"?**
It installs a `.pkg` **straight from your computer**: the PS5 pulls the bytes over your network, so
nothing is copied to the console first (no package plus installed game taking room). Keep the
computer on and connected until it finishes. The PS5 must be able to reach your computer; if it
cannot, see "Stream & install fails before the PS5 downloads anything", or use **Upload & install**.

**Q: Can I install a package that is on one PS5 on another PS5?**
Yes. In **Files**, open the menu of the `.pkg` (right-click, or **⋮** on a phone), choose **Install
on another console…** and pick the PS5. It starts at once: that PS5 reads the package from the first
one while it installs, so nothing is copied first and the original stays where it is. A package in
parts installs from its first part. Things to know:

- The package goes from one PS5 through this computer to the other, so leave both PS5s and this
  computer on until it is done. The speed depends on both connections; use a cable if you can.
- The PS5 that installs has to reach this computer, as with **Stream & install**.
- If the PS5 with the package goes to rest mode or drops off the network, the install waits up to
  5 minutes for it, then stops and says so. If the package changes meanwhile, the install stops too.
- To have the file itself on the other PS5, use **Send to another console…** instead.

This hasn't been tried on real PS5s yet.

**Q: Can I manage several PS5s at the same time?**
Yes. Add each console from **Connection** or the **+** on the console tab strip. Each console has
its own tab, status dot, upload queue and installs, which run independently and in parallel;
switching tabs only changes what you see. On the console side, low-level operations are serialized,
so overlapping work (a temperature read during an install) cannot crash the helper.

**Q: Can I pin the screens I use most?**
Yes. Hover a screen in the sidebar and press the pin, use the pin on its row in **More**, or
"Pin …" in the command palette (Cmd/Ctrl + K). Pinned screens appear in a **Pinned** group near
the top, in the order you pinned them. To change the order, press **Edit** beside **Pinned** (in the
sidebar or in More) and use the arrows; dragging them in the sidebar works too, except in the
Windows app. Up to 12. Nothing changes
until you pin something. What you don't use can be hidden with the eye beside it, **Play** and
**Rooms** too; hidden screens stay in **More**.

---

# Setup

## Supported platforms

**Q: Which systems run ps5upload?**
- **macOS** — Apple Silicon (arm64) and Intel (x86_64), shipped as
  `.dmg`.
- **Windows** — x64 and ARM64, shipped as a `-setup.exe` installer
  **or** a `.zip` containing a portable `PS5Upload.exe` (no installer,
  no admin prompt — unzip and run).
- **Linux** — x64 and arm64, shipped as `.deb`, `.rpm`, a bare `.AppImage`,
  and a `.zip` containing `PS5Upload.AppImage` and its `PS5Upload.sh` launcher.
  Install the package for your distro, or use the AppImage anywhere —
  `chmod +x` and double-click. If you
  installed the `.deb` or `.rpm`, the built-in updater detects that and
  offers the same package type rather than the AppImage.
- **Android** — `.apk` (sideload), built for **ARM only** (`arm64-v8a`
  and `armeabi-v7a`). There is no x86 / x86_64 Android build, so
  Intel-based Chromebooks and emulators are not supported. Same
  interface, mobile-friendly; manages your PS5 over Wi-Fi. See the
  **Android** section below for setup, permissions, and uploading from
  your phone.
- **iPhone** — `-ios-unsigned.ipa` (sideload with AltStore or
  Sideloadly, iOS 15 or later, arm64; Play needs iOS 16 or later). Same interface as Android.
  See the **iPhone** section below for how to install it.

There is no 32-bit x86 (i386 / i686) build for any desktop OS.

**Q: Which PS5 firmware works?**
The helper is built against PS5 Payload SDK v0.50 and the same binary runs on **1.00 to 14.42**.
Tested on 5.10, 9.60 and 13.60. Users confirmed 12.20, and uploads, an install and the saves on
14.42. In practice the limit is the
**ELF loader** on port 9021, a third-party component, which depends on your jailbreak.

`.pkg` install also needs live kernel patches (kstuff / fpkg-enable). Where they are not active,
the installer says so instead of reporting a false success.

**Q: Which PS5 models are supported?**
All models: original CFI-1xxx, Digital, Slim (CFI-2xxx), and Pro
(CFI-7xxx). Transfer, mount, volume listing, and hardware info work
on every one.

---

## Prerequisites

**Q: What do I need installed to run ps5upload?**

### macOS

Nothing. macOS 11 (Big Sur) or newer runs the app as-is. First launch:
right-click `PS5Upload.app` → **Open** → **Open** again in the
Gatekeeper dialog (the app is ad-hoc signed, not notarized).
Subsequent launches don't prompt.

**If macOS says "PS5Upload is damaged and can't be opened"** — that's
the *quarantine* extended attribute Safari/Chrome/Firefox added when
the `.dmg` was downloaded. One-line fix:

```sh
xattr -dr com.apple.quarantine /Applications/PS5Upload.app
```

This is a normal macOS workflow for unsigned tools (same as
ItemzFlow, ftpsrv-mac, and most homebrew utilities — none of these
pay Apple $99/year for Developer ID + notarization). The bundle's
hash hasn't changed; you're just telling Gatekeeper "yes, I know
where this came from."

### Windows

Nothing on Windows 10 (20H1 / build 19041 or later) and Windows 11 —
both ship **Microsoft Edge WebView2** runtime by default.

On stripped installs (LTSC, Windows Server without Desktop
Experience, some N/KN editions), install WebView2 once from
<https://developer.microsoft.com/microsoft-edge/webview2/>.
One-time; runtime is shared across every WebView2 app you'll ever run.

**If the setup stops with "Failed to install WebView2! The app can't run without it"**, Windows
doesn't have WebView2 yet, and the setup couldn't download or install it from Microsoft. The usual
reasons are no internet, a firewall, VPN or proxy that blocks Microsoft's download, or a Windows
that is too old:

1. Press **Show details** in the setup. It says whether the download or the installation failed.
2. Open <https://developer.microsoft.com/microsoft-edge/webview2/>, and under **Evergreen Standalone
   Installer** download the file for your PC (**x64** for most). It holds everything and needs no
   internet while it installs. You can fetch it on another computer and bring it over on a USB stick.
3. Run it, restart Windows, then start the PS5Upload setup again.

Windows 7, 8 and 8.1 can't run the current WebView2, so PS5Upload doesn't work there. Use Windows 10
or 11, or run the engine in Docker on another computer and open its web page in a browser.

**If Windows shows "Windows protected your PC" (SmartScreen)** —
the app isn't signed with a paid code-signing certificate, so
SmartScreen treats fresh downloads as low-reputation. Click
**More info** → **Run anyway**. SmartScreen builds reputation
silently after that; subsequent launches don't prompt.

If your IT policy blocks "Run anyway", right-click
`PS5Upload.exe` → **Properties** → tick **Unblock** at the bottom
of the General tab → **OK**. That removes the Windows
mark-of-the-web that gates SmartScreen.

Like macOS quarantine, this is normal for unsigned scene tools.
EV code-signing certs cost ~$400/year and require a hardware
token — not something a free homebrew project ships.

### Linux — Debian, Ubuntu, Mint, Pop!_OS

```sh
sudo apt-get update
sudo apt-get install -y \
  libfuse2 \
  libgtk-3-0 \
  libwebkit2gtk-4.1-0 \
  libsoup-3.0-0 \
  libjavascriptcoregtk-4.1-0 \
  libayatana-appindicator3-1 \
  librsvg2-2
```

- `libfuse2` is needed because `.AppImage` self-mounts via FUSE2 at
  startup. On Ubuntu 24.04 the package name resolves to
  `libfuse2t64` — the above still works via apt's virtual-package
  resolution.
- WebKit2GTK **4.1** is what Tauri 2 links against. Ubuntu 22.04
  and earlier only have 4.0 — upgrade to 24.04+ or build Tauri
  4.0-compatible yourself.

### Linux — Fedora, RHEL, CentOS, Rocky, Alma

```sh
sudo dnf install -y \
  fuse \
  gtk3 \
  webkit2gtk4.1 \
  libsoup3 \
  javascriptcoregtk4.1 \
  libappindicator-gtk3 \
  librsvg2
```

- On RHEL / Rocky / Alma: enable EPEL first
  (`sudo dnf install -y epel-release`).
- RHEL / CentOS / Rocky / Alma **10** is the minimum. 8 and 9 have a glibc
  older than the app needs (see "Minimum distro version?").

### Linux — Arch, Manjaro, EndeavourOS

```sh
sudo pacman -S fuse2 gtk3 webkit2gtk-4.1 libsoup3 \
               libappindicator-gtk3 librsvg
```

### Linux — why the long list?

`.AppImage` bundles webkit and GTK inside the image, but a few core
libs (libc, libgcc, X11 / Wayland client libs, FUSE userspace) are
expected to come from the host so the image stays portable across
distros. Modern desktop Linux installs have most of these already;
the explicit list covers stripped / server images and fresh
container shells.

**Q: Minimum distro version? / "GLIBC_2.39 not found" or the app installs
but won't launch.**

All three Linux artifacts (`.deb`, `.rpm`, **and** the `.AppImage`) are
built in CI against **glibc 2.39**, so they need a distro that ships
glibc 2.39 or newer:

- **Ubuntu 24.04+**, **Debian 13 (trixie)+**, **Fedora 40+**,
  RHEL/Rocky/Alma 10+, current openSUSE Tumbleweed, current Arch.
- **Too old:** Ubuntu 22.04 (glibc 2.35), Debian 12 / bookworm (2.36),
  Fedora 39 (2.38), RHEL 9 (2.34).

This is a glibc floor, **not** a missing package — on an older release
the `.deb`/`.rpm` install cleanly (their package dependencies all
resolve) but the binary then fails at launch with `GLIBC_2.39 not
found`, and the AppImage hits the same wall because it bundles WebKitGTK
but still uses the host's glibc. There's no way to bundle glibc itself
into a native package. On an older distro, build from source on that
machine: `make install` then `make dist-linux` (it links against
whatever glibc that box has).

**Q: The keep-awake toggle says "error" on Linux.**

Keep-awake uses `systemd-inhibit`, which needs `systemd` + `systemd-
logind`. Present on every mainstream desktop distro. If you're on a
non-systemd distro (Alpine, Void, Gentoo OpenRC, Devuan) the toggle
won't work — everything else does.

**Q: The window opens but it's just a white/blank screen (Bazzite,
SteamOS, NVIDIA, etc.).**

This is WebKitGTK failing to render with accelerated compositing /
the DMABUF renderer on your GPU/compositor — common on gaming distros
(Bazzite, SteamOS) and NVIDIA. Fixes, easiest first:

1. **Update to the latest version — the fix is built in, and adapts to
   your graphics stack.** The app detects what it is running on at
   startup and applies only the workarounds that stack needs:

   | Your setup | What the app does automatically |
   | --- | --- |
   | **NVIDIA driver 555 or later on Wayland, WebKitGTK 2.46 or later** (.deb / .rpm) | Nothing: full GPU rendering |
   | Any other Linux (AMD, Intel, X11, older driver or WebKitGTK) | Disables the DMABUF renderer |
   | **Other NVIDIA on Wayland** | Also disables accelerated compositing |
   | **NVIDIA on Wayland, AppImage** | Also preloads your system's `libwayland-client` |

   The AppImage always gets the workarounds: it brings its own WebKitGTK
   and Wayland libraries, and a current NVIDIA driver still showed a white
   window there (issue #285). The first row is the stack where both
   switches were measured to be unnecessary — and costly: without them
   lists scroll smoothly and Remote Play's picture has less delay and
   keeps Sharpen and upscaling. What was read and decided is logged at
   startup (`[linux] graphics: …` in the terminal output).

   This works for a plain double-click of `PS5Upload.AppImage`, the
   `.deb` / `.rpm` / folder build, and the `PS5Upload.sh` wrapper. On
   NVIDIA + Wayland the AppImage restarts itself once with the system
   `libwayland-client`, which is what `PS5Upload.sh` does too.

   Why it is not simply all of them, everywhere: disabling accelerated
   compositing makes WebKitGTK render the whole page in software, which
   is fine for a static window but makes **scrolling sluggish** — and
   this app's main screens are long lists (a library of hundreds of
   games, a file browser of thousands of entries). It also makes Remote
   Play draw its picture without the GPU, so Sharpen and upscaling are
   off there. An earlier version set it for everyone, which is why
   scrolling felt heavier on Linux than on Android or Windows. It is now
   scoped to the stack that needs it.

2. **White, blank or flickering on a stack the app thinks is fine? Turn
   on Safe graphics mode.** It turns both switches on, whatever was
   detected. If you can see the window: **Settings › Window › Graphics ›
   Safe graphics mode**, then restart the app. If you can't, start it
   once with the flag or the variable (the flag turns it on for that
   launch; switch it on in Settings to keep it):

   ```sh
   ps5upload-desktop --safe-graphics          # .deb / .rpm
   PS5UPLOAD_SAFE_GRAPHICS=1 ./PS5Upload.sh   # .zip / AppImage
   ```

   `PS5UPLOAD_SAFE_GRAPHICS=0` turns a saved Safe graphics mode off for one
   launch. The setting is the file
   `~/.config/com.phantomptr.ps5upload/safe-graphics`; deleting it turns
   it off too.

3. **Still white?** Apply the compositing switch by hand — your stack may
   need it without being NVIDIA-on-Wayland:

   ```sh
   WEBKIT_DISABLE_COMPOSITING_MODE=1 ./PS5Upload.sh
   ```

   If your setup needs the `libwayland-client` preload but is not
   detected as NVIDIA (an unusual driver setup, a container), force it:

   ```sh
   PS5UPLOAD_FORCE_WAYLAND_PRELOAD=1 ./PS5Upload.sh
   ```

   Every automatic setting above is skipped if you set that variable
   yourself, so you can also turn one back *off*
   (`WEBKIT_DISABLE_DMABUF_RENDERER=0 ./PS5Upload.sh`).

4. **Still white?** Force X11 instead of Wayland:

   ```sh
   GDK_BACKEND=x11 ./PS5Upload.sh
   ```

5. **Still white?** Fall back to software rendering (slower UI, but
   reliable — good for confirming it's a GPU-path problem):

   ```sh
   LIBGL_ALWAYS_SOFTWARE=1 ./PS5Upload.sh
   ```

You can combine these (e.g. `GDK_BACKEND=x11 LIBGL_ALWAYS_SOFTWARE=1
./PS5Upload.sh`). If even software rendering shows a white screen, run
`./PS5Upload.AppImage` from a terminal and share the output — a
`WebKitWebProcess`/`WebKitNetworkProcess` crash there points at a
WebKitGTK packaging problem rather than a GPU one, which is a
different fix.

On the immutable-OS distros (Bazzite, Silverblue, etc.) the host
WebKitGTK libraries are layered with `rpm-ostree install` and need a
reboot to take effect; the AppImage bundles its own copies, but the
core GTK/Wayland/X11 client libs still come from the host.

**Don't launch with `sudo`.** None of these fixes need root, and running
the app as root writes root-owned files into `~/.ps5upload` — after
which a normal launch fails to read its own settings, which looks like a
new bug. If you have already done it:

```sh
sudo chown -R "$USER:$USER" ~/.ps5upload
```

**Q: Pressing Play crashes the whole app on Linux (#610).**

Fixed in 10.5.1. On WebKitGTK 2.54 (Fedora 44 and other current
distros) the app's window died the moment Play checked which video
formats it can decode, whenever WebKit's DMA-BUF renderer was off — which
the app does on most AMD and Intel machines, and `PS5Upload.sh` does for
everyone. The app now prepares what WebKit needs first. Update the app.

If Play still crashes while the picture starts, the app notices at the
next launch, decodes the picture without the graphics card from then on,
and says so once. You can switch that yourself: **Settings › Window ›
Graphics › Hardware video decoding** (off = software; applies after a
restart; Safe graphics mode turns it off too). For one launch:

```sh
PS5UPLOAD_SOFTWARE_VIDEO=1 ./PS5Upload.sh         # .zip / AppImage
PS5UPLOAD_SOFTWARE_VIDEO=1 ps5upload-desktop      # .deb / .rpm
```

(`=0` uses the graphics card for one launch even with the setting off.)
The setting is the file `~/.config/com.phantomptr.ps5upload/software-video`.
Software decoding ranks GStreamer's graphics-card decoders out
(`GST_PLUGIN_FEATURE_RANK=vah264dec:NONE,vah265dec:NONE,…`, added after
any value you set), so it needs a software decoder in GStreamer: on
Fedora `gstreamer1-plugin-openh264` for H.264, or RPM Fusion's
`gstreamer1-plugin-libav` for HEVC too. The startup log says which is
used: `[linux] video decoding: …`.

On 10.4.x, before updating, starting the app with the DMA-BUF renderer
on avoids the crash, if the window then shows (it is what the app uses
on NVIDIA 555+ with Wayland):

```sh
WEBKIT_DISABLE_DMABUF_RENDERER=0 ./PS5Upload.sh         # .zip / AppImage
WEBKIT_DISABLE_DMABUF_RENDERER=0 ps5upload-desktop      # .deb / .rpm
```

---

## Build it yourself

**Q: Can I build PS5Upload myself instead of downloading it?**
Yes, on Windows, macOS and Linux. All of the source is public, and nothing in our downloads is needed to
build it. The commands for each system are in the README:
[Build it yourself](https://github.com/phantomptr/ps5upload#build-it-yourself). In short:

1. **Get the source** with `git clone --recurse-submodules https://github.com/phantomptr/ps5upload.git`,
   then `git checkout v<version>` for a released version. On a fresh Ubuntu or Debian, first run
   `sudo apt-get update && sudo apt-get install -y git make curl`; on Windows install Git
   (`winget install Git.Git`) and work in a Git Bash window.
2. **Install the tools** once: `make install-macos` on a Mac, `make install-ubuntu` on Ubuntu, Debian or
   WSL2. On Windows, in a PowerShell opened as administrator, run
   `Set-ExecutionPolicy -Scope Process Bypass -Force` and then `.\scripts\install-windows.ps1`. The
   scripts are short text files: read them before you run them.
3. **Open a new terminal window** in the same folder, so that the tools just installed are found, and
   **tell it where the PS5 SDK is**: `export PS5_PAYLOAD_SDK="$HOME/ps5-payload-sdk"`.
4. **Build**: `make dist-win`, `make dist-mac` (`make dist-mac-x64` for an Intel Mac) or
   `make dist-linux`. The finished app is under `client/src-tauri/target/`, in `release/bundle`
   (on Windows the installer, in `bundle/nsis`).

The first build downloads a few gigabytes and takes a while; later ones are much faster.

**Q: The build stops with an error. What now?**

- **"SDK files not found"**: step 3 is missing in this terminal window, or the SDK is somewhere else.
- **"rustc is not installed", or `cargo` or `node` isn't found**: open a new terminal window after
  step 2, then do step 3 again there.
- **It stops in the PS5 helper on Windows**: we build the helper on Linux and have not tried it on
  Windows itself. Build it in WSL2 (`make payload` in the same folder), then run `make dist-win` again.
- **`make` isn't found (Windows)**: run `winget install ezwinports.make`, open a new Git Bash window and
  try again.
- **A folder under `third_party` is empty**: run `git submodule update --init --recursive`.
- **A library is missing (Linux)**: run `make install-ubuntu` again. On another distribution, install the
  packages it names under your system's names for them.
- Something else: open an issue with your system and the last 30 lines of the output.

**Q: Is the app I built the same as yours?**
It is built from the same source, but the files aren't byte for byte the same: ours are packed on GitHub's
computers, and the Mac app is signed. An app you built can still update itself to our releases; turn that
off under **Settings → Updates** if you only want your own.

**Q: How do I know that a download was really built from this source?**
Every release file has a signed record of how it was made. With the
[GitHub CLI](https://cli.github.com), `gh attestation verify <file> -R phantomptr/ps5upload` shows that it
was built by this repository's release workflow and not changed since. The workflow is public too:
[publish.yml](https://github.com/phantomptr/ps5upload/blob/main/.github/workflows/publish.yml).

## Android

**Q: The Android app says "Port 9021 is not open" (or can't connect at all) on 6.x, but 5.41 worked.**
On Android 17, apps can't reach devices on your network until you allow it, and 6.x builds before
6.5.0 never asked. Update to 6.5.0 or later: it asks at launch (Android calls it **nearby
devices**), and a red **Allow PS5Upload on your local network** bar stays at the top until you
allow it. If you tapped **Don't allow**, tap **Allow** on that bar, or turn it on in **Android
Settings → Apps → PS5Upload → Permissions → Nearby devices**.

**Q: After updating the app, it says "This PS5 has not accepted this app yet" or "The PS5 is not
accepting new pairings".**
To the PS5, an app updated from 5.x is a new device. With an 8.0.0 helper it connects by itself
(unless approval is on in Devices); an older helper only takes new devices for a short while
after it starts. Tap **Pair…**, then **Resend helper**: the app sends its helper, the PS5 accepts
the app that sent it, and the dialog closes by itself a few seconds later. This works the same in
the desktop app.

**Q: How do I install the Android app?**
Download `PS5Upload-<ver>-android.apk` from the Releases page and open it. Android asks you to
allow installs from your browser or file manager the first time. Updates install in place.
Older 32-bit phones take `PS5Upload-<ver>-android-armv7.apk` instead; if the normal APK says
"App not installed" on an old phone, that is the one you need.

**Q: Android or Play Protect says the APK is harmful or unsafe.**
Google Play Protect warns about apps it doesn't know, and this one asks for a lot: all files, and
installing updates by itself. PS5Upload isn't on the Play Store, so the warning is expected. To go on,
tap **More details**, then **Install anyway**. If an in-app update is blocked the same way, the toast
or **Settings → Updates** says so; use **Download page** and install the APK by hand. To check a file
really comes from this project, run `gh attestation verify <file>.apk --repo phantomptr/ps5upload`.

**Q: The app's text or buttons are huge (or tiny) on my phone.**
Your phone's Display size or Font size setting scales the whole app. Open **Settings → Text
size** in ps5upload and pick a smaller percentage.

**Q: I picked a folder, `.zip` or `.pkg` on Android but it fails ("could not read", "No such file").**
Android needs **All files access** before the app can read your files. Tap **Choose folder**
or **Choose file**, tap **Open settings**, turn on **Allow access to manage all
files** for PS5Upload, come back and tap **Retry**. You can also grant it in **Android Settings
→ Apps → PS5Upload → Permissions → All files access**. Android 7 to 10 have no such page: tap
**Allow** and say yes in the prompt, then tap **Retry**.

**Q: How do I upload a big game from my phone?**
**Upload & Install → Choose folder** (or **Choose file** for a `.zip`), pick it in the in-app browser,
choose the destination and **Start**. The file is read in place, nothing is copied first.

**Q: Every time the PS5 restarts, the app says the helper is older than the app again.**
Your PS5 starts a stored copy of the helper at boot (Payload Manager's autoload, the WebKit
Autoloader or an autoload folder), and that copy is old. Since 9.2.1, **Send helper** also replaces
those stored copies once the new helper answers: Payload Manager's storage, `ps5_autoloader`
folders on the PS5 and its USB drives, and etaHEN's payloads folder, keeping each file's name so
your boot order stays the same. The app lists what it updated; anything it couldn't update is named
with how to do it by hand (upload the new `ps5upload.elf` again in Payload Manager under the same
name, or copy it over the file in your autoload folder).

**Q: The `helper` dot at the bottom of the app is red.**
The dot is the PS5-side helper, not the app. Red means it is not running (or is an older version
that needs **Send helper**). Run **Set up your PS5**, or press **Send helper** on the Connection
screen or in the banner. The
`engine` dot is the app's own service and is green whenever the app is open.

---

## iPhone

**Q: Is there an iPhone app?**
Yes. Each release has `PS5Upload-<version>-ios-unsigned.ipa`: the same app as on Android, with the
engine built in, so the phone talks to the PS5 directly. It is not on the App Store, so you
install ("sideload") it yourself; no jailbreak is needed. You need a computer (Mac or Windows) for
the install, an Apple ID (a free one works), and iOS 15 or later; Play needs iOS 16 or later (see
"Does Play work on iOS 15?"). The iPhone app is new and has had little testing on real phones, so
please report what you find.

A spare Apple ID made just for sideloading is a good idea: the tool needs your Apple ID password to
sign the app, and a spare one keeps your main account (iCloud, purchases, payment) out of it. Your
iPhone stays signed in to your main account; the spare one is only typed into the tool.

**Q: How do I install it with AltStore? (recommended: it refreshes the app for you)**
1. On your computer, install **AltServer** from altstore.io and open it (on a Mac it is an icon in
   the menu bar, not a window).
2. Connect the iPhone with a cable, unlock it and tap **Trust**.
3. AltServer → **Install AltStore** → your iPhone → enter your Apple ID. If it asks for a code,
   it is the one Apple shows on your devices or texts to you.
4. On the iPhone (iOS 16 and later), turn on **Settings → Privacy & Security → Developer Mode**,
   restart, and confirm. Then **Settings → General → VPN & Device Management →** your Apple ID
   **→ Trust**.
5. Download the `.ipa` from the release page on the iPhone (or AirDrop it from your computer) so
   it is in the Files app. In AltStore: **My Apps → +** → pick the `.ipa`.
6. Open PS5Upload and allow **Local Network** when asked.

With a free Apple ID an app runs for 7 days at a time. AltStore re-signs it automatically while
your computer runs AltServer on the same Wi-Fi (or tap **Refresh All** in AltStore). If you let it
lapse, the app will not open until you refresh it; your settings stay.

**Q: GitHub is slow or blocked where I am. Where else can I download PS5Upload?**
From SourceForge: https://sourceforge.net/projects/phantomptr/files/PS5Upload/. Open the folder with the highest version number and take the
file for your computer or phone. They are the same files as on GitHub, copied there shortly after each
release.

GitHub 下载慢或打不开时，可以从上面的 SourceForge 链接下载：打开版本号最大的文件夹，选择适合你的电脑或手机的文件。
文件与 GitHub 上的完全相同。

**Q: Can AltStore, SideStore or Feather update the app for me?**
Yes. Add this source once, and the app shows up there with its updates:

`https://ps5upload.phantomptr.com/altstore.json`

`https://github.com/phantomptr/ps5upload/releases/latest/download/altstore.json` is the same file,
straight from the newest full release. The source lists full releases, not pre-releases.

In AltStore or SideStore: open the **Sources** tab, press **+** and paste it. Feather has its own
steps: see "Feather: how do I add the source? The link fails, or Import does nothing." Installing
from a source gives the same app as installing the `.ipa` by hand. Sideloadly has no sources:
download the new `.ipa` and drag it in again.

**Q: Feather: how do I add the source? The link fails, or Import does nothing.**
1. Open **Sources** in Feather and press **+**.
2. Paste `https://ps5upload.phantomptr.com/altstore.json` into **Source URL**. The stable release
   address also works: `https://github.com/phantomptr/ps5upload/releases/latest/download/altstore.json`.
3. Press **Save**, not **Import**.

A raw GitHub link doesn't work (`raw.githubusercontent.com/…`, or a `/raw/` or `/blob/` link). The
file isn't in the repository, only in each release, so the link answers "not found" and Feather
reports that it can't read it.

**Import** doesn't open a file. It only reads the clipboard, for source lists copied from other
apps, and with nothing usable there it seems to do nothing. If the sheet then stays on a spinner,
close it and start again.

Feather signs the app with your own certificate, which you add to Feather first. If you only have
a free Apple ID, use AltStore, SideStore or Sideloadly.

**Q: How do I install it with Sideloadly? (quickest one-off install)**
1. Install **Sideloadly** from sideloadly.io on your computer and open it.
2. Connect the iPhone with a cable, unlock it and tap **Trust**.
3. Drag the `.ipa` onto Sideloadly, enter your Apple ID, and click **Start**.
4. On the iPhone, turn on Developer Mode and trust your Apple ID as in step 4 of AltStore above.
5. Open PS5Upload and allow **Local Network** when asked.

With a free Apple ID, run Sideloadly again with the same `.ipa` within 7 days (or turn on its
automatic refresh, which re-signs over Wi-Fi while your computer is on).

**Q: The install fails asking for a verification code, or no code arrives.**
The code comes from Apple, not from the tool. If your Apple ID is signed in on your iPhone or Mac,
the code pops up there (or use **Settings → your name → Sign-In & Security → Get Verification
Code**). A spare Apple ID signed in nowhere gets it by text message to its phone number; if none
arrives after a few failed tries, wait an hour (Apple limits texts) and try once more.

**Q: How do I get games onto the iPhone to send them?**
Copy them with the **Files** app into **On My iPhone → PS5Upload** (from iCloud Drive, a USB drive
or AirDrop). The app's file browser starts there, and exports such as logs and save backups land
there too. Keep the app open and the screen on while a transfer or install runs: iOS pauses apps
in the background.

You can also pick a file with the app's Choose button, which opens the Files sheet (iCloud Drive,
Chrome's downloads, other apps' folders). iOS then copies the file into the app first, so a 40 GB
game needs 40 GB of free space on the iPhone. The app removes that copy when the upload or install
is done, and the next time it starts. A folder can't be picked this way: copy it to **On My iPhone**.

**Q: Does it work on an iPad or an Android tablet?**
Yes: the iPhone `.ipa` installs on an iPad, and the Android `.apk` on an Android tablet. On a
wide screen the app shows the sidebar like the desktop app; held upright, a tablet starts with the
narrow icon rail so screens keep their width (the arrow at the bottom of the rail opens the full
sidebar, and the app remembers your choice). Buttons that appear on mouse hover on a computer are
shown on a touch screen.

**Q: Does Play work on iOS 15?**
No. Play needs iOS 16 or later. On iOS 15 (for example an iPad Air 2, which can't update further)
the app installs and the rest of it works, but Play has no sound and a controller may not be
recognised. Play on a device with iOS 16 or later, or on a computer or Android device.

**Q: Updating the iPhone app.**
When a new version is out, the app's update check offers the new `.ipa`. Install it the same way
over the old one (AltStore: My Apps → +; Sideloadly: Start again); your settings and pairings
stay.

## Network setup — direct Ethernet (optional, best stability + speed)

**Q: Do I need anything special on my network?**
No. The default setup is: PS5 and computer both on the same WiFi /
LAN, the app finds the PS5 by IP. That works fine for most uses,
including multi-GB folder uploads.

**Q: When is direct Ethernet worth setting up?**
When you upload **multi-hundred-GB game folders** or **disk images**
and want the fastest, most reliable path. Running a cable straight
between the PS5 and the computer:

- **Bypasses WiFi entirely** — no congestion, no roaming, no
  retransmits, no "blip during a long upload" failure mode.
- **Bypasses your router** — no NAT, no QoS competing with whatever
  else is on the LAN, no MTU surprises.
- **Saturates the PS5's NIC** — the PS5 (and PS5 Pro) ship with a
  gigabit Ethernet port (~118 MiB/s practical ceiling). Over WiFi
  you'll see anywhere from 5 MiB/s (Wi-Fi 5 in a busy 2.4 GHz house)
  to ~60 MiB/s (Wi-Fi 6 line-of-sight); over a direct cable you'll
  pin the link.

The cost: you need a **second NIC for internet** on the computer (any
WiFi works, or a USB Ethernet adapter back to the router) because
the direct cable carries no internet route. On the PS5 the direct
cable replaces the LAN port's usual internet config, so if you want
the console to reach PSN you'll switch its network back to WiFi /
router when you're done uploading — or just leave PSN off while you
transfer (PSN isn't required for any of ps5upload's features).

**Q: Can I install packages from a laptop plugged straight into the PS5?**
Yes. Everything works over the cable: uploads, Files, and installing packages. Two ways to set
it up:

- **Same subnet by hand** (Steps 1 to 4 below): fixed addresses on both sides, no internet on
  the PS5 while it is on the cable.
- **Let the laptop share its connection**: turn on the computer's own connection sharing for
  the Ethernet port (Windows: **Control Panel → Network Connections**, the Wi-Fi adapter's
  **Properties → Sharing → Allow other network users to connect**, choosing the Ethernet
  adapter; macOS: **System Settings → General →
  Sharing → Internet Sharing**, sharing Wi-Fi to the Ethernet port; Linux NetworkManager: the
  wired connection's IPv4 method **Shared to other computers**). Then set the PS5 to **Use a LAN
  Cable → Easy**. The laptop hands the PS5 an address and the PS5 can reach the internet
  through it. Read the PS5's address in **Settings → Network → Connection Status** and type it
  on **Connection**.

Either way the app finds the PS5 by its IP, as on Wi-Fi. **Stream & install** works the other
way round: the PS5 connects back to the laptop (port 19113) to read the package, so the
laptop's firewall has to let the PS5 in on the cable's network (on Windows, set that network to
**Private**; see the firewall notes in Step 2).

### Step 1 — Cable + addresses

- **Cable:** any Cat5e or better, straight-through. Auto-MDIX on
  modern NICs means crossover cables aren't needed.
- **Addresses we'll use** (any private /24 works — pick what doesn't
  collide with your home network):
  - **Computer:** `192.168.88.1`, mask `255.255.255.0`
  - **PS5:**      `192.168.88.2`, mask `255.255.255.0`, gateway
    `192.168.88.1`
- **Why these:** both sides on the same `/24` so packets stay
  link-local; the PS5's "manual" network screen requires the
  gateway field to be set even though nothing routes anywhere — we
  point it at the computer so the form saves.

### Step 2 — Configure the COMPUTER

#### Windows 11

1. **Settings → Network & Internet → Ethernet** (the entry for the
   adapter your direct cable is plugged into — *not* WiFi).
2. **IP assignment → Edit → Manual → flip IPv4 on.**
3. Fill in:
   - **IP address:** `192.168.88.1`
   - **Subnet mask:** `255.255.255.0`
   - **Gateway:** *leave blank* — this is critical. If you put
     anything here, Windows treats the cable as a possible default
     route and may try to send internet traffic through it.
   - **Preferred DNS:** *leave blank*
4. Save. The adapter status will show "No internet" — that's
   correct, this link only carries PS5 traffic.
5. **Firewall:** set the Ethernet network profile to **Private**
   (Settings → Network & Internet → Ethernet → Network profile type
   → Private). The default Public profile blocks inbound on the
   ports the helpers reply on. If Windows Defender still prompts,
   allow `PS5Upload.exe` on Private networks.
6. **Keep WiFi on for internet** — Windows automatically prefers
   the route with a lower metric (the WiFi default gateway), so
   your browser etc. keep working.

#### macOS

1. **System Settings → Network**, pick your Ethernet interface
   (built-in on Intel Macs, USB-C/Thunderbolt-to-Ethernet adapter
   on Apple Silicon — Apple's $29 dongle or any Realtek/Intel
   2.5 GbE adapter works).
2. **Details… → TCP/IP → Configure IPv4: Manually**
   - **IP Address:** `192.168.88.1`
   - **Subnet Mask:** `255.255.255.0`
   - **Router:** *leave blank* — same reason as Windows. macOS
     respects the empty Router field and doesn't promote the cable
     to default gateway.
3. **DNS → Configure DNS Servers:** empty.
4. **OK → Apply.** The interface will show "Self-Assigned IP" or a
   yellow status if the PS5 isn't configured yet; that goes away
   once Step 3 is done.
5. **Service order:** **System Settings → Network → ⋯ → Set Service
   Order** — make sure WiFi sits **above** the Ethernet interface.
   That keeps macOS from preferring the (internet-less) cable for
   general traffic.
6. **Firewall** (System Settings → Network → Firewall): if it's on,
   allow incoming connections for `ps5upload` and `PS5Upload`. On a
   fresh install the firewall is off by default.

#### Linux (GNOME — Ubuntu, Fedora, Bazzite, Pop!_OS)

1. **Settings → Network → Wired**, click the gear next to the
   direct-cable adapter.
2. **IPv4 tab → Method: Manual**
   - **Address:** `192.168.88.1`, **Netmask:** `24` (or
     `255.255.255.0`)
   - **Gateway:** *leave blank*
3. **DNS:** blank, **Automatic** off.
4. **Apply**, then toggle the connection off/on.

Or via `nmcli` (works on every NetworkManager distro including
Bazzite / SteamOS desktop mode):

```bash
# replace eth0 with your interface name (`ip link` to find it)
sudo nmcli connection add type ethernet ifname eth0 \
  con-name ps5-direct ipv4.method manual \
  ipv4.addresses 192.168.88.1/24
sudo nmcli connection modify ps5-direct \
  ipv4.gateway "" ipv4.dns "" ipv4.never-default yes
sudo nmcli connection up ps5-direct
```

The `ipv4.never-default yes` is the Linux equivalent of leaving the
gateway blank on Win/macOS — it tells NetworkManager this connection
must never become the default route.

**KDE Plasma:** System Settings → Connections → click the wired
entry → IPv4 → Method: Manual, same values; under "Routes…" check
"Use only for resources on this connection."

**Firewall (`firewalld` on Fedora/Bazzite):**
```bash
sudo firewall-cmd --zone=trusted --add-interface=eth0 --permanent
sudo firewall-cmd --reload
```
On Ubuntu with `ufw` the default is allow-outbound / deny-inbound.
Browsing and uploads need nothing extra (outbound only), but **Stream
& install** has the PS5 connect back to the engine on 19113, so allow
that from the console:
```bash
sudo ufw allow from 192.168.88.2 to any port 19113 proto tcp
```

### Step 3 — Configure the PS5

1. **Settings → Network → Settings → Set Up Internet Connection**.
2. **Use a LAN Cable.**
3. **Custom** (not Easy).
4. **IP Address Settings: Manual**
   - **IP Address:** `192.168.88.2`
   - **Subnet Mask:** `255.255.255.0`
   - **Default Gateway:** `192.168.88.1`
   - **Primary DNS:** `1.1.1.1` (Cloudflare — the PS5 won't actually
     reach it on this cable, but the field can't be empty and a
     real public IP avoids the DNS-timeout latency you'd get
     pointing at `192.168.88.1` since the PC isn't running a DNS
     server)
   - **Secondary DNS:** `1.0.0.1` (or leave blank — most firmwares
     accept an empty secondary; `0.0.0.0` is rejected by some)
5. **MTU Settings:** Automatic.
6. **Proxy Server:** Do Not Use.
7. Save. The PS5 will run **Test Internet Connection** automatically
   — **it will FAIL** ("Cannot connect to internet"). That's
   expected and fine. The "Obtain IP Address" / "Connect to LAN"
   steps will show **Successful** — those are what matter.

### Step 4 — Verify the link

On the computer:

```bash
# Should return replies in <1 ms — both sides see each other.
ping 192.168.88.2
```

If ping works, you're done — open ps5upload and use `192.168.88.2`
as the PS5 address. The helper send (Connection → Send helper)
and every transfer afterwards goes over the direct cable.

### Notes / gotchas

- **PSN, the Store, game updates, online play** — all require
  internet. While the PS5 is on the direct cable, those won't work.
  Switch the PS5's network back to WiFi (or your router) when you
  want them; ps5upload remembers the last-used IP so re-pointing it
  at the WiFi IP afterwards only takes changing the address on **Connection**.
- **PS5 Ethernet port is gigabit** — practical sustained ceiling is
  around 110–118 MiB/s for huge files.
- **2.5 GbE / 10 GbE adapters on the computer** are fine and still
  negotiate to 1 Gbps because the PS5 is the slowest link. The
  extra headroom helps if you ever swap consoles.
- **Don't share two connections at the same IP** — if your PS5 is
  on both WiFi (DHCP from the router) AND this direct cable, give
  them different IPs so the routing table doesn't get confused. The
  `192.168.88.x` range above sidesteps any conflict with the common
  `192.168.0/1.x` home subnets.
- **Resuming still works.** If you start an upload over the cable and switch to Wi-Fi (a new
  PS5 IP), start the same upload again to the new IP and it continues from what is on the console.

### Faster than gigabit: a USB network adapter on the PS5 (experimental)

**Q: Can I use a USB 2.5G, 5G or 10G network adapter on the PS5 for faster transfers?**

Yes, as an experiment (13.0.0). Plug it into the PS5, connect it to the same network as your
computer, and leave the PS5's own network as it is.

Supported adapters, by the chip inside (the box or the shop page usually names it):

| Chip | Speed | USB ID |
| --- | --- | --- |
| Realtek RTL8156B, RTL8156BG, RTL8156BL | 2.5G | `0bda:8156` |
| Realtek RTL8157 | 5G | `0bda:8157` |
| Realtek RTL8159 | 10G | `0bda:815a` |

Not supported: the first RTL8156 (without the B), gigabit and 100M chips (RTL8153, RTL8152), and
adapters of other chip makers. An adapter with a supported chip but its maker's own USB ID (not
`0bda:…`) is not driven yet either. When the PS5 finds an adapter it can't use, **Settings › This
PS5 › USB Ethernet adapter** says so and names the chip (or the USB ID) under **Details**; with no
adapter found, it lists the other USB devices' IDs. Send us that line if your adapter is not
listed here.

- The helper starts the adapter by itself and gets it an address from your router (or a fixed one
  you set in **Settings › This PS5 › USB Ethernet adapter**, for a switch with no router).
- Transfers from your computer use the adapter while your computer can reach it, and the PS5's own
  network otherwise. A transfer shows which: "Via USB 2.5G adapter" or "Via console network".
- The same Settings card shows the chip, the link speed, the address, the data it carried and
  errors; Minion's Settings shows it too, with an on/off switch.
- The PS5 can't use the adapter for anything else (internet, PSN, installs it downloads itself, files
  Minion fetches from a NAS): only what comes in from PS5Upload, and Minion's page, go through it. To
  bring files from a NAS through the adapter, upload them from the NAS with PS5Upload on a computer.
- Expect less than the link speed: the adapter is driven by a program on the PS5, not by the
  system, so 10G gives about 3 Gbit/s at best.
- If it says the adapter didn't start, unplug it and plug it back in. It pauses while the PS5 rests
  and starts again after.
- **To turn it off**, switch off **Use a USB Ethernet adapter** in Settings › This PS5 › USB
  Ethernet adapter (or in Minion's Settings), and unplug the adapter. Transfers then use the
  console network as before. It is experimental: it hasn't been tried with every adapter or PS5,
  so use it at your own risk.

**Q: Uploads through the adapter are slower than I hoped. What can I try?**

1. **Large packets.** Turn on **Large packets** in Settings › This PS5 › USB Ethernet adapter, and
   set the computer's network adapter to large packets too. On Windows: Device Manager › Network
   adapters › your adapter › Properties › Advanced › **Jumbo Packet** › **9014 Bytes** (some
   adapters call it "Jumbo Frame" or "9KB MTU"). A switch between them must allow jumbo frames
   too. If the Settings card says *Your computer is sending small packets*, the computer's side is
   not set yet; if it already is, set **Large Send Offload v2 (IPv4)** to **Disabled** on the same
   Advanced tab and try again.
2. **Speed tuning (experimental).** Under the Large packets switch:
   - **USB transfer size**: 96 KiB or 128 KiB moves more data per USB transfer. Try 128 KiB
     first.
   - **Large packet size**: 16K, for 5G and 10G adapters, when your computer's adapter and switch
     allow 16K frames (Jumbo Packet "16K" or "16348 Bytes"). A computer left at 9014 still
     works, at 9014.
   - **Previous receive method**: turns off the new way of receiving and goes back to how it
     worked up to 13.0.19. Use it if the adapter becomes unstable after updating.
   Each change restarts the adapter's connection, so change them between uploads.
3. **Send a bug report** after one large upload (10 GB or more) through the adapter: it records
   where the time went (USB, the PS5's network stack, the hand-off to the helper), the packet
   size your computer used and which settings were in use.

The PS5's internal storage writes more slowly than a fast M.2 drive, so at the highest speeds an
upload to an M.2 drive can be faster than one to the internal storage.

---

# Files and games

## Transferring

**Q: How do I move a game to another drive on the PS5?**
In **Files**, select it and choose **Move to…**, then pick the drive's homebrew folder (or any
folder). It says first whether the move is instant (same drive) or a copy to the other drive,
and whether it fits; a copy removes the original only after checking it. **Set permissions
(777)** in the same menu makes files and folders readable and runnable.

**Q: Can I drag files between Files and my computer?**
Yes, in the desktop app. Drag files or folders (or everything you selected) out of **Files** onto
the desktop, Finder, Explorer or your Linux file manager to copy them to this computer. The first
drag fetches them; keep holding the mouse button and the drop happens when they are ready, or let
go and drag again once the app says they are ready. One drag fetches up to 4 GB; for more, right-click
→ **Download**. Drag files or folders from your computer into Files to copy them into the open
folder; the copy starts as soon as you drop (9.1.0 fixed the first drop of a session waiting for
**Resume**). To move items into another folder on the PS5 instead, hold **Alt** (**⌥ Option** on a
Mac) while you drag them onto that folder or a part of the path at the top. In the browser web UI
you can drop files (not folders) onto Files; they go to the server first, then to the PS5. The
Android and iPhone apps have no drag and drop.

**Q: Can I copy files off a disc in the PS5's drive?**
Yes. A data DVD or Blu-ray in the drive shows up in **Files** at `/mnt/disc`; browse it
and download or copy files from it like any other drive. The disc stays read-only.

**Q: I cancelled a download on the PS5, but the app still shows the install running.**
The app can't see the PS5's download list; it only notices the console stopped asking for data.
Press **Stop** (⊘) on the install in the queue: ps5upload stops sending the package and the
row goes within a few seconds. After a minute with no data asked for, the row says so.

**Q: How do I send a game from the Collection?**
Open the game and press **Send to PS5** on its page. Pick the copy, how to send a game folder
(as it is, or as one compressed image that is faster to send and smaller on the PS5), the drive
and folder, then **Send**. It starts right away; other uploads waiting in the queue keep waiting.

**Q: How do I stop my PS5 from going into rest mode?**
**Settings → Console → Rest mode → Keep the PS5 awake** has three modes: **Off**; **During uploads and
installs** (default), which keeps resetting the console's auto-standby timer while any upload or
install runs, a Stream & install included; and
**Always while connected**, which keeps every console with a running helper out of auto-rest while
the app is open (a ⚡ indicator shows). Resting the console by hand always works, and closing the
app returns the console to its normal schedule.

**Q: I uploaded an 81 GB file and the PS5 lost about 100 GB of free space. Does ps5upload
keep hidden copies?**
No. The extra is held by the PS5's own file system, not by anything ps5upload writes. On the
console's **internal** storage, Sony's file system sets aside a reserve that grows with what you
write: we measured about 16–20% of the bytes written on both of our consoles (a 10.4 GB file took
12.1–12.5 GB of free space), and reports put a large single image nearer 25%. The file itself
is exactly its own size. Deleting it gives back the file and the reserve within seconds. An
**extended storage** drive (M.2 or USB formatted by the PS5) has no such reserve: a file there
costs exactly its size. ps5upload's own extras are small: a game image carries 64–512 MiB of
spare space, and a transfer that failed can leave a partial file, which **Connection →
Health Check** offers to delete. **Volumes** shows what is likely to fit after the reserve, and
**Kept by ps5upload** lists everything the app itself wrote.

**Q: Can I send a game folder as one compressed image instead of thousands of files?**
Yes. In **Upload & Install**, pick the game folder: under its options, **Or send it as one game image**
builds a compressed `.ffpfsc` (or a `.ffpkg` / `.exfat`) on this computer, checks it, and then
puts it in the upload queue by itself, into the destination folder you chose (`homebrew`, which
ShadowMount+ watches, by default). One file is much quicker to send than many small ones, and
compressed it takes less room on the PS5. It needs free space on this computer for the image
while it is built; **Delete the image from this computer once it is on the PS5** cleans that up.
In **Workshop**, a finished image also has **Upload to PS5**.

**Q: Can the PS5 go into rest mode by itself when my uploads are done?**
Yes. Turn on **Settings › This PS5 › Put the PS5 in rest mode after uploads finish**. When this PS5's
upload queue is done, the app asks it to rest, but only if at least one upload went through: not
after **Stop**, and not when everything failed. It is off by default. The computer can shut down by
itself too: see "Can my computer shut down when the Workshop's queue is done?".

**Q: Can I wake the PS5 from standby, or turn it off, from the app?**
Yes. **Home** has **Rest mode**, **Reboot**, and **Shut down** buttons, and when the console is
asleep its card in **Connection** has a **Wake** button.

Waking uses Sony's own discovery protocol (a PS5 ignores Wake-on-LAN magic
packets), and it only works if three settings are enabled on the console
first — the app lists them, because without any one of them the wake just
fails silently:

- **Enable Remote Play** — Settings › System › Remote Play
- **Stay Connected to the Internet** — Settings › System › Power Saving ›
  Features Available in Rest Mode
- **Enable Turning On PS5 from Network** — same menu

Wake needs the app paired with the console once: **Set up wake & sign-in** on the Connection
screen turns on Remote Play, reads your account from the console and registers, with the console
awake. After that the button is **Wake & sign in** and brings the console up straight on your
user's home screen — the same thing the official Remote Play app does. Only if a console refuses
to pair, **Enter keys manually** takes a **wake code** (wakes to the user-select screen) and the
two Remote Play **session keys** (also signs your user in). If your user has a login passcode,
the app asks for it (see "My PS5 profile has a passcode").

**Q: My PS5 profile has a passcode.**
The app asks for it when the PS5 does: after **Wake & sign in**, after **Start** in Remote Play,
and after **Sign in** on "The PS5 is waiting at sign-in". Type the four digits; a wrong one asks
again, and after five wrong ones you enter it on the PS5 itself. **Cancel** leaves the PS5 at its
sign-in screen. The box shows on the device that started it; phones used as controllers and
watchers only see that the PS5 is waiting. The passcode goes straight to the console and is never
saved or logged. Waking the PS5 for an upload never asks: uploads work at the sign-in screen.

**Q: How do I paste an address or a path from my phone or computer into a field on the PS5?**
Open the text field on the TV, so that the cursor is in it. In the app, press **Send text** on the
PS5's card under **Consoles**, on **Play**, or find it in the search. Type or paste your line and press
**Send**. It is typed on the PS5 as on a USB keyboard, so it can take a minute for a very long line.
**Stop** ends it.

- **Keyboard type.** The PS5 decides which character a key gives. Pick the type your PS5 is set to
  under **Settings › Accessories › Keyboard**. The app reads that setting when it can and suggests it.
  Check the first line on the TV. If `@` or `/` came out as something else, pick another type.
- **What can't be typed.** Only plain letters, digits and symbols: no accents, emoji or Chinese and
  Japanese characters. A few symbols are missing on some keyboard types (`^` and `` ` `` on a German
  one, for example). The app names them and sends nothing until you take them out.
- **While you play** with **Play** on this PS5, type there instead: open the field, and a box for your
  text comes up over the picture. That also works when the PS5's firmware has no virtual keyboard.
- **Your text isn't saved**, and it is in no log or bug report.

This is new in 14.0.22 and hasn't been tried on a real PS5 yet.

**Q: Do I still have to "Register" a game after uploading it?**
Not anymore. When you upload a game folder, **"Add to PS5 home screen
when done"** is on by default — the game is registered automatically the
moment the transfer finishes (also from the upload queue), ready to
launch. If that step ever fails the upload itself is unaffected; open
the game in **Games** and, under **On the PS5's drives**, choose **Add to home screen** in the
row's **⋯** menu (the action formerly called "Register"). A folder no game links to yet is in
the list under the Games grid, with the same menu.

**Q: Where do uploads go by default?**
Under `/data/homebrew/` unless you pick a different drive in the Upload
screen. Common presets are offered: `homebrew` (recommended),
`exfat`, `ps5upload`.

**Q: Why can an upload say there is not enough space when the PS5 shows free space?**
Before anything is sent, ps5upload measures the whole job (including what an archive expands to)
and compares it with the console's free space.

A job whose bytes will not fit is refused in seconds with the shortfall in GB. A retry into the
same folder counts what is already on the console, so it does not ask for the whole folder again.
Two uploads into room for one: the second is refused at once. Free the amount shown, or pick
another destination.

**Q: Why does internal storage fill up faster than what I upload?**
The PS5 holds back extra space on its internal drive as data is written: about a fifth more than
the size of what you copy. We measured it on two consoles: a 10.4 GB upload took 12.5 GB and
12.1 GB off the free figure, and exactly 10.4 GB on an extended drive. Deleting the data gives all
of it back.

So on internal storage, plan for a game to need about 1.2 times its size. **Volumes** shows this
as **safe for new uploads**, which is what is likely to fit, not the raw free number. When an
upload is over that but its bytes would still fit, **Upload & Install** says it **may not fit** and
lets you go ahead; it is an estimate, so it never blocks you. If the console does run out part-way,
the partial upload is kept: free some space and press Resume. An M.2, extended or USB drive does
not have this overhead.

**Q: The PS5's storage screen shows more used, or more under "Other", than I expect.**
Two things from uploading can add to it. The first is the held-back space above, which grows with
everything stored on the internal drive and comes back when it is deleted. The second is an
upload that did not finish: its partial copy stays on the console so it can be resumed. Resume it
or delete the partial folder in **Files**; the helper also clears abandoned ones after a week.

**Q: My USB drive is too small for this game.**
The up-front check refuses it with the shortfall. Choose a destination with more room: the
internal drive (go by **safe for new uploads** in Volumes), an M.2 / extended drive, or a larger
exFAT USB drive, or free up space and click Retry.

**Q: What happens when the destination already has files?**
The app asks: **Override**, **Resume**, or **Cancel**.
- **Override** — wipe destination and start fresh.
- **Resume** — size-compare remote files to local; re-upload only
  what differs. Faster for re-running a big transfer.
- **Cancel** — abort.

Set **Settings → Always overwrite** if you want to skip the prompt.

**Q: Can I upload a disk image?**
Yes. Drop any `.exfat` or `.ffpkg` image. After upload, open the game in **Games** and press
**Mount** on the image under **On the PS5's drives** (an image no game links to yet is in the
list under the Games grid). The payload attaches the image via `/dev/lvd*` and mounts it at
`/mnt/ps5upload/<name>/`. The **Volumes** screen shows the result with a progress bar and
Unmount button.

**Q: Can I upload a compressed `.zip` of a game?**
Yes, and the files arrive **already extracted**. Drop the `.zip` on **Upload & Install**; ps5upload
decompresses it on your computer while sending, with no manual unzip. The screen previews
`zipped → extracted`, the file count and any embedded game. The destination folder is named after
the archive. Resume, excludes and the bandwidth cap work as for a folder. "Deflate" zips (Windows
"Send to → Compressed folder" is fine) and Zstandard zips (7-Zip ZS, WinZip) are supported;
Deflate64, LZMA, BZip2 and encrypted zips are rejected with a clear message.

**Q: What about `.rar` and `.7z`?**
Both work and also resume after a drop. A resumed archive is read again from the start to reach
the part not sent yet; meanwhile the progress reads "Skipping data the console already has".

- **`.7z`**: LZMA2, which almost every `.7z` uses.
- **`.rar`**: including multi-part sets and password-protected archives. Pick the **first** part
  (`name.part1.rar`, or the plain `.rar` for `.r00` sets) and keep every part in one folder. A RAR
  holding several packages is unpacked straight to the console and each package installed in turn
  (base, then patch, then DLC).
- **`.rar` doesn't open on a phone.** The Android and iPhone apps say so; `.zip`, `.7z` and tar
  work there. In the web UI every format works for files on the engine's disk (the Docker image has the
  RAR helper). None does for a file on the device your browser runs on.

**Q: What about tar archives and `.zst` files?**
They unpack on the way too: `.tar`, `.tar.zst` / `.tzst`, `.tar.gz` / `.tgz`, `.tar.xz` / `.txz`
and `.tar.bz2` / `.tbz2`. A lone `.zst` is one file and lands named without the `.zst`
(`game.exfat.zst` → `game.exfat`), as `zstd -d` does. Links and device files inside a tar are left
out.

- **A plain `.tar`** uploads like a folder: nothing is decoded, and a resume picks up exactly
  where it stopped.
- **A compressed tar has no list of its files**, so it is read once to make one. Upload does that
  when you add the archive (the preview counts the files as it goes); an upload started without a
  preview (queue, phone, API) shows "A compressed tar has no list of its files…" first. A resume
  reads the archive again from the start, like a `.7z`.
- **Speed**: decoding runs on your computer. zstd and gzip keep up with a wired PS5; `.tar.xz` and
  `.tar.bz2` decode more slowly than gigabit Ethernet, so those uploads run at decode speed.
- **`zstd --long` archives** need as much memory as the window they were made with (2 GiB for
  `--long=31`). Up to an eighth of your computer's memory is allowed (at least 128 MiB, at most
  2 GiB; 512 MiB on a phone). A bigger window is refused with the size it needs; the environment
  variable `PS5UPLOAD_ZSTD_MAX_WINDOW_MB` raises the limit.

**Q: I want the `.zip` itself on the PS5, not unpacked (a jailbreak or payload update).**
Upload asks what to do with each archive: **unpack it** (into a new folder, or straight into the
destination) or **send it as it is**. It picks for you from what is inside: an archive holding a
game or packages is unpacked; anything else (payloads, a jailbreak update such as Y2JB's, saves)
is sent as the file. When it can't tell, nothing is picked and it asks before uploading. Copying
a file into a folder in **Files** never unpacks it.

**Q: An archive holds several games, updates or DLC. Can I pick only some of them?**
Yes, like in an archive app. Everything is ticked to start with; untick what you don't want:

- **Upload** (an archive that is unpacked): **Choose files…** under the archive, or on its row in
  the queue while it waits. Each package is its own row, a folder goes whole, and a package
  inside a `.zip` also says which game, version and kind (game, update or DLC) it is. Only the
  ticked items are read out of the archive and sent; the rest is skipped, not unpacked anywhere.
- **Install packages from an archive**: tick the packages to install. Only those are unpacked to
  the PS5 and installed, base game first. The other parts of a split package (`Game_0.pkg`,
  `Game_1.pkg`, …) come along with the first part.
- **Extract on the PS5** (File system › Extract in the app, or Files › Extract on the console's
  page): **Choose items…** lists the archive's top-level files and folders; untick any to leave
  them out.

Works for `.zip`, `.7z`, `.rar` (multi-part too) and tar archives. A password-protected RAR needs
its password before its files can be listed.

**Q: Does an archive upload need free space on my PC?**
No. The archive is decompressed and sent at the same time, so you only need room for the archive
you already have. The `PS5UPLOAD_ARCHIVE_STAGE_MB` and `PS5UPLOAD_ZIP_RAM_THRESHOLD_MB` variables
are accepted for old setups but do nothing.

**Q: Can extracting an archive on the PS5 free its space as it goes?**
Yes (13.0.0). When you extract an archive that is on the PS5 (**Extract** in Files, in the app or
in Minion), tick **Delete the archive as it's unpacked**: the game then needs about its own size of
free space instead of the archive's and its own.

- A split archive (`.part1.rar`, `.7z.001`, `.zip.001`…) loses each part as soon as everything in
  it is unpacked; the dialog says how much less space that needs.
- A single-file or solid archive can't be freed part by part: it is deleted once everything is out,
  so until then it needs room for both.
- The whole archive is read once first, so a damaged one is found before anything is deleted.
- It is off unless you turn it on, since the archive can't be used again. If it stops part way,
  everything unpacked so far is kept.

Workshop's **Free the archive's space while it unpacks** does the same for a conversion, shows how
much less space it needs, and keeps a solid multi-part RAR whole until it's all unpacked.

**Q: Why does a game's page list it more than once under On the PS5's drives?**
The Games grid shows each game once, by title ID. Its page lists every folder and image on the
PS5's drives it is in, one row each: a game inside a mounted image shows both the image and the
game folder inside it. A folder of a game the PS5 also has installed from a package is marked
**Also installed**: it is a second copy you can delete (or copy to your Collection first).

**Q: Can I queue several uploads to run back-to-back?**
Yes. **Upload & Install** has one queue for the console, below the drop zone: uploads and
installs, including what Workshop and a game's page hand to it. Each row shows live progress,
current speed and time left while running, and the average speed after it completes. The queue
runs one item at a time and persists across app restarts, so an item interrupted by a crash
picks up cleanly when you press Start again. An item that fails for its own reason (a damaged
archive, a missing file, no room on its drive) is marked failed and the next one goes; the queue
stops only when the PS5 can't be reached.

**Start the queue when you add something** (on the queue panel and in Settings › Uploads) decides
what Install, Upload now and Send do: on (the default), they start the console's whole queue
from the top, in order, not only what you just added; off, they only add to the queue and nothing
runs until you press **Start queue**. Something added while the queue runs waits its turn at the
end. **Add to queue** never starts anything.

**Q: Can I pause an upload, or send something else first?**
Yes, from 10.5.0. A running upload has **Pause** (on the Upload & Install queue and in Files): it
stops, keeping what already reached the PS5, shows **Paused**, and the next item goes. **Resume**
puts it back in line where it was and it carries on from where it stopped (nothing is sent twice);
with nothing else running it starts at once. Paused stays paused when you leave the screen or
restart the app. A waiting item has **Send now**: the upload running on that console pauses, this
one goes, and the paused upload carries on by itself when it is done (or fails). An upload you
paused yourself is never resumed for you. It is still one transfer at a time per console.

**Q: How do I jump between volumes in the Files screen?**
The **Volume** dropdown above the breadcrumb lists every writable volume with its free space.
Pick one to jump to its root.

**Q: Does the Files screen remember where I was last?**
Yes, per console. The PS5 IP is remembered too.

**Q: Where can I see what is running across screens?**
In the progress bar at the bottom of the window (on phones, a pill above the tab bar). It names
the running job with its percentage, speed and time left, and how many more are running or
waiting: uploads, installs, downloads, copies, game actions and dumps, but also helper sends,
payload playlists, cheat downloads and the app's own update. Click it for a panel with
**Running**, **Waiting** and **Just finished**: **Cancel** or **Retry** a job there, **Open its
screen** to go to the screen it belongs to, or **See all activity** for **Activity & Logs →
Tasks**, whose **History** and **Stats** views cover the last 100 operations. **Cancel copy**
stops a console copy and leaves your original alone.

**Q: How fast is a copy going, and what does "Stalled" mean?**
Since 13.0.0, transfers show the current speed (MiB/s), the time elapsed and about how long is
left, next to the percentage. In the app that covers uploads and installs as before, and also a
download through Files or Games, a library move, a link download, a decompress or extract, an
archive unpack, the console backup, a restore to the home screen, the app update and the speed
test. Minion on the PS5 shows the same for a copy from a network share, a copy or move on the
console, an extract, an install, an upload from your phone, a check and a conversion. A task
started on the console counts its time from when it started there. **Stalled** (in the Activity
panel and in Minion) means nothing has moved for 15 seconds: the task is still there, just not
moving. If it stays that way, check the network or the drive it reads from.

**Q: What does a stopped copy or Replace leave on the console?**
A folder named after the destination with `.ava-part` on the end, and possibly an empty folder under
the destination's own name. PS5Upload doesn't delete them by itself, because another job could be
using the same name. Run the same copy or Replace again to finish or clear them, or delete them by
hand in the file browser. The item you were replacing, and your original, stay as they were.

**Q: Where are my notifications?**
Under the bell at the top (on phones too). It previews the newest of what ps5upload has told you
(uploads and installs finishing or failing, updates); **See all** opens **Notifications**, which
has three tabs: **This app** (that list), **On the PS5** (messages ps5upload has put on the PS5's
screen, such as a Remote Play PIN or a cheat switched on, read back from the helper; not the PS5's
own notification panel) and **Settings**. Looking at a list marks it read.

**Q: My big upload stopped partway through. What now?**
A dropped connection, a helper restart or rest mode no longer ends the job: the app waits for the
console to come back and continues from what is already safely on it. If it gave up, press Start
again (or pick **Resume** at the prompt). On external USB/exFAT, a console that lost power
mid-write can leave a file inconsistent; if a finished upload looks wrong, use **Override** and
upload again.

To avoid interruptions on long transfers:
- **Your computer** is kept awake automatically while any upload or install runs, including a
  Stream & install (the console fetches the package from this computer, so it must not sleep).
  **Settings → Keep Awake** also keeps it awake while the app is idle; greyed out on non-systemd
  Linux.
- **The PS5** has its own rest timer: raise it under **Settings → System → Power Saving → Set Time
  Until PS5 Turns Off**, or use **Settings → Console → Rest mode → Keep the PS5 awake** in the app.
- **Flaky Wi-Fi?** A direct Ethernet cable is the most stable and fastest path (see the direct
  Ethernet section above).

---

## Mount + unmount

**Q: I uploaded a game *folder*, but ShadowMount+ won't mount it, yet `.exfat` images mount fine.**
ShadowMount+ mounts game **image files** (`.ffpkg` / `.exfat` / `.ffpfs`), not loose folders. Two
ways forward:

- **Add the folder to the home screen in ps5upload.** Open the game in **Games** (a folder with
  `eboot.bin` and `sce_sys/param.json` at its root); under **On the PS5's drives**, choose **Add
  to home screen** in the folder's **⋯** menu, then **Play**. If a PSN- or disc-extracted dump
  fails with a DRM error, use **Add to home screen (patch DRM)**. If the home-screen tile is
  blank, use **Heal home-screen metadata** in the same menu (desktop app), or enable the
  ShadowMount+ metadata healer.
- **Give ShadowMount+ an image.** Send the game as an `.exfat` or `.ffpkg` image.

**Payloads → On your PS5 → ShadowMount+ → Manage** shows its `debug.log`, which says why a given
item did not mount.

**Q: How do I find one game in a long library?**
Use the search box above the **Games** grid: part of the name, a title ID (`PPSA…`, `CUSA…`), a
content ID or part of a copy's path. The list of game files no game links to has its own search
box.

**Q: Can I pick where a `.exfat` / `.ffpkg` mounts?**
Yes. The **Mount** button on an image (a game's page, under **On the PS5's drives**) opens a
dialog with a volume, a subpath and a name (taken from the image filename). Your last choice is
remembered per console. Some PS5 game scanners only look in `/mnt/ps5upload/`, so the dialog
warns when you mount elsewhere.

**Q: A mount from a previous session is still showing after I re-sent the helper.**
Expected: mounts are held by the PS5 kernel and survive helper restarts. Only a PS5 reboot clears
them. On startup the helper unmounts any mount whose backing device is gone.

**Q: An image on a game's page has a `mounted` badge. What does that mean?**
The file is currently attached at `/mnt/ps5upload/<name>/`, and the
Mount button has flipped to Unmount. The **Volumes** screen shows the
mapping explicitly, with the source image path under each mount.

**Q: Does Unmount leave ghost tiles in the PS5 dashboard?**
No. Unmount unregisters every title inside the image first, then unmounts.

**Q: Can I edit what's inside a mounted image — replace files, add DLC,
or apply a backport patch?**
Yes. Mount the image **read-write**, then edit it in the **Files**
tab like any other folder on the console.

- Open the game in **Games**, press **Mount** on the image under **On the PS5's drives**, and
  leave **"Mount read-only"** unchecked. (In the upload flow the same choice is the *"Mount
  read-only"* sub-option under *Mount after upload*.)
- Browse to the mount — it appears under `/mnt/ps5upload/<name>`.
- **Add files** copies files from your computer into the folder you're
  looking at. The **Replace** button on a file row overwrites just that
  file, keeping its name — that's how you drop in a patched `eboot.bin`
  or a rebuilt `.prx`.
- **Unmount when you're done** so the filesystem is flushed cleanly.

This is what makes the backport workflow possible when a game ships as
an image rather than a folder: the SDK Version Changer (step 2) rewrites
`eboot.bin` and every `prx`/`sprx` **in place**, and BackPork (step 3)
needs a `fakelib/` folder created *inside* the title. Neither can happen
through a read-only mount. Adding DLC or replacing assets works the same
way.

**Read this part before you start.** Edits go straight into the image
file — there is no undo and no staging copy. A bad `eboot.bin` or a
corrupted `sce_sys/param.json` can leave the title unbootable, and if
the image is your only copy of the game, it is gone. Copy the image
first if it matters to you. Two more things worth knowing: the PS5 can
write save data into a read-write mounted image on its own (which is why
read-only is the default and the safe choice for anything you just want
to *play*), and on some firmwares the kernel refuses a read-write mount
of a UFS `.ffpkg` regardless of what you asked for — when that happens
the app tells you the mount came back read-only, and writes will fail
until you convert or re-create the image.

**Q: Which image formats can I edit?**

| Format | Play on the console | Edit |
| --- | --- | --- |
| `.exfat` | ShadowMount+ or compatible integrated mount service | Game page → On the PS5's drives → Edit files; or mount locally on a supported OS |
| `.ffpkg`, `.ffpfs` | ShadowMount+ or compatible integrated mount service | Game page → On the PS5's drives → Edit files, when the console permits a writable mount |
| `.ffpfsc` | ShadowMount+ or compatible integrated mount service | Open its folder in Files → Decompress to .exfat; edit the extracted image, then recompress on the computer if desired |
| `.pkg` | Upload & Install | Workshop supports unpacking packages made with the debug key; arbitrary encrypted retail packages are not editable sources |

Compressed images are listed under **On the PS5's drives** alongside uncompressed images.
Decompression keeps the original file and requires space for the full extracted image. The
direct Edit files action is not offered for compressed containers. A successful read-only mount
does not establish that a firmware permits writable mounting.

**Q: Can I look inside a game image without mounting it on the PS5?**
Yes: **Workshop → View or edit an image** opens any image ps5upload reads (`.exfat`, `.ffpkg`,
`.ffpfs`, `.ffpfsc` and debug `.pkg`) that is on the machine the engine runs on, without a
mount, wherever the engine runs. Browse its folders with their sizes and save any file or
folder to the computer (checked against the image). For images (not packages) you can also add,
replace, rename or delete files, make new folders, and write an edited copy next to the original;
the copy is read back and checked, and the image you opened is not changed.

**Apply in place** writes the changes into the image itself instead, with no copy, when they fit
its free space (an image never grows): `.exfat` and `.ffpkg` take any change that fits, `.ffpfs`
takes deletes, renames and replacements that fit its existing space, and `.ffpfsc`, packages and
games in asset packs only get an edited copy. While the change goes in, an undo journal sits
beside the image (`<image>.forge-undo`): if the app closes
or the computer loses power, the image is put back as it was the next time anything opens it.
Every changed file is read back afterwards, and the image is restored if anything doesn't match.
The image can't be converted or edited by anything else while this runs. Keep a backup of an
image you can't replace: this is new and has only been tried on test images.

**Q: Can I queue more files or convert a folder of packages?**

In Files, Add files and Add folder remain available while a copy runs. Further picks keep
their destination and conflict choices in the queue; a failure or cancellation pauses it.
Pending picks can be removed. After an app restart, review the saved queue and press Resume.

Workshop → ① Game → **Add games from a folder…** accepts `PS5 Games/<game>/game.pkg`, alongside
actual game folders and supported images/archives. Generic `game.pkg` outputs use the parent
folder's name. Review the queue before starting; unsupported/encrypted inputs fail individually,
and existing output files are not overwritten. **Upload & Install** accepts multiple packages
(from this computer, a saved server, a phone, or **From this device…** in the browser), reads
their headers first, and queues bases before updates and DLC. Each queued item shows the game's
icon and name from the moment it is added, and the queue header says how much is waiting and
whether it fits on the drive it installs to (an estimate; each install still checks).

**Q: A transfer or conversion gets slow near the end. What should I report?**

Include app/helper versions, source and destination drive types, file count and size range,
and the stage shown when it slows (transfer, compression or verification). Export a bug report
while it is happening. Small-file work and verification can behave very differently from large
sequential copies; a percentage alone cannot identify the bottleneck. Conversion logs now
record planning, writing and verification times, sizes, and compression settings. Comparisons
need the same source, settings and storage.

**Q: ShadowMount+ mounts my game read-only — how do I edit it?**
Open the game in **Games** and press **Edit files** on an uncompressed image under **On the
PS5's drives**. That is a *checkout*: the
app moves the image out of ShadowMount+'s scan folder, waits for
ShadowMount+ to let go of it, and mounts it read-write where you choose.
When you press **Finish editing** it unmounts (which is what flushes your
changes into the image file), moves the image back, and ShadowMount+
picks it up and re-registers it within about a minute.

The detour is not busywork. ShadowMount+ mounts everything it manages
read-only by default, and it re-attaches any image whose mount
disappears on its next scan sweep (15 s by default) — so simply
unmounting its mount and re-mounting the image yourself would leave two
attachments on one image file, one of them writable. Moving the image
out of its view is the only way to get exclusive access.

Two consequences worth knowing before you start:

- **While the session is open, the game is gone from the PS5 home
  screen.** ShadowMount+ can't see the image where it now is, so the
  tile disappears until you finish. The app shows a standing banner on
  the Games and Files screens for exactly this reason.
- **An interrupted session is recoverable.** The checkout is journalled
  on the console itself, so if the app crashes, the console reboots, or
  you just close the window mid-edit, the banner comes back the next
  time you connect — from any machine — and **Finish editing** still
  puts the image back.

Everything in the previous answer about there being no undo applies with
full force here: you are editing a real game image in place.

**Q: What does ps5upload use from ShadowMount+ 1.7beta8 and later?**
ShadowMount+ 1.7beta8 added its own control interface (on the console's port 10101). When it
answers, ps5upload uses it:

- **Backporting writes into an image through it.** The app asks ShadowMount+ to mount that one
  game read-write, writes the changes, and asks it to unmount again. It takes a fraction of a
  second, works whether or not the image was mounted before (with ShadowMount+'s default
  settings no image stays mounted while idle, which made the older method fail with "has not
  mounted"), and leaves `config.ini` alone. While it is held, ShadowMount+ postpones its scans
  instead of releasing it. Older ShadowMount+ versions, or one whose interface is limited to the
  console, still get the older method.
- **The ShadowMount+ panel shows its exact version** (for example 1.7beta11).

Two things worth knowing about ShadowMount+ 1.7beta8 and later:

- Its control interface is open to your local network by default, with no password. Anyone on
  the same network can use it. Set `api_bind_address=127.0.0.1` in
  `/data/shadowmount/config.ini` to keep it to the console (ps5upload then uses the older
  methods), or keep the console on a network you trust.
- Betas 2 to 9 closed running self-made (fake) packages when the console went to rest mode;
  1.7beta10 stopped doing that. If a game made with ps5upload's package builder closes on rest,
  update ShadowMount+.

**Q: Can I unmount while a game is running?**
No — the kernel refuses with `EBUSY` because a process inside the
mount has files open. The UI surfaces this as: *"the game inside
this image is currently running on the PS5. Exit it (PS Home →
close the game) and try again."* Same protection applies whether
you trigger Unmount from a game's page or the Volumes screen.

---

### How do I take out a USB or external drive safely?

Press **Eject** on the drive in **Volumes** or in the File system's drive bar, or in Minion's
Files page. It works for USB drives (`/mnt/usb0` to `/mnt/usb7`). The app refuses while an
upload, file operation or install is using that drive, because cutting those off can damage files
(Minion refuses while any of them runs on the PS5). The PS5's own services usually hold a drive
open, so the app may then ask whether to eject anyway. That forced eject is also refused while a
game is running.

An M.2 or extended storage drive (`/mnt/ext0`) has no Eject button: use **Storage** in the PS5's
own Settings.

## My uploaded game won't launch

This is almost never a bug in ps5upload: the transfer worked, and Sony's side
refuses to start the title. Check these in order.

1. **An installed PS5 fake game on firmware 11.61 to 13.60 with an older
   kstuff.** There it starts only with the latest kstuff (with fake-package
   support up to 13.60) loaded. With an older kstuff the package installs, but
   the game does not start: load the latest kstuff, reboot if an older one was
   running, and launch again. The catalog's kstuff may be older than that; send
   the latest one with **Payloads › Send payload**. When a launch fails on these
   firmware versions, the app says so. The other way to play the package is to
   mount it with Kraken Mount: with Kraken Mount running on the PS5, the `.pkg`
   goes as a plain file to a folder it scans, and the game plays straight from
   the package, with nothing installed (see "What are the two ways to play a
   fake PS5 package?"). PS4 packages are fine, and PS5 homebrew apps
   (Itemzflow and similar) launch. The folder-dump and image routes below work
   too.
2. **"View product" or "missing base entitlement".** Install the base game
   before its update or DLC. A package that needs an entitlement the console
   does not have will always show "View product". A PS5 game installed from a
   fake package without a kstuff that supports it on that firmware (item 1)
   ends here too: it installs, then shows "View product". Load the latest
   kstuff, mount the package with Kraken Mount, or use the game folder or an
   image.
3. **kstuff or ShadowMount+ is not running.** Launching needs kernel access.
   **Games** says so above the grid when the helper has none; load kstuff and
   reconnect. Disc-image titles need ShadowMount+ running.
4. **Convert to exFAT + ShadowMount+ (reported working on FW 13.60).** Put the
   decrypted game folder on the console's drive (or convert it to an `.exfat`
   image with **Workshop**), let ShadowMount+ mount it, and launch from the
   console's home screen. This does not depend on the package installer.
5. **A launch the app sent is not the same as a game that started.** The
   console accepts a launch and may take a while on the first start. If the
   game never appears, close it from the PS5 and start it from there.
6. **A game in zstd packs hangs at startup or won't start (ASTRO BOT and
   others).** A zstd-packed game is read through the ampr-emu-ng runtime in
   its `fakelib`. Releases before 0.3.4 hang some games at startup, and
   drakmor's ampr_emu (for LZ4 packs) can't read zstd packs at all. Open the
   game in **Convert**: when its runtime is old or the wrong one, **Update the
   zstd runtime** puts the newest ampr-emu-ng in (a folder in place, an image
   on the PS5 through a ShadowMount+ backport). Also check ShadowMount+'s
   emulator updates: when they are on, ShadowMount+ puts
   `/data/shadowmount/emus/libSceAmpr.sprx` into every game in place of the
   game's own, and if that file is ampr_emu, zstd games won't start. Convert
   warns about this for a game on the PS5; turn emulator updates off in
   ShadowMount+'s settings, or remove that file.
7. **A package you made with Convert waits at the title screen for ever,
   shows missing or wrong text, or says its data is damaged.** Many games,
   Unreal Engine games especially, ask the PS5 whether each part of the game
   is installed before they load it. Packages made before 13.1.0 declared only
   one part, so the PS5 answered "no such part" for the rest. Convert the
   game again with 13.1.0 or later and install the new package: it declares
   every part the game uses, and each part shows as installed.
8. **A PS4 package installs, then the PS5 crashes when the game starts.** Some
   PS4 packages contain a version of a file called `dlcldr.prx` that has
   crashed a PS5 on firmware 13.42 and 13.60 as the game started. The PS5 then
   has to be turned on and jailbroken again. The game's page names the copies
   that contain it once **Games** has scanned your folders (scan again after
   you update PS5Upload), and the Install list marks them "check package".

## Games and the Collection

**Q: What does the Games screen show?**
One grid with every game once: your copies on this computer and saved servers (the Collection),
the games the selected PS5 has installed, and the games on its drives. Chips filter it by what is
on that PS5: **Installed**, **Not installed**, **Updates & DLC to install** (installed games for
which this computer has a newer update, or DLC the PS5 doesn't have yet), **On the PS5's
drives**, **Never seen played** and **Needs newer firmware**. Hover a chip for what it counts.

A game the PS5 has installed has **Play** on its card (and in the table view), or **Close** while
it runs, so you can start it without opening its page. Play waits for ShadowMount+ when the game
runs from a disk image.

Open a game for everything you can do with it:

- **Consoles**: a row for each of your consoles, with **Play** (or **Close game** while it runs)
  and **Install** or **Send to PS5** where it is missing.
- **On <console>**: the installed game's upkeep: **Suspend** and **Resume** while it runs,
  **Uninstall**, **Hide from home screen** / **Show on home screen**, **Fix permissions**,
  **Backport**, **Copy to Collection** and **Dump this game** (copy it to a USB drive or the
  console, a plain copy or with its executables decrypted. Firmware up to 13.60 uses the CPU
  pager; 14.00, 14.10, 14.20, 14.22, 14.23 and 14.40 use the GPU companion, which closes the
  game after preparing the executables. Other firmware and dumps sent straight to the computer
  remain plain copies; progress shows on the page and in the progress bar). It warns when the
  game needs ShadowMount+ running.
- **On the PS5's drives**: each folder and image the game is in, with **Play**, **Mount**,
  **Unmount**, **Edit files**, **Details**, and in **⋯**: **Add to home screen** (and **patch
  DRM**), **Remove from home screen**, **Backup to folder…**, **Permission 777**, **Convert…**,
  **Make it smaller…**, **Copy to Collection**, **Download**, **Move** and **Delete**. A
  compressed `.ffpfsc` has **Open in Files** to decompress it.
- **On this computer**: your copies, to send, check or convert.

Game files on the PS5 that no game links to yet (an image nothing was registered from, a folder
whose title ID can't be read) are counted in a line under the grid; **Show them** lists them
with the same actions. To dump an installed game to a drive, open it and use **Dump this game**
under **On <console>**.

**Q: When I uninstall a game, are its files deleted too?**
That depends on how the game got onto the PS5:

- **Installed from a package** (a fake package installed with the PS5's installer): Uninstall
  removes it, files and all, as Settings › Storage does. There is nothing else to choose.
- **Played from a game folder or a disk image** (`.ffpkg`, `.exfat`, `.ffpfs`) that you added to
  the home screen: Uninstall asks whether to delete that folder or image too, and shows where it is
  and how much space it frees. **Uninstall only** (picked to start with) takes the game off the
  home screen and keeps its files. **Uninstall and delete** deletes them once the game is
  uninstalled; an image is unmounted first. Saves are kept either way. If the folder or image is
  already gone, it just uninstalls.
- It only ever deletes the game's own folder or image: never a drive's top level, a top folder of
  the internal storage, the PS5's own folders, a folder or image another game on the home screen
  also uses, or a folder with another game inside. For those you get the plain question.
- Games that **ShadowMount+** or **Kraken Mount** put on the home screen work as before: Kraken
  Mount's Remove deletes its package or folder, and a ShadowMount+ image stays where it is.

The same choice is in **Games** on the PS5's own page. Through the API or an agent, read
`GET /api/ps5/app/uninstall-source` (`games_uninstall_source`) first, then pass its `path` as
`delete_source` to the uninstall.

**Q: After Rebuild Database my games installed from fake packages are gone from the home screen. Do I have to download them again?**
No. Rebuild Database (Safe Mode) removes games installed from fake packages from the home screen
and from Settings › Storage, but their files stay on the drive. With the helper running and
fake-package support (kstuff) loaded, open such a game in **Games**: instead of **Play** it says
it is not on the PS5's home screen and offers **Restore to home screen**. When several are
missing, **Games** shows **Restore all** above the grid.

Restore installs the game again from the package that is already on the PS5, with the PS5's own
installer, the same way as the first install. Nothing is downloaded. What happens, in order: a
copy of the PS5's game database is saved in `/data/ps5upload/backup/restore/`; the package
(`…/user/app/<title ID>/app.pkg`) is moved into a `ps5upload/restore` folder on the same drive;
the PS5 installs it from there, writing a new copy where **Settings › Storage › Installation
Location** says (so that drive needs room for one more copy while it runs); then the moved copy
is deleted. If the install fails, the package is put back where it was. The game's update file
is kept aside during the install and put back afterwards as a file; install the update package
again to update the game. Don't start the game or turn the PS5 off while it runs.

A game that the PS5 still lists, a retail game, and a game added from a folder are never
touched. Pressing **Play** on a game that is not on the home screen no longer tries to start it:
nothing on the PS5 knows the game until it is restored. If a restore was interrupted (the app or
the PS5 was closed), the game's page says so and offers **Finish** (when the game is back on the
home screen) or **Put back** (when it is not).

**Q: What is the Collection?**
It is what the **Games** grid shows of this computer: every game you keep on its drives and
saved servers, grouped by game: its full copies, its updates and DLC, the duplicates and the
space they take. The same grid also has the games the PS5 has installed and the games on its
drives. Add the folder (or folders) that holds your games under **Games → Folders**; anything
inside, up to six folders deep, is found by what it is (packages, game folders, `.exfat` /
`.ffpkg` / `.ffpfs` / `.ffpfsc` images, `.zip` / `.7z` / `.rar` archives), however the folders
are named. Each item is read from the file itself, so nothing needs renaming first. A drive, an
external disk or a mounted network share all work.

**Q: Can the Collection read my NAS without mounting it?**
Yes. Save the server under **Shared Folders** (SMB, FTP, FTPS, SFTP or WebDAV), then in **Games →
Folders** press **Add a folder on <server>** and pick the folder. It is scanned where it is:
packages, game folders and covers are read over the network, and nothing is copied to this
computer. Its games install straight from the server, and **Convert…** reads them in place.
**Organize collection** works there too, renaming on the server itself; Move to Trash, junk
clean-up and Copy install link work on this computer's folders only. A mounted share also still
works as an ordinary folder.

**Q: Does it keep the computer awake or rescan all the time?**
No. **Look for changes automatically** (in Folders) rescans only while the app is open, never
keeps the computer awake, and after the computer wakes the wait starts over instead of scanning
at once. A rescan reads only what changed, so it takes seconds. **Cmd/Ctrl + R** in
**Games** scans now.

**Q: What do "Duplicate" and "Reclaimable" mean?**
A game is a duplicate when more than one **full copy** of it is on disk (updates and DLC never
count). Reclaimable is the space held by every full copy but the largest. In a duplicate's
details, **Keep the largest copy, free …** moves the others to the Trash.

**Q: Can it install games on my PS5?**
Yes. With a console connected, every card shows whether that PS5 has the game ("Installed ·
1.04") or a newer update the collection holds, and the chips filter to games it lacks (**Not
installed**) or has updates and DLC to install for (**Updates & DLC to install**). A game's details offer **Install on this PS5** (with its update
and DLC), **Install update**, **Install DLC**, and **⋯ → Bring this PS5 up to date** queues every
newer update and missing DLC at once. Installs go through the normal install queue (base, then
update, then DLC), streamed from this computer. A game kept only as a folder, image or archive is
sent with **Send to PS5** on its page or converted with **Convert…** instead.

**Q: What is "Copy install link"?**
A link a PS5 can install the package from by itself, for a package installer or browser running
on the console. It works for the PS5 it was made for; in **Serving n** (Games header) you can
let any device on your network fetch it instead, for an installer on another console. The link
carries a random code, there is no folder listing, and only the packages you share can be
reached. A link lasts until you stop it (one at a time, or **Stop all**) or the app quits;
nothing stays published after that. **Copy all links** copies every one at once.

**Q: My updated PS4 game showed version 01.00 and was offered its update again.**
Fixed in 12.6.30. The app now reads a PS4 game's version where its update keeps it, so the game's
page, update installs and cheat matching see the real version (01.32, say, instead of 01.00).

**Q: What does Organize collection do, and can I undo it?**
It organizes packages, images (`.exfat`, `.ffpkg`, `.ffpfs`, `.ffpfsc`) and extracted game folders
under `Platform / Game ID - Title`, relative to each configured collection root. Packages and
images are named `Title - Game ID - vVersion - Region - KIND` with their original format's
extension. Extracted game folders move intact with the same name and no added extension;
their internal files are never individually organized. Archives must be extracted first.
DLC is filed with its game, split packages (`_0`, `_1`, …) move together, and inferred package
kinds are marked `_UNSURE`. Extra copies of the same release and format are marked `DUPLICATE`.

You see every move first and can untick any. Items with unreadable or missing metadata are
listed as left alone, with a reason. Already organized items stay put. Existing names are
reserved rather than merged or overwritten. Moves rename items, never copy them. Every run
can be undone from **Earlier runs** in the same window. A collection root that is itself an
extracted game stays put; choose its parent folder to organize it.

A folder on a saved server (SMB, FTP, SFTP, WebDAV) is organized on that server. Items stay
within their configured root, and a connection that drops stops the run where it is, with
Undo still putting back whatever moved. On WebDAV emptied folders are left in place because
its directory delete could remove contents. FTP checks destination names before renaming;
another program creating the exact same destination between that check and the rename could
have its file replaced.

**Q: What are the junk files, and is cleaning them safe?**
A Mac writes a hidden `._` file beside every file it copies to an exFAT drive (each one takes a
whole cluster), plus `.DS_Store`, `.localized` and `Icon` files. No console reads them. **⋯ →
Clean up junk files** finds them, shows what it found and removes them when you confirm. A `._`
file is removed only when it carries the Mac's signature; a file that merely starts with `._`
is left alone. **Remove new `._` files after each scan** keeps them from piling up. On a Mac the
same window can stop Finder writing `.DS_Store` on network and USB drives, and turn Spotlight
off for the drive your games are on (macOS asks for your password).

**Q: Where does Move to Trash put files?**
In the system Trash (Recycle Bin on Windows), so they can be put back until it is emptied. Only
a copy the collection knows can be moved, and you confirm first. Docker, a server without a
desktop, Android and iPhone have no Trash: there the button is hidden unless you turn on **Allow
deleting copies for good** in **Games → Folders**. Then it reads **Delete…**, asks you to
confirm every time, and the copy is gone for good.

**Q: Does it work in the web UI, Docker and Android?**
Yes. The Collection runs in the engine, so in the web UI or Docker it lists the games on the
engine's disks (add the folder from the in-app browser). On Android the folder is picked with
the in-app browser too; the online title lookup for a game that names nothing is not available
there.

**Q: What does the ⋯ menu on a game in the Games grid do?**
It works on that game without opening its page. **Install update** and **Install missing DLC**
appear when the connected PS5 has the game but lacks what this computer has. **Convert…** opens
the best copy in Workshop (a folder before an image, archive or base package). **Make it
smaller…** opens a big PS5 folder or plain image in Workshop set to a compressed image (.ffpfsc).
**Cheats…** opens Cheats with the game selected. **Backport…** appears when the game is
installed but asks for newer firmware than the PS5 has. **Check** reads its copies back.
**Hide from Games** leaves a title out of the grid and its counts (an app, say); the **Hidden**
chip then lists what you hid, and **Show in Games** brings one back. Nothing changes on the PS5.

**Q: What does "Check the copy" check?**
That the copy is whole and readable before you send it. A PS5 debug package is checked against
its own digests. A .zip, .7z or .rar has every file unpacked in memory and its checksum checked.
A game folder or image has every file read back, and must have `eboot.bin` and its param file.
Anything else (a retail or PS4 package, a copy on a server) is read from start to end, which
finds a copy that is cut short or on a failing drive, but not one whose bytes are wrong. The
result appears under the copy on the game's page. Checks run one at a time on this computer.

**Q: How do I send several games, or send to more than one PS5?**
Press **Select**, pick games, then **Send to PS5…** and tick the consoles. Each PS5 gets only what
it lacks: the game's package, or its folder, image or archive, plus newer updates and DLC for the
games it has. Games it already has, up to date, are left alone. The same bar queues the picked
games in Workshop, checks their copies or hides them.

**Q: What are "Needs FW", "Cheats" and "Could be smaller"?**
"Needs FW 10.00" means the game asks for newer firmware than the connected PS5 has; it may not
start unless it is backported. "Cheats" means the cheat repositories have cheats for it. "Could
be smaller" lists PS5 games of 4 GiB or more kept as a folder or uncompressed image; **Queue them
in Workshop** builds compressed images of them. How much room that saves depends on the game.
After updating, the firmware needed shows once the next scan has read each item again.

**Q: Can I get a game from my PS5 into the Collection?**
Yes, when the PS5 has it as a folder or image (a dump). Open the game in **Games**: under **On
the PS5's drives**, **⋯ → Copy to Collection** downloads it into your first Collection folder on
this computer and scans. Under **On <console>**, a game that runs from a folder or image has
the same item. A game installed
from a package cannot be copied this way: its installed files are encrypted.

# Installing packages

## Install a package

**Q: Can I install fake packages from the desktop?**
Yes, in **Upload & Install**. Drop or choose a PS4 `.pkg` or a PS5 `.fpkg` (a fake package
often keeps the ordinary `.pkg` extension) in the same drop zone as everything else, then press
**Install**. PS5Upload asks the PS5 whether it can connect to this computer and picks the way that
works; the other one is behind **⋯** beside it:

- **Stream & install**, whenever the PS5 can reach this computer: the PS5 installs straight from this computer. No copy is
  put on the PS5 first, so it needs room only for the installed game. This is the most reliable way.
- **Upload & install**, when it can't: the package is copied to the PS5 first
  (`/user/data/ps5upload/pkg_library/`), then installed from that copy. The finished row says the
  copy is still there and deletes it with one press; copies stay listed under **Already on the
  PS5**, each with **Install**, **Reinstall** and **Delete**.

The card says what the PS5 already has of the game and how much room it needs. Anything that has to
be asked (reinstall over the game, too little space) is asked when you press **Install**, not after
the package has been sent.

The note at the top of the screen shows **the two ways to play a fake PS5 package** side by
side: install it (with kstuff loaded; on firmware 11.61 to 13.60 the latest kstuff, with
fake-package support up to 13.60), or mount it with Kraken Mount (choose **Copy as a file** and
send it to a folder Kraken Mount scans). Each way lists what it needs, and the mount side says
when Kraken Mount is running on the PS5. PS4 fake packages are installed, on any firmware. What is installing or waiting shows in the screen's queue
and in the progress bar, and keeps going when you open another screen. Installs from a link or
an archive (**From a Link or an Archive**) and from the PS5 or a USB drive (**Already on the
PS5**) are in the small "Or install a package" row under the drop zone.

**Q: Can I change the name a game installs under?**
Yes, for fake packages. Pick the package in **Upload & Install** and its card shows **Name on the
PS5**. Type the new name and press **Change name**, then install. The name is changed inside the
package file itself (a few kilobytes are rewritten, nothing is copied), and a box applies it to
every language the package has a name in. A game that is already installed keeps its name until
you install it again. Official packages, split packages, and packages on a server or already on
the PS5 keep their name, and the card says why.

**Q: Stream & install or Upload & install: which one?**
Press **Install**: it streams, and copies the package to the PS5 first only when the PS5 can't connect
to this computer (see "Stream & install fails before the PS5 downloads anything"). Choose **Upload &
install** yourself, behind **⋯**, when you want to keep packages on the PS5 to reinstall later
without the computer. Upload needs free space on the PS5 for the copy as well as for the installed game.

**Q: Can I install to the M.2 drive or extended storage instead of internal storage?**
Yes, but you choose it on the PS5, not in PS5Upload. The PS5 installs every package (Stream &
install, Upload & install, a link, a package already on the PS5) to the drive set in its own
settings, and its installer takes no drive from the app, so PS5Upload can't pick one per install.
On the PS5:

1. Open **Settings › Storage › Installation location**.
2. Under **PS5 games and apps**, choose console storage or your M.2 SSD.
3. Under **PS4 games and apps**, choose console storage, your M.2 SSD, or USB extended storage.
   PS4 and PS5 games are set separately, so check both.
4. Start the install in PS5Upload.

The install queue says this too: click **Installs to your PS5's Installation location** for the
steps. It lists the free space on every drive a game can install to, because it can't read
which one is chosen. Game folders aren't installs: they go to the drive you pick under
**Destination** in **Upload & Install**.

**Q: Can I Stream & install several packages at once?**
Yes. Pick or drop them together in **Upload & Install**: the list's main button is **Install** with
how many packages there are. They install one after another, a game before its update and DLC
whatever order you picked them in, and anything else in the same list (game folders, images, files)
uploads as usual in the same click. If a game fails to install, its update and DLC wait for it:
**Retry the game**, or **Install anyway**. If the PS5 could not reach this computer for several of
them, **Send all by upload instead** on the queue copies them to the PS5 first.

**Q: How do I install from a download link, and which of the three ways do I pick?**
In **Upload & Install**, open **From a Link or an Archive** (or **From a link** under the drop
zone) and paste a direct link to a `.pkg` under **Install from a link**.
A link that serves a package installs even without ".pkg" in its address. Then choose who fetches
it:

- **Stream through this computer** (the default): this computer downloads over several
  connections and passes it straight to the PS5. Usually the fastest, nothing is saved to disk,
  and it works when only this computer can reach the link (a private server, a VPN). Keep the
  computer awake until it finishes.
- **The PS5 downloads it**: the PS5 fetches the link by itself and you can close the app once it
  has started. The PS5 must be able to reach the link, and its progress shows on the PS5, not in
  the app. If the PS5 cannot fetch it, the app streams it through this computer instead.
- **Download here first, then install**: this computer saves the whole package, then installs
  it. The slowest and it needs disk space, but a link that expires or drops part-way only costs
  a retry of the download.

**Skip the certificate check** is offered for the two ways where this computer makes the
connection (your own server, or a site with an out-of-date certificate). It cannot apply when
the PS5 downloads the link itself.

You can give a link a **name**. The name is shown in the queue, in Tasks and under **Recent
links** instead of the address, so with several links in play you can tell them apart and retry
the right one. Recent links are kept per console; use one again with **Use**, rename it or
remove it.

**Q: Can I install packages that are inside a ZIP, 7z or RAR?**
Yes: **Upload & Install → From a Link or an Archive → Install packages from an archive**. Only the `.pkg` files in the
archive are unpacked, straight to the PS5 (nothing is extracted on your computer), and installed
one by one: the base game first, then its update, then DLC. If an install fails, the unpacked
files stay on the PS5 so you can retry. To install only some of them, untick the others in the
list before you start.

- A **multi-part RAR** (`.part1.rar`, `.part2.rar`, …) works: choose the first part and keep the
  others in the same folder.
- A **password** is asked for when a RAR needs one. Password-protected ZIP and 7z files are not
  supported.
  - To not type it every time, open **Saved archive passwords** in the same card and add the
    passwords you use, or tick **Remember this password** when you are asked for one. PS5Upload
    then tries them by itself, for archives from links, archives you choose and RAR uploads, and
    asks only when none fits. Up to 50 are kept, sealed, on the computer PS5Upload runs on; they
    never go to the PS5, and the list shows only how long each one is and its last character.
    **Remove** takes one out.
  - An old RAR (RAR 4) whose file names can be read without the password can only tell a wrong
    password by unpacking a file. PS5Upload checks with a small file of the archive; when it has
    only large ones, it asks you instead of trying the saved passwords.
- If the archive is **behind download links**, open "The archive is behind download links" in
  the same card and paste the links, one per line: to an archive, to every part of a split one, or
  to packages. The files are downloaded to the computer PS5Upload runs on (`Downloads/ps5upload`),
  which needs room for all of them, then unpacked and installed. You can close the page meanwhile,
  and the PS5 can be off: PS5Upload waits for it. To pick the packages yourself, untick **Then
  unpack and install everything**, and press **Choose packages…** when the files are there. The
  downloaded files stay on the computer; delete them when you are done.
  - The game is installed before its updates and DLC, whatever the order of the links, and a game
    that comes in several files (`Game_0.pkg`, `Game_1.pkg`, …, or `Game.pkg`, `Game.pkg.0`, …,
    or `Game.pkg.001`, `Game.pkg.002`, …) is installed as one package. The same holds for an
    archive you choose yourself.
  - **Cancel** keeps what has arrived of an unfinished file, so **Retry** goes on from there;
    **Clear** removes it.
  - Archives are unpacked to the drive you chose in **Volumes** (**Store package copies here**)
    while it is connected, otherwise to the PS5's internal storage. Packages that are only stored
    in a ZIP or RAR (not compressed) are installed from the archive and need neither.

Every install runs through ps5upload's own on-console installer (port `:9115`). The app sends it
when it is not already running, alongside the helper, so the connection does not drop. An install
is reported done only once the console has pulled the whole package and the result checks out.
A link that serves a `.pkg` installs even without ".pkg" in the URL.

**Q: Stream & install fails before the PS5 downloads anything?**
Also asked as: **Stream & install doesn't work for a PS4 package, but file transfer works.**
Uploads and file transfers are connections from this computer to the PS5. **Stream & install**
is the other way round: the PS5 connects back to this computer and downloads the package from
the engine, on port **19113** by default. So a stream install can fail where everything else
works. Check, in this order:

- **The firewall.** Allow ps5upload through this computer's firewall; on Windows, for both
  **Private and Public** networks (Windows often treats a home network as Public). On Windows a
  failed install names the network adapter and whether Windows treats it as Public, with
  one-click fixes. In Docker, publish port 19113 and set `PS5UPLOAD_PKG_HOST_IP`.
- **The same network**, with any **VPN off** on this computer.
- **The PS5's proxy** set to **Do Not Use** (Settings → Network → Settings → Set Up Internet
  Connection → your connection → Advanced Settings).
- **The ELF loader on port 9021** still running: the app sends its on-console installer through
  it when the installer is not already running.

To test the connection, open **Connection › Health Check**: its **PS5 can reach this computer**
row has the PS5 try to connect to this computer and says why it could not. A failed stream install in the queue explains this and
offers **Retry via upload**, which is **Upload & install**: it copies the package to the PS5
first and installs from that copy, so it works without the PS5 reaching this computer (it needs
free space on the PS5 for the copy).

**Q: How do I turn a game folder into an installable package? (Workshop)**
Open **Workshop** (or press **Convert first** on a game, folder or image in **Upload &
Install**). Workshop is one column, top to bottom: **① Game** (the only place games are added),
**② What to make**, **③ Options**, **④ Build & install** and **⑤ Queue**. Pick a decrypted game
folder or an `.exfat` / `.ffpkg` image under ①. The app checks it has what a launchable package
needs and builds a fake package on your computer, compressed the way Sony's packages are. It
reads games from the console through the helper, so ftpsrv is not needed. Then choose **Stream &
install** or **Upload & install**, or keep the package. Several games, or a folder of games, go
into the queue and are made one after another; a game set to install or upload goes on to
**Upload & Install**'s queue once it is made.
Before installing it, load the payloads under "Which payloads must be running before I install a
package?". Keep the game files you converted from.

**Q: How do I turn a game folder into a game image (`.ffpkg`, `.exfat`, `.ffpfs` or `.ffpfsc`)?**
Open **Workshop**, pick the game folder on your computer under **① Game**, choose **A game
image** under **② What to make** and the format under **③ Options**, then **Make game image**:

- **.ffpkg (UFS2), recommended**: what ShadowMount+ recommends for most games.
- **.exfat**: for the games that only work like content on an external drive.
- **.ffpfs (PFS), experimental**: experimental in ShadowMount+ 1.7. File names inside must be
  plain ASCII (the app lists any that are not before it starts), and the image's own name is
  kept to 63 characters, the longest ShadowMount+ mounts.
- **Compress it into a .ffpfsc** (any format): usually 40–60% smaller, slower to make, and
  always mounted read-only. It is compressed as it is written, so only the compressed file is
  ever on disk. Three levels: **Fast** (quickest, a little larger), **Balanced** (the default:
  almost as small, several times faster to make) and **Smallest** (a second, stronger encoder on
  every block, several times slower for a little more). The level only trades build time for
  size: every level writes the same kind of blocks and checks each one against the console's
  decoder rules, so none is more stable than another. If Balanced saves you only a gigabyte or
  so on a game, Fast is a fine choice. A **package** works the same way: Fast, Balanced and
  Smallest make the same game and only trade build time for size. The one choice that changes
  what the console reads is **Stored**, which skips compression; try it if a compressed package
  installs but will not start.
- **AMPR LZ4 asset packs** (`.exfat` only, not with `.ffpfsc`): for games that read their files
  through AMPR, the data is packed into LZ4 asset packs that the game's own `ampr_emu`
  (`fakelib/libSceAmpr.sprx`) reads back, so the image is smaller while executables, system
  files and already-compressed media stay as they are. The option says when a game cannot use
  it; compress those into a `.ffpfsc` instead.

`.ffpkg` and `.exfat` images keep some free space (0.5% of the game, between 64 and 512 MiB)
so a read-write mount has room for saves or a small patch.

Every image is checked twice: before writing (names and size), and after: it is read back
through its own reader, every name, size and folder is checked in full, and a seeded sample of
the file data (about 1%) is compared byte for byte with the source. Only then does it get its
name. Tick **Full verification** to re-read every byte of the output instead; it takes longer.

Nothing is installed. Copy the image to a folder ShadowMount+ watches on the PS5 (for example
`/data/homebrew`, with **Upload & Install**), and ShadowMount+ mounts it and puts the game on the home
screen. On a PS5 on firmware 13.60 with
ShadowMount+ 1.7, a game image made by the app in each of `.exfat`, `.ffpkg`, `.ffpfs` and a
compressed `.ffpfsc` mounted, registered and ran its game. A folder that is on the console or on
a saved server cannot be made into an image from here; copy it to this computer first.

**Q: Can I convert a PS4 update or add-on (DLC)?**
An update, yes, by merging it into its game; an add-on with files becomes a folder; an add-on
that is only a licence has nothing in it to convert. Only fake packages with the usual all-zero
passcode open, as for PS4 games.

- **An update** (a `.pkg` whose PARAM.SFO category is `gp`) holds only the files that changed,
  and the console normally lays it over the installed game. ShadowMount+ mounts one image or
  folder per game and has no such layer, so an update goes into its game: pick the update (or the
  game) under **① Game**, then the other half under **Merge into the game**, and make an image or a
  folder. The app checks that both are for the same title ID and that the update's version is
  newer than the game's. The result is the game at the update's version: the game's files with
  every file the update carries in place of the game's own, the files it adds, and the update's
  PARAM.SFO (made a game's again). This is how merged backups are made. The game can be a PS4
  package, an image or a folder; an update that stores differences instead of files (a delta
  update) is refused. An update on its own can't become an image or folder: it isn't a game.
- **An add-on with files** (category `ac`) becomes a folder of its files only, never an image or a
  package. ShadowMount+ doesn't mount add-ons, so a game reads them only where it looks for them
  itself, for example a folder inside the game.
- **An add-on that is a licence** unlocks something the game already has and holds no files.
- Not yet tried on a console: a merged game, and an add-on folder in use.

**Q: Can Workshop make a PS4 package, or save straight to my NAS?**
Both (12.0.0).

- **A PS4 package:** pick a PS4 game, or a PS4 game merged with its update, and choose **A PS4
  package (.pkg)** under **② What to make**. It is a fake package made with the usual fake keys:
  the game's files stay as they are (nothing is compressed, all languages are kept), and every file
  is read back and compared before the package is kept. Stream or upload it to install it like
  any other PS4 package.
- **Straight to a server:** for a game image or a folder, set **Save to** to **A server, straight**
  and choose a server you saved under **Connections** and a folder on it (SMB, NFS, FTP, SFTP or
  WebDAV). It is written there as it is made and read back there before it gets its name; nothing
  is stored on this computer. On SMB, NFS and SFTP a build that was cut off picks up where it
  stopped; FTP and WebDAV start the file over. Images work as plain `.exfat`, `.ffpkg` or `.ffpfs`,
  or `.exfat` with zstd packs.

**Q: Can Workshop do its work on another drive, so the output drive isn't doing everything?**
Yes. Set **Work folder** under **③ Options** to a fast drive with room for the whole result (in
Docker, a folder mounted into the container). Server copies, unpacked archives, LZ4 packs and the
build with its read-back all happen there; only the checked result goes to the **Output folder**:
a rename on the same drive, otherwise a copy shown as **Move to output** (read back in full with
**Full verify**). If the move fails or is stopped, the result stays in `ps5upload-work/` and
converting the same game again with the same settings only finishes the move: a server archive
isn't copied again and an archive isn't unpacked again, and **Full verify** or **keep both**
doesn't count as other settings. You never have to clear it by hand: converting with other
settings, or a game on this computer changed since, removes it and builds anew, and one no
conversion comes back for is removed after 7 days. Empty, or the same folder as the Output folder,
everything happens in the Output folder. A work folder inside the game folder being converted is
refused. Builds sent straight to a PS5 or a server don't use it, and neither does an archive
unpacked with **Free the archive's space while it unpacks**: once the archive is gone, that
folder is the game's only copy, so it stays in the Output folder.

**Q: Can Workshop leave out languages I don't use, to make a game smaller?**
Yes, but it's a risk. Under **③ Options**, open **Leave out languages (advanced)** and press **Find
languages**: it lists the languages the game's file and folder names point to (like
`lang_fr_voice.archive`, `pakchunk1-fr.pak` or `Localization/fr-FR/`), each with its size, file
count and a few example files. Nothing is ticked; tick the ones to leave out and it shows about how
much that saves. Only names are matched, never what is in the files, so check the examples. A game
that needs a file you left out may crash, freeze while loading, or have no voices or text, also if
the PS5's language is changed later; a game update may fail or need the files back. Your game
folder is not changed, so keep it and convert again with nothing ticked if the game misbehaves. The
choice is for that one build only. Not for PS4 games.

**Q: Can the finished package keep the name of my file?**
Yes. Turn on **Name the package like its source** in the Workshop's options. Off, a package is named
after the game's content ID, which is the name a PS5 uses itself.

**Q: Can my computer shut down when the Workshop's queue is done?**
Yes, in the desktop app: turn on **Shut down this computer when everything is done** in the queue. It
also waits for uploads, installs, a running save backup and a running stream, and shows a countdown of
a minute first, so you can still stop it.

**Q: How do I convert a game to zstd packs (the smallest size)?**
It's in **Convert**, in every desktop build (Windows, macOS, Linux) and the Docker image; no extra
tool is needed, and Minion's **Convert** section does it on the PS5 itself. Pick the game under
**① Game**: a dumped game folder, a package, an image, a `.zip`/`.7z`/`.rar` holding one game, or a
game already on the PS5. Choose to make an **image** (`.exfat`, `.ffpkg` or `.ffpfs`) or a
**folder**, then tick **zstd asset packs (smallest, for ShadowMount+)** and pick a level (1 is
fastest, 19 is smallest). The game's files go into zstd packs and quer3q's ampr-emu-ng goes in as
`fakelib/libSceAmpr.sprx`; every file is read back through the packs before the result is kept.
zstd packs work for any PS5 game: one that doesn't read its files through AMPR gets the runtime
too (new, so keep the original until the packed one has started). The result plays only when
ShadowMount+ mounts it, and Convert can turn a packed game back into plain files. If a packed game hangs at startup, see "A game in
zstd packs hangs at startup" under Troubleshooting.

**Q: Can I add games to Workshop's queue while one is converting?**
Yes. While a game is being made, pick or drop more under **① Game** (also **On the PS5…**, or
**Convert first** from elsewhere): they go into **⑤ Queue** and are made one at a time after it,
in order. With **Start the queue when you add something** on (Settings › Uploads, the default)
nothing else is needed; off, they wait until you press **Convert N queued**. A game set to
install still goes on to **Upload & Install**'s queue once it is made.

**Q: My game is in asset packs. Can I make an ordinary package from it?**
Yes. In **Workshop → Convert**, choose **A fake package (FPKG, .pkg)** for a game kept in zstd or
LZ4 asset packs, and **Unpack the asset packs** is already ticked: the package holds every file as
a plain file again, so it is about as large as the game was before packing. **Leave out the AMPR
emulator**, under it, is off unless you tick it: it isn't known yet whether every game runs
without the emulator.

**Q: Can I pause a conversion, or make it use less of my computer?**
Yes, both. While a game is being made (or an archive unpacked) in Workshop, ④ has **Pause** beside
**Cancel**. Paused, the work stops where it is and uses no processor or disk until you press
**Resume**; the games waiting in ⑤ wait for it, and **Cancel** still works while paused.
To keep your computer quick while converting, turn on **Use less of this computer** (under ④, or
Settings › Uploads › This computer). Converting then uses about half your processor and lets other apps go first,
for the processor and the disk. It takes longer. You can switch it on or off while a conversion runs.
There is no "use 60% of my CPU" slider on purpose: Windows, macOS and Linux don't keep to a
percentage the same way, while fewer cores at background priority gives the computer back at once
whenever anything else needs it.

**Q: What does "Rebuild AMPR index" do?**
A backported game whose `eboot.bin` reads its files through libSceAmpr is served by `ampr_emu`,
which looks every file up in `ampr_emu.index` and trusts the sizes there. If the folder changed
since the index was made (trimmed, patched, dumped again), the game can crash or stop at start.
Packages and images Workshop builds always carry a fresh index; **Rebuild AMPR index** (under
① once the game is checked) makes one for a game you play as it is:

- **A folder on this computer or on the PS5**: the index is written again at the game's root,
  from its files. The game's own index is kept once as `ampr_emu.index.bak`. It says how many
  files it lists and whether the old one was different.
- **An `.exfat`, `.ffpkg` or `.ffpfs` image on this computer**: an edited copy
  (`<name>-edited`) with the new index; the image itself is not changed. An image on the PS5 has
  to be copied here first.
- **A `.ffpfsc`**: compressed and read-only, so it is not edited. **Convert again** makes a fresh
  `.ffpfsc` with a new index.

It only shows for a game that uses libSceAmpr.

**Q: Can I install a package that is already on a USB drive?**
Yes. Plug the drive into the PS5; packages on it show in **Upload & Install → Already on the PS5**
(or **On the PS5 or USB** under the drop zone) with an **Install** button. The app first copies the package to internal storage on the console
(drive to drive, fast), because Sony's installer cannot read the exFAT USB mount directly.

**Q: What is the difference between `.pkg`, `.fpkg`, and `.ffpkg` here?**
`.pkg` and `.fpkg` are accepted by **Upload & Install**. The app validates their
actual header instead of trusting the suffix: PS4-style packages use a CNT
container, while a finalized PS5 package uses an FIH envelope with an embedded
CNT. `.ffpkg` and `.ffpfs` are UFS filesystem images and remain in the mount /
Files workflow; they are not sent to Sony's package installer.

For a PS5 FIH package the app also reports **fake/debug** versus **retail** from
the envelope. Installing a retail package can be useful for reinstalling owned
content or applying an official update, but installation does not grant a
license—the console still needs a valid entitlement to launch licensed content.
PS4 CNT fake-versus-retail classification requires a deeper cryptographic probe,
so the app leaves it unknown rather than guessing from `.pkg` or a filename.

The A53/PPR patches are a separate mount-time PFS-key path; they do not disable
Sony's package-registration policy. Package installation still relies on
kstuff's ShellCore installer patches and Sony's AppInst installer.

**Q: I have a base game and an update. Does the order matter?**
Yes: install the **base first**, then the update, then DLC. They share an ID but live in separate
places (`/user/app/<id>/` and `/user/patch/<id>/`) and never overwrite each other. The app warns if
you try an update before its base, since Sony's installer would accept it and install nothing.

**Q: The app says a package is "installed but may not launch".**
The app confirms the game landed before reporting success. If the install was accepted but the
content never appeared (usually missing kernel patches), it says so. If a title will not start,
reinstall from the console's **Package Installer** (Settings → Debug Settings → Game).

**Q: I am installing an update. Is my installed game safe?**
Yes. The app reads the real "update vs full game" flag from the package and applies an update on
top of your game, then checks the game's version went up and tells you if it did not. If an
update will not go through the app, use the console's **Package Installer** (Settings → Debug
Settings → Game → Package Installer).

**Q: "Port 9021 is not open on <ip>", but I loaded an ELF loader.**
9021 belongs to the **ELF loader**, a separate jailbreak component, so the problem is upstream of
ps5upload. In order:

1. **Does your loader take payloads from the network?** Some autoloaders start their own `elfldr`
   that takes them only from the PS5 itself: it's in the process list, but no computer reaches it.
   Start the standard `elfldr` (from ps5-payload-dev) in Payload Manager, then press **Send helper**.
   To keep it after a restart, put it at the end of Payload Manager's autoload list. Port 9021 is
   then open to your home network.
   If yours doesn't and an older helper runs, press **Update for the next restart** under the message
   (from 14.0.6): it replaces the helper file your autoloader starts and keeps the old one beside it.
   Then restart the PS5.
2. **Is 9021 your loader's port?** `elfldr` uses 9021; some bundles use another port or have no
   loader. If yours differs, set it in **Payloads → Send payload**.
3. **Did it start?** Autoloaders silently skip failed payloads. Re-run the jailbreak and watch for
   the loader's notification.
4. **Did the console sleep or reboot?** Everything jailbreak-side is lost on reboot, and rest mode can
   stop it too.
5. **Right IP?** Check Settings → Network → Connection Status; a stale DHCP lease is common.
6. **Can your computer reach it?** "AP / client isolation" on the router blocks device-to-device
   traffic; wired Ethernet avoids it.

If **Add a PS5 › Scan** finds the console but 9021 is closed, the loader is the problem;
if discovery finds nothing, it is the network.

**Q: A PS4 `.pkg` update won't install.**
If the console rejects one, that is Sony's verdict. Usual reasons: the **base game is not
installed**; a **version mismatch** (a 1.05 patch will not apply over a 1.02 base); a **different
content id or region**; or the jailbreak **lacks live kernel patches** (kstuff / fpkg-enable).

**Self-hosted / web UI:** the engine must carry the installer ELF. Released engine binaries, the
official Docker images and an engine built from a full checkout include it; otherwise point
`PS5UPLOAD_PAYLOAD_DIR` at a folder that holds `ps5upload-installer.elf`.

**Q: The app says a PS4 game or update has damaged add-on IDs. What does that mean?**

Its `param.sfo` has a broken `SERVICE_ID_ADDCONT_ADD_` entry, often only a line break and spaces. A
PS4 ignores that. A PS5 reads these entries of every installed game a few minutes after it starts,
and its system software can crash on a broken one, whichever game you are playing. Several people
reported this; we haven't tried it on a PS5 ourselves.

- **Not installed yet:** use another copy of that game or update.
- **You only have this copy:** merge the update into the game in the Workshop, or make a new package
  from the game there. The new package no longer has the damaged IDs.
- **Already installed, and the PS5 crashes about 3 minutes after every start:** delete that game or
  update on the PS5, before those 3 minutes are over. The app's **Health Check** names the installed
  games that have the problem, and keeps its last result for when the PS5 is off.

**Q: My PS5 switched off while a game was being dumped. What now?**

On firmware 14.40 and 14.42 this has happened to several people with Grand Theft Auto VI, once after
hours and once within seconds. We don't know the cause yet. For others the same dump finished.

- **Don't use what was copied.** From 14.0.12 on, such a dump has a `dump-incomplete.txt` in its folder,
  and the app and the Workshop call it incomplete. An older one can look whole although it isn't.
- **Start the same dump again to go on.** With the same drive and the same choices, it keeps the files that
  arrived whole and copies the rest. If the game was updated in between, or you choose something else, a
  half-copied game starts over. If the game was complete and only an add-on was cut off, the app then says
  that this drive already has a dump: delete or rename it to start over. For a dump to a drive on the PS5 this needs the helper of version 14.0.13 or newer.
- **Look after the drive.** If it was being written to, copy anything important off it first, and only
  then let Windows check it.
- **Send us a report** (**Bug Report** › **Create report**) once the PS5 is on again. It helps most when
  it's made before you try again.

**Q: The dump left some files out. Is it broken?**

Usually not. A game can list files your PS5 doesn't have: parts for the other PS5 model, another
language, or a download that isn't finished. They can't be copied, so they are left out, and
`dump-missing.txt` in the dump's folder names them. If you see files there your game needs, let its
download finish on the PS5 and dump it again.

**Q: How do I back up my users and account IDs?**

Accounts › **Back up user information** › **Download user information (.txt)**. The file lists
every user on the PS5 with their user ID, account ID (hex, decimal and base64), how the account
is activated and its sign-in details, and how to restore an account ID. A save belongs to the
account ID, not the user's name: after a reset, or a crash that loses a user, add a user on the
PS5, give it the old account ID in Accounts › Users (activate it), then restore its saves from a
backup. Keep the file private. It has no passwords or Remote Play keys. Make one again whenever
you add a user or change an account.

**Q: Can I move my saves from a PS4 to my PS5?**
Experimental: Save Data › **Move saves from a PS4**. Turn on the jailbroken PS4's FTP
server (GoldHEN's, usually port 2121), enter its address, pick its user and games, and copy them
to this computer (your save-backups folder; set one in Automatic backups first). Then pick the
PS5 user: it must have the PS4 account's ID (Accounts sets it; a save follows the account ID),
and each game must already have a save on that user (start it once on the PS5 and save). Each
PS5 save is backed up before it is replaced, so you can put it back from the game's save backups.
The PS4 is never written to, and no users, system files or trophies are changed. PS4-format saves
on a PS5 have mixed reports: try one game first. Moving trophies is not offered: it needs
renaming system folders and rebuilding the database, which can leave a user unusable.

**Q: Where do I see a game's trophies?**
Open a PS5 game under **Games**: when it is installed on the connected PS5 and has trophies, the
**Trophies** card lists them with their grade, what was earned and when. With several PS5 users you
choose whose. A hidden trophy shows its name only after **Show it anyway**.

This card only looks: the app can't unlock, change or move trophies. There is no card for PS4 games (the
PS5 keeps their progress encrypted), or before a game was started once on that PS5.

**Q: Can I back up my trophies?**
Yes, to keep them: under **Backup & Restore › Back up**, tick **Trophies**. For every user, the PS5's
own trophy files are copied, for PS5 games and for PS4 games. Nothing on the PS5 changes. PS4 games'
files are encrypted; they are copied as they are, and the app can't show what is in them.

The app can't put them back yet. That hasn't been tested on a PS5, so a restore leaves them in the
backup folder and says so. The files hold the ID of the account they belong to: don't share them.

**Q: What can I do in Save Data?**
Save Data shows one row per game and user, with a line saying when it was last backed up. What
people do there, most common first:

- **Don't lose progress** (a crash that damages a save, a reinstall, a firmware update or a new
  jailbreak): turn on **Automatic backups** (a folder on this computer) and the engine keeps
  copies of every game's save. **Back up now** makes one at once (while the game runs it waits
  for the save to sit still). **Restore…** lists the game's backups; Restore puts one back.
- **Put a save on another account on this PS5**: **Copy to… › Another user on this PS5** (see
  below).
- **Go on from another PS5's backup**, also while that PS5 is off: **Restore to another PS5…** on
  the backup (see below).
- **Take a save to another PS5, or give it to a friend**: **Copy to… › Save as a file for a
  friend or another PS5**, then on the other PS5 **Copy to… › Load a save file**.
- **Use a save you downloaded** (a 100% save, say): **Copy to… › Load a save file**, if it was
  shared from PS5Upload. A save folder copied off another console as it is can't be used this way.
- **Look inside or edit a save** (save editors): **Open** mounts it on the PS5 and shows it in
  Files; **Close & write back** puts your changes into the save. It compares the opened copy with
  the save byte by byte, so an edit is written back even when the file's date didn't change (on
  some firmware, 9.60 for one, it doesn't). "Nothing changed" means the copy really is the same.

A game's save is often several parts (files such as `sdimg_STARBOARD` and `sdimg_sce_sdmemory`
in its folder, which the app names "STARBOARD" and "main save"). Back up, Restore, Copy, Save as
a file and Load a save file always take every part together. The console also keeps its own
backup copy of each part (`sdimg_sce_bu_…`); those are never offered as saves. Open works on one
part at a time and asks which when there are several.

After a save is loaded, copied or restored, the console's own backup copy (`sce_bu`) still holds the
old save until the game saves again, so the PS5's own "restore from backup" (offered when it finds
a save damaged) could bring the old one back. Start the game and save once to bring it up to date.

**Q: Move a save to another account on the same PS5**
From 10.6.0, PS5 saves only. On the save, **Copy to… › Another user on this PS5** lists the
console's other users. Those with a save of the game can be picked; for the others it says what to
do first: start the game once as that user and save, then come back (the PS5 has to make that
account's own save; PS5Upload only puts files into one). Confirm, and every part of the save is
put into theirs, which the PS5 then keeps as theirs. Their current save is backed up first (set a
folder in Automatic backups) and put back if anything fails. Close the game first. If the other
user's save lacks a part this one has (the game hasn't made it for them yet), nothing is changed
and the message names the part: play on as that user until the game saves it, then try again.
To take a save to another PS5 instead, use **Save as a file for a friend or another PS5**.

**Q: Can a friend's save work on my PS5 under my account?**
Experimental, from 10.0.1, PS5 saves only. A save is encrypted and records the account it belongs
to, so copying your friend's save files over, or switching to their account
ID, doesn't work. Instead your
friend picks **Copy to… › Save as a file for a friend or another PS5** on the save in Save Data:
the app saves every part of the save, decrypted, as one `.zip` without the owner's account
details. On your PS5, start the game once and save so you have a save of your own, close it, then
pick **Copy to… › Load a save file** on that game and choose the `.zip`. Each part goes into your
save's part of the same name, and the PS5 encrypts it again as yours: no account ID change needed.
Your save is backed up first (set a folder in Save Data › Automatic backups) and put back if anything
fails. Both consoles need PS5Upload, and the game must be the same title ID (same region). Some
games check more inside the save itself; if one won't load it, restore your backup with
**Restore…**. A file saved by 10.6.0 or later needs 10.6.0 or later to load; files from earlier
versions still load.

**Q: Can saves back up to my NAS?**
Yes. **Save Data → Backups to a network share**: pick a folder on a saved server (SMB, or any server
under **Shared Folders**), then back up every few hours or each time you close a game, for the
consoles and users you choose. Each copy is read back from the share and checked before it counts,
and a bad one is deleted. Restore any version from the game's page; the current save is backed up
first.

**Q: Can I move a save between consoles, profiles or game regions?**

- **To another user on this PS5:** yes. **Copy to…** on the save, or **Restore to another user…** on
  a backup (that account must have a save of the game).
- **To another PS5:** yes. With both on, **Copy to… › Another console**. With the first one off,
  from a backup of it: see the next question. Or as a file, with **Copy to… › Save as a file for a
  friend or another PS5**.
- **To another version of a PS4 game** (another region, or the digital edition of a disc): yes, with
  **Copy to… › Another version of this game** on the save. Start the other version once as the same
  user and save, in every slot the save uses: its save is backed up, then replaced by a copy of this
  one, which the console loads under the other title ID.
- **To another version of a PS5 game:** no. It does not convert PS5 title IDs or regions, and
  renaming a GTA V (or other game's) title folder does not convert a save.

Download a backup of the target save before trying a restore. The target must
already list a save for that title: launch the game once to create it. From 10.6.0 a restore
from the backup folder puts the save back as it was if the upload fails part way.

PS4-format restore has unresolved reliability reports. Closing the game or
restarting the console may help some cases, but is not a verified fix. If a restore
still fails, include the title ID, game/app/helper versions, backup origin, whether
the account and console match, and the exact error or a bug-report bundle.

**Q: Can I restore a backup from one PS5 to another while the first one is off?**

Yes, for PS5 saves, with the backups in your backup folder or on your network share. This is new and
not tried on a real PS5 yet.

1. In **Save Data**, find the backup. With the PS5 you want to play on selected, press **Restore…**
   on the game, or open **Backed up, not on this PS5**. Backups from your other PS5s say which one
   they're from. With the PS5 that is off selected, look under **Backed-up saves**.
2. Press **Restore to this PS5…**, or **Restore to another PS5…** and pick the PS5.
3. Pick the user who gets the save, and confirm. The game must be closed on that PS5.

What happens: the PS5 first tries to open the backup. If it can't, PS5Upload uses the copy for other
PS5s that is kept with it, if there is one (see the next question). Without one it stops there and
your saves are not touched. Then the save there now is backed up, and the one from the backup becomes that user's.
If a step fails, the save there before is put back. A user with no save of this game gets one, if
they have saved any PS5 game on that PS5 before.

Good to know:

- **Different firmware:** we don't know if it works. What we measured is a save made on one PS5
  opening on another when both ran firmware 13.60. A backup may not open on a PS5 with another
  firmware; then only its copy for other PS5s is left to try, and that hasn't been tried on a real
  PS5 either. Or it opens and the game still doesn't accept the save. If the game says the save is
  corrupted, close it and restore the backup made just before (**Restore…**, "Before a shared save"
  or "Before a copy").
- **The game** must have the same title ID (PPSA number) on both PS5s.
- **PS4 saves** can't be restored to another PS5 yet.
- **Backups that don't say which PS5 they're from:** a PS5 tells its ID only while **Remote Play** is
  turned on in its settings, so these show no PS5's name. They can be restored too. On the PS5 you
  want to play on they're listed as from a user who isn't on this PS5. **Restore** makes the save the
  user's there as well: the save there now is backed up first, and put back if the backup can't be
  opened.

**Q: Will my save backup still help when the PS5 it is from is reset or gone?**

It may. A backup holds the save the way the PS5 keeps it, sealed, and only a PS5 can open that. What
we measured: a sealed save made on one PS5 opened on another when both ran firmware 13.60. Between
two different firmwares nobody has tried. So backups you start yourself (**Back up now**, **Save to
USB**, and **Backup & Restore**) also keep a copy for other PS5s: the save's own files, in a second
`.zip` ending in `_decrypted.zip`. It is made on the PS5 the save is on, so it can't be added after
that PS5 is reset. The copy is new, and putting one into a save has not been tried on a real PS5
yet.

- **Restoring** uses the sealed backup first. If the PS5 can't open it, the copy is used by itself.
  It can only go into a save of the same game that the user already has: start the game once as
  that user, save, close it, then restore. The save there is backed up first and put back if
  anything fails.
- **Games that give every save a name of its own** can't take the copy: the user on the other PS5
  never has a save of the same name for the files to go into. For such a game only the sealed
  backup is left, on a PS5 that can open it.
- **No copy is made** of PS4 saves, while the game runs, or if the PS5 can't open the save. The
  backup is made all the same, and the app says that the copy is missing.
- **Automatic backups** make one only if you turned on **Also save a decrypted copy of each backup**
  (with the folder layout **By user**).
- **With an older helper on the PS5** no copy is made, by a backup you start or an automatic one:
  that helper writes a save back when it reads one. The app says so. Send the helper again, then
  back up again.
- **The copy is not locked to your PS5 or account**, so don't share it. To make none, switch off
  **Backups you start yourself also keep a copy for other PS5s** in **Save Data › Backup
  settings**.

**Before you reset the PS5**, open **Backup & Restore › Back up** and press **Check the saves**. It
lists saves with no backup found outside the PS5, saves whose last backup may be older than the
save, and saves with no copy for other PS5s. It looks in your backup folders, on the network share,
on the USB drives you save to, and in the folder you last chose there.

- **The M.2 drive is not counted.** A reset can erase it too, and Sony's advice is to take it out
  first. Keep a backup on a USB drive or on this computer as well.
- **A USB drive that isn't plugged in** is named as a place that couldn't be looked at.
- **Backups anywhere else are not counted**, such as one made with **Back up to a .zip on this
  computer** into another folder.
- **Older backups are compared by their time.** A backup made with this version notes what the save
  was, so the check knows whether the save changed since. For an older backup it compares times
  and lists the save again when it can't be sure: back it up once more.

**Save files that are in no backup** (names starting with `sdimg_`, copied by hand for example): in
**Save Data**, press **Restore from a USB backup…**, then **Look on the drive** or **Look on this
computer…**. The game is shown if a folder is named after its ID (such as `PPSA01234`); otherwise
you say which game it is. The PS5 opens them first, away from your saves. If it can't, nothing
changes. If the files say they are from another game than the one you picked, the app names that
game and changes nothing. Such files have no copy for other PS5s. PS4 saves can't be restored this
way.

Each backup also notes the game, the firmware of the PS5, the user, the app version, and the save's
time and size when it was made, in a small text file beside it that ends in `.about.json`. An older
backup has neither, and works as before.

**Q: Where does an Android save backup go?**

The **Backup** button writes a dated `.zip` to Android's **Download** folder
(`/storage/emulated/0/Download`). The success notification shows the full path.
Open your phone's Files app → Downloads and look for the title ID/game name.
**Save to USB** is a separate action using the configured PS5 USB backup path.

**Q: Can I install a split package (`*.0`, `*.1`, …)?**
No. An install takes one package file, and the parts of a split package are not one on their own.
Join the parts into one `.pkg` first.

**Q: Where do uploaded packages live, and are they cleaned up?**
At `/user/data/ps5upload/pkg_library/<ContentID>.pkg`, and they stay so you can reinstall. Remove
one with **Delete** on its row, or turn on **Auto-delete each package from the PS5 after it
installs**. A **Stream & install** never leaves a copy on the PS5.

To keep the copies on another drive (an M.2 or USB drive), open **Volumes** and press **Store
package copies here** on that drive. This only moves where the copies are kept. It does not
change where games are installed: the PS5 decides that in its own Storage settings.

**Q: What is ps5upload keeping on my PS5, and how do I clean it up?**
**Volumes → Kept by ps5upload** lists the folders the app writes on each drive (package copies,
package temp files, save backups, test files) and how much each holds. **Clean up** empties the
temp and test folders. Your package copies and save backups are only opened from there, never
deleted. **Health Check → Leftover files** also removes unfinished files from interrupted
transfers, package temp copies older than an hour and old speed-test files, and shows the list
before deleting anything.

**Q: How do I get space back on the PS5?**
Open **Clean Up** (in the sidebar; also in PS5Upload Minion on the console). It finds what takes
space for no reason: updates of games that are gone, leftover `.pkg` files on any drive (your
package library is skipped), ps5upload's own temp files, download files of removed games and
leftovers of removed games. Updates of games you still have are listed too, unticked, with a
warning that the game goes back to its base version. You see sizes and a total first, nothing
is removed without a confirm, and saves are never touched.

**Q: How much room does each game really take, and can I remove only a part of it?**
Open **Clean Up** and press **Show games by size**. Every installed game is listed, largest first,
with the size of each part: the game, its update, its add-ons, the saves of all users, and its
screenshots and clips. A game that runs from a folder shows **Size not known** until you press
**Measure size**. "At least" before a size means that the PS5 could not read everything.

Tick the parts that should go; nothing is ticked beforehand. PS5Upload shows what it would remove and
asks first. Each part then says whether it is gone or why it stayed, with **Try again**. Nothing is
removed while the game runs or while an upload, install or backup is under way.

**Saves are never deleted by PS5Upload.** Delete them on the PS5, in **Settings › Saved Data and
Game/App Settings**, and make a backup in **Save Data** first. When you remove a game, its saves stay,
and its screenshots and clips stay too unless you tick them. Saves and captures of games that aren't
installed are listed at the end: keep them if you may play the game again.

A part without a tick box says where it can be removed instead: on the game's page, or in the PS5's
**Settings › Storage**.

---

## Install routes: what works for what (support matrix)

Most "the installer is broken" reports are really "this route doesn't work for
this kind of content on this firmware". Find your content in the left column,
then use a route marked **works**. Error toasts in the app link here.

The routes:

- **Stream & install** — the PS5 downloads the package from this computer (or
  the engine) over your network. Nothing is staged on the console.
- **Upload & install** — the package is copied to the console first and installed
  from there. A phone can only use this route.
- **Folder dump + ShadowMount+** — a decrypted game folder on the console's
  drive, mounted by ShadowMount+. No package, no installer.
- **exFAT image + ShadowMount+** — the same game as a single `.exfat` /
  `.ffpkg` image, mounted by ShadowMount+.

| Content | Stream & install | Upload & install | Folder dump + ShadowMount+ | exFAT image + ShadowMount+ |
|---|---|---|---|---|
| **PS4 package** (base game) | Works. The most reliable route; PS4 fake packages play on every firmware. | Works on FW 13.60 from 6.3.1 (a 3.6 GiB base installed over itself on both of our consoles). Before 6.3.1 Sony refused it with `0x80B2116F`; see the firmware note below. | Works (PS4 folder dumps). | Works. |
| **PS5 package** (fake / FPKG game) | Installs. **On firmware 11.61 to 13.60 it plays with the latest kstuff (fake-package support up to 13.60).** The other way to play it: Kraken Mount mounts the package. | Same as Stream. | Works for a decrypted PS5 dump — the route people use on 13.60. | Works — also the route used on 13.60. |
| **PS5 homebrew app** (for example Itemzflow, `IV0002-ITEM00001`) | Works and launches, including on FW 13.60. | Works. | n/a | n/a |
| **Patch / update** | Works (verified: a PS4 base plus its patch, streamed). Install the base first. | Works on FW 13.60 from 6.3.1 (a PS4 1.00 base took its 1.04 patch this way). Install the base first. | n/a — copy the update into the game folder. | n/a |
| **DLC** | Works after its base is installed. | Works after its base is installed. | n/a | n/a |
| **FPKG made by Convert** | Same as the content type above. | Same as the content type above. | Convert output is a package, not a folder. | Convert can start from an `.exfat` image. |
| **Folder dump** | n/a | n/a | **Works** — see "My uploaded game won't launch" for the recipe. | Convert the folder to an `.exfat` image first. |

Firmware notes:

- **Upload & install (`0x80B2116F`):** fixed in 6.3.1. It was our bug, not a limit of the PS5:
  the install request we handed Sony was a few bytes short, so Sony read leftover memory and
  sometimes took the package for a patch. That refused every Upload & install, and made some
  Stream & installs fail at random until the helper was sent again. Measured on FW 13.60 (two
  consoles): refused every time before, accepted every time after. FW 9.60, 11.20 and 5.10
  (`0x80B2150F` there) showed the same refusal and should be fixed by the same change, but we
  have not been able to test them since. If you still see it, the app serves the package from
  the engine as a second try, and offers **Retry with Stream**.

### What the common messages mean

- **"This PS5 never reached this computer" (`0x80431064`, `0x80431068`,
  `0x8041013d`).** The console could not open a connection to the engine.
  Allow ps5upload through the firewall (on Windows, for both Private and Public
  networks), keep the PS5 and the computer on the same network with any VPN
  off, and set the PS5's Proxy Server to "Do Not Use". If the address in the
  message is not your computer's LAN address (a VPN, virtual-machine or
  container address), set `PS5UPLOAD_PKG_HOST_IP` to the LAN IP (for example
  `192.168.1.20`) and restart the engine. In Docker, use host networking or set
  `PS5UPLOAD_PKG_HOST_IP` to the Docker host's LAN IP and publish port 19113.
  **Upload & install** works without this connection.
- **Proxy blocked the stream (`0x80431084`).** In the PS5's network Advanced
  Settings set Proxy Server to "Do Not Use", or use Upload & install.
- **`0x80B2116F` (or `0x80B2150F` on FW 5.10).** Sony took the package for a
  patch and refused it. Before 6.3.1 this was a bug in ps5upload's install
  request, not a problem with the file or the route: update to 6.3.1 or later
  and let the app send its helper again. If it still appears, use **Stream &
  install** from a computer and send us a bug report.
- **"The PS5 declined the install."** Under it the app shows Sony's error code and what
  it means, and how far the console got: refused before downloading anything (the package
  itself), stopped part-way (the connection), or refused after downloading it all (free space,
  or the content failed the PS5's checks). No code at all? Check the PS5's Notifications.
- **`0x80B21104`.** Check free space first. The PS5 installs games to the
  drive set in its own **Settings › Storage › Installation location**, not to
  the drive with the most room, and it answers `0x80B21104` when that drive is
  too full: a large game failed this way with an M.2 drive short of space and
  509 GB free on internal storage. Free space on that drive, or set the
  installation location to a drive with room, then install again. A big game
  needs about 1.2 times its package size free there (players report 260 GB+ for
  a 216 GB package). The app checks every drive a game can install to before an
  install and after this error, and names a drive that looks too small; it
  cannot read the PS5's setting, so check which drive it is.

  With enough space, the PS5's installer would not accept this particular
  package; other packages install on the same console. Reported with recent
  PS5 games on older firmware (a 2026 game on FW 9.60). It is not the
  package's "required firmware" field: in our test a package demanding FW 14.00
  installed on a 13.60 console. The likely causes are a package built with
  tools newer than the console's firmware reads, or one that is not a
  fake-signed (FPKG) build. Use a package made for your firmware (a backport),
  or install the game without the installer: copy its game folder, or a game
  image for ShadowMount+, with **Upload & Install**.
- **`E2-80B22410`.** The PS5 shows this code itself. Most likely it means that
  the PS5 could no longer get the package, for example because the install was
  stopped while it was starting. Install it again and keep PS5Upload open until
  it's done. We have also seen it with a full M.2 drive, so check the free
  space on the drive set in **Settings › Storage › Installation location** on
  the PS5. If it stays, send a bug report from the app.
- **`CE-108255-1`.** Another code the PS5 shows itself, usually when a game or
  app fails to start rather than when an install fails. See "My uploaded game
  won't launch"; if it appears right after an install, the checks there
  apply.
- **"View product" instead of Play, or "missing base entitlement".** The
  console treats the title as one you have not bought. An update or DLC
  installed without its base game, or a package whose entitlement is not
  present, shows this. Install the base game first.
- **"This PS4 game isn't playable on PS5".** The console's own message for a
  PS4 title it will not run. It has been seen with an update installed without
  its base and with fake-package support not loaded. Install the complete
  package (base first) with kstuff running, and see "My uploaded game won't
  launch".

# Console and tools

## Console tools

**Q: Where are my PS5 screenshots and video clips?**
In **Screenshots & clips**: one screen with a tab for each. Preview and download them to your
computer, sort either tab by date (newest or oldest first) or by size, and select some to delete
them. Each row has a small preview picture, on phones and in the browser too. There it is kept after
the first look (at most 64 MB for all consoles; **Settings › Clear cached artwork** removes it). New
ones wait while an upload, an install or Remote Play runs on that PS5, and a row whose picture the
PS5 doesn't have shows a plain icon.

**Q: Downloading a screenshot or folder under `/original_user` fails.**
On some setups (kstuff with ShadowMount+, for example) the console's `/user` resolves to
`/original_user`, the same data under its other name, and the helper refused to read from there
(#531). Since 9.0.1 it reads `/original_user` (read-only: writes still go to `/user`), so those
downloads work again once the PS5 runs the current helper.

**Q: What does the play time in Games actually track?**
**Games** can sort by **Recently played**, and each game's page says how long it was
played. That counts any game you launch, however you launch it — with your controller, from
the PS5 dashboard, or from this app. It works by watching the console's
process list, so it has no idea *how* a game was started.

Two things to know before you trust the numbers:

* It only counts time **while the helper is loaded and the console is awake**.
  Play time during a reboot or rest mode is never seen.
* It polls every 30 seconds, so a very short session can be missed
  entirely. Your history survives sending the helper again.

The **Recently Played** list is separate — it reads the console's own app
database, so it shows titles regardless of whether the tracker was
running.

A game's page in **Games** also uses the **console's own** play time: when the app tracked
nothing it shows that number, and when the two differ by a minute or more it adds "… by the
console's own count". That number is the total the PS5 keeps for the game, added up for every
user on the console. For a game the PS5 keeps no total for,
it adds up every session the PS5's log still has. Before 13.1.0 only the newest session was
read, so a game played for days could show a few hours (#1072); send the helper again after
updating.

**Q: How does the play time card count "my year"?**
**Activity & Logs › Stats** shows your play time as a card you can save as a picture: all time, or
one year. All time is the total the PS5 keeps for each game. That total does not say when you
played, so a year is counted from one of two other things, whichever knows more of that year. The
two are never added.

* **The PS5's own log of game sessions.** The PS5 notes every finished session: the game, when it
  ended, how long it was on screen, and which of its users were in it. From 14.0.21 PS5Upload reads
  that log each time it reads the play time, and keeps the sessions on your computer, so they stay
  when the PS5 drops them later. How far back the log reaches differs from PS5 to PS5. Send the
  helper to the PS5 again after updating: an older helper cannot read the log.
* **The totals, noted from day to day.** Each time PS5Upload reads the play time it notes every
  game's total for that day. This begins on the day PS5Upload first read your PS5's play time.

If what is known does not reach back to 1 January, the card says since when it counts, for example
"since Sep 11, 2026". "With gaps" means the PS5 had already dropped some sessions before PS5Upload
could read them (the app was not opened for a long time, for example), so some play after that day
may be missing. Nothing is estimated. A session counts for the year in which it ended.

When the sessions name more than one user of the PS5, a list above the card lets you pick **All
users** or one of them. A session that two users played together counts for both. The saved
picture never names a user.

**Play my year**, next to a year's card, shows the same numbers as full-screen slides: your top five
games with their art, your trophies, when you played, and who played if there were several users.
**Save as HTML** keeps them as one file that opens in any browser and loads nothing from the
internet; with **All users** picked it names the users, with one user picked it names nobody. The
app keeps each game's art with the play history, so a game you delete later still has it. For one
deleted before that, it looks up the name and art online.

The sessions stay in PS5Upload's own data folder on your computer, for three years. Nothing is sent
anywhere. A bug report only carries numbers about them (how many sessions, games and users, and the
first and the last day): no game, no user and no list.

A PS5 tells its ID only while **Remote Play** is turned on in its settings. Without the ID
PS5Upload cannot tell two PS5s apart, so it keeps nothing of that PS5: the card then counts a year
from what the PS5's log holds at that moment.

Reading the PS5's session log has not been tried on a real PS5 yet. If your year stays empty with
the current helper, a bug report shows us what your PS5's log looks like.

**Q: What is the Cheats screen?**
It applies memory patches to a **running** game. A watcher polls every few seconds for a game
process, applies always-on patches and the ones you switched on once the game is ready for them,
and keeps them applied. Cheat files download from
community repositories inside the screen. Native JSON, SHN trainer XML and encrypted MC4 files all
work, with game names, filters and a notification when cheats load. Cheats change nothing on disk
and stop when the game does.

**Q: Do my cheats come back after the PS5 restarts?**
Yes, from 9.5.0, while the **cheat engine** is on. The helper remembers the engine switch, so once it
is on (or you switch a cheat on, which turns it on), the cheats you switched on, and the game's
patches, apply by themselves each time their game starts, also after a reboot, with only the
autoloaded helper running. Turn the engine off (in the app or in Minion › Cheats) and it stays off.
Before 9.5.0 it started off with every helper start, so after a reboot Minion showed your switches as
On while nothing was applied (#550). While the engine is off, Minion now marks those switches
**Saved** and has a button to turn the engine on.

If a game closes within 30 seconds of its cheats being applied, twice in a row, or the console or
helper stops during those 30 seconds, the helper pauses that game's cheats and says so on the TV, so
a cheat that crashes a game can't do it again on every start. Switch any of that game's cheats to
resume.

**Q: Why does the app refuse a cheat on firmware 14?**
Most cheats change a game's program code. On some PS5s with firmware 14.00 and later, the PS5 crashes
as soon as that code is read or changed, so from 14.0.11 the helper leaves it alone and tells you why
the cheat wasn't switched on. Cheats that only change values in the game's memory, such as money or
health, can still work. Older firmware isn't affected.

For others these cheats worked on firmware 14. From 14.0.14 you can allow them: turn on **Allow cheats
that change program code** in **Cheats**, in the app or in Minion on the PS5. It is off until you turn
it on, and each PS5 keeps its own setting. It's shown only on firmware 14.00 and later, with an
up-to-date helper.

- **Your PS5 can crash** the moment such a cheat is switched on, or when its game starts with the cheat
  left on. Save your game first.
- **If it crashes at the start of a game,** the helper pauses that game's cheats by itself, so it
  shouldn't happen again and again. Turn the setting off if you don't want to try any more: the helper
  then leaves program code alone, as before.
- If you turn the setting off while such a cheat is on, the cheat can stay in the game until you close
  the game.

**Q: My cheat is On but doesn't seem to work.**
Look at the small line under its switch (Cheats, the game's page, Play's Game panel, Minion ›
Cheats); it shows what happened in the running game, not only the saved switch. From 10.7.2:
- **Applied ✓**: the helper wrote it and read it back.
- **Waiting for the game to load…**: the game's code (or the part the cheat patches) is not loaded
  yet. The helper tries again every few seconds for as long as the game runs and applies it as soon
  as it can. Before 10.7.2 it tried once, right when the game started, so a cheat could stay On
  without being applied until you switched it Off and On (#627).
- **Couldn't apply: …** with the reason, such as a cheat made for another game version. It is not
  tried again until the game restarts, or you switch it Off and On.
- **The game changed this; not touched**: the game wrote something else there, so the helper leaves
  it alone.
- **Applied N s after the game started — if it has no effect, restart the game with it on** (from
  10.7.6): it is applied, but late. Some patches change a setting the game reads only once, in its
  first seconds: Red Dead Redemption 2's "Unlock FPS" is one. Written after that read, the patch
  reads back as applied and does nothing, and switching it Off and On can't help, because the game
  doesn't read the setting again. Leave it On and restart the game: the helper hears the game start
  and writes saved cheats as soon as the game's code is loaded, usually well under a second in.
  Before 10.7.6 it looked only every 3 seconds, so such a patch landed 3 to 9 seconds in and worked
  only by luck. The line also says this when the helper didn't see the game start (it was sent, or
  the cheat engine turned on, while the game was already running).

While the game runs, the helper also re-reads what it applied. If the game puts its original code
back (a loading screen, coming back from rest mode), the cheat is applied again; if that keeps
happening (more than 5 times in 2 minutes) it stops and says so. The TV shows one notification when
a game's cheats are applied, and one for each cheat that couldn't be applied or that the game
changed.

**Q: Can a JSON cheat file keep to one game version, or switch a cheat without a notice?**
Yes, from 13.1.21, with two optional keys (#1175). A file without them works as before.

```json
{
  "name": "Game", "id": "PPSA01234", "version": "01.004.000",
  "_version_lock": true,
  "mods": [
    { "name": "Infinite ammo", "type": "checkbox", "_silent": true,
      "memory": [{ "offset": "0x1A2B3C", "on": "90 90", "off": "89 07" }] }
  ]
}
```

- **`"_version_lock": true`** (on the file): its cheats apply only when the installed game's version
  is exactly the file's `"version"`: a PS5 game's content version (`01.004.000`) or a PS4 game's
  version (`01.32`). On any other version nothing in the file is written, its switches can't be
  turned on, and Cheats, Play's Game panel and Minion › Cheats say "Made for version X; this PS5
  has Y". A cheat that was already on can still be switched off. A locked file with no `"version"`,
  or a game whose version can't be read, never applies.
- **`"_silent": true`** (on a cheat): switching it on or off, and applying it when the game starts,
  shows no notification on the TV, and it isn't counted in "N cheats applied". A notice that it
  couldn't be applied, or that the game changed it, is still shown.

**Q: What is Play? Where did Remote Play go?**
From 10.0.0, Remote Play is called **Play** and sits right under Home in the sidebar (and in the phone tab bar). It is the same thing: your PS5's screen streamed into the app, played with a controller, the keyboard or touch, and it wakes the console from rest mode on its own. Home shows a **Play** card (Play, or Continue the last game); a game's page has **Play** (start the game and stream it here) next to **Launch on PS5** (start it on the TV only); search has "Play {game}". Everything else in the app works without it, and the Home card can be hidden (Play › Set up brings it back). "Remote Play" is still the name of the console's own feature underneath, so the PS5's setting keeps that name.

**Q: How do I set Play up? (np-fake-signin, pairing, and the rest)**
Open **Play › Set up** (or Set up Play on Home). It is a checklist that reads the console every few seconds and ticks each step by itself: connect to the PS5 (the helper running), sign in to a user, give that user an account ID (Accounts), sign the account in offline with np-fake-signin (**Sign in** in the checklist gets it from its project page and sends it; restart the PS5 afterwards, run your jailbreak and send the helper again, and the step checks the sign-in by itself once the console is back), turn Remote Play on (one button, and allow it for the user on newer firmware), let the PS5 be woken from rest mode (only the console shows these settings, so you tick that one yourself), pair this app (one button), and play. The open step is always the next one to do.

Need help setting up Remote Play on a jailbroken PS5? This video by Modded Warfare walks through it step by step: [Play Online with your friends via Remote Play on a Jailbroken PS5!](https://youtu.be/Q5JqpK48Bjc). The console side (the jailbreak, the kernel patcher and the sign-in payload) isn't part of PS5Upload, so the video is the best place to start for it. Play uses the PS5's own Remote Play, so that has to work on the console first; once it does, the checklist above takes care of the rest.

**Q: How do I play my PS5 in my car, on a laptop or away from home?**
1. At home, set up Play once (**Play › Set up**), then open **Play › Another device** and press
   **Get a code**. It works once, for 10 minutes.
2. On the other device, open **ps5upload.phantomptr.com/me** (in a car, **/car**) and type the code.
   If that device has the PS5Upload app, use **Play on this device** under Play › Another device.
3. Choose **Remember** there, and next time you only press Play.

PS5Upload at home wakes the PS5, starts the stream and ends it about a minute after you left.
Nobody has to be at home, but the computer (or server) with PS5Upload must be on and online, and
the PS5 on or in rest mode. Whoever has the code plays as you, so use it only on your own devices;
**Forget** takes a device off at any time. If the PS5 asks for your login passcode, you type it on
the other device; it goes to the PS5 and isn't kept. One device plays at a time, and a PS5 that is
already streaming to another PS5Upload is left alone. Needs **Invites work: Anywhere**
(Settings › App › Play Room).

**Q: How do I get full screen in a Tesla?**
Park the car and press **Full screen** on ps5upload.phantomptr.com/car. Most cars keep their
address bar, so the page then offers the way through YouTube: tap **Full screen**, then **Go to
Site** on YouTube's page, and you come back without the bar. That view may have a memory of its
own and need your code once more. The car's browser decides all this, so it can change with an
update; if it doesn't work, open **Having trouble?** there and send us a photo of the line it shows.

**Q: How does Remote Play work on a phone?**
Held upright, the picture is at the top and its controls are under it: **Full screen**, **Stop**
and a **⋯** menu with Stats, Screenshot, Record a clip, Picture in picture, Settings and volume. In full screen held upright,
the on-screen controller sits below the picture. Turn the phone sideways while playing and it
goes full screen by itself (turn it back to return to the page); the only control then is a small
**⋯** handle at the top. Taps on the picture or the controller are always play: they never leave
full screen or stop the stream. Back leaves full screen and keeps playing; **Stop** is in the ⋯
menu. The screen stays awake while you play, and Settings has the controller's size and opacity.
In the Android app, full screen hides the status and navigation bars (swipe from an edge to see them) and holds the phone in landscape.

**Q: How do I press the PS button?**
On the PS5, a short press of PS opens the control center (the cards along the bottom), and holding
it for about a second goes to the home screen. On a controller the PS5 hasn't seen before, PS
brings up "Who's using this controller?". Every way below sends both: a tap is a short press, and
holding is a long press for as long as you hold.

When you play on your own PS5 (Play), with the stream playing and the app in front:

- **Your controller's PS button** (DualSense or DualShock 4, by USB or Bluetooth), or the home
  button of another controller (Xbox, Switch Pro, 8BitDo, Stadia), where the system lets it
  through (see below).
- **The PS button on the stream's bar** (computer): click it for a short press, keep the mouse
  button down for a long one. Its tooltip names the key.
- **The H key.** Tap it or hold it. Change it under Play › Settings › Controls › Keyboard controls.
- **Phone or tablet:** **PS** at the bottom middle of the on-screen controller (hold it for the
  home screen: it says so while you hold), or in full screen the **⋯** menu's **PS** (tap it, or hold it
  for the home screen; the menu closes when you let go).
- **Create + Options together**, once you turn on Play › Settings › Controls › Controller buttons ›
  **Create + Options together send PS** (on an Xbox controller: View + Menu). It is off by default
  because some games use the two together. Hold both for a long press.

When the controller's own home button does nothing:

- **Windows with an Xbox controller:** Windows' Game Bar takes the Xbox button. Turn that off in
  Windows Settings › Gaming › Game Bar ("Open Game Bar using this button on a controller"). Even
  then the app may never be given the Xbox button, so the app shows a tip once and the bar's PS
  button, H, or Create + Options are the sure ways.
- **Steam running:** with Steam Input on for your controller, Steam takes the home button. Turn
  Steam Input off for that controller in Steam's controller settings, or close Steam while you play.
- **Mac, iPhone and iPad:** while a stream plays, the app asks the system to leave the PS button to
  the game instead of its Games overlay. On an iPhone or iPad the system only agrees when the
  controller's Home button setting (Settings › General › Game Controller) lets apps use it; if not,
  use the on-screen PS or the **⋯** menu.
- **Android:** the app takes the PS button from Android's Home while a stream plays. In a browser on
  Android, PS is Android's Home: use the page's PS button.
- **A TV remote** has no PS button: connect a controller, or a keyboard and press H.

The app never uses the PS button for itself (no menu, no leaving full screen), so a press only ever
goes to the PS5. While Play's Settings or a box (passcode, typing) is open over the stream, the
controller is the app's and the PS5 gets nothing.

**A friend joining your Play Room** (in a browser, in the app, or on a phone) sees "Who's using this
controller?" on your TV after their first press. To answer it:

1. Press **PS**: their controller's PS button, the **Press PS** button in the page's "One more step
   on the TV" card, the **PS** button on the page's bar, **H** on a keyboard, or **PS** on the
   on-screen controller.
2. Move to **Add User › Play quickly** (or their own user) with the D-pad, the left stick or the
   arrow keys. The cursor starts on the host's profile: never pick it, that ends the host's game.
3. Press **✕** (Enter on a keyboard). A ✕ on the host's profile never reaches the PS5, so it
   can't be picked by accident.

If the host has **Block PS & Create for friends** on (the default), friends have PS only while they pick a user;
after that their PS does nothing and the page says so. Someone watching (a viewer) has no
controller: nothing they press reaches the PS5. On PS5Upload Play (a friend's PS5), hold **OPTIONS +
TOUCHPAD** for the PS button. With a phone as the controller for Play on your computer, use **PS** on
the phone's on-screen controller.

**Q: On a phone or tablet, how do I press L3, R3 and PS, and type?**
The on-screen controller (in the app on a phone or tablet, and on the page a friend opens from a
Play Room link) has both sticks, the D-pad, the face buttons, L1, R1, L2, R2, Create, Options, PS
and a touchpad strip.

- **PS:** the **PS** button at the bottom middle. Tap it for the control center, hold it for the
  home screen. In full screen the **⋯** menu has **PS** too.
- **L3 and R3** (pressing a stick in): the on-screen sticks can't be pressed in. Connect a
  controller by USB or Bluetooth, or a keyboard: **F** is L3 and **G** is R3. In Play on your own
  PS5 you can change the keys in **Play › Settings › Controls › Keyboard controls**, and make
  another button of a controller send L3 or R3 in **Controller buttons**.
- **Touchpad:** slide on the strip to swipe, tap it to press it.
- **Typing:** when a game or the PS5 opens its keyboard, a text box shows over the stream and your
  phone's keyboard opens. What you type goes to the PS5 as you go, in any language. **Done** keeps
  it, **Cancel** drops it.
- **Touchpad mode:** the **Controller / Touchpad** switch over the picture turns the screen into
  the PS5's mouse: drag to move, tap to click, two fingers to right-click or scroll. **⌨** opens
  your phone's keyboard and types as a real keyboard on the PS5, with a US layout: only English
  letters, numbers and symbols. For other letters, use a text box on the PS5. Touchpad mode needs
  the PS5's keyboard and mouse to be available (the helper running); otherwise the switch says why.
- **Size and opacity:** **Controller size** and **Controller opacity** in Play's settings. **On-screen
  controller** chooses when it shows: on touch screens, always or never.

**Q: What is Hush, and why does Play ask to pause it?**
Hush is a third-party payload that stops the console recording gameplay. It also turns off the
encoder Remote Play needs, so with Hush on a stream has no picture. When you start Play, the app
asks to pause Hush (about 20 seconds) and turns it back on when the stream ends. **Always pause Hush
for Remote Play** in Play's settings skips the question. If the app closes during a stream, Hush's
card under **Payloads → On your PS5** offers to turn it back on. **Play › Set up** has a step for it,
which ticks itself when Hush is off or not loaded.

**Q: Do a DualSense's adaptive triggers, haptics and motion work in Play?**
Yes, in the desktop app, with the DualSense connected to the computer. Turn on **Play › Settings ›
Controls › DualSense effects**; it applies from the next start. Games then set the triggers'
resistance as on the PS5, and the gyro and accelerometer reach the console. Haptics play on a
controller plugged in with a USB cable; over Bluetooth they become rumble. On a Mac, set the
controller to 4 channels in Audio MIDI Setup for haptics. The touchpad works too, finger and click.
On Android it works with the controller on a USB cable: see the next question.

**Q: Android: how do I get a DualSense's adaptive triggers in Play?**
Plug the DualSense or DualSense Edge into the phone or tablet with a USB cable that carries data, and
turn on **Play › Settings › Controls › DualSense on a USB cable**. Android asks whether PS5Upload may
use the controller, and asks again each time you plug it in. It may add that the app could record
sound with it, because a DualSense has a microphone; PS5Upload does not use its microphone or
speaker. From the next start, games set the triggers and the light bar, vibration goes to the
controller, and its touchpad and motion work too. This is experimental: it has not been tried with a
real controller yet. Over Bluetooth nothing changes: Android gives apps no way to the triggers there.

While a stream plays and PS5Upload is in front, the app has the controller for itself. Android gets it
back when the stream ends, when you turn the setting off, and when you leave the app. If the app ever
closes by itself during a stream, the controller may stop working for all of Android: open PS5Upload
again, or unplug the controller and plug it back in. A **Bug Report** says what happened with the
controller.

On a PlayStation Portal, **The Portal's own controls** does the same for its built-in controller, and
**Fine vibration**, just below it, plays the game's detailed vibration there instead of plain
vibration. Fine vibration is new, off at first and not tried on a Portal by us; where it can't play,
you get plain vibration as before.

**Q: Can Play show HDR?**
Yes, as an experiment: **Play › Settings › Picture › Video format › HDR**. It is offered only where
it can work: an HDR screen, a device that decodes HEVC Main10, and a browser that draws HDR (WebGPU,
as in Chrome or Edge). If it doesn't work, the app says so and goes back to Auto. Sharpening,
upscaling and colour stay off in HDR.

**Q: How do I type into the PS5's on-screen keyboard in Play?**
When a game or the PS5 opens its keyboard, a text box shows over the stream with the console's text
in it, and a phone opens its own keyboard. What you type reaches the PS5 as you go. Enter or Done
keeps it, Esc or Cancel drops it, and the box closes when the PS5 closes its keyboard. The game gets
no keys or controller presses while you type. It is experimental.

**Q: A game says Remote Play isn't available, or the picture goes black.**
Some games and apps forbid Remote Play: the stream is refused when they start, a "can't be streamed" notice appears during the stream, or the picture turns black. That is the game's own setting, not a fault in the app. **Remote Play Unlock** (by earthonion) patches the PS5's Remote Play service so those games stream: open **Payloads**, find Remote Play Unlock and load it; the PS5 shows "Remote Play prohibition patch applied". It works on firmware 3.20, 10.01, 12.00, 12.70 and 13.60 and refuses others by itself. The patch lives in memory only, so load it again after every reboot (it is not needed per game); to have it loaded each boot, add it to your autoloader (in Payload Manager, **Load at boot**). It runs once and exits, so it never shows as running. A black picture with every game is something else: see "What is Hush, and why does Play ask to pause it?"

**Q: Can I play on the PS5 itself while Play (Remote Play) runs, for example to Go live or host a Play Room?**
Yes, with a second PS5 user. A pairing in PS5Upload belongs to **one PS5 user**, and Play always
streams as the user it was paired as: Play shows it under Start as **Streams as**. When a
controller at the PS5 picks that same user, the PS5 ends the stream (its own rule; the app can't
turn it off). So the stream runs as a second user, and you play on the couch as your main user
with your saves.

Set it up once:

1. In **Play**, press **Stream as another user…** (or **Play › Set up › Add another PS5 user**).
2. On the PS5, switch to the second user (an extra account, signed in, with Remote Play allowed
   like the first). The guide sees the switch by itself when the helper runs.
3. Press **Pair**. Your main user's pairing is kept, and Play now streams as the second user.
   With more than one paired user, **Play as** next to Start picks which one.

Then each time:

1. On **Play**, check that **Play as** (or **Streams as**) shows the second user, press
   **Start**, and open your Play Room or **Stream** › **Go live**. Turn **Picture on this device**
   off if you watch on the TV.
2. Turn on the controller at the PS5. When it asks who is using it, pick **your main user**.

If the PS5's user at the start is the same one the stream uses, the room and Go live panels say so
before you pick at the couch. If the stream still ends, Play says whether the stream's own user was
picked on the PS5. Don't use a controller at this computer or phone at the same time, and mute the
TV or the stream if you hear the sound twice.

**Q: A friend joins, my controller at the PS5 turns off, and when I turn it on and pick my profile, the whole session ends.**
That is the PS5's rule above: Play streams as the PS5 user it was paired as, and the PS5 gives
that user to the stream, so a controller at the PS5 that was using it can go off. When a
controller at the PS5 picks that same user again, the PS5 ends Remote Play for everyone. The app
can't turn that rule off. What works:

1. Stream as a **second PS5 user** (**Play › Stream as another user…**, see the answer above), and
   when your controller at the PS5 asks who is using it, pick **your main user**, not the one
   Play streams as.
2. In a Play Room, players choose **Add User › Play quickly** (see "Which PS5 user does a player play as?"), so a
   player's controller never takes the stream's user. A ✕ on your profile never reaches the PS5,
   and if the stream stops anyway, the room offers **Restart with the same settings**.

If the stream still ends, Play says whether the stream's own user was picked on the PS5.

**Q: I share the PS5Upload window on Discord, but my friends don't hear the game.**
On Windows, the app's sound comes from a helper process that draws the app, not from the PS5Upload
window itself, so a window share on Discord may send only the picture. Three ways that work:

- Share your **whole screen** on Discord instead of the window: that sends the computer's sound.
- Let friends watch through PS5Upload: open a **Play Room** and let them join as **viewers**. They
  get the picture and the game's sound straight from you, in their browser, phone or PS5.
- Use **Stream** › **Go live** to send the stream, sound included, to a streaming site.

**Q: Part of the Play picture is cut off, or it looks stretched.**
**Picture size** decides how the picture fits the screen: **Fit** shows the whole picture with black bars where the shapes differ (the default), **Fill** fills the screen and crops the edges, **Stretch** stretches the picture to the whole screen. It shows in full screen: on the page the picture's box is the picture's own shape, so all three look the same there. **Fit** never cuts anything off: like a video player, the whole picture always shows, with black bars at the sides or top and bottom when the shapes differ. On a 16:9 screen (the picture's own shape) all three look the same. Change it in full screen without leaving it: the **Picture size** menu on the bar (desktop), or the Fit / Fill / Stretch row in the **⋯** menu (phones). It's also in Play › Settings, and it applies at once. Before 9.2.0, the Windows app could show the picture enlarged with its right and bottom cut off (#538); update to fix it.

**Q: On Windows the Play picture is enlarged and cut off on the right and bottom, whatever the picture size.**
That was a Windows graphics-driver bug in hardware HEVC decoding (the app, Edge, Opera GX and
other Chromium browsers): it reported a 1080p picture as smaller than it is, so only its top-left
part was drawn. 720p was not affected. From 10.0.1 the app reads the real size from the stream and
draws all of it, switching to software decoding by itself where that can't be put right. If it
still looks wrong, set Play › Settings › **Video decoding** to **Software** or **Video format** to
**H.264** (they apply the next time you start), and send a bug report.

**Q: Does my phone controller (Backbone, Razer Kishi, GameSir, Scuf Nomad...) work with Play?**
Yes. Phone controllers, USB-C or Bluetooth, are game controllers to the phone, so Play reads them like any other: connect it, press a button, and it plays (the on-screen controller hides). If the browser doesn't recognise one, it still plays in the usual layout; if a button is wrong, open Play › Settings › Controls › Controllers › **Map buttons** and press each button as asked (any step can be skipped). **Set an extra button** gives a back button or paddle any PS5 button. Mappings are saved per controller. A stick that moves by itself (drift) gets its own **Stick dead zones** there: let go of it, see how far out it rests, and set its zone a little past that. In the Android app the app also hands controllers to the page itself, for phones whose system browser misses them; on iPhone the app makes sure the page has the focus controllers need.

**Q: A stick moves by itself (drift). Can I give it a dead zone?**
Yes, per controller (13.0.0): **Play › Settings › Controls › Controllers › Stick dead zones**. Let
go of the stick, see how far out it rests (the readout shows it live), and set its zone a little
past that; pushed all the way it still reaches the end. Under 8% is the usual small zone, and
**Reset** puts it back. It is saved for that controller and applies in Remote Play, Play Rooms and
the phone pad.

**Q: Linux: my DualSense has no touchpad, motion or adaptive triggers.**
The app needs to open the controller, and on Linux `/dev/hidraw*` is root's unless a udev rule says
otherwise. The `.deb` and `.rpm` install that rule. With the AppImage or the `.zip`, add it once as
`/etc/udev/rules.d/70-ps5upload-dualsense.rules`, then unplug the controller and plug it in again:

```
KERNEL=="hidraw*", ATTRS{idVendor}=="054c", ATTRS{idProduct}=="0ce6", MODE="0660", TAG+="uaccess"
KERNEL=="hidraw*", ATTRS{idVendor}=="054c", ATTRS{idProduct}=="0df2", MODE="0660", TAG+="uaccess"
KERNEL=="hidraw*", KERNELS=="*054C:0CE6*", MODE="0660", TAG+="uaccess"
KERNEL=="hidraw*", KERNELS=="*054C:0DF2*", MODE="0660", TAG+="uaccess"
```

**Q: Windows: my controller works in Windows but Play says "No controller seen yet".**
Some Windows setups never hand a DualSense (often over Bluetooth) to the app's web view. The
Windows app now reads a DualSense itself whenever the web view sees no controller, over USB or
Bluetooth, and lists it under Play › Settings › Controls › Controllers with "(app)" after its name. Close
DSX, DS4Windows or Steam Input if one of them hides the pad. The app does the same for Xbox
controllers, and for others that Windows treats as one, such as the built-in controls of many
handheld PCs (**Xbox Controller 1 (XInput)** in the list). Their Xbox button does not reach the app
this way: use the bar's PS button or **Create + Options together send PS**. Other controllers still
come through the web view as before.

**Q: What is the Game panel in Play?**
The **Game** button on the stream bar (or **Game** in the phone's **⋯** menu) opens a panel over
the picture; the game keeps playing. **Game** shows what is running and has **Snapshot save now**
(a backup of its save taken while you play, kept with the game's save backups as "Taken while
playing"; set a folder in Save Data › Automatic backups first). **Cheats** switches the running game's
cheats. **Console** shows temperatures and has **Fan boost**: 30 minutes at a 55 °C fan target,
undone by itself when you turn it off, when the stream ends, or after 30 minutes, even if the app
closed in between. The panel reads the console only while it is open. Restoring a save is refused
while its game runs: close the game first.

**Q: Can I start a game straight onto Play?**
Yes. On a game's page, **Play** (next to **Launch on PS5**, for the connected console once it is
set up for Play) starts the stream, waking the console if it sleeps,
waits for PS5Upload's helper, then starts the game on the stream. While you play, the Game
panel's **Play something else** starts another of the console's games (the running one is closed
first, after you say so). If the helper does not come back after a wake, send it from
Connection and press Play again.

**Q: Can a script or AI agent see and control Play?**
Yes, from 10.6.0, on the computer the engine runs on. While Play runs in the app, a local
script can ask for the picture the app shows (PNG or JPEG), hold controller buttons, sticks and
triggers for a moment, and ask for a newer picture to see what happened. You keep watching and
playing: nothing on screen changes and the script is one more controller next to yours. It never
starts a stream, and its pictures and input can't be reached from other machines. The endpoints, with curl and
Python examples, are in [Remote Play automation](https://github.com/phantomptr/ps5upload/blob/main/AUTOMATION.md).
They are not a stable API yet and can change between versions.

**Q: Can I drive PS5Upload from scripts or an AI agent?**
Yes. Everything the app does with a console is an HTTP API on the engine, at
`http://127.0.0.1:19113`, described route by route at `/api/openapi.json`. There is also an MCP server
built in, at `/mcp`, for Claude, Cursor, Codex, Gemini CLI and other agents. For Claude Code:
`claude mcp add --transport http ps5upload http://127.0.0.1:19113/mcp`. Claude Desktop can't reach
`localhost` through a custom connector, so it uses the engine program over stdio instead. Keep the app
open, because the agent talks to its engine. Setup for each client is in
[MCP.md](https://github.com/phantomptr/ps5upload/blob/main/MCP.md), and the API's rules are in
[API.md](https://github.com/phantomptr/ps5upload/blob/main/API.md).

**Q: Can a script or agent send a payload when an install has finished?**
Yes. While an install runs, a send is refused and nothing goes out. Add `wait_for_install` and the
engine sends the payload once, when its installs on that PS5, the queued ones too, are over, whether
they worked or not. If PS5Upload can't tell whether the PS5 is done with an install, it sends
nothing and says so. You can cancel it until then,
limit the wait, and ask for it to go only while a certain game runs. It waits in memory: if you close
or update PS5Upload, it is not sent. The PS5Upload helper itself can't wait this way.
[API.md](https://github.com/phantomptr/ps5upload/blob/main/API.md) has the details.

**Q: Is it safe to connect an AI agent to my PS5?**
It can do whatever you can, including delete files, and there is no password. By default only the
engine's own computer can reach it. Turn off "Agents can change things" under MCP & API (or set
`PS5UPLOAD_MCP_READ_ONLY=1`) for an agent that may only look, and keep your client asking before the tools marked destructive. The keys that sign in to your console
never reach the agent. MCP.md lists those tools.

**Q: What can't the API or an agent do?**
Schedules, play time and the notification inbox live in the app on each device, and a phone as a
controller and a friend joining a Play Room are for the person holding that device. API.md lists what
to use instead.

**Q: Can I install a package while I play?**
Drop the .pkg or .fpkg on the Play picture. By default it installs when you stop playing,
because an install shares the network with the stream and can make it stutter; **Install now**
starts it at once. Progress shows in Activity like any install.

**Q: How do I show a friend my PS5's screen?**
Press **Share your screen** on **Play** (on a phone while it plays: **⋯ › Share your screen**) and
say who it is for. **Someone on this network** gives a link that any device on your network can
open. **A friend somewhere else** gives one that works over the internet: they ask, and see nothing
until you press **Allow**. Send the link; they watch in their browser, up to four at once. Nothing
needs to be installed, for them or on your PS5, and the link isn't listed anywhere. **Stop sharing**
ends it. Play has to be set up with your PS5 first (**Play › Set up**).

**Q: Can friends watch me play from their own phones?**
Yes, from 9.11.0. While the computer plays, open the phone panel on the stream's bar and choose **To watch**: anyone on the same network scans that code and the stream plays in their browser (tap **Sound** for audio), up to four at once. They only watch; **Hand the controller** next to a watcher lets them play, and **Take the controller back** ends it. A watcher's device has to play the stream's video: the computer picks HEVC when it can play it, and a watcher's device that plays only H.264 says so instead of showing the picture. Each watcher gets a full copy of the stream from your computer.

**Q: The phone link doesn't open, or the watch page says "The picture could not be played here."**
On Android 17 or later, a browser can't reach devices on your own network until it has the **Nearby devices** permission: Settings › Apps › Chrome (or your browser) › Permissions › Nearby devices › Allow. Without it the page never loads, even with every firewall off. Before 10.0.2 the watch page could only show the picture on the computer itself: a phone opens the link as plain `http://`, where browsers turn off the video decoder it used, so H.264 and HEVC both failed. From 10.0.2 a phone plays it through the browser's own video player instead.

**Q: Can I use my phone as the controller for Play on my computer?**
Yes, from 9.5.0. While the computer plays, press the phone button on the stream's bar (**Use a phone as a controller**) and scan the QR code with the phone's camera: the phone opens a controller, full screen and sideways, that plays along with the computer's own controls (up to four phones). Or, in the PS5Upload app on the phone, Remote Play shows that the computer is playing: tap **Use this device as its controller** and allow it on the computer. A controller attached to the phone works through it too. Only the controller page and its connection are open to your network, and they need the QR code's key or your OK on the computer; **Close the link** lets every phone go. Rumble vibrates an Android phone.

**Q: Motion controls?**
Play › Settings › **Motion controls (experimental)** (phones) sends the phone's gyro and tilt as the controller's motion sensors, for games with gyro aiming; the phone controller page has a **Motion** button too. Browsers give motion only to secure pages, so it works in the apps but not on the QR code's page in a phone browser.

**Q: Can Play save what just happened (instant replay)?**
Yes, from 9.8.0. Play › Settings › **Instant replay**: choose how much to keep (15, 30 or
60 seconds). While you play, PS5Upload keeps those last seconds on this computer as the PS5 sent
them; **Save replay** (the clock-with-arrow button on the bar, or in the phone's menu) saves them
as an MP4 with sound, where your screenshots and clips go. Nothing is saved until you press it,
and turning the setting off drops what was kept.

**Q: Can I use turbo, macros or a mouse in Play?**
Yes, from 9.11.0, per game: open the **Game** panel on the stream bar › **Controls** while the
game runs. Turbo repeats chosen buttons while you hold them; Mouse aim moves the right stick with
the mouse once you click the picture (Esc lets the pointer go); a macro plays a few presses from
one key. Each game keeps its own, on this device. The PS5 sees an ordinary controller.

Turbo goes up to 30 presses a second, for quick-time events. Up to 10 a second any game sees every
press. Above that each press and release lasts about one frame, so only a game running at 60 fps
sees them all; if a game misses presses, turn it down.

**Q: My PC goes silent when I connect the DualSense (Windows). What do I do?**
Windows usually makes a USB DualSense its default sound output, because the controller has a
speaker, so the sound goes to the controller; unplug it and the sound comes back. PS5Upload does
not change your sound device. To fix it:

1. Open Windows **Settings › System › Sound** and under **Output** pick your speakers or headphones.
2. If only PS5Upload is silent, open **Settings › System › Sound › Volume mixer**, find **PS5Upload**
   under Apps and set its output device to your speakers or headphones (it needs to be running).

Over Bluetooth the controller has no sound device, so this does not come up, but its haptics turn
into plain rumble.

**Q: Can the PS5 get my computer's keyboard and mouse as a real keyboard and mouse?**
Yes, from 10.4.0, on every firmware since 10.4.1 (tested on 13.60). **Play › Settings › Controls** has
three modes, kept per game: **Controller** (keys and mouse act as a controller, the default),
**Keyboard & mouse** (the PS5 gets a real keyboard and mouse, for games and apps that support
them) and **Mixed** (a real mouse; the keys act as a controller). The button on the stream bar, or
Ctrl+Option+M (Ctrl+Alt+M on Windows and Linux), switches it. Click the picture to give the PS5
your keyboard and mouse; press and let go of Ctrl+Option (Ctrl+Alt) to get them back. Both
shortcuts can be changed in Play › Settings › Controls › Shortcuts. If your console can't do it, the app
says it isn't available and keeps Controller; turn the mode on again to retry, and tell us your
firmware. On a phone or tablet, the **Controller / Touchpad** switch over the picture makes it the
PS5's touchpad, and ⌨ types on the PS5.

**Q: Keyboard & mouse is on and the app says "PS5 sees: mouse ✓", but the mouse does nothing. Why?**
The PS5's own menus (the home screen, Settings, the game library) don't use a mouse at all: there
is no pointer, so moving or clicking the mouse there does nothing. Use the keyboard for the menus: the arrow keys move, **Enter** picks and
**Esc** goes back. The mouse works in games that support a mouse and keyboard on PS5; many games
don't, and then only the controller works there. "mouse ✓" means the PS5 has the mouse: turning
Keyboard & mouse off makes the PS5 show "Mouse disconnected". It is the console's own mouse, not a
USB device, so there is no device ID to change. The mouse reaches the PS5 only after you click the
picture (or, where the browser won't capture the pointer, while it is over the picture). If a game
that supports a mouse still ignores it, try **Mixed**, and send us a log with the game's name.

**Q: A stream kept my keyboard and mouse. How do I get them back?**
Press and let go of Ctrl+Alt (Ctrl+Option on a Mac), or hold Esc for about 1.5 seconds (unless
**Hold Esc to release too** is off in Play › Settings › Controls). In the desktop app on Windows,
Ctrl+Alt is also read from the system, so it works even when the picture isn't getting your keys
and even if you changed the release shortcut. Switching to another window (Alt+Tab), or the stream
ending, gives them back too. If nothing else works on Windows, press Ctrl+Alt+Del and pick Cancel:
Windows frees the mouse, and you can click outside the app. If keys still act strangely after
that, press and let go of Ctrl, Alt, Shift and the Windows key once each. Then send a bug report
from the app: it records when the keyboard and mouse were taken and given back, and why.

**Q: Play's picture: Sharpest, or As it comes?**
Both are at the top of **Play › Settings › Picture**:

- **Sharpest (recommended)**: your graphics card brings the picture up to your screen's own size, up to 4K,
  with a small neural network. The first time, while the PS5 starts the stream, PS5Upload times how long
  your graphics card needs, and picks the best way that takes no more than about 6 thousandths of a second a
  picture: one of two networks (ArtCNN, Anime4K), or the lighter AMD FSR 1. If a picture takes too long
  later, it goes one step down and stays there. A late picture is dropped, never shown late. What was found
  is kept for this device; press **Sharpest** again to have it timed anew. When the picture is shown no
  larger than it comes, there is nothing to do.
- **As it comes**: the picture as the PS5 sends it.

A new install on a computer starts with Sharpest where the graphics card is quick enough; a phone starts
with As it comes. What you had set before stays as it was. While you play, turn on **Compare** there: left
of the line is what the PS5 sent. In HDR the picture stays as it comes.

The PS5 sends at most 1080p at 60 pictures a second. In fast games more data helps the picture more than
any of this: **Bitrate**, in the same place, goes from Auto (15 Mbps) up to 100. Use a network cable for the
PS5 and the computer, and go back to **Auto** if it stutters. A PS5 Pro accepted 30 and 50; 75 and 100 are
not tried on a real PS5 yet. If the PS5 refuses, the stream starts again at Auto by itself.

**Q: Can I sharpen the Play picture or crop an ultrawide game?**
Play › Settings › **Picture** › **Set it up yourself**: how the picture is enlarged and sharpened,
Brightness, Contrast, Colour, Smooth dark backgrounds, Crop to 21:9 and Sharp pixels, applied at once.
**Smooth dark backgrounds** takes the visible steps out of a night sky or fog; very faint texture can go
with them, so it is off until you turn it on.

**Q: Can Play upscale the picture to my screen?**
Yes: **Sharpest**, above. Under **Set it up yourself › Sharpening and upscaling** you can also pick
**AMD FSR 1** (FidelityFX Super Resolution 1) yourself, or only sharpening. All of it is plain shader code:
it works the same on AMD, NVIDIA, Intel and Apple GPUs. Screenshots and clips are saved at the enlarged
size. NVIDIA's RTX Video Super Resolution and Apple's MetalFX can't be used here: they only work on video
players or native apps, not on the app's stream picture.

**Q: How do I take a screenshot or record a clip in Play?**
Use the **camera** (Screenshot) and **video** (Record a clip) buttons on the picture's bar (desktop, also in full screen), or in the **⋯** menu on a phone. A screenshot is a PNG at the stream's own size (1920×1080 or 1280×720), whatever size the picture is shown at. A clip records the picture and the game's sound (also while the player is muted); a red **Recording** light with the time shows on the picture, and pressing it (or the button again) stops and saves the clip. Clips are MP4 where the device records MP4, else WebM, and stop by themselves after 10 minutes (they are held in memory until saved). Files are named like `PS5 Living room 2026-10-30 21-14-05.png`. On a phone they go to the photo library (**Play › Settings › Save screenshots and clips to Photos**, on by default): the iPhone and iPad app adds them to **Photos** (it asks once, for adding only; it never reads your photos), the Android app to the gallery's **PS5Upload** album (Pictures/PS5Upload and Movies/PS5Upload, Android 10 and later), and a phone's browser shows **Save to Photos**, which opens the share sheet where **Save Image** or **Save Video** puts it there. With that off, if Photos access was refused, or on older Android, the apps save into **Downloads** (the iPhone app into its folder in the Files app). The desktop app saves straight into **Downloads**, and the web UI on a computer downloads them through the browser. Recording needs a device that can record video from a web page; where it can't, only Screenshot shows.

**Q: How much delay does Play have, and what does Low latency do?**
With **Stats** on, the picture shows a **Latency** line, for example `Latency ≈ 9 ms engine + 4 ms decode`: the round trip between this device and the engine (measured once a second; near zero in the desktop app, a network hop in the web UI or on a phone) and how long a frame takes from arriving to being drawn. The leg from the PS5 to the engine isn't included: the two have no shared clock, so it can't be measured honestly. **Play › Settings › Low latency** (off by default) uses the smallest sound buffer, keeps the engine's picture queue for this device at 2 frames instead of 6, and skips to the next whole picture sooner when decoding falls behind. Frames are drawn as soon as they're decoded either way. The trade: on a busy network more frames are dropped and the sound can crackle. The sound part applies at once; the picture part at the next start.

**Q: Play says "The network is dropping frames". What should I do?**
With **Lower quality on a busy network** on (the default), when a 1080p stream keeps losing frames for about 10 seconds the picture offers **Switch to 720p** once per session. 720p needs about two-thirds the bandwidth. Switching restarts the stream, because the resolution is fixed for a session, and the PS5 holds its last session for about 12 seconds after it ends, so expect roughly 15 seconds of waiting; the app waits that out and starts again by itself (**Cancel** stops it). It's offered rather than done for you because that pause can come at a bad moment in a game. The choice is kept (Picture becomes 720p in Settings); switch back there. It never steps down twice or back up by itself. Turn the setting off in Play › Settings to never be asked. A wired connection for the PS5 (and 5 GHz Wi-Fi for this device) helps most.

**Q: Can I use voice chat (a microphone) in Play?**
Experimental, from 9.5.0. First turn on **Microphone (experimental)** in Play › Settings
(off by default; it applies from the next start). Without it, a session starts exactly as before.
Then press the **Microphone** button on the picture's bar (desktop and full screen), or **Mic** in
the **⋯** menu (phones). It's off until you press it; the first press asks
for permission to use the mic. While it's on, the icon has a red dot and your voice is sent to the
PS5 for party and game chat. Press it again to turn it
off: the mic is released and the console's mic is muted. It also turns off when the stream stops
or moves to another window. Echo cancellation and noise suppression are on, so headphones aren't
required, but they help. The button is missing where the browser can't encode the sound the way
the PS5 expects (it needs WebCodecs audio encoding with Opus: current Chrome and Edge have it;
other browsers and the Linux desktop app may not). Nothing about the mic is saved.

It's experimental: the sound goes to the PS5 as 48 kHz Opus over the stream's own encrypted
connection. If your friends can't hear you, or the stream misbehaves while the
mic is on, turn it off and tell us in a GitHub issue. The desktop apps ask the system for the mic (on
macOS: System Settings › Privacy & Security › Microphone; on Android and iPhone, the usual
permission prompt). If you said no once, allow it there and press the button again.

**Q: Which browser should I use for Play in the web UI?**
Chrome or Edge (on Android, Chrome). Play is made and tested for them. In Firefox and Safari, Esc always leaves full screen, so it can't be the controller's ○ there; Firefox has no picture in picture, and Safari's shows the picture only. The web UI says so on the Play page in those browsers. On iPhone and iPad every browser is Safari underneath, and Play works there on a secure page (`https://`, or the computer itself): browsers keep the video decoder Play uses for secure pages, so over a plain `http://<IP>:19113/` address a phone's browser says it cannot play a stream; use the Android or iPhone app to play on a phone. The desktop and Android apps don't depend on your browser.

**Q: In the web UI over `http://`, my controller does nothing and the picture is plainer. Why?**
Browsers keep the controller (the Gamepad API) and their best video decoder for secure pages. A
page opened as `http://<name or IP>:<port>` from another device is not one, so the browser hides
every controller from it and the stream plays the simpler way; keyboard and mouse still work.
The Play page says so when it happens. Any one of these fixes it:

- Open the web UI as `https://`, for example with `tailscale serve` on the engine's computer.
- On the engine's computer itself, open it as `http://localhost:<port>`.
- In Chrome or Edge, add the page's address (for example `http://my-mac.tailnet.ts.net:19113`)
  under `chrome://flags/#unsafely-treat-insecure-origin-as-secure` and restart the browser.

The desktop, Android and iPhone apps are secure pages of their own and need none of this.

**Q: Play Together in the Docker web UI says the engine refused this page's name.**
The engine is in Docker Desktop (Mac or Windows) or behind a reverse proxy, which makes every
device look like the engine's own computer, so the routes for Play Together and Go live check the
name the page was opened by. Tailscale names (`….ts.net`), `.local` names and one-word names work
from engine 13.0.12. For any other name, add it on the engine, for example
`PS5UPLOAD_ALLOW_HOST=ps5.example.com`, and restart it. In Docker Desktop also set
`PS5UPLOAD_PKG_HOST_IP` to the computer's LAN address: inside Docker Desktop the engine only sees
its virtual machine's address (192.168.65.x), which the PS5 and your friends cannot reach.

**Q: Does Play turn on Game Mode?**
Where the system lets an app ask for it, yes, and only while the picture plays:
- **Mac** (macOS 14 and later): the app counts as a game, so full screen turns on Game Mode (the Mac shows it in the menu bar) and leaving full screen turns it off. The computer and screen also stay awake while you play.
- **iPhone and iPad** (iOS and iPadOS 18 and later): Game Mode turns on while the app fills the screen, whether or not a stream plays.
- **Windows**: Windows decides by itself which apps get Game Mode; an app can't ask. The computer and screen stay awake while you play. To have Windows treat the app as a game, press Win+G while it's open, open Settings › General and tick **Remember this is a game**.
- **Linux**: the app turns on GameMode (Feral's `gamemoded`) while you play, if it is installed; nothing else is needed. The computer and screen also stay awake.
- **Android**: the screen stays on, the device keeps a steady speed instead of bursts that slow down when it gets warm (on devices that support it), and a TV or monitor on HDMI is asked for its game mode (Android 11 and later). The app doesn't call itself a game on Android: there that only gives the system's game tools a say over the app.
- **Web UI**: a browser tab can't ask for any of this.

**Q: Play on Linux says there is no H.264 decoder ("No decoder found for codec avc1…").**
On Linux the app's window plays video through the system's GStreamer, and some distributions
(Arch, CachyOS and others) don't install its H.264 decoder by default (#548). From 9.4.1 the `.zip`
(AppImage) carries its own GStreamer and decoder, so it plays wherever it runs. With the `.deb` or
`.rpm`, or from 9.4.0 and earlier, install the decoder and restart the app:
- Arch, CachyOS, Manjaro: `sudo pacman -S gst-libav`
- Debian, Ubuntu, Mint: `sudo apt install gstreamer1.0-libav` (the 9.4.1 `.deb` recommends it, so a normal install brings it)
- Fedora: `sudo dnf install gstreamer1-plugin-openh264` (the 9.4.1 `.rpm` recommends it)

Chrome and Chromium carry their own decoder, so Play also works from them through the web UI.
The app now checks for a decoder before it wakes the console and, without one, says what to install.

**Q: Play on Linux decodes without the graphics card (#996).**
On Linux the app's window decodes the picture with GStreamer. GStreamer uses the graphics card
only when it has a VA decoder (`vah264dec`, `vah265dec`) and the card's VA driver loads; otherwise
it decodes on the processor, which at 1080p60, in HEVC most of all, can skip frames on a small
PC. The app asks for the graphics card either way, and the system accepts the request even when it
then decodes in software, so the request alone says nothing.

When the app sees this during a stream (at 1080p or higher, or when decoding a frame takes longer
than the frame lasts), it shows a short note over the picture that links here. Until the steps below
are done, 720p in Play › Settings › Picture plays smoothly on most PCs.

**How to see which one is used.** When the picture starts, the app's log has a line like
`video frames come out of the decoder as NV12 (webcodecs-hw, GStreamer's vah265dec)`. `webcodecs-sw`
with `avdec_h265` or `avdec_h264` means software. A bug report says the same under
`media.linux` (the decoders GStreamer has, their ranks, and which libva was loaded) and
`remote_play_client` (`video_path`, `frame_format`). Frames in I420 usually mean software, NV12 the
graphics card.

**What to install.** The computer needs the VA driver for its graphics card, and for the `.deb` or
`.rpm` also GStreamer's VA decoders (the `.zip` carries its own):
- Arch, CachyOS, Manjaro, SteamOS-like systems: `sudo pacman -S libva gst-plugins-bad`, and the
  driver: AMD `mesa` (older systems: `libva-mesa-driver`), Intel `intel-media-driver`
- Debian, Ubuntu, Mint: `sudo apt install gstreamer1.0-plugins-bad`, and the driver: AMD
  `mesa-va-drivers`, Intel `intel-media-va-driver`
- Fedora: `sudo dnf install gstreamer1-plugins-bad-free`, and the driver: AMD
  `mesa-va-drivers-freeworld` from RPM Fusion (Fedora's own `mesa-va-drivers` leaves H.264 and
  HEVC out), Intel `intel-media-driver`

To check the driver itself, `vainfo` (package `libva-utils`; on Debian, Ubuntu and Mint the
package is called `vainfo`) should list `VAProfileH264…` and `VAProfileHEVCMain` with
`VAEntrypointVLD`. Restart the app after installing.

**Step by step on Ubuntu 24.04 / Linux Mint 22 with an AMD card** (an Intel card: replace
`mesa-va-drivers` with `intel-media-va-driver`):
1. `sudo apt install mesa-va-drivers gstreamer1.0-plugins-bad gstreamer1.0-tools vainfo`
2. `vainfo` names the driver (`Mesa Gallium driver … radeonsi` for AMD) and lists
   `VAProfileH264High : VAEntrypointVLD` and `VAProfileHEVCMain : VAEntrypointVLD`.
3. `gst-inspect-1.0 vah264dec` and `gst-inspect-1.0 vah265dec` each print a page about the decoder
   (from `gstreamer1.0-plugins-bad`). "No such element or plugin" means GStreamer's VA decoders
   are missing or can't open the card. `gstreamer1.0-vaapi` (`vaapih264dec`) is not needed.
4. In PS5Upload, Settings › Window › Graphics › **Hardware video decoding** must be on, then
   restart the app.

Both checks passing while Play still says the processor decodes means the app's own switch is off:
the note over the picture then says so and opens Settings.

**The `.zip` (AppImage).** Up to 13.0.7 its own copy of the graphics card's video library (libva)
looked for drivers only where Ubuntu keeps them and could not load a driver made for a newer libva,
so it decoded in software on most other systems even with everything installed. From 13.0.8 the
app uses the computer's own libva when it is at least as new as the one it carries; the startup log
says `video decoders: H.264 …, HEVC …` with the libva in use. To keep the AppImage's own libva,
start it with `PS5UPLOAD_SYSTEM_LIBVA=0`.

**Software on purpose.** Settings › Window › Graphics › Hardware video decoding off, Safe graphics
mode, or a crash while the picture started (see "Pressing Play crashes the whole app on Linux")
rank the graphics card's decoders out; the log line then shows `avdec_…`. Since the release after 13.0.19, a crash
while the picture starts on a computer whose graphics card has already shown pictures costs only
that one launch: the next start uses the card again, and only a second crash in a row keeps it off
(up to 13.0.19, one crash turned it off until you switched it back on). A bug report says
`ranked_out_by_app: true` under `media.linux` when the app's own switch is why the card isn't used.

**The window goes white during Play.** The window's page runs in a separate process
(WebKitWebProcess); when it crashes or runs out of memory, the window used to stay white until the
app was restarted. Since the release after 13.0.19 the app reloads the page by itself and writes why to its log
("the window's web process ended: it crashed" or "it ran out of memory"). If it keeps happening,
`journalctl --since "15 min ago" | grep -iE "webkit|ps5upload|oom|segfault"` right after shows
the system's side; attach it with a bug report.

**1080p stutters while 720p is smooth, with the graphics card decoding.** The app turns WebKit's
DMA-BUF renderer off on most Linux computers to avoid a white window, so each decoded frame is
copied through the processor, and at 1080p a WebKitGTK bug (up to at least 2.52.6) cuts that copy
short, so drawing falls back to a slow path. Since the release after 13.0.20, **Settings › Window ›
Graphics › Faster video (experimental)** keeps WebKit's own renderer instead (off by default;
applies after a restart; Safe graphics mode wins over it). If the window goes white or the app
crashes twice in a row with it on, the app turns it off by itself and says so once. The startup
log says `[linux] renderer: DMA-BUF on/off …`, and a bug report has `gpu_renderer_saved` and
`launch.gpuRenderer` / `launch.dmabufOff` under `media.linux`. The setting is the file
`~/.config/com.phantomptr.ps5upload/gpu-renderer`; if the window is too white to reach Settings,
delete that file or start the app with `--safe-graphics`.

**Q: What does Play (Remote Play) do, step by step?**
Play streams a PS5 into the app (desktop, web UI, Android and iPhone) and lets you play it with a
controller connected to the computer, the keyboard, or touch. It wakes a console in rest mode and
signs your user in on its own, and keeps playing while you use other screens. One console streams
at a time. **Play › Set up** has the same steps as a checklist that ticks itself and does what it
can (see "How do I set Play up?"):

1. **Sign in to a user on the PS5.** If the user has a login passcode, the app asks for it when
   the PS5 does (see "My PS5 profile has a passcode").
2. **Give that user an account ID.** A PSN-linked user has one; an offline user gets one in
   Accounts › Users (write it down: saves made afterwards are tied to it). **On a region-locked
   or language-locked console (for example a Japan model), first switch the PS5 back to the
   language it was sold with**, and keep it there for this step and the next: changing a user's
   account information in another language can make the PS5 remove that user (see "Pairing
   refused (80108b03) on a console whose language was changed").
3. **Sign the account in to PlayStation Network (offline)** if the console's own Remote Play
   setting is greyed out (see "The PS5 won't let me turn on its own Remote Play setting"), then restart the PS5.
4. **Turn Remote Play on**: Settings › System › Remote Play. The app can switch it on, and on
   firmware 10.00 and later allow it for the user.
5. **Let the PS5 be woken**: Settings › System › Power Saving › Features Available in Rest Mode ›
   Stay Connected to the Internet and Enable Turning On PS5 from Network.
6. **Pair the app**: the Pair button in Play › Set up (or Connection › Wake & sign in › Set up).
   One click; the keys stay on this computer. Do it again after resetting the console or
   changing the user. If it fails, the message gives the console's reason, and **Pair with the
   PIN shown on the PS5** pairs with the PS5's own link code instead: on the PS5 open Settings ›
   System › Remote Play › Link Device and type the 8-digit number it shows. That needs no helper, so it
   works on any firmware. If it says 80108b03, the step is on the console: open Settings › System ›
   Remote Play and turn on Enable Remote Play (greyed out: this PS5 user's account usually isn't
   activated, so activate it in Accounts › Users; still off, or won't stay on: run the offline sign-in
   in Play › Set up and restart the PS5), then press Pair again; unpairing doesn't change it. Some
   consoles drop the first try (one on FW 11.60 also showed
   CE-110024-8 "Something went wrong"): the app tries again by itself, and if it still fails,
   press Pair again; the same PIN works while the PS5 shows it. Closing the CE-110024-8 dialog
   is harmless.
7. **Play**: Play › Start.

If the picture stays black or stutters, use a wired connection or 5 GHz Wi-Fi, try 720p or 30 fps,
and let the app through this computer's firewall on the local network (TCP and UDP 9295–9304). A
browser needs WebCodecs (a current Chrome, Edge or Safari). To link another Remote Play app to the
PS5, **Generate PIN** under **Accounts** registers it without the PS5's menus.
Play › Set up lists what to check if it still does not work.

Play shows the console selected in the app. If another console is streaming, it keeps
playing and the page offers it (**Show it**); **Start** on this one stops that stream first. The
toolbar on the picture has mute and a volume slider.

A PS5 streams to one device at a time. When another device with ps5upload (a phone,
another computer) is playing the selected console, the Play page says so before you
start, every device gets a short note when someone starts, and **Connection › Devices** lists it
as that device's activity. Starting on a second device ends the first one's session.

On the keyboard, **Esc** is Circle. In full screen a quick press is still Circle, and holding Esc
leaves full screen (so backing out of a game menu never drops you out of full screen). With
**Keyboard & mouse** on, a quick Esc in full screen is the PS5 keyboard's Esc, and the PS5 keeps your
keyboard and mouse. If the mouse pointer shows after Esc, press any key or click the picture once.
In Safari and Firefox the browser itself leaves full screen on any Esc; use Backspace for Circle there.

On a phone or tablet the Play page is view only: the picture shows, but taps never reach
the console. **Full screen** is where the on-screen controller is (and the Controller / Touchpad
switch). A controller or keyboard connected to the phone or tablet plays on the page too.

**Picture in picture** puts the stream in a small window that stays on top while you use other
apps. The desktop app opens its own small always-on-top window; Chrome and Edge use the
browser's picture-in-picture window. Safari's picture in picture shows the picture only: the
keyboard and controller play it while the app's window is in front. Firefox and phones do not
offer it. A controller keeps playing the small window while another app is in front in the
Windows app and in Chrome and Edge; in the macOS and Linux apps, click the small window first.

**Q: Can I keep watching the stream while I use other screens, or other apps on Android?**
Yes. While a stream plays, opening any other screen of PS5Upload (Games, Files, Settings…) keeps
the picture in a small **mini player** in a corner: drag it to any corner (it stays there next
time), tap it to go back to Play, use the speaker button to mute, and × to hide it until you open
Play again (the stream keeps running either way; Stop is on the bar at the top). The controller
and keyboard play the console only while Play is in front, so they work the app's menus as usual
on other screens. Turn it off in Play › Settings › Session › **Mini player on other screens**.
In the **Android app**, going to the home screen while a stream plays shrinks it into Android's
picture-in-picture window, which floats over other apps with the sound still playing; tap it to
come back, or drag it away to close it (the stream then waits for you as when you leave the app).
Turn that off with **Keep the picture floating when you leave the app** in the same place. It
needs Android 8 or newer, and the phone's own setting for PS5Upload (Settings › Apps › Special
app access › Picture-in-picture) must allow it.

**Q: How do I change a user's avatar, name or account ID?**
In **Accounts › Users**. Each user on the PS5 is one row: click the picture to change the avatar
(crop or fit any image), edit the name (16 characters at most), and see whether the user is
active and its account ID, in hex and in the base64 form Remote Play uses. A user can be deleted
from its row. Account slots that hold no user are listed under **Other account slots**. Restart
the PS5 to see a new avatar or name there. To add a user, do it on the PS5: Switch User, then Add
User.

**Q: There is a white tick next to my name on the PS5 since I changed the avatar.**
Older versions of PS5Upload marked the profile as officially verified by mistake. Update the app,
apply your avatar once more in **Accounts › Users**, and restart the PS5.

**Q: The PS5 won't let me turn on its own Remote Play setting.**
The PS5 offers Settings › System › Remote Play only to an account signed in to PlayStation
Network. Open **Accounts** › **Sign in to PlayStation Network (offline)**: it checks that the
signed-in user has an activated account, then sends earthonion's np-fake-signin and runs it on
the PS5. **Sign in** gets the newest PS5 build from np-fake-signin's project page when you press
it, shows its version and checksum before sending, and keeps the copy under **Payloads › Your
payload sources**. If that download fails, get the PS5 build (`np-fake-signin-ps5.elf`) of the latest
release from [np-fake-signin's releases](https://github.com/earthonion/np-fake-signin/releases) in a browser and send it
with **Use a file instead…** (desktop app). Nothing is sent to Sony. Restart the PS5 afterwards. Before it runs, the helper keeps a
copy on the PS5 of every setting and file np-fake-signin changes; **Undo sign-in** on the same
card puts them back (restart again afterwards). The same steps are in **Play › Set up**, and this
video walks through the whole console setup: [Play Online with your friends via Remote Play on a
Jailbroken PS5!](https://youtu.be/Q5JqpK48Bjc)

**Q: I signed in offline and restarted, but the PS5 still isn't signed in (or Enable Remote Play is still greyed out).**
The PS5 uses np-fake-signin's sign-in only after a restart, and **Play › Set up** checks it for
you when the console is back: it shows what it can read and the most likely reason first. In
order, what to check:

1. **Do a full restart**, not rest mode. The jailbreak and the helper don't survive it: run your
   jailbreak again, then send the helper again (Connection). Until the helper answers, the app
   can't check anything.
2. **Sign in to the same user** on the PS5 that the sign-in was run for. np-fake-signin works on
   the user in front, and finds that user's account by name: the account and the user must have
   the same name, and the account needs an account ID (step 3 of Play › Set up). A restart can
   drop an account ID; step 3 offers to put the same one back.
3. **Use the newest PS5 build.** **Sign in** gets it from the project page by itself; a file you
   picked yourself may be an old copy or the PS4 build.
4. Still not signed in after all that? Run **Sign in** once more with that user signed in on the
   PS5, restart, and if it is the same again, save a report on the **Bug Report** page.

Then turn on **Settings › System › Remote Play** on the PS5 (or with the button in step 5).
np-fake-signin itself isn't part of PS5Upload; its [project page](https://github.com/earthonion/np-fake-signin)
lists its own requirements.

**Q: Pairing refused (80108b03) on a console whose language was changed.**
**Change a user's account information only while the PS5 is in the language it was sold with.**
On a console locked to a region or a language (reported on a Japan model whose system language
had been changed with a plugin), changing account information in another language makes the PS5
remove that user: setting the account ID, and the offline sign-in, both count. With the user gone
there is nobody to pair with, so Play › Set up says "The PS5 refused the pairing (80108b03)", or
the user you set up keeps vanishing, or its account ID is gone again.

What to do:
1. Switch the PS5 back to its original language (Settings › Language, or the plugin you used).
2. Create or pick the user again on the PS5.
3. Set the account ID again (Accounts › Users, or step 3 of Play › Set up), run the offline
   sign-in if you need it, and restart the PS5.
4. Pair.

The reporter could change the language back afterwards and keep playing; do any later change to
the account (a new ID, another sign-in) in the original language again. The app only writes the
account ID and the account's active state; removing the user is the console's own doing. The app
tells you when it sees this: Accounts and Play › Set up show a note when a user it set an ID for
is no longer on the PS5, and say so when the PS5 did not keep the ID.

**Q: Play says "This PS5 doesn't recognise this pairing any more" (HTTP 403 / 80108b26).**
The PS5 forgot this app's pairing, but the app still has it saved. This happens after resetting
the console (or restoring it), and after removing paired devices on the PS5 (Settings › System ›
Remote Play). Devices paired after that can still work, so nothing is wrong with the PS5 itself.

Press **Pair again** under the message: it opens **Play › Set up** for that console with the old
pairing marked as no longer working, and the pair step opens. Turn Remote Play on again if the
reset switched it off (the earlier steps say so), press **Pair** (or pair with the PIN shown on
the PS5), then press Start. The app never deletes the saved keys by itself: a new pairing for the
same PS5 user replaces them, and **Forget** under the pair step removes an old one.

**Q: After signing in from Accounts, the PS5 asks to "Temporarily Disable PS5 Console
Restrictions" before games open.**
np-fake-signin copies a template account's PlayStation Network settings onto yours, among them a
1983 birth date and an "offline adult" flag that is off, and on some consoles the PS5 then asks for
that before any game starts (upstream np-fake-signin issue #1 reports the same; its own undo,
Settings › Users and Accounts › Other › Sign out, can stay greyed out). If the sign-in ran from
this version of the app, press **Undo sign-in** on Accounts and restart. If it ran before, there is
no copy to put back: the Accounts card says so, and Settings › Family and Parental Controls › PS5
Console Restrictions (passcode 0000 unless you changed it) is where the restrictions are lifted.

**Q: What does the fan curve do?**
The PS5 has one fan setting: the temperature its fan control works to hold (lower is louder).
The curve sets it to the lowest temperature at which you ask for 100%, up to 80 °C, and keeps it
there across game launches and helper restarts. A curve that never asks for 100% at 80 °C or
below (the default one) leaves the fan to the console's own setting (91 °C on firmware 13.60).
**Use the console's own setting** does that. ShadowMount+ 1.7 can set the same value (`fan_target_temperature`
in its `config.ini`); use one or the other, or each overwrites the other.

**Q: What do the GPU clock and CPU clocks on the Hardware screen mean?**
All of them are read only when you press **Read sensors** (never in the background), and the
helper never changes a clock.

- **GPU clock** is the graphics clock the console is running at that moment, from the PS5's power
  controller.
- **CPU clock (measured)** is how fast the CPU really runs. The helper times a run of simple
  instructions on each core it is allowed to use and works out the clock from that (about 20 ms per
  core). It only works on the four system cores; the four game cores are kept for games and
  can't be measured from outside a game. On a PS5 at the home screen this reads about 2.8–3.2 GHz.
- **CPU target clock** is the speed the power controller has set for those cores (3.2 GHz at the
  home screen). The cores can run below it, which is why the measured clock is often lower. Hover
  over either row to see every core; the game cores show their target only (800 MHz when idle).
- **Reference clock** is a fixed rate the system reports (800 MHz on every console we've seen); it
  is not how fast the CPU runs.

The PS5 CPU's "up to 3.5 GHz" applies to the game cores while a game runs, so don't expect to see it
here. The power controller reads come from NeoEnabler, whose users have tried them only on firmware
13.20 and 13.60. On other firmware the console may not answer: the rows then say so, and the
helper stops asking until it restarts. If you see numbers that look wrong, please report them with
your firmware version.

**Q: What is nanoDNS?**
A small DNS server that runs **on the console** (from the Payloads
catalogue, not built in). It blocks PSN and update domains by default and
can redirect any domain to a machine on your LAN — useful for staying
offline-friendly while jailbroken. Its card on **Payloads → On your PS5** (**Manage**) edits its
config: it detects which version is running and preserves your existing
rules, comments and custom resolvers rather than rewriting the file.

Point the console's DNS at it once it's running.

**Q: Where are console snapshots?**
In **Files**: **Snapshot…** on a file or folder (or several selected) copies it to a tagged copy
on the PS5, and **More → Snapshots** lists them to restore later. It is meant for the small, breakable things — app database
state and configuration — before a bulk operation, not as a game backup.
For save data specifically, use the Save data screen.

**Q: Why does a folder in Files show "—" for its size? Can it show how big a game folder is?**
A folder's size means counting everything inside it, so Files never does that on its own. It
shows a size only when it already knows one, with its age (for example "48.2 GiB · 2 days ago");
otherwise "—". To get one, use **Measure size** on a folder (its ⋮ menu or right-click, also for
several selected folders) or **Measure everything here** in the ⋯ menu for every folder in the
one you're in. Folders are measured in the background, one at a time; **Stop measuring** stops
them, and measuring waits while a transfer or install runs on that PS5. The size is what the
folder takes on the drive, so a game converted to zstd packs shows its packed size. Sizes the
app already worked out are reused for free: a **What takes space?** look at a folder, and the
clean-up scan. A size is dropped when PS5Upload writes, deletes or moves something in that folder;
a change made another way (on the PS5 itself, another tool) is not seen, which is why each size
shows how old it is. Sorting by size puts folders with no known size last. This works for the
PS5's drives (internal, M.2, USB, and shares mounted on the PS5), not for your computer's side.
**Settings › Files & saves › Keep folder sizes fresh** (off by default) re-measures sizes the app
already knows, at most once a day, only in folders you open, and only while nothing else runs on
that PS5.

---

## Play Rooms: play with friends

**Q: Internet rooms stopped working: "Can't reach the rooms list", or invites over the internet fail. Why?**
Since 2026-12-04 the rooms server only serves PS5Upload 13.0.17 or newer (older versions don't say
which app they are, so the server can't tell them apart from other programs and turns them away).
**Update PS5Upload** on every device that hosts or joins: the desktop app, the phone app and the
Docker image. Rooms on your home network (Playing nearby) don't use the server and keep working on
any version. From 13.1.1 the Rooms list and Play Room show the server's status ("Rooms server:
online", "unreachable", or "Update PS5Upload to use internet rooms").

**Q: What is a Play Room?**
Your PS5 game, opened to friends (13.0.0; it used to be called Play Together). You stream your PS5
with Play, and friends join as Player 2, 3 and 4 from a phone, a computer, a TV or their own PS5,
each with their own controller. Open it in **Play › Rooms**, which has three parts: **Your
room** (make and run yours), **Find a room** (one to join) and **Join with a code/link**. "How do I
play with a friend as Player 2?" walks through a first game.

Making a room asks for a **name** (3 to 32 characters), the **size** (2, 3 or 4 players, you
included), **who can see it**, an optional **password**, and under **More**: approvals, chat,
voice, language, region, watching, and **Show on this network** (PS5s and phones on your Wi-Fi can
ask without a code). The game is picked up from what your PS5 is playing. You can change all of it
later in **Room settings** while the room is open. Your invite link and code keep working whatever
you change.

**Q: Do I need a PS5 to join a friend's room or watch?**
No. Only the person hosting the room needs a PS5. To join as a player or ask to watch, you need:

- **In a browser** (a computer, phone or tablet): nothing to install. Open your friend's invite
  link, or find a room on the website's **Rooms** page, and ask to join or to watch.
- **In the app** (Windows, macOS, Linux, Android, iOS, or the Docker web UI): no PS5 added. On the
  first start, **I only want to join friends** skips adding one; **Play** then opens on **Find a room**,
  and **Join with a code/link** takes your friend's link or code. A PS5 you added that is off or
  away does not get in the way either.
- **On a friend's PS5 or PS4**: PS5Upload Play (see "PS5Upload Play (on a friend's PS5)").

To play, a controller (or the on-screen one on a phone or tablet) helps; to talk, a microphone.
Someone watching needs neither. Hosting a room, and Play here, need a PS5 added in the app.

**Q: Who can find my Play Room, and who gets in?**
**Who can see it** (13.0.0):

- **Private**: not in the Rooms list. People join with your link, QR code or room code, and
  people you've played with see that it's open (in their Rooms list and in PS5Upload Play). Since
  13.1.10 the old **Friends** setting is Private.
- **Public**: anyone using PS5Upload can find it in **Rooms** and ask to join. It asks you to
  confirm first, and needs **Invites work: Anywhere** (Settings › App › Play Room). People from the
  public list never get your PS5 user, and PS & Create stay off for them.

Changing who can see it never removes anyone. Whoever finds it, **you still decide who plays**:
each ask shows over your picture and in the room with **Let in** and **Say no** (and **Let all from
that PS5 in** for several people on one PS5). Under **Ask me before anyone joins, except:**, people
you've played with get in without asking (on unless you turn it off), and the password can let
people in too if you tick it.

**The password** (optional, 4 or more characters) is for people who find your room or come with
its room code; people you send the room link never need it. After five wrong tries a person waits 10 minutes, and the room tells you
when many wrong passwords come in, so you can change it. **What people see before joining** is
yours to choose too: player names, their connection quality, the stream quality and how long you've
been playing. Never anyone's address.

**Q: What can I do as the host of a Play Room?**
Each player's menu in your room (13.0.0):

- **Move to Player 2, 3 or 4**, and **Give Player 1** / **Take Player 1 back**.
- **Mute voice** and **Mute chat** for that person.
- **Remove…**: **Remove (they can ask again)**, **Remove, and don't let them back in this room**,
  or **Remove, and block on this computer**. **Room settings › Blocked** lists who is blocked, with
  **Unblock**, and **Recent players** has **Forget**.

For the whole room: **Lock room** (no one new can ask; **Unlock** opens it again), **Mute all**,
**Ready check** (everyone answers Ready?), **New link** (the old invite stops working) and **Close
room**, which asks first while friends are in ("Close your room? Sam leaves the game."). Lowering
the size below the people already in asks you to remove someone first.

**Q: Two friends have the same name. What happens?**
Names are unique in a room (13.0.0). The second "Sam" is offered "Sam (2)" (**Join as Sam (2)**),
or can pick another name. A name is 1 to 24 characters, and room and player names can't hold links
or long numbers.

**Q: How do I find a room to join?**
In **Rooms** (13.0.0), in three places with the same rooms:

- **The app:** **Play › Rooms › Find a room**: **Your friends' rooms** (people you've played with),
  **Nearby** (games on your network) and **Public rooms**.
- **The website's Rooms page** (`https://ps5upload.phantomptr.com/rooms/`): pick a room, then
  choose how to play: the PS5Upload app, this browser, **Play on my PS5 / PS4**, or **Watch** (see
  "What's the easiest way for a friend to join?").
- **PS5Upload Play** on a PS5: **Join a room** (see "How do I join a game on my TV with
  PS5Upload Play?").

Each card shows the game, the players and the room's size, a lock when it needs a password, and your
ping to it (**about … ms** from where you both are, **last time … ms**, or **… ms measured**).
**Details** shows who's playing, the game, the stream's quality, how long it's been going, and
whether your connection can carry the stream; the host decides what it shows. Sort by **Best for
you**, **Lowest latency**, **Game**, **Most players**, **Has space** or **Newest**, search a game, and
filter by **No password**, **Works with my version**, **Near me** and language (and, in the app
when your own router is strict, **Works with my connection**: see "A friend can't connect to my
room"). **Ask to join**
sends your name (and the password, if needed); the host lets you in. **Hide this host** takes a
host's rooms out of your list. A room needs PS5Upload 13.0.0 or newer on both sides, and the card
says when one side has to update. Got an invite instead? **Join with a code/link**.

**Q: Can we chat and talk in a Play Room?**
Yes (13.0.0), when the host allows it. **Chat**: ready-made quick messages (Ready?, GG, One more?,
Brb…) and short text, 140 characters at most. **Voice** has two modes, chosen on each device:
**Mic on/off** (the default: with the mic on, only your voice goes when you speak, never silence)
and **Push to talk**. Your mic is off until you turn it on. Headphones keep others from hearing the
game twice.

- **The same keys on every controller** (PS5Upload Play, the app, the join page): **TOUCHPAD + △**
  chat, **TOUCHPAD + L1** mic on/off, hold **TOUCHPAD + R1** to talk. On a controller without a
  touchpad, Back / View / Select takes the touchpad's place. TOUCHPAD alone still reaches the game,
  a tenth of a second late.
- **On a computer:** press **Enter** to chat over the game (Enter sends, Esc closes; your keys go
  to the chat, not the game); the chat button shows every message. Tap **`** for the mic on/off;
  in Push to talk, hold it.
- **On a phone:** one big mic button (tap it, or press and hold in Push to talk; a red dot while it
  sends) and a chat button that opens the messages above the on-screen controls; swipe down to
  close.
- **In PS5Upload Play:** TOUCHPAD + △ opens the chat over the game: the last messages, quick
  messages and a keyboard (✕ types, R2 sends, ○ closes; the game gets nothing while it is open).
  New messages show over the game for a few seconds, with who is talking. The host on the TV reads
  and sends chat from **My room › Chat**.
- **The host on the TV** (13.1.13) talks and hears the room from **My room**: **My mic**, **How I
  talk**, and each person's volume (←/→) and **Mute** (□) for the TV. TOUCHPAD + L1 turns the mic on
  or off and holding TOUCHPAD + R1 talks there too. It works while PS5Upload Play is open: starting
  a game on that PS5 closes the app, and its voice with it. The host has one voice at a time: if
  the host's mic is on in PS5Upload on the computer too, the one turned on last is heard, and the
  other turns off. Not tested on a PS5 yet.
- **The host** sets **Chat** (Off, Quick messages only, On) and **Voice** (Off, Push-to-talk only,
  Open mic allowed), can start new players muted, and mutes anyone's voice or chat, or all at once.
- **For you only:** each person's volume and **Mute**, and **Hide** for their messages. **Tell the
  host** flags someone to the host.
- **Accept the rules first.** Before your first chat, voice or public room, each app shows **Play
  Rooms: you're responsible for what you say and do**; press **I understand** (or **Not now**).
  **Rules & responsibility** shows it again.
- In a browser, voice needs a secure page: the app, the secure (`https://`) invite link, or the
  engine web page on port 19114. On a plain home-network link the page says how to get there. Some
  iPhone and Linux browsers can't run voice at all; they say so, and chat still works. If the
  connection gets tight, voice pauses so the game keeps going.

Chat and voice go only between the people in the room: nothing goes through our server, and nothing
is kept.

**Q: What do Excellent, Good, Playable and Poor mean? And Home network, Tailscale, Internet?**
Each player's connection has a word (13.0.0), the same in the app, the join page and PS5Upload Play:

| Word | Round trip up to |
|---|---|
| **Excellent** | 20 ms |
| **Good** | 40 ms |
| **Playable** | 80 ms |
| **Poor** | more than that |

How steady the connection is, how much it loses and whether it carries the stream count too, and a
player who keeps falling behind is marked lower. The way they play is **Home network** (your
Wi-Fi), **Tailscale** (when you both use the Tailscale app) or **Internet**. The shortest way wins
unless another is a tier better: a Poor home network (a far Wi-Fi extender) loses to an Excellent
Tailscale. PS5Upload Play keeps the other ways as backups and changes way during the game when the
one in use stops answering or another stays clearly better ("Now playing over Tailscale"), keeping
your place. The host sees each player's way, word and delay, for example "Home network · Good ·
12 ms". Over the internet nothing relays the game: when two networks can't reach each other, it
says **Couldn't connect from their network**.

**Q: A friend can't connect to my room. What can I do?**
Over the internet the game goes straight between your computer and your friend's device. Nothing
relays it, so the two networks have to let that connection through. When they don't, the room and
your friend's page say why when they can tell (13.0.8): this network blocks the kind of connection
games need, both routers are strict, a firewall on the computer, and so on. What to check, in
order:

1. **Run the connection check.** **Settings › App › Play Room › Connection check › Check my
   connection** (it also runs by itself when a room opens). It says one word:
   - **Open**: a port is open to the internet; anyone can connect.
   - **Moderate**: most friends can connect; a friend behind a strict router can't.
   - **Strict**: your router gives each connection a different address or port; only friends with
     an open port can connect.
   - **Not known**: the test servers didn't answer (or only one did, which isn't enough to tell
     Moderate from Strict).

   Under it: whether your router opens ports by itself, whether IPv6 works, what this computer's
   firewall does with PS5Upload, and the port in use. The check only looks; it changes nothing on
   your router or computer.
2. **Turn on UPnP on your router** (some routers call it NAT-PMP or PCP), and leave **Open a port
   on my router automatically (UPnP)** on in Settings › App › Play Room. PS5Upload asks for one
   UDP port only while a room or an invite is open, and gives it back when the room closes or the
   app quits.
3. **Or forward the port by hand.** Settings › App › Play Room shows **Port for friends on other
   networks (UDP)**; it stays the same every time. In your router's settings, forward that **UDP**
   port to this computer, with the same number outside and inside. Run the check again: it says
   Open when it can see the forward work (some routers can't be tested from inside your own
   network; the forward still works for friends). Only this UDP port: never forward the app's own
   page (port 19113), which has no password.
4. **IPv6.** When you and your friend both have it, the connection uses it and the address your
   provider shares between customers no longer matters. There is nothing to set up in the app; the
   check says whether IPv6 works here. Where your router supports PCP, PS5Upload asks it to let the
   game's port in over IPv6 while a room is open.
5. **This computer's firewall.** The check says when it blocks PS5Upload or has no rule for it,
   and names the program to allow (`ps5upload-engine`) and the UDP port. On Windows this is usually
   the "allow this app?" question answered with Cancel: open **Windows Security › Firewall & network
   protection › Allow an app through firewall** and tick PS5Upload's engine for the kind of network
   you're on (Private or Public). On a Mac: **System Settings › Network › Firewall › Options**.
   PS5Upload doesn't change these rules by itself.
6. **Your provider shares your address** (the check says "Your router has no public address of
   its own"). Opening or forwarding a port can't help then. IPv6 or Tailscale can.
7. **Mobile data, office, school and hotel networks** are often strict, and some block the kind of
   connection games need altogether ("This network blocks…"). A friend there can try another Wi-Fi;
   on mobile data, IPv6 often works when you have it too.

**One open side is enough.** A friend who joins with the PS5Upload app (or PS5Upload Play through
the PS5Upload on their own network) has their router asked for a port too (13.0.8), so they can
reach you even when your router is strict, as long as theirs has UPnP on. A friend in a browser,
or PS5Upload Play on its own, can't do that part: only PS5Upload asks the router.

**When both sides are strict**, nothing above gets through. Tailscale does: you run the Tailscale
app on the computer that hosts, your friend runs it on the device that joins, both in one
Tailscale network. Send the same invite link again; it takes Tailscale by itself, and the player
shows as **Tailscale**.

**Looking for a room to join?** In the app, when your own check says Strict, the Rooms list shows
**Works with my connection**: it keeps only rooms whose host is Open. A room's Details say
**Host's connection** (Open, Moderate, Strict, or Not known for a host on an older version).

**Q: How does a room code work?**
Every open room has a room code: 6 letters and numbers, like `K7M-2QX` (13.1.10). It finds the room
from anywhere, also when your friend isn't on your network, whether the room is Public or Private.
Your room panel shows it with **Copy code**. Your friend types it in the app (**Play › Rooms ›
Join with a code/link**), under **Have a room code?** on the website's Rooms page or join page, or
in PS5Upload Play (**Enter a room code**). If the room has a password they are asked for it, and you
still let them in (unless they've played with you and you let those people in without asking). A
room keeps its code while it is open; **New code** gives it another one, and closing the room ends
it. If someone keeps typing wrong codes, your room panel says so and offers **New code**. The host's
PS5Upload needs 13.1.10 or later for its room to be found by code from another network.

**Q: What's the easiest way for a friend to join?**
Most ways need no typing (13.0.0):

- **Nearby:** on your Wi-Fi, your room shows on its own: in the app under **Playing nearby** and
  **Rooms › Nearby**, and on PS5Upload Play's home screen as **Join …'s game** (one press). Room
  settings › **Show on this network** turns it off.
- **Play again:** someone who joined you from PS5Upload Play before sees **Play again with …**;
  you're still asked.
- **Your friends' rooms:** people you've played with see "…'s room is open", whether the room is
  Private or Public.
- **The phone and the TV ("Play on my PS5 / PS4"):** everything starts from your room link, QR
  code or room code. Your friend opens it on their phone and picks **Play on my PS5 / PS4**. Then
  they open PS5Upload Play on their console and type the code its home screen shows (like
  `7KM-29P`), plus the room's password if it has one, and the console joins by itself ("Sent.
  Look at your TV."). Or they scan the QR code next to that code with the phone's camera. Each code
  works once and changes every 30 minutes; the password goes to the console sealed, so the
  invite service can't read it. Scanned the TV's QR code first? The page says to open your room
  link first. An older PS5Upload Play on the console asks to be updated.
- **Send it to their PS5:** after a game, your room lists **Friends' PS5s**; **Send invite** puts
  "… invites you to play" on their TV while PS5Upload Play is open there.
- **The room code** (6 characters, like `K7M-2QX`) and the link work everywhere (see "How does a
  room code work?").

**Q: Do friends keep playing if I close the app, or my phone sleeps?**
Yes (13.0.0). The game goes on for up to 4 hours without your device, then ends. While friends are
in, anything that would end their game asks first, with their names: stopping Remote Play, putting
the PS5 in rest mode, restarting or turning it off, closing or switching the game, and replacing or
stopping the helper ("… are playing on this PS5. Stop anyway?", **Keep playing** or **Stop
anyway**). Closing the app's window offers **Keep running (recommended)** or **Quit and end their
game**. Minion on the PS5 warns too ("Friends are playing here now…") and shows the room the
computer hosts.

---

## PS5Upload Play (on a friend's PS5)

**Q: What is PS5Upload Play?**
A PS5 app (13.0.0) for playing together from the couch:

- **Join a friend's game on your own PS5.** It plays a friend's Play Room full screen on your TV
  with your own controller: picture, sound, rumble, and chat and voice with the DualSense mic.
  Several controllers on one PS5 can each be a player.
- **Host from your own PS5.** See who's asking (and let them in or not), who's playing, your room
  code and QR code, and your room's settings, without going to the computer.

Your friend still streams from PS5Upload on their computer or phone; PS5Upload Play is the TV side.
It doesn't need the PS5Upload helper on the PS5 that joins, but uses it when it runs (for Tailscale,
and to pair by itself). Its Settings has the music, button sounds, language, **Forget remembered
computers**, **Thanks & Support** (the same supporter list as the app), **How it works**,
**Controls** and **Rules & responsibility** (△ there opens Terms & privacy). It is free and
unofficial.

**Q: Is there PS5Upload Play for the PS4?**
Yes (13.1.10): **PS5Upload Play PS4**, for a PS4 set up to install packages. Each release on GitHub
has it as `Play-for-PS4-FAKE99262-<version>.pkg`; install it like any other package on the
PS4. It joins rooms from the Rooms list or with a room code, on the same network or over the
internet, with room voice, and plays as Player 2, 3 or 4 or watches. It can't host a room. Voice
uses the same keys as on a PS5: TOUCHPAD + L1 for the mic, hold TOUCHPAD + R1 to talk. It refuses to run on a PS5, and don't install it on a PS5: on some PS5s,
opening a PS4 test package switches the console off before any app starts. PS5Upload itself, and
everything else it does, is for the PS5 only. Not tested on a PS4 yet.

**Q: How do I install PS5Upload Play?**
Two ways (13.0.0):

- **ProsperoStore** on the PS5.
- **PS5Upload**, from any of: **Settings › This PS5 › PS5Upload Play**, the **Play Room** screen
  (Play › Rooms › Your room, before you create a room), or **Minion**'s Home on the PS5.
  **Install**, **Update**, **Open on the PS5** and **Remove** are there (Remove can keep its
  settings, or delete them and the paired computers too).

Either way can update the other's copy. If another app is changing apps on the PS5 at the same
time, PS5Upload asks you to let it finish first.

**Q: Is there a .pkg of PS5Upload Play?**
Yes: each release on GitHub has `PS5Upload-Play-PS5-FAKE99261-<version>.pkg`, the same app as
a PS5 package, for consoles set up to install fake packages. (`Play-for-PS4-...pkg` is the
PS4 app: see "Is there PS5Upload Play for the PS4?") Install it like any other package
(**Install a package**). ProsperoStore and PS5Upload's own install (above) stay the main way: they
need no package support, and PS5Upload can update and remove that copy for you.

**Q: How does PS5Upload Play pair with PS5Upload?**
Pairing is needed only to host from the PS5; joining a game needs none. Once per PS5 (13.0.0):

- **With the helper running** on that PS5, it pairs by itself: no code to type.
- **Without the helper**, choose **Pair with PS5Upload on …** in PS5Upload Play (or **Show a pairing
  code**), then type the code from the TV in PS5Upload: **Play › Rooms**, on the
  **PS5Upload Play** card (**Code on the TV**, **Pair**).
  The TV counts down how long the code works, and too many wrong codes lock it for a while.

A PS5 that gets a new address stays paired when PS5Upload can tell it's the same PS5 (its helper
proves it). The same card lists the paired PS5s with **Unpair**. PS5Upload Play
finds the computer that runs your PS5 by itself (**PS5Upload Play can find this computer** in
Settings › App › Play Room; off, type the computer's address in PS5Upload Play instead).

**Q: How do I join a game on my TV with PS5Upload Play?**
Open it: the home screen puts the best next step first, one press each: **Back to …'s game**, **…'s
room is open**, **… invites you to play**, **Join …'s game** (on this network) or **Play again
with …**. Otherwise **Join a room** lists **Your friends' rooms**, **Shared with you**,
**Nearby** and **Public rooms**, then **Enter a room code** and **Type an address**. L1 / R1 change the
sort, △ opens the filters, □ opens a room's details. Then type a name (and a password, on the
keyboard, if the room has one), wait while the host lets you in, and play.

What it needs: your friend has PS5Upload open with a Play Room. You can be on the same network, on
Tailscale (with the helper running on your PS5), or anywhere on the internet: PS5Upload Play joins
a friend's room over the internet by itself (13.0.15; see "Do I need PS5Upload to join a room from
my PS5?").

**Q: Do I need PS5Upload to join a room from my PS5?**
No (13.0.15). PS5Upload Play joins Public rooms, your friends' rooms, internet invites and Play
again over the internet by itself: the rooms show **Works from here**. Only the person hosting
needs PS5Upload.

The one exception is a network that won't let a direct connection through on either side (both
routers strict, or a network that blocks the kind of connection games use). Then the PS5 says it
couldn't connect, and two things get through: PS5Upload open on a computer or phone on your home
network (with **PS5Upload Play can find this computer** on in Settings › App › Play Room), which
plays it for your PS5 and can open a port on your router, or Tailscale. PS5Upload Play tries that
PS5Upload by itself when one is there. Nothing is ever relayed through a server: the game goes
straight between your PS5 and your friend's computer.

**Q: Can I host my Play Room from my PS5 with PS5Upload Play?**
Yes, once it's paired (see "How does PS5Upload Play pair with PS5Upload?"). Start Remote Play in
PS5Upload › Play first, then choose **Host from this PS5** (or **PS5Upload on …: host from here**).
**My room** shows who's asking (with how they came and their connection), who's playing, your
room code and QR code, and the room settings (who can see it, password, size, approvals, chat,
voice, mute all, lock, blocked, name), plus **New room code** and **Close the Play Room**. L1 / R1
switch to **Remote Play** and **This PS5**. Changes that open the room wider or end it ask first.

**Q: Can several people on one PS5 join together?**
Yes (13.0.0). While PS5Upload Play joins, the other controllers on that PS5 show under **Players
on this PS5**: hold ✕ on one to come along. Each is its own player. The host sees "…'s PS5: 2
players" and can **Let all from that PS5 in**. A room holds 4 players, the host included, so 3
friends at most.

**Q: Which buttons does PS5Upload Play use?**
- D-pad or left stick: move. ✕ choose, ○ back, △ help, OPTIONS settings.
- L1 / R1: tabs and sorts.
- In a game, every shortcut is **TOUCHPAD** + one button: **+ △** chat, **+ L1** mic on/off,
  hold **+ R1** to talk, **+ □** the **Room menu** (chat, mic, volume).
- Hold **OPTIONS + TOUCHPAD** for your friend's PS button (about a second; it sends one short press. "How do I press the PS button?" under Play has every other device).
- Hold **L1 + R1 + OPTIONS + TOUCHPAD** to leave the game.
- When the PS5 asks "Who's using this controller?", choose **Add User › Play quickly**.

The app opens on this list every time (press ✕ **Got it**), the Room menu's **Controls** shows it
in a game, and Settings › **Controls** too. △ shows the same list, and Settings › **Show the controls while playing** keeps a reminder on
screen.

---

## PS5Upload Minion (on the console)

**Q: What is PS5Upload Minion?**
A page that runs on the PS5 itself, in the PS5's web browser, for when your PC isn't nearby.
The PS5Upload helper serves it on port 9180. It has eight sections, on the left:

- **Home**: the running game (with Close game), the queue (13.0.0), the tasks that are running
  (with Cancel) and your drives; the Play Room your computer hosts, a **PS5Upload Play** card
  (install, update, open), and **Thanks & Support**.
- **Games**, with two views. **Library** (it opens here): every game in one cover grid, the
  installed ones and the games on your network shares and this PS5's drives (`.pkg` files, game
  folders and disk images), one card per game with its version and a badge: **Installed**,
  **Update available**, **Not installed** or **Installing**. Filter by installed, not installed or
  updates, by PS4 or PS5 and by place, and search by name, title ID, content ID or path.
  **Install** a package from the TV, or **Copy to the PS5** a game folder or image into a drive's
  `homebrew` folder and add it to the home screen; both go into the queue. The library is scanned
  again by itself when it is a day old, and **Scan** looks right away; a scan stops at a size limit
  so a huge share cannot hang it. **Installed**: start, close, hide or uninstall your games, with
  each game's version, size and where it is stored.
- **Saves**: back up a game's save and put it back later, to the internal drive or a USB drive;
  it also shows where the games you keep in step with another PS5 stand (see "How does save sync
  between two PS5s work?").
- **Files**: browse, copy, move, rename, delete, view, verify and search; set permissions, make
  and edit text files. **Network servers** (before 13.1.0: Network shares) adds an SMB share, or
  an FTP, FTPS, WebDAV or SFTP server (a PC or NAS), you can browse like a drive and copy to and
  from. **Extract** unpacks a `.zip`, `.7z`, `.rar` (multi-part too) or
  `.tar` on the console into a folder there. Password-protected `.zip`, `.7z` and `.rar` work: it
  asks for the password, also when a `.rar` hides its file list behind it. For a multi-part
  `.rar`, pick the first part (`.part1.rar`, or the `.rar` of an old `.r00` set) with the others in
  the same folder. Pick a `.pkg` on internal storage or USB to see its icon,
  title, version and type and **Install** it (a USB package is copied to internal storage first,
  then the copy removed). **Add to queue** queues a package, or anything on a network share.
  **Load payload** sends an `.elf` or `.bin` on the console to the
  payload loader, after a confirm.
- **Convert**: make a game image or a plain folder on the PS5 itself (see "Can I convert a game
  on the PS5 itself, without a computer?").
- **Cheats** for the running game, including **Find cheats** to download them to the console.
- **System**, with four views. **Fan**: temperatures, fan speed and the fan target.
  **Processes**: what runs now; stop a game or a payload (system processes cannot be stopped).
  **Payloads**: the payloads on this PS5 and its drives in one list, to start one (see "Where does
  Minion look for payloads?").
  **Clean Up**: get space back from updates of removed games, leftover packages, temp files and
  leftovers of removed games (the same as the desktop's Clean Up screen).
- **Settings**: theme, language, full screen, the tips, the USB Ethernet adapter, Thanks &
  Support, and the switches below.

**Q: How do I open it?**
Pick the **PS5Upload Minion** tile on the PS5 home screen. You can also open
`http://127.0.0.1:9180/` in the PS5's web browser. Either way the PS5Upload helper must be
loaded (send it from the app, or from your payload loader).

**Q: The tile shows "PS5Upload Minion isn't running".**
The helper isn't loaded, for example after a reboot. Load the PS5Upload helper from
the app on your PC or from your payload loader; the page notices and opens by itself (or press
**Try again**). It is the browser's saved copy of the page saying the helper didn't answer;
nothing is wrong with your files. If you see the browser's own error page instead, the browser
had no saved copy: load the helper the same way and pick the tile again.

**Q: Where does Minion look for payloads?**
**System → Payloads** lists the `.elf` and `.bin` files in these places:

- Payload Manager's storage: `/data/pldmgr/payloads`, with its `local` folder and the folders in it;
- `/data/ps5_autoloader` and `/data/etaHEN/payloads`;
- each USB, M.2 or extended drive: the files at its top, and its `ps5_autoloader` folder.

It doesn't search other folders. For a payload somewhere else, use **Files → ⋯ → Load payload**.
Each row shows the drive, folder, size and date, so you can tell two copies of the same file apart.
Picking one asks first, then sends it to the payload loader, the same as in Files: a PS5Upload helper,
a file that isn't an ELF or is over 64 MiB, and anything while a package installs are refused.
Opening this list starts nothing. After plugging in a drive, press **Refresh**.

**Q: How do I use it with the controller?**
✕ selects what is highlighted, ○ goes back one step (out of a dialog, up a folder, back to
Home), and △ opens the actions for the highlighted item; the **⋯** button on each row does the
same. The PS5's pointer works too: move it with the left stick, and ✕ clicks what it is over.
Every action has a button on screen. **Help**, at the bottom of the left bar, lists the buttons
that work on the current screen, and **Settings** shows the first-time tips again.

**Q: Can I use it from my phone or PC?**
Yes. On the console, open **Settings → Allow other devices on the network** and confirm. Then
open `http://<console-ip>:9180/` in a browser on the same network (the console's address is the
one you use in the app). There is no password: while this is on, **anyone on your network can
use the page and manage your files**, so turn it off when you're done. Turning it off
disconnects the other devices; the console keeps access. While it is on, text boxes on the
console show a QR code ("Continue on your phone") so you can type on your phone instead.

**Q: How do I hide or bring back the tile?**
In **Settings**, switch off **Show PS5Upload Minion on the home screen** to remove the tile, and
switch it on again to bring it back. With the tile hidden you can still open
`http://127.0.0.1:9180/` in the PS5's browser. The tile (title id `PSUP00001`) is left out of
the app's game list; an older engine or Docker image may still list it.

**Q: How do I turn PS5Upload Minion off completely?**
On the console, **Settings → Turn off PS5Upload Minion**; in the app on your PC, **Settings →
PS5Upload Minion** has the same On/Off switch. Off removes the home-screen tile and stops the
page on port 9180, and it stays off after a restart (the helper keeps the choice in its
`webui.json`). The PC app keeps working, and only it can turn Minion back on.

**Q: How do I remove PS5Upload Minion completely?**
In the app on your PC, **Settings → PS5Upload Minion → Remove Minion from this PS5**. It turns
Minion off (no tile, no page on port 9180) and deletes what Minion keeps on the PS5: its Files
favourites and recent folders, its cache of games on drives and shares, and its controller log.
It keeps saved network servers, cheats and backups, which the PC app uses too. Minion is part of
the helper, so nothing is installed again when the helper starts: the helper reads its `webui.json`, which says
off. If that file is lost (the `/data/ps5upload` folder was wiped), the next connection from a
computer that turned Minion off turns it off again. You can turn Minion back on from the same
place at any time. The same Settings section can also let other devices on your network open
Minion, and shows the address to open.

**Q: Which network servers does Minion's Games see, and where do I set them up?**
The SMB shares and FTP, FTPS, WebDAV and SFTP servers kept on the PS5: add them in Minion's
**Files → Network servers**, or from the PC in **Shared Folders → Servers on the PS5**, which adds,
edits and removes them and can copy a server you already saved (type the password again: the PS5
keeps its own encrypted copy). Minion
browses them in Files, and **Games → Library** shows the games on them. A game image
(`.exfat`, `.ffpkg`, `.ffpfs`) shows the title and cover stored inside it, and copies of one game
on different shares or under different names are one card. A compressed `.ffpfsc` can't be read
on the console: it shows the title id from its file name, tagged **Title not read**. A rescan reads
only the images that are new or changed since the last one.

**Q: How do I add an FTP, FTPS or WebDAV server in Minion?**
In Minion, open **Files → Network servers → Add network server** and pick the kind: SMB, FTP,
FTPS, WebDAV or WebDAV (HTTPS). You can also paste the server's address into **Server**, such as
`ftp://nas:2121/games`, `ftps://nas/games` or `https://nas:5006/remote.php/dav/files/me`: the kind
follows what you paste, and for WebDAV the folder in the address is where the server's files start.
Then type the user name and password, and optionally a port, a folder to open and a name. For FTP,
**Paths from the server's top folder** makes folders start at the server's `/` instead of the
folder it signs you in to. **Connect and save** signs in first and saves only when that works.
FTP and WebDAV without HTTPS send the password unencrypted, and the form says so: use FTPS or
WebDAV (HTTPS) when your server offers them. The helper needs to be up to date: an older one offers
SMB only and says to update it. From the PC, **Shared Folders → Servers on the PS5** does the same and
can copy a server you saved on the computer.

**Q: Minion asks me to trust a certificate, or says the certificate changed. What does that mean?**
FTPS and WebDAV (HTTPS) servers prove who they are with a certificate. The first time the PS5
connects to one, Minion shows the certificate's fingerprint, who it was issued to and by, and the
date it is valid until. Check that the fingerprint is the one your server shows (in its settings or
admin page), then press **Trust and save**. From then on the PS5 connects only while the server
shows that same certificate. A server copied from the PC brings the certificate you already trusted
there, so it doesn't ask again.

If the server later shows a different certificate, Minion says **The server's certificate changed**
and stops using it until you decide. That is normal after the server renewed its certificate (many
do every few months), but it can also mean another device is answering in its place. Open the
server's **⋯ → Edit** and press **Connect and save**: Minion shows the old and the new fingerprint.
Press **Trust the new certificate** only if you expected the change.

**Q: What happens when a copy from an FTP or WebDAV server is cut off?**
An FTP or FTPS copy picks up where it stopped when the connection comes back, as an SMB copy does.
A WebDAV copy starts the file that was cut off again from the beginning; the files that were already
copied stay done. A server that can't send part of a file at all says **The server does not support
that**, which also means a cut-off copy can't continue.

**Q: How do I add an SFTP server in Minion, and can it sign in with a key?**
Open **Files → Network servers → Add network server** and pick **SFTP**, or paste an address such
as `sftp://nas:2222/games`. Type the user name, then a password, a private key, or both. Paste the
key into **Private key**, or choose its file: an ed25519 or RSA key (2048 to 4096 bits) without a
passphrase. A key with a passphrase is refused with a note: make a copy of the key without the
passphrase, or sign in with a password. The key is sent to the PS5 once and kept there encrypted,
like the passwords; it never comes back to the page, which only says that a key is saved. When you
edit the server, leave the box empty to keep the saved key, or turn on **Forget the saved key**.
**Paths from the server's top folder** works as for FTP.

The first time the PS5 connects, Minion shows the server's key fingerprint (`SHA256:…`, the same
form your server's own tools print for its host key). Check it, then press **Trust and save**. From
then on the PS5 connects only while the server shows that same key; before any user name, password
or key is sent, it checks the key. If the key changes (the server was set up again, or another
device answers in its place), Minion says **The server's key changed**, shows the old and the new
fingerprint, and connects again only after **Trust the new key**. A server copied from the PC
brings the key fingerprint you already accepted there.

The PS5 speaks only current SSH: curve25519 key exchange, ed25519, ECDSA P-256 or RSA with SHA-2
host keys, and chacha20-poly1305 or AES-256-GCM encryption. A server that also offers strict key
exchange (most servers updated since early 2024 do) can use either cipher; one that does not is
used with AES-256-GCM only, and one with neither is refused with a note to update it. A copy that
is cut off picks up where it stopped when the server is back, as an SMB copy does.

**Q: Can Minion reach a server I only reach over my tailnet?**
No. Minion's network servers are reached by the PS5 itself, over your home network. A server that
is reachable only over a tailnet (for example a NAS at home that you open from elsewhere through
your tailnet) can't be added there. Add a server the PS5 can reach on its own network, or copy
through the app on your computer instead.

**Q: Can I convert a game on the PS5 itself, without a computer?**
Yes: Minion's **Convert** section makes an `.exfat`, `.ffpkg`, `.ffpfs` or a plain folder from a
game folder or image already on the console's drives, optionally with zstd asset packs (level 1,
5 or 19). Pick the game, check what it found, choose the format and where it goes (beside the
source unless you change it), and start. Progress and **Stop** work as on the computer; the
result gets its final name only after it has been read back, and a stopped conversion leaves
nothing behind. It needs room on the destination drive for the whole result.

zstd packs need the zstd runtime (ampr-emu-ng) on the console. PS5Upload on your computer puts
it there when this PS5 connects, or press **Put the zstd runtime on this PS5** under Settings ›
This PS5 › Minion; nothing is downloaded on the console itself. Until it's there, the zstd
option is greyed out with that note.

Converting on the console doesn't make packages (`.pkg`), read archives or write `.ffpfsc` yet:
use Convert on the computer for those. A 30 GB game takes about 6½ minutes with every byte
checked on a PS5 Pro.

**Q: Can Minion queue several copies and installs?**
Yes (13.0.0). In Minion, **Install** and **Copy to the PS5** in Games › Library, and
**Add to queue** in Files (a package, or anything on a network share), add to one queue that runs
one item after another, also with Minion closed. **Home** shows it: what runs now with its speed
and time left, then what waits in order (**#2 in line**…), with **Remove from queue**, **Move to
top**, **Pause** / **Resume** and **Clear finished**.

- A failure doesn't stop the rest: it stays listed with the reason.
- An install waits while the PS5 installs something else ("Waiting for the PS5 to finish another
  install"), and a game's page shows only its own copy or install, so other games can be copied or
  installed while one runs.
- The queue is kept on the PS5. If the helper restarts during an install, the queue pauses and
  says so: check that game on the PS5, then press **Resume**.
- The app on your computer lists what waits in the PS5's queue too.

**Q: Can I browse and install games on the PS5 itself?**
Yes. Add the computer or NAS that holds your games in Minion's **Files → Network servers** (or
plug in a USB drive), then open **Games**: it shows every game in one grid, the installed ones
and the ones on your shares and drives, each with its version and **Installed**, **Update
available** or **Not installed**. Home's **Your library** shows a few of them and takes you there.
Open a game and press **Install** (or **Install game + update** when the share also holds a newer
update): it asks first, showing the name, version and size, and then installs into the queue. A
package on a network share is installed straight from the share, so it needs about its own size
free on the PS5, not twice that; if streaming from the share can't start, it is copied to the PS5
first and installed from there. The library is scanned again by itself when it is a day old, and
**Scan** looks right away.

**Q: Can Minion install a newer full copy of a game I already have installed?**
Yes. When a network server or drive has a full game package with a higher version than the one
installed, the game shows **Update available** and its page offers **Reinstall with version …**.
It asks first and says plainly what happens: the installed game is removed before the new one
installs, your saves are kept, and if the install fails the game is gone until you install it
again. A copy with the same or a lower version is never installed over it; the page says which
version is installed. Send the helper again after updating to 13.1.0.

**Q: Minion says "In use by …", or an install waits for another device. Why?**
The PS5 keeps one list of what each device is doing: installs, uploads, copies to and from
network servers, deletes and moves. The app on your computer, Minion and your other devices all
read it, so they don't get in each other's way:

- Only one install runs on the PS5 at a time. An install started in Minion waits while the app
  installs, and the other way round, and says which device it waits for ("This PS5" is Minion on
  the console itself). The same game twice is refused.
- A folder that is still being copied to the PS5, or a package that is being installed, can't be
  deleted or moved until that is done. The message says who is using it, for example "X is still
  being copied to the PS5 from Desktop. Stop that copy first, or try again when it finishes."
- Clean-up skips what is in use and says so.

Minion's Home also shows an install the app started and which computer each upload comes from,
and the app's list of installed games updates by itself when you install or uninstall in Minion.
This needs the 13.1.0 helper; older helpers and apps keep working as before.

**Q: Can Minion remove duplicate copies of a game, and can I get them back?**
Yes. When a game page in Minion's Library lists more than one full copy, it offers **Keep the
largest copy, free …**. It uses the same rule as the app: the largest copy of each release stays,
and updates and DLC are never removed.

- The confirmation lists every file it would remove, with its size and where it is. **Keep all**
  is selected first, and you have to hold ✕ for about a second to remove.
- A copy on the PS5's own drives goes to the **PS5Upload trash** on the same drive. Open **Trash**
  in the Library to put it back. After 7 days it is removed by itself, or you can empty the trash
  sooner.
- A network share has no trash. A copy there is deleted for good, and the confirmation says so.
- A copy that a game on the home screen plays from, or a mounted image, is kept and can't be
  selected.
- Nothing is removed while another device is still copying into it or reading it. Minion tells
  you who is using it.

**Q: Can Minion tidy up a folder of games?**
Yes. **Organize…** in the Library uses the same layout as the app's Collection:
`PS5/PPSA01234 - Title/Title - PPSA01234 - v01.000.000 - US - BASE.pkg` (`PS4` for PS4 games).
Choose a folder, and Minion first shows every move it would make. Nothing moves until you press
**Move**. Just before each move, Minion checks that the file hasn't changed since you saw the
list; one that changed, or that something now uses, is left where it is. Files are only renamed
on their own drive or share: nothing is copied, deleted or overwritten. **Undo last organize**
puts everything back.

**Q: Can Minion check a copy, mount an image or unpack an archive?**
Yes, from a game's page in the Library:

- **Check this copy** reads a copy on the PS5 from start to end. For a package it also checks
  that the file is as long as its header says. A game folder is read file by file, and Minion
  checks that it has `eboot.bin` and `sce_sys/param.json`. The answers are worded as in the app.
  The app on your computer can also check a package's data against its own digests.
- **Mount** a disk image with the same drive and folder choices as the app, and **Unmount** it
  again.
- The Library also lists `.zip`, `.7z` and `.rar` files. On the PS5's drives, **Extract…** opens
  the extract dialog from Files. On a network share, **Copy and extract here** copies the archive
  to the drive you pick and unpacks it there (the copy is removed as it unpacks). An archive split
  into parts is unpacked on the PS5's drives only.
- **Make a compressed image** opens Convert with the compressed image format selected.

From another device (not the PS5's own browser), these changes only work when access from other
devices is turned on in Minion's Settings.

**Q: Where is Thanks & Support on the PS5?**
In Minion (on **Home** and in **Settings**) and in PS5Upload Play (on its home screen and in its
Settings), since 13.0.0: the same page as the app's, with the same supporter list, Ko-fi and the
other ways to support as QR codes to scan with your phone. See "How can I support PS5Upload?".

---

## Shared folders, safe moves, and backport helpers

**Q: Why can't I rename a file from one PS5 drive to another?**

Because the alternative was crashing your console.

On the PS5, renaming a file from one drive to another (say a USB drive to
internal storage) doesn't fail cleanly the way it does on a PC — it panics
the kernel and locks the console up hard.

So ps5upload never does it. **Move to…** in Files and the game
screens copies the file to the other drive, checks the copy is whole, then
deletes the original; `mv` in the Shell screen refuses a cross-drive rename.
Renaming *within* one drive works normally.

**Q: What is the Shared Folders screen for?**
It keeps your **NAS and servers** (SMB, FTP, FTPS, SFTP, WebDAV) in one place. Anywhere you
browse for a game or file, pick from them with the ▾ next to **Browse**: upload a file or folder
from a share straight to the PS5, or install a package from it, without copying it to this
computer first. The Collection can also scan a saved server in place. Its **Servers on the PS5**
card manages the SMB shares and FTP, FTPS and WebDAV servers PS5Upload Minion uses on the console
(see "PS5Upload Minion").

**Q: Can I use Google Drive, OneDrive or Baidu Netdisk as a source?**
Yes, to read from: add the drive under **Shared Folders** and pick files from it as from a NAS.
PS5Upload never writes, renames or deletes anything there. It uses each service's official interface
and a key that belongs to you, so you make a small "app" of your own at the service once. It has only
been tested with stand-ins, not with real accounts yet: tell us if a step looks different.

If a cloud drive doesn't work, make a bug report right after it (**Bug Report › Create report**): it
says which step failed and what the service answered. What it holds about the drive has no password,
nothing of your sign-in, and no names of your files, folders or account. Like every report, it can
name the files you copied.

*Google Drive*
1. Open <https://console.cloud.google.com/auth/overview/personal> (Personal mode: only for your own
   Google account, no review, no warning page).
2. Choose **Desktop app**, accept the terms, **Continue**, and copy the client ID and client secret.
   The secret is shown only once.
3. Turn on the **Google Drive API** for that project:
   <https://console.cloud.google.com/apis/library/drive.googleapis.com>
4. Enter both in PS5Upload and sign in. If the engine runs on another computer or in Docker, the
   browser ends on a page that can't be opened: copy that page's address and paste it.

An older kind of project ("External", in testing) works too, but Google ends its sign-in after 7
days. Google Docs, Sheets and the like have no file to download and aren't shown. For a folder
somebody shared with you, make a shortcut to it in My Drive.

Signing out of Google Drive, or removing it, also ends the sign-in everywhere else a key of the same
Google project is used with the same Google account, for example in PS5Upload on another computer or
NAS: sign in again there.

*OneDrive*
1. You need a Microsoft Azure account with an active subscription (it can be a free one).
2. In <https://entra.microsoft.com> open **App registrations**, **New registration**, and choose **Any
   Entra ID Tenant + Personal Microsoft accounts**.
3. Under **Authentication** set **Allow public client flows** to **Yes**.
4. Copy the **Application (client) ID** into PS5Upload, and type the code it shows on Microsoft's
   page. There is no secret.

Folders that others shared with you and OneNote notebooks aren't shown.

*Baidu Netdisk*
1. Baidu wants a check of your real name (with an ID number) before you can make an app:
   <https://pan.baidu.com/union>
2. Create an app of the type software, for **personal use** (个人使用). It can be used at once, by up to
   10 people.
3. Copy its **AppKey** and **SecretKey** into PS5Upload, and the app's name exactly as you typed it.
4. Scan the QR code, or type the code on Baidu's page, and leave the permission for your drive
   (网盘) ticked there: without it Baidu refuses every request.

PS5Upload sees only the app's own folder, 我的应用数据/<app name>: move your files there. How fast Baidu
sends them depends on your membership. Baidu names a limit of 10 requests an hour for apps it has not
reviewed, and doesn't say whether that includes personal use. So PS5Upload keeps a folder's list for
10 minutes (refresh it to see new files) and asks for the addresses of 100 files at once. Signing in,
opening a folder and installing a package from it takes three or four requests, however big the package
is. When the limit is reached, it says so and doesn't try again by itself.

Your sign-in at Baidu always travels encrypted. The file itself comes from one of Baidu's file
servers, and Baidu may send it from there unencrypted, as it used to: PS5Upload accepts that from
Baidu's own servers only, never from another service. Baidu says that signing in again with the same
app ends the sign-in before: with one key on two computers, the one that signed in last stays
signed in.

**Signing out** and removing the connection delete the sign-in from PS5Upload. Google is told as well,
unless another Google Drive connection in this PS5Upload is still signed in with the same key: that
one would be signed out too. For the others, also remove the app in your account: at Microsoft under
<https://account.live.com/consent/Manage>, in the Baidu Netdisk app under **设置 › 账号管理 › 授权管理**.

**Q: What about Dropbox, iCloud, Nextcloud and other cloud storage?**
Dropbox isn't offered yet: it wants one registered app for all of PS5Upload. iCloud Drive has no
official way to do this. Storage that offers WebDAV works: pick **Nextcloud** or **Other WebDAV server**
under **Shared Folders › Add a place**.

**Q: How do I use Quark, Aliyun Drive, 115, 123, Xunlei or Baidu without a key of my own?**
Through OpenList or AList: a small program that signs in to these drives and shows them as a WebDAV
server. It isn't ours, and your sign-in is kept by it, not by PS5Upload.

1. Install it on a computer or NAS in your network, following its own guide, and add your drive there.
2. In its user settings, let your user read over WebDAV, and note the user name and password.
3. In PS5Upload: **Shared Folders › Add a place › OpenList / AList**. Enter the address of that computer
   (the port 5244 and the folder `/dav` are filled in), the user name and the password, and press
   **Connect**.
4. Pick files from it wherever you browse, with the ▾ next to **Browse**.

For large Baidu files PS5Upload uses the name (User-Agent) Baidu asks for by itself. Speed and limits are
those of your drive and membership. Tested with a stand-in, not with a real account.

**Q: 怎样使用夸克、阿里云盘、115、123云盘、迅雷，或者不申请密钥使用百度网盘？**
可以通过 OpenList 或 AList：它是一个小程序，登录这些网盘，并把它们显示为 WebDAV 服务器。它不是我们的
程序，网盘登录信息保存在它那里，不在 PS5Upload 里。

1. 按照它自己的说明，安装在局域网里的电脑或 NAS 上，并在里面添加你的网盘。
2. 在它的用户设置里允许该用户通过 WebDAV 读取，记下用户名和密码。
3. 在 PS5Upload 里打开 **共享文件夹**，添加一个来源，选择 **OpenList / AList**。填写那台电脑的地址（端口 5244 和
   文件夹 `/dav` 已自动填好）、用户名和密码，然后连接。
4. 之后在任何可以浏览文件的地方，点 **浏览** 旁边的 ▾ 就能选择它。

下载百度网盘的大文件时，PS5Upload 会自动使用百度要求的 User-Agent。速度和限制取决于你的网盘和会员。

**Q: My SFTP or FTP start folder says "No such file", or I can't leave my home folder.**
Before 9.11, SFTP and FTP servers were browsed from the folder the server signs you in to: `/`
meant that folder, so a start folder like `/mnt/games` was looked for inside it and nothing above
it could be reached. From 9.11 a new SFTP or FTP server uses the server's own paths, as an SSH or
FTP client shows them (**Browse the whole server**, on by default): type the start folder exactly
as `pwd` would print it, and browse anywhere the account may read. With no start folder it opens
where the server signs you in. A server saved earlier keeps the old behaviour until you edit it
and turn **Browse the whole server** on; games, favorites and links already saved from it use the
old paths, so add those again afterwards.

**Q: SDK Changer vs Fakelib / BackPork — is that “backport”?**
Related halves of a workflow, not one magic button:

1. **SDK Changer** — rewrites a folder dump’s declared firmware/SDK
   when the files are **not** signed SELFs.
2. **Fakelib** — put newer system libraries in `game/fakelib/`,
   optionally apply a **BPS** patch first.
3. **Runtime** — **BackPork** *or* **ShadowMount+** mounts that
   `fakelib` when the game launches (don’t run both).

We help prepare and ship files; we do **not** guarantee every high-FW
title will boot on an older console.

**Q: Can I give one game a system library that my firmware doesn't have?**
Yes, if the game plays from a folder on a drive and you have the file yourself; PS5Upload includes
none and can't tell you where to get one. Close the game, open its page, press **Add a system
library…** and choose the .prx or .sprx. The app says whether the game asks for it. The file goes
in that game's `fakelib` folder and is used from its next start; no other game sees it. If the game
doesn't start, press **Remove**: whatever was there before comes back. Games installed from a
package or played from a disk image can't be changed on the PS5. This has not been tried with a
real game yet, and the picture may or may not change.

---

## Several devices and Mesh Drive

**Q: Can my computer, phone and Docker setup all use the PS5 at the same time?**
Yes. Any device on your network that runs PS5Upload connects without a code. **Devices** lists them all, with what each one is
doing. The footer shows how many others are connected.

**Q: Do I still need to pair?**
No, unless you want to. Devices paired before 8.0.0 keep working. To make new devices ask first,
turn on **Ask before a new device can connect** in **Devices**. A new device then waits until
someone presses **Allow** (on a device that already uses the PS5, or on the PS5's own page), or
types the code shown on the TV. See "How do I approve a new device".

**Q: How do I keep a device out?**
Open **Devices** and press **Block** next to it. It is disconnected and can't connect again until
you unblock it. **Remove** only takes a device that is offline off the list; it comes back as new
if it connects again.

**Q: Another device is uploading. Will sending the helper stop it?**
Sending the helper restarts it for every device. The app asks first and says who is busy, and the
others are told. Uploads pick up where they left off once the helper is back.

**Q: The app says another device sent a newer helper.**
Update this app instead of sending its helper. Sending an older helper would take the newer one's
fixes away from every device.

**Q: Do my settings follow me to a new device?**
If you want them to, and only through a PS5 that nobody else uses (from 14.0.8; before that it
happened by itself). On each of your devices, open **Settings › This PS5**, pick that PS5, and turn
on **Keep my set-up on this PS5**. Your consoles, sidebar pins and upload, install, convert and link
settings then stay the same on all of them. Theme, language, text size, the save folder and the
bandwidth cap stay per device. Pairings go with the PS5 they belong to: turn the switch on for each
of your own PS5s whose pairing should be on every device.

**Q: What does a PS5 know about my other PS5s?**
Nothing, unless you turned on **Keep my set-up on this PS5** for it. With it on, that PS5 keeps their
names and addresses, never their pairing keys, users or notes. Everyone who can connect to a PS5
can read what is kept there, so leave the switch off for a friend's PS5 and for one you share.

Versions 8.0.0 to 14.0.7 kept the console list on every PS5 they were used with. 14.0.8 takes out what your app wrote as soon as it connects to that PS5, so open each PS5
on your list once after the update, and update PS5Upload on all your devices: an older one writes the
list again. If you used a PS5 together with someone else, their app may still have a copy.

**Q: Two devices changed the same setting. Which one wins?**
The later change, on every device, whichever syncs first (8.0.1: each change carries a hybrid
logical clock, so two devices with slightly different clocks still agree). A console removed on
one device stays removed. Settings a new device had before it ever connected don't overwrite what
your other devices already agreed on: it takes theirs.

**Q: Are my settings backed up?**
Yes (8.0.1). Once a day, and before a sync from your other devices or a restore changes several
settings at once, the app saves a copy. The engine keeps the last 14 (in Docker, in its `/data`
volume). A PS5 with **Keep my set-up on this PS5** turned on also keeps every device's latest copy. Open **Settings › Backup / restore** to
see both lists, press **Back up now**, or **Restore** one: the app keeps a copy of the settings
it replaces first, then reloads. Each list is grouped by the device that made the copies;
back-to-back copies that are alike fold into one row (Restore uses the newest), and the newest
three rows show, with **Show all** for the rest. A wiped or new device can restore another device's copy from the
console list. **Export bundle** still saves everything to a file you keep.

**Q: What is Mesh Drive?**
A folder kept the same on every device that joins it, with its home in a folder on the console.
Open **Shared Folders** (on a phone, under More) and press **New Mesh Drive**:

1. Name the drive.
2. Choose its home on the console: **Make a new folder** (pick where, and its name) or **Use a
   folder that is there**. Files already in it join the drive.
3. Choose the folder on this device that keeps it.
4. Optionally, a password.

The dialog checks each choice as you make it (a folder name already taken, a folder that belongs
to another drive or sits inside one, the app's own data folder) and Create stays off until both
folders are usable. On each other device, open Mesh Drive and press **Keep on this device…** on
the drive, then pick a folder there. Each device syncs with the console every half minute while
the helper runs; Docker keeps syncing with no app open, phones only while the app is open.

**Q: Do I need another device to let a new one in?**
No (8.0.1). Any device joins from the Mesh Drive page. To keep others out, give the drive a password when you
make it, or later from the drive's ⋯ menu (**Set a password…**); a device joining types it once.
The console keeps only a salted hash of it. Any device in the drive can change or remove the
password, and so can anyone who knows it, so it never locks you out when a device is gone. The
password is a lock on joining, not encryption: the files on the console are readable with any
file tool, as before.

**Q: How do I see who is in a drive?**
Each drive card lists **Devices in this drive**: name, kind (Desktop, Android, iOS, Docker), app
version, its folder, how many files and how much it holds, when it last synced and any problem
it has, with a dot for online. That list comes from the console, so every device sees the same
one. Press **Remove** next to a device that is gone for good; its files stay where they are.

**Q: How do I open the drive's folder?**
On a computer, press **Open folder** on the drive card (Finder on a Mac, Explorer on Windows). **Open on
console** opens the drive's home in Files, and Files lists every Mesh Drive in its **Drives** row
(next to `/data` and your USB drives) so you can jump to one from there. The card also shows the drive's
file count, size, conflict copies and the free space left on the console.

**Q: Mesh Drive with Docker or the web UI: where are the files?**
On the engine's disk, inside the container. Map a host folder into the container (for example
`-v /mnt/user/share/mesh:/mesh` on Unraid) and pick `/mesh/...` in the web UI's folder picker,
which browses the container. Keep `/data` mapped too; the engine records which folders it syncs
there. Every browser that opens the web UI sees the same drives, because the engine is the
device.

**Q: What happens if the same file changes on two devices?**
Both are kept. The one that synced second is renamed `name (conflict from <device> <date>).ext` and
reaches every device. A file you save while it is being synced is never overwritten; it is synced
on the next pass.

**Q: Some files are listed as "left out".**
The drive card says how many and lists them when you hover. Either they failed three times in a
row (they are tried again after ten minutes; the card says why), or this device cannot store their
names: Windows refuses names with `: * ? " < > |` or ending in a dot, and macOS and Windows treat
`Photo.jpg` and `photo.jpg` as one file. Rename them on the device that made them.

**Q: I deleted a file by mistake.**
Deleted files go to the drive's `.ps5upload-trash` folder (on each device and on the console),
sorted by date, for 30 days. Deleting many files at once waits for you to confirm on the Mesh Drive
page (**Review the deletes**).

**Q: I unplugged the drive my Mesh Drive folder is on. Will it delete everything?**
No. Every drive folder holds a `.ps5upload-mesh` file. A folder without it counts as offline, and
nothing is copied to or deleted from it until it is back.

**Q: What happens when the console goes to rest mode, or is turned off?**
Nothing is lost (8.2.0). Your devices keep their folders; changes made on them wait and go up
when the console is back. Mesh Drive says what is going on: **Console asleep** (rest mode),
**Helper not running** (the console woke up, but the helper isn't answering: send it again), or
**Console away** (off, or on another network), with how long it has been away.

- A sync that is running when the console goes to sleep stops by itself within about a
  minute and keeps the files it already copied. Nothing counts as a failed file.
- When the console wakes, Mesh Drive notices within one round (about half a minute) and offers
  **Send helper**; once the helper runs, syncing carries on where it stopped.
- **Wake console** shows when the app has the console's wake setup (Connection › Power).
- If the console you have selected is asleep, the Mesh Drive page still lists **Your folders**
  with their state.
- With the drive linked to a second console, devices sync through that one while their own
  sleeps.

**Q: I have two consoles. Can a drive be on both?**
Yes (8.1.0). Each console is the master of its own circle: the devices that sync the drive
through it. On the drive's card, open ⋯ › **Link to another console…**, pick the other console
from your list and a home folder on it. From then on:

- devices sync with their own console, and the two consoles are kept the same, file by file,
  directly between them (a computer or Docker in the drive does it; Docker keeps doing it with no
  app open);
- a device whose console is off syncs through the linked one until its own is back;
- the card lists each linked console with its state and how many devices use it.

A console holds a drive once, so links never form a loop. **Unlink** leaves each console with its
copy as a drive of its own; no files are deleted.

**Q: How do I settle a conflict?**
When a file changed in two places, both versions are kept and the drive card shows **Settle
conflicts**. It lists each copy beside the file it is a copy of, with who made it, sizes and
times. Choose **Keep the original**, **Keep the copy** (it takes the original's name) or **Keep
both** (the copy gets a name of its own). Every device and linked console follows; what goes
stays in the drive's trash for 30 days.

**Q: I deleted a drive on one device. What happens on the others?**
They stop syncing it on their next pass and free their folder for another drive. No files are
deleted anywhere.

**Q: My download from the PS5 stopped. Do I have to start from the beginning?**
Not for a file or folder saved to your computer with the desktop app. If the connection was lost
for good, or the app was closed in the middle, start the same download into the same folder again:
it checks what has already arrived and continues from there. While it waits, that part is in the
folder as a file or folder ending in `.ava-part`. If the file changed on the PS5 meanwhile, it
starts over. A part you don't come back for is deleted after a week; pressing Cancel deletes it at
once. A download as .zip, or to a saved server, starts over.

If downloads stop again and again at different places, it's usually the network between the PS5 and
the computer. Try a cable on both sides, and a different port or cable.

**Q: Can I download from the PS5 straight to my NAS?**
Yes (8.0.0). Save the NAS under **Shared Folders** (SMB, FTP, FTPS, SFTP or WebDAV). Then, in **Files**,
open a file or folder's menu and choose **Download to <your NAS>**, and pick the folder on it.
The bytes pass through the engine on the way (the Docker container, if you use the web UI on the
NAS), one file at a time, so it only needs room for the largest single file. If the NAS folder
is also mounted into the container, plain **Download** into that folder works too.

**Q: Docker: the console lists my container as a new device after every update.**
Map `/data` to a folder or named volume (`-v /your/folder:/data`). Without that, every update
starts the container with a new identity. The Devices screen warns when this is the case.

## Advanced

**Q: Can I run the engine standalone (without the desktop app)?**
Yes — `ps5upload-engine` is a self-contained HTTP server on port 19113. It binds every
interface (`0.0.0.0:19113`, so the PS5 can fetch packages from `/pkg-host/` during a Stream
install). Apart from that, a phone controller's and a Play Room friend's pages (`/pad`, `/join`
and their sockets, which check their own code or invite), it answers only loopback callers and the
addresses in `PS5UPLOAD_ALLOW_IP`; any other source gets a `403`. The desktop app uses it under the
hood; CLI users can hit the `/api/*` endpoints directly.

**Q: Can I write my own client against the payload?**
Yes. The protocol, AVA1, is its own open-source project:
[github.com/phantomptr/ava1](https://github.com/phantomptr/ava1) (MIT or Apache-2.0). It has the
specification, the schema every message is defined in, byte-exact test vectors, and a Rust crate
(`ava1` on crates.io) you can build a client with. The helper's own methods (files, apps, saves and
so on) are in `protocol/ps5upload-ava1/` in this repository. The console lets a new client in on
first connect. Only when **Ask before a new device can connect** is on does it show a six-digit
code, and your client must display the same code.

**Q: How do I contribute a translation?**
Edit the file for your language in `client/src/i18n/locales/` (English, `en.ts`, is the source of
truth), change only the lines you translate, then run `npm run i18n:hashes` and `npm run i18n:check`.
PRs welcome.

**Q: Why is my anti-virus flagging the app?**
If your virus scanner calls PS5Upload a virus (for example "Wacatac" in Microsoft Defender or
"Trojan-Dropper" in Kaspersky), it is most likely a false alarm. The release files are not signed with
a paid certificate, and each new version is a file the scanner has never seen. It then usually
guesses from what a program looks like, rather than recognizing a known virus. Names that end in
`!ml` or start with `HEUR:` are such guesses. Kaspersky has also put some of our files on its list by
name, 14.0.14 among them; only Kaspersky can take that back. Windows SmartScreen and macOS warn too
when you open the app for the first time: "More info → Run anyway" on Windows, right-click → Open on
a Mac.

Don't take our word for it. Check that your file is the one we published:

1. Download it only from the
   [Releases page](https://github.com/phantomptr/ps5upload/releases), never from a mirror, a chat or a
   comment.
2. Compare its SHA-256 with the one the release page shows beside the file (under **Assets**).
   Windows: `certutil -hashfile <file> SHA256` in a Command Prompt. macOS: `shasum -a 256 <file>`. Linux:
   `sha256sum <file>`. If the two differ, delete the file.
3. For more certainty, use the [GitHub CLI](https://cli.github.com):
   `gh attestation verify PS5Upload-<ver>-win-x64.zip -R phantomptr/ps5upload`. It proves that the file
   was built by this repository's release workflow from the tagged source and not changed since.

Every release file is also scanned with ClamAV before it is published. If your file passes the
checks above, please report the false alarm, so that it goes away for everyone:

- Microsoft Defender: [submit the file](https://www.microsoft.com/en-us/wdsi/filesubmission) and say
  that you believe it is clean.
- Kaspersky: upload it to [opentip.kaspersky.com](https://opentip.kaspersky.com/) and press **Submit to
  reanalyze** on the result page.
- Any other scanner: its maker has a page for false positives too. Tell us which one it was.

**We never ask you to paste a command into PowerShell or a terminal to fix the app.** If a comment, a
message or a video does, it is a scam, also when it uses our name. The commands above only read the file,
and you can leave them out.

**Q: How do updates work?**
With **Check for updates automatically** on (it is, unless you turned it off) the app checks GitHub
when it starts and downloads a new release in the background, never while something is
transferring. The download is checked against the release's checksum. What happens next depends on
how you installed it:

| Installed as | What happens |
|---|---|
| Windows installer or `.zip`, macOS, Linux AppImage | Installed as you quit, or press **Restart now** in the update bar to do it at once |
| Linux `.deb` or `.rpm` | **Install and restart** in **Settings → Updates** asks for your password, then installs it |
| Bazzite, Silverblue (rpm-ostree) | **Settings → Updates** shows the command to run; it applies after a reboot |
| Android | **Settings → Updates** downloads it and Android asks you to confirm |
| iPhone | Through a source: see "Can AltStore, SideStore or Feather update the app for me?" |

In some networks github.com doesn't answer. After 8 seconds the app then gets the same release from
GitHub's other address, api.github.com, and a download that breaks off goes on from there.

If that address doesn't answer either, the app goes on to SourceForge. You can also choose it yourself:
**Settings**, then **Update from**: Automatic, GitHub or SourceForge. From SourceForge the app only takes
updates that carry our signature, and it checks every file before it installs it. To download by hand:
https://sourceforge.net/projects/phantomptr/files/PS5Upload/ (the same files as on GitHub).

**Settings → Updates** has the switches: **Check for updates automatically**, **Install updates when
I quit**, **Install updates automatically** (the app restarts by itself once nothing is transferring)
and **Get pre-release versions** (new builds still being checked on real hardware; off by default).
**Skip this version** ignores one release until a newer one comes out.

If an install fails the app stays on the old version and says why, once at the next launch, with
**Try again** and **Download page**; it does not retry in a loop. **Download page** is also the way
to update by hand.

After an update, press **Send helper** in the banner if the app says the helper is older.

**Q: On Windows (the .zip copy), "Install and restart" closed the app and nothing was installed (#611).**
Fixed in 10.5.1. The update ran in a hidden PowerShell script after the app had quit, which
security software and policies can block, and every launch downloaded the same update again.
Install 10.5.1 by hand once (unzip it over the old copy); from then on the app updates itself.
Update downloads earlier versions left in Downloads are listed in Settings → Updates with
**Remove**; nothing is deleted without asking.

**Q: On Windows, "Install and restart" closed the app and nothing was installed.**
Fixed in 9.1.0 (#533). From 8.6.1 to 9.0.1 the update ran the setup through a hidden PowerShell
script, which security software or a group policy can block (and which broke on user folders
with non-English letters); by then the app had quit, so nothing was installed or shown. Install
9.1.0 by hand once: download the Windows setup from the release on GitHub and run it. From then
on, Install and restart starts the setup directly.

**Q: "Install and restart" froze the app on my Mac.**
Fixed in 8.3.0. Quitting could wait forever on its clean-up, so the old app sat "not responding"
and the update waited for it. Quitting now finishes within a few seconds whatever happens, and
the update closes an app that still has not quit after 30 seconds. On the version that froze,
force-quit the app (Option-Command-Esc): the update then finishes by itself and opens the new
version.

**Q: Can the app keep running in the system tray?**
Yes (8.3.0, desktop). **Settings → Window → System tray**:

- **Windows and Linux**: **Close to the system tray** and **Minimize to the system tray**. Click
  the tray icon to bring the window back; right-click it for **Quit PS5Upload**.
- **macOS**: **Keep running in the menu bar when the window is closed**. Closing hides the
  window and its Dock icon; the menu bar icon has **Show PS5Upload** and **Quit PS5Upload**.

Transfers, Mesh Drive and the engine keep going while the window is hidden. On Linux the tray
needs `libayatana-appindicator3` (most desktops have it); without it the switches stay off and
the window closes as usual.

# Help

## Troubleshooting

**Q: On Windows the app window is completely black.**
Usually an overlay hooking the app's WebView: MSI Afterburner / RivaTuner Statistics Server
(RTSS) does this. Close RTSS, or in RTSS add `msedgewebview2.exe` (and `ps5upload-desktop.exe`)
and set **Application detection level** to **None** for them, then reopen ps5upload.

**Q: Something is not working. Where do I start?**
Open **Health Check** (also on **Home**, which shows anything that needs attention). It checks,
for the console you have selected:

- **Connection and helper**: the helper answers, and its version matches the app.
- **Network**: the PS5's payload loader port (9021) is open; the PS5 can connect back to this
  computer (what **Stream & install** needs: a failure here is almost always a firewall); how
  long the helper takes to answer; whether ps5upload's installer is running on the PS5 (the
  check starts it when it is not, and says why when it cannot).
- **This computer**: its data folder can be written. In Docker, whether the engine is handing
  the PS5 an address it can actually reach.
- **Storage, clock, Remote Play**: free space, the folders the app needs, the console's clock.

Every problem comes with what to do about it, and some have a one-click fix. The same checks
run in the desktop app, on Android and in the Docker web UI, because the engine does them.

**Q: "The app cannot reach its engine on this computer". What now?**
The engine is the part of the app that talks to the PS5; it runs in the background on your
computer. When the app cannot reach it, a notice at the top of every screen says why, from what
it can see: the engine stopped, its program is missing (security software quarantined it), its
address is held by something that does not answer (another program, or a firewall or antivirus
filtering local connections), or requests went to a proxy. From 10.0.1 the desktop app also
restarts an engine that stopped on its own (once every two minutes at most) and shows why it
stopped. Press **Restart engine** if the notice stays. If it keeps
happening, allow `ps5upload-engine` in your firewall or antivirus. "Payload didn't come up" with
`error sending request for url (http://127.0.0.1:…)` was this problem, not the PS5: the app now
says so.

**Q: Why is my upload slow?**
Check these, in order:

1. **MB/s or Mbps?** The app shows megabytes per second (MB/s). Network gear and internet plans
   count megabits (Mbps): 8 of them make one megabyte. A gigabit link (1000 Mbps) tops out near
   110 MB/s, and a 100 Mbps link near 11 MB/s. Your internet speed doesn't matter here: an upload
   goes over your home network.
2. **A 100 Mbit port or cable.** About 11 MB/s means one link in the path runs at 100 Mbit: an old
   switch or router port, a powerline adapter, or a worn or thin cable. Use Cat5e or better and
   gigabit ports all the way. **Health Check › Diagnose slow transfers** shows the link speed, and
   a running upload at this speed says so by itself.
3. **Wi-Fi.** The PS5 on Wi-Fi gets about 30 MB/s, and a computer on Wi-Fi is held back the same
   way. A network cable to the PS5, and to the computer, helps most.
4. **The source.** A USB hard drive, an SD card or a network share can be slower than your network.
   An archive is unpacked on the way, so your computer's processor counts too. Thousands of small
   files go slower than one big file.
5. **Where it goes on the PS5.** The internal storage writes more slowly than a fast M.2 drive, so
   at full speed an upload to an M.2 drive can be faster than one to the internal storage.
6. **Faster than gigabit.** The PS5's own port is gigabit. A USB 2.5G, 5G or 10G network adapter
   on the PS5 (experimental) can carry uploads faster: see "Can I use a USB 2.5G, 5G or 10G network
   adapter on the PS5 for faster transfers?"

Then run the **Speed test** below. Still slow? Send a bug report after a slow upload: it shows
where the time went.

**Q: My transfers are slow. How fast should they be?**
Run the **Speed test** in **Health Check**. It sends a test file to the PS5 and reads it back
the same way a real copy goes, then removes it from both machines. It measures your own network
between the computer and the PS5, not your internet.

- **90–115 MB/s**: a full gigabit link, as fast as the PS5's network port goes.
- **Around 11 MB/s**: a 100 Mbit link somewhere in the path. Use a Cat5e or better cable and
  check that every switch or router port in between is gigabit.
- **Anything in between, or lower**: usually Wi-Fi on either side, a VPN, or other traffic. A
  network cable to the PS5 is the fix.

**Q: The helper isn't responding; ports appear open but connections
get reset.**
The helper may have wedged on a Sony API call. Recovery:
1. PS5 Settings → Network → disable / re-enable Wi-Fi or Ethernet.
2. If that doesn't clear it, reboot the PS5.
3. Send the helper again.

**Q: Can't connect, or it connects and then drops within seconds.**
- Press **Check** on the PS5's card under **Connection**. It looks for the PS5 on your network and
  names the reason it doesn't answer: a new address, rest mode, a VPN in the way, or two different
  networks.
- Did you load the helper? It is gone after a reboot. It usually keeps running through rest mode;
  if the dot stays red after a wake, send it again from **Connection**.
- Is your firewall blocking ports **9120** and **9021** to the PS5?
- If you load ps5upload with an autoloader or PLDMGR, put **elfldr first** in the list, before
  `ps5upload.elf`; otherwise it connects and drops after a few seconds.
- Your computer and the PS5 need a route to each other but not the same subnet.

**Q: Launch from Games did nothing.**
Launch starts the game; the first start can take a while. If it never appears, close it from the
PS5 and start it there. See "My uploaded game won't launch".

**Q: I see errors in the status bar but don't know what happened.**
Open **Activity & logs → Logs**. Every runtime error, failed API call, and
console warning ends up there with timestamps and expandable
detail. Click **Copy** or **Download** to grab a plain-text dump
for a bug report.

**Q: Where are app settings saved?**
In two places on desktop:

- `~/.ps5upload/` (on Windows, `%USERPROFILE%\.ps5upload\`): `settings.json`, which **Settings →
  Storage** shows, and the logs.
- The app's own data folder, which holds what the window remembers:
  - **macOS**: `~/Library/Application Support/com.phantomptr.ps5upload/`
  - **Windows**: `%APPDATA%\com.phantomptr.ps5upload\`
  - **Linux**: `~/.local/share/com.phantomptr.ps5upload/`

**Q: Where does the send-payload history go?**
Same folder as above, in `send_payload_history.json`. Cleared via
the Clear button in the Recent sends panel on the Send Payload
tab. Duplicate sends (same path + host + port) refresh the
timestamp in place instead of piling up new rows.

---

## Reporting a bug / sending logs

**Q: How do I report a bug so it actually gets fixed?**
Open **Bug Report** in the sidebar (right under Home and Play, in every app and the web UI).
Say what went wrong and what you were doing, fill in your setup (firmware, other payloads loaded:
**Read them from the console** fills them in), pick **when it happened**, attach screenshots if
you have them, then press **Create report**. The `.zip` is saved, and **Post to GitHub** or **Post
to Discord** (the **#ps5upload-bugs** channel) opens the place to send it, with the text ready to
paste. On GitHub, the "Remote Play, Play Room or PS5Upload Play problem" form asks the useful
questions for those; for a Play Room, make the report on the computer or phone that hosts the room. The app can't attach the zip for you: drag it in yourself before you submit (on GitHub, into
the issue's **Bug report zip** box; **Show in folder** finds it). Both are read. A report with logs is worth ten "it doesn't work"
messages: it usually has the exact error in it.

**Q: What's in the report?**
A single `.zip` with diagnostics only (never your games or app data):

- `report.md` and `report.json`: your description, the app version and platform, the connected
  PS5 (model, firmware, storage, running processes), and what each feature was doing: Remote
  Play, the Play Room (listed or not, locked, how many are blocked), PS5Upload Play (paired,
  connected, its version), phone controllers and watch parties, Go live, Hush, the cheats engine,
  the USB Ethernet adapter, `ps5upload://` links (counts and states only, never chat, names or
  addresses), and how the last Remote Play start ended.
- Your controllers (14.0.21), under `controllers` in `report.json`: each controller as this
  device shows it (its name and model numbers, its buttons and sticks, what vibration it offers)
  and the other devices connected to it, by model number. It also says how many vibration,
  trigger-effect and light-bar signals the PS5 sent in your last Remote Play sessions, and where
  each went. The Android app adds what the device itself says about its controls, vibrators and
  sound outputs. Never a serial number or a Bluetooth address. With this, one report from a
  device we don't own, like a PlayStation Portal, shows us how its controls work. Press a button
  and move a stick on the controller before you make the report: an app only sees a controller
  after that.
- `timeline.txt`: what the app and the engine recorded in the time you picked, in order.
- `logs/`: the app's and the engine's logs; the PS5 helper's log and the console's kernel log
  when a console was connected; crash reports (desktop app).
- `settings.json` (no keys or tokens) and `screenshots/` you attached.
- `MISSING.txt`: anything that couldn't be read, and why. The rest of the report is built anyway.

**Q: It's intermittent / hard to reproduce. How do I capture it?**
You don't have to catch it live: the app keeps its logs on disk, so on the Bug Report page pick a
time that covers when it happened (the last 15 minutes up to the last 7 days, or **From a time you
choose**). For more detail, raise the **Recording level** on the **Logs** tab (Debug or Trace),
reproduce the problem, then make the report.

**Q: What are Detailed logs?**
A switch on the **Logs** tab (11.0.1) for the hard Remote Play and Play Room cases, like a
console that keeps refusing to start. While it is on, the app records much more: the console's
replies, each start-up step's timing and retries, and each friend's join, reconnect and picture
requests. It turns itself off after 24 hours and never records keys, codes, tokens or passwords.
For a Remote Play or Play Room problem: turn it on, try again, then make the bug report; the
Bug Report page says whether the extra detail is in it.

**Q: Is it safe to post publicly?**
Yes. Every report has IP addresses, serial numbers, home folders and keys removed before it is
saved (an address becomes `<ip-1>` and the like, the same everywhere in the zip), and it doesn't
copy the Remote Play wake keys or the token part of saved links.

**Q: I found a security problem. Where do I report it?**
Privately, so that nobody can use it before there is a fix: open
[Report a vulnerability](https://github.com/phantomptr/ps5upload/security/advisories/new) on
GitHub, and write what happens, how to see it step by step, and your PS5Upload version. Only you and
the maintainers can read it. In the app, **Bug Report › Security problem** opens the same page.
Without a GitHub account, write in **#ps5upload-bugs** on Discord that you have a security problem
to report, without any details. Please never post the details in a public issue or chat. A warning
from your antivirus is something else: see "Why is my anti-virus flagging the app?".

**Q: Where are the logs kept, and do they fill my disk?**
`~/.ps5upload/logs/` (one file per day). They're capped — files older
than a few days are dropped and the folder is size-limited — so they
can't grow without bound. Use **Open logs folder** on the Bug report or
Logs page to find them.

---

## Supporting PS5Upload

**Q: How can I support PS5Upload?**
Open **Thanks & Support** (in the sidebar, under Bug Report), the same section on the website, or
the same page in Minion and PS5Upload Play on the PS5 (13.0.0). It has Ko-fi (card or PayPal, once or monthly) and Bitcoin, Ethereum, Solana and XRP
addresses straight to my wallet, each with a QR code and the one network to send it on. Everyone
who supports it is thanked there by the name they gave on Ko-fi, most support first; amounts are
never shown. Want your name changed or taken off? Say so on Discord.

**Q: What does a donation get me?**
Nothing but thanks. Support is voluntary: a donation is a gift that buys nothing, unlocks no
feature, creates no obligation for either of us and isn't refundable. Every feature is free for
everyone. Ko-fi and the crypto networks handle the payment under their own terms, and crypto sent
on the wrong network can't be recovered.

## Disclaimer

**Use this software entirely at your own risk.** Provided "as is",
without warranty of any kind.

- It interacts with a **modified PS5** — a jailbroken console with
  kernel exploits already loaded by you. Modifying console state,
  bypassing platform integrity checks, or running unsigned code can
  void your manufacturer warranty, violate the platform's terms of
  service, and, under certain operations, leave your console
  unrecoverable without a reinstall.
- It writes to your PS5 filesystem and can install / register
  packages with Sony's installer. Mistakes can corrupt the app
  database or leave Sony's mgmt service wedged. Back up important
  saves before bulk operations.
- It is intended only for content you legally own and hardware that
  belongs to you. How you use it is your responsibility.
- No support guaranteed — free volunteer-built tool.

If those terms aren't acceptable, do not use this software.

The full terms are in [DISCLAIMER.md](DISCLAIMER.md). They are a plain-language summary, not
legal advice.

**Q: Is PS5Upload made or approved by Sony?**
No. PS5Upload is an unofficial, independent project. It is not affiliated with, endorsed by or
sponsored by Sony Interactive Entertainment. PlayStation and PS5 are Sony's trademarks, named only
to say what PS5Upload works with.

**Q: Can I lose data, damage my console or get banned?**
Yes, it can happen, and it's your risk. PS5Upload comes with no warranty, and the people who make
it aren't liable for lost data, damage to a console or any other device, a banned or restricted
account or console, or anything else a platform does. Back up what you can't afford to lose.

**Q: Can I use it to download or share games?**
No. PS5Upload manages your own games, saves and backups. It doesn't provide games, link to them or
help anyone get games they don't own, and Share with a friend never sends retail games. Use only
content you own or have the right to use, and follow the laws where you live.

**Q: What does PS5Upload know about me? (Privacy)**
Nothing it sends anywhere. There are no accounts and no usage data (no telemetry, analytics or
tracking). Your games, files, settings and logs stay on your own devices and PS5s, and a bug
report goes only where you post it. To connect people over the internet (internet invites,
PS5Upload Play's waiting room, the Rooms list), the Play Rooms hub sees each device's network
address and what a listed room shows (its name, the host's name, the game, the player count and
its settings). It keeps them in memory only while they're needed (a room's card until it closes,
12 hours at most), writes nothing to disk, logs no addresses or names, and never carries chat,
voice or video. Services you choose to use (GitHub for updates and payloads, Tailscale, artwork
and cheat sources, streaming sites, Ko-fi) follow their own privacy terms. Details:
[DISCLAIMER.md](DISCLAIMER.md) § 9.

**Q: Who is responsible for what happens in a Play Room?**
The people in it. PS5Upload only provides the tool: nobody behind it runs, monitors, records or
moderates rooms, chat, voice, player names or room names. Each person is responsible for what they
say and do, and parents and guardians for supervising children. To protect yourself: don't share
personal details with people you don't know, keep your room Private or give it a password, mute,
hide or block anyone who bothers you, and leave any room you don't like. A host can remove and
block people and turn chat and voice off. Report threats or illegal content to the police where
you live.

**Q: What does "Experimental" mean?**
A feature marked Experimental (such as the PS5's USB Ethernet adapter) is new and has been tried
on little or no hardware. It may not work. Use it at your own risk, and turn it off if it
misbehaves.

**Q: Where are the licenses and the source code?**
PS5Upload is free software under the GPL v3. The README's Credits section, the `LICENSES/` folder
and the notice files list the open-source work it builds on, each under its own license. Every
release's full source is the repository at that release's tag (clone with `--recursive` to get the
submodules too).

**Q: How do I send a legal question or a takedown request?**
Write to phantomptr@gmail.com or open an issue on
[GitHub](https://github.com/phantomptr/ps5upload/issues) (keep private details out of public
issues). Say what the material is, where it is and why. Security problems go through
[SECURITY.md](SECURITY.md).

---
